// arcenc: receives Chromium dma-buf frames over a unix SEQPACKET socket (fd 3) and encodes them on the
// GPU using plain libva (no FFmpeg): dma-buf -> VAAPI surface -> VPP RGB->NV12 BT.709 tv -> H.264.
// usage: arcenc W H fps qp encoder render_node
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <stdarg.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <time.h>
#include <poll.h>
#include <signal.h>
#include <sys/socket.h>
#include <va/va.h>
#include <va/va_drm.h>
#include <va/va_drmcommon.h>
#include <va/va_vpp.h>
#include <va/va_enc_h264.h>
#include "proto.h"

#define IN_SURFS 4
#define REC_SURFS 3 // written now, its reference, and the reference of the frame still in flight
#define DEPTH 2
#define DRM_FORMAT_XRGB8888 0x34325258u

static int W, H, WA, HA, FPS, QP;
static const char *NODE;
static uint32_t nin, npk;
static double t_vpp, t_enc, t_fence;

static int drm_fd = -1;
static VADisplay dpy;
static VAConfigID vpp_cfg = VA_INVALID_ID, enc_cfg = VA_INVALID_ID;
static VAContextID vpp_ctx = VA_INVALID_ID, enc_ctx = VA_INVALID_ID;
static VASurfaceID in_surf[IN_SURFS], rec_surf[REC_SURFS];
static VABufferID coded_buf[DEPTH];
static uint32_t coded_buf_size;
static uint32_t packed_supported;
static uint8_t level_idc;

// Stream state (reset on M_BEGIN)
static uint32_t frame_num;
static uint32_t idr_pic_id;
static uint32_t frames_since_idr;
static VASurfaceID slot_surf[DEPTH]; // input surface used by in-flight frame

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static void reply(uint32_t type, uint32_t a, uint32_t b, const char *msg) {
  struct rep r = {0};
  r.type = type; r.a = a; r.b = b;
  r.t_vpp = t_vpp; r.t_enc = t_enc;
  if (msg) snprintf(r.msg, sizeof r.msg, "%s", msg);
  while (send(3, &r, sizeof r, MSG_NOSIGNAL) < 0 && errno == EINTR) {}
}

static void die(const char *fmt, ...) {
  char m[256];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(m, sizeof m, fmt, ap);
  va_end(ap);
  fprintf(stderr, "arcenc: %s\n", m);
  const char *l = getenv("SEEK2MP4_ARC_HELPER_LOG");
  if (l) {
    FILE *x = fopen(l, "a");
    if (x) { fprintf(x, "pid %d ERROR %s\n", getpid(), m); fclose(x); }
  }
  reply(R_ERROR, 0, 0, m);
  exit(1);
}

#define VACK(x) do { VAStatus s_ = (x); if (s_ != VA_STATUS_SUCCESS) die("%s: %s", #x, vaErrorStr(s_)); } while (0)

// Without Resizable BAR only 256 MB of VRAM is CPU-visible. When every page of that window is busy,
// the driver's write faults with SIGBUS; returning retries the instruction. Give up after 5 s.
static const char *arc_log;
static volatile unsigned nbus;
static volatile double bus_first, bus_last;

static char *fmt_str(char *p, const char *s) {
  while (*s) *p++ = *s++;
  return p;
}

static char *fmt_int(char *p, int v) {
  char tmp[16];
  int n = 0;
  unsigned u = (v < 0) ? (unsigned)(-(v + 1)) + 1u : (unsigned)v;
  if (v < 0) *p++ = '-';
  do { tmp[n++] = (char)('0' + (u % 10u)); u /= 10u; } while (u);
  while (n--) *p++ = tmp[n];
  return p;
}

static void onsig(int g) {
  int saved_errno = errno;
  if (g == SIGBUS) {
    double t = now_ms();
    if (t - bus_last > 200) bus_first = t;
    bus_last = t;
    nbus++;
    if (t - bus_first < 5000) {
      struct timespec d = {0, 1000000};
      nanosleep(&d, NULL);
      errno = saved_errno;
      return;
    }
  }
  struct rep r = {.type = R_ERROR};
  char *p = fmt_int(fmt_str(r.msg, "signal "), g);
  *p = 0;
  send(3, &r, sizeof r, MSG_NOSIGNAL);
  if (arc_log) {
    char line[96];
    char *q = fmt_str(fmt_int(fmt_str(fmt_int(fmt_str(line, "pid "), getpid()), " CRASH signal "), g), "\n");
    int lfd = open(arc_log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    if (lfd >= 0) {
      ssize_t wr = write(lfd, line, (size_t)(q - line));
      (void)wr;
      close(lfd);
    }
  }
  _exit(1);
}

// ---- Output sink (only these 3 functions touch the output) ----
static int sink_fd = -1;
static int sink_owned = 0;

static void sink_open(const char *path) {
  if (strncmp(path, "fd:", 3) == 0) {
    char *end = NULL;
    long fd = strtol(path + 3, &end, 10);
    if (!path[3] || *end || fd < 0) die("invalid fd sink: %s", path);
    sink_fd = (int)fd;
    sink_owned = 0;
  } else {
    sink_fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (sink_fd < 0) die("open output %s: %s", path, strerror(errno));
    sink_owned = 1;
  }
}

static void sink_write(const void *ptr, size_t len) {
  const uint8_t *p = ptr;
  while (len > 0) {
    ssize_t n = write(sink_fd, p, len);
    if (n < 0) {
      if (errno == EINTR) continue;
      die("write output: %s", strerror(errno));
    }
    p += n;
    len -= (size_t)n;
  }
}

static void sink_close(void) {
  if (sink_fd >= 0 && sink_owned) {
    if (close(sink_fd) < 0) die("close output: %s", strerror(errno));
  }
  sink_fd = -1;
  sink_owned = 0;
}

// ---- Bitstream writer & H.264 packed headers ----
typedef struct {
  uint8_t buf[512];
  size_t bitpos;
} BitW;

static void bw_u(BitW *b, uint32_t val, int n) {
  if (b->bitpos + (size_t)n > sizeof(b->buf) * 8) die("bitwriter overflow");
  for (int i = n - 1; i >= 0; i--) {
    size_t byte = b->bitpos >> 3;
    int bit = 7 - (int)(b->bitpos & 7);
    if (bit == 7) b->buf[byte] = 0;
    if ((val >> i) & 1u) b->buf[byte] |= (uint8_t)(1u << bit);
    b->bitpos++;
  }
}

static void bw_ue(BitW *b, uint32_t val) {
  uint32_t v = val + 1;
  int len = 0;
  for (uint32_t t = v; t > 0; t >>= 1) len++;
  if (len > 1) bw_u(b, 0, len - 1);
  bw_u(b, v, len);
}

static void bw_se(BitW *b, int32_t val) {
  uint32_t mapped = (val <= 0) ? (uint32_t)(-2 * val) : (uint32_t)(2 * val - 1);
  bw_ue(b, mapped);
}

static void bw_rbsp_trailing(BitW *b) {
  bw_u(b, 1, 1);
  while (b->bitpos & 7) bw_u(b, 0, 1);
}

// Emit Annex B start code + NAL header + RBSP with emulation prevention (00 00 00..03 -> 00 00 03 ...).
// Returns total bit length (for slice headers without trailing bits, last byte's unused bits are not counted).
static uint32_t nal_pack(uint8_t nal_header, const BitW *rbsp, uint8_t *out, size_t out_cap) {
  size_t n = 0;
  if (out_cap < 5) die("nal_pack overflow");
  out[n++] = 0; out[n++] = 0; out[n++] = 0; out[n++] = 1;
  out[n++] = nal_header;

  size_t full_bytes = rbsp->bitpos >> 3;
  size_t rem_bits = rbsp->bitpos & 7;
  size_t total_rbsp_bytes = full_bytes + (rem_bits ? 1 : 0);
  int zeros = 0;
  for (size_t i = 0; i < total_rbsp_bytes; i++) {
    uint8_t byte = rbsp->buf[i];
    if (zeros >= 2 && byte <= 3) {
      if (n >= out_cap) die("nal_pack overflow");
      out[n++] = 3;
      zeros = 0;
    }
    if (n >= out_cap) die("nal_pack overflow");
    out[n++] = byte;
    zeros = (byte == 0) ? (zeros + 1) : 0;
  }
  uint32_t bits = (uint32_t)(n * 8);
  if (rem_bits) bits -= (uint32_t)(8 - rem_bits);
  return bits;
}

static uint8_t pick_level(int wa, int ha, int fps) {
  static const struct { uint8_t idc; uint32_t mbps, fs, dpb; } tbl[] = {
    {30,    40500,   1620,   8100},
    {31,   108000,   3600,  18000},
    {32,   216000,   5120,  20480},
    {40,   245760,   8192,  32768},
    {41,   245760,   8192,  32768},
    {42,   522240,   8704,  34816},
    {50,   589824,  22080, 110400},
    {51,   983040,  36864, 184320},
    {52,  2073600,  36864, 184320},
    {60,  4177920, 139264, 696320},
    {61,  8355840, 139264, 696320},
    {62, 16711680, 139264, 696320},
  };
  uint32_t mw = (uint32_t)(wa / 16), mh = (uint32_t)(ha / 16);
  uint32_t fs = mw * mh;
  uint32_t mbps = fs * (uint32_t)fps;
  uint32_t dpb = fs * 2; // max_dec_frame_buffering=1, 2 frames fit
  for (size_t i = 0; i < sizeof(tbl) / sizeof(tbl[0]); i++) {
    if (mbps <= tbl[i].mbps && fs <= tbl[i].fs && dpb <= tbl[i].dpb &&
        mw * mw <= tbl[i].fs * 8 && mh * mh <= tbl[i].fs * 8) return tbl[i].idc;
  }
  // Bitrate limits stay unchecked.
  die("no H.264 level for this size and rate");
  return 0;
}

static uint32_t build_sps(uint8_t *out, size_t cap) {
  BitW b = {.bitpos = 0};
  bw_u(&b, 100, 8); // profile_idc = High
  bw_u(&b, 0, 8);   // constraint_set0..5 + reserved_zero_2bits
  bw_u(&b, level_idc, 8);
  bw_ue(&b, 0);     // seq_parameter_set_id
  bw_ue(&b, 1);     // chroma_format_idc = 4:2:0
  bw_ue(&b, 0);     // bit_depth_luma_minus8
  bw_ue(&b, 0);     // bit_depth_chroma_minus8
  bw_u(&b, 0, 1);   // qpprime_y_zero_transform_bypass_flag
  bw_u(&b, 0, 1);   // seq_scaling_matrix_present_flag
  bw_ue(&b, 4);     // log2_max_frame_num_minus4 -> 8
  bw_ue(&b, 2);     // pic_order_cnt_type = 2
  bw_ue(&b, 1);     // max_num_ref_frames = 1
  bw_u(&b, 0, 1);   // gaps_in_frame_num_value_allowed_flag
  bw_ue(&b, (uint32_t)(WA / 16 - 1));
  bw_ue(&b, (uint32_t)(HA / 16 - 1));
  bw_u(&b, 1, 1);   // frame_mbs_only_flag
  bw_u(&b, 1, 1);   // direct_8x8_inference_flag
  int crop = (WA != W || HA != H);
  bw_u(&b, (uint32_t)crop, 1);
  if (crop) {
    bw_ue(&b, 0);
    bw_ue(&b, (uint32_t)((WA - W) / 2));
    bw_ue(&b, 0);
    bw_ue(&b, (uint32_t)((HA - H) / 2));
  }
  // VUI
  bw_u(&b, 1, 1);   // vui_parameters_present_flag
  bw_u(&b, 1, 1);   // aspect_ratio_info_present_flag
  bw_u(&b, 1, 8);   // aspect_ratio_idc = 1 (1:1)
  bw_u(&b, 0, 1);   // overscan_info_present_flag
  bw_u(&b, 1, 1);   // video_signal_type_present_flag
  bw_u(&b, 5, 3);   // video_format = 5 (unspecified)
  bw_u(&b, 0, 1);   // video_full_range_flag = 0 (tv/limited)
  bw_u(&b, 1, 1);   // colour_description_present_flag
  bw_u(&b, 1, 8);   // colour_primaries = 1 (BT.709)
  bw_u(&b, 1, 8);   // transfer_characteristics = 1 (BT.709)
  bw_u(&b, 1, 8);   // matrix_coefficients = 1 (BT.709)
  bw_u(&b, 0, 1);   // chroma_loc_info_present_flag
  bw_u(&b, 1, 1);   // timing_info_present_flag
  bw_u(&b, 1, 32);  // num_units_in_tick = 1
  bw_u(&b, (uint32_t)(2 * FPS), 32); // time_scale = 2 * fps
  bw_u(&b, 1, 1);   // fixed_frame_rate_flag = 1
  bw_u(&b, 0, 1);   // nal_hrd_parameters_present_flag
  bw_u(&b, 0, 1);   // vcl_hrd_parameters_present_flag
  bw_u(&b, 0, 1);   // pic_struct_present_flag
  bw_u(&b, 1, 1);   // bitstream_restriction_flag
  bw_u(&b, 1, 1);   // motion_vectors_over_pic_boundaries_flag
  bw_ue(&b, 0);     // max_bytes_per_pic_denom
  bw_ue(&b, 0);     // max_bits_per_mb_denom
  bw_ue(&b, 16);    // log2_max_mv_length_horizontal
  bw_ue(&b, 16);    // log2_max_mv_length_vertical
  bw_ue(&b, 0);     // max_num_reorder_frames
  bw_ue(&b, 1);     // max_dec_frame_buffering
  bw_rbsp_trailing(&b);
  return nal_pack(0x67, &b, out, cap);
}

static uint32_t build_pps(uint8_t *out, size_t cap) {
  BitW b = {.bitpos = 0};
  bw_ue(&b, 0);     // pic_parameter_set_id
  bw_ue(&b, 0);     // seq_parameter_set_id
  bw_u(&b, 1, 1);   // entropy_coding_mode_flag = CABAC
  bw_u(&b, 0, 1);   // bottom_field_pic_order_in_frame_present_flag
  bw_ue(&b, 0);     // num_slice_groups_minus1
  bw_ue(&b, 0);     // num_ref_idx_l0_default_active_minus1
  bw_ue(&b, 0);     // num_ref_idx_l1_default_active_minus1
  bw_u(&b, 0, 1);   // weighted_pred_flag
  bw_u(&b, 0, 2);   // weighted_bipred_idc
  bw_se(&b, 0);     // pic_init_qp_minus26
  bw_se(&b, 0);     // pic_init_qs_minus26
  bw_se(&b, 0);     // chroma_qp_index_offset
  bw_u(&b, 1, 1);   // deblocking_filter_control_present_flag
  bw_u(&b, 0, 1);   // constrained_intra_pred_flag
  bw_u(&b, 0, 1);   // redundant_pic_cnt_present_flag
  bw_u(&b, 1, 1);   // transform_8x8_mode_flag
  bw_u(&b, 0, 1);   // pic_scaling_matrix_present_flag
  bw_se(&b, 0);     // second_chroma_qp_index_offset
  bw_rbsp_trailing(&b);
  return nal_pack(0x68, &b, out, cap);
}

static uint32_t build_slice_hdr(int is_idr, uint8_t *out, size_t cap) {
  BitW b = {.bitpos = 0};
  bw_ue(&b, 0);     // first_mb_in_slice
  bw_ue(&b, is_idr ? 7 : 5); // slice_type: I_all=7, P_all=5
  bw_ue(&b, 0);     // pic_parameter_set_id
  bw_u(&b, frame_num & 0xff, 8);
  if (is_idr) {
    bw_ue(&b, idr_pic_id);
    bw_u(&b, 0, 1); // no_output_of_prior_pics_flag
    bw_u(&b, 0, 1); // long_term_reference_flag
  } else {
    bw_u(&b, 0, 1); // num_ref_idx_active_override_flag
    bw_u(&b, 0, 1); // ref_pic_list_modification_flag_l0
    bw_u(&b, 0, 1); // adaptive_ref_pic_marking_mode_flag
    bw_ue(&b, 0);   // cabac_init_idc
  }
  bw_se(&b, QP - 26); // slice_qp_delta
  bw_ue(&b, 0);     // disable_deblocking_filter_idc
  bw_se(&b, 0);     // slice_alpha_c0_offset_div2
  bw_se(&b, 0);     // slice_beta_offset_div2
  // No rbsp_trailing_bits for slice header
  return nal_pack(is_idr ? 0x65 : 0x41, &b, out, cap);
}

static void create_packed(VAEncPackedHeaderType type, const uint8_t *data, uint32_t bit_len,
                          VABufferID *bufs, int *nbufs) {
  VAEncPackedHeaderParameterBuffer ph = {
    .type = type,
    .bit_length = bit_len,
    .has_emulation_bytes = 1,
  };
  VABufferID ids[2];
  VACK(vaCreateBuffer(dpy, enc_ctx, VAEncPackedHeaderParameterBufferType, sizeof ph, 1, &ph, &ids[0]));
  VACK(vaCreateBuffer(dpy, enc_ctx, VAEncPackedHeaderDataBufferType, (bit_len + 7) / 8, 1, (void *)data, &ids[1]));
  bufs[(*nbufs)++] = ids[0];
  bufs[(*nbufs)++] = ids[1];
}

// ---- VAAPI setup ----
static void init_va(void) {
  drm_fd = open(NODE, O_RDWR | O_CLOEXEC);
  if (drm_fd < 0) die("open %s: %s", NODE, strerror(errno));
  dpy = vaGetDisplayDRM(drm_fd);
  if (!dpy) die("vaGetDisplayDRM failed");
  vaSetInfoCallback(dpy, NULL, NULL);
  int maj, min;
  VACK(vaInitialize(dpy, &maj, &min));

  // VPP setup
  VACK(vaCreateConfig(dpy, VAProfileNone, VAEntrypointVideoProc, NULL, 0, &vpp_cfg));
  VACK(vaCreateContext(dpy, vpp_cfg, W, H, VA_PROGRESSIVE, NULL, 0, &vpp_ctx));

  // Encoder entrypoint: prefer EncSliceLP, fallback to EncSlice
  int n_ep = vaMaxNumEntrypoints(dpy);
  VAEntrypoint *eps = calloc((size_t)n_ep, sizeof *eps);
  if (!eps) die("oom");
  VACK(vaQueryConfigEntrypoints(dpy, VAProfileH264High, eps, &n_ep));
  VAEntrypoint ep = VAEntrypointEncSlice;
  for (int i = 0; i < n_ep; i++) {
    if (eps[i] == VAEntrypointEncSliceLP) { ep = VAEntrypointEncSliceLP; break; }
  }
  free(eps);

  VAConfigAttrib qa[5] = {
    {.type = VAConfigAttribRTFormat},
    {.type = VAConfigAttribRateControl},
    {.type = VAConfigAttribEncPackedHeaders},
    {.type = VAConfigAttribEncMaxRefFrames},
    {.type = VAConfigAttribMaxPictureWidth},
  };
  VACK(vaGetConfigAttributes(dpy, VAProfileH264High, ep, qa, 5));
  VAConfigAttrib qh = {.type = VAConfigAttribMaxPictureHeight};
  VACK(vaGetConfigAttributes(dpy, VAProfileH264High, ep, &qh, 1));

  if (!(qa[0].value & VA_RT_FORMAT_YUV420)) die("encoder does not support YUV420");
  if (!(qa[1].value & VA_RC_CQP)) die("encoder does not support CQP");
  if (qa[3].value != VA_ATTRIB_NOT_SUPPORTED && (qa[3].value & 0xffff) < 1)
    die("encoder does not support L0 reference frames");
  if (qa[4].value != VA_ATTRIB_NOT_SUPPORTED && (uint32_t)W > qa[4].value)
    die("width %d exceeds MaxPictureWidth %u", W, qa[4].value);
  if (qh.value != VA_ATTRIB_NOT_SUPPORTED && (uint32_t)H > qh.value)
    die("height %d exceeds MaxPictureHeight %u", H, qh.value);

  uint32_t want_packed = VA_ENC_PACKED_HEADER_SEQUENCE | VA_ENC_PACKED_HEADER_PICTURE | VA_ENC_PACKED_HEADER_SLICE;
  packed_supported = (qa[2].value == VA_ATTRIB_NOT_SUPPORTED) ? 0 : (qa[2].value & want_packed);

  VAConfigAttrib ca[3] = {
    {.type = VAConfigAttribRTFormat, .value = VA_RT_FORMAT_YUV420},
    {.type = VAConfigAttribRateControl, .value = VA_RC_CQP},
    {.type = VAConfigAttribEncPackedHeaders, .value = packed_supported},
  };
  int n_ca = (qa[2].value != VA_ATTRIB_NOT_SUPPORTED) ? 3 : 2;
  VACK(vaCreateConfig(dpy, VAProfileH264High, ep, ca, n_ca, &enc_cfg));

  WA = (W + 15) & ~15;
  HA = (H + 15) & ~15;
  level_idc = pick_level(WA, HA, FPS);

  VASurfaceAttrib sa = {
    .type = VASurfaceAttribPixelFormat,
    .flags = VA_SURFACE_ATTRIB_SETTABLE,
    .value = {.type = VAGenericValueTypeInteger, .value = {.i = VA_FOURCC_NV12}},
  };
  VACK(vaCreateSurfaces(dpy, VA_RT_FORMAT_YUV420, (unsigned)WA, (unsigned)HA, in_surf, IN_SURFS, &sa, 1));
  VACK(vaCreateSurfaces(dpy, VA_RT_FORMAT_YUV420, (unsigned)WA, (unsigned)HA, rec_surf, REC_SURFS, &sa, 1));
  VACK(vaCreateContext(dpy, enc_cfg, WA, HA, VA_PROGRESSIVE, rec_surf, REC_SURFS, &enc_ctx));

  coded_buf_size = (uint32_t)(WA * HA * 3 / 2 + 65536);
  for (int i = 0; i < DEPTH; i++) {
    VACK(vaCreateBuffer(dpy, enc_ctx, VAEncCodedBufferType, coded_buf_size, 1, NULL, &coded_buf[i]));
  }
}

static void collect_frame(uint32_t idx) {
  int slot = (int)(idx % DEPTH);
  VACK(vaSyncSurface(dpy, slot_surf[slot]));
  VACodedBufferSegment *seg = NULL;
  VACK(vaMapBuffer(dpy, coded_buf[slot], (void **)&seg));
  uint32_t total = 0;
  for (VACodedBufferSegment *s = seg; s; s = s->next) {
    if (s->status & (VA_CODED_BUF_STATUS_SLICE_OVERFLOW_MASK | VA_CODED_BUF_STATUS_BAD_BITSTREAM)) die("encoder error, status 0x%x", s->status);
    if (s->bit_offset != 0) die("coded buffer bit_offset %u", s->bit_offset);
    if (s->size > coded_buf_size - total) die("coded buffer overflow");
    total += s->size;
    if (s->size > 0) sink_write(s->buf, s->size);
  }
  VACK(vaUnmapBuffer(dpy, coded_buf[slot]));
  if (total == 0) die("encoder returned an empty frame");
  npk++;
}

static void encode_frame(VASurfaceID src_surf, uint32_t idx) {
  int gop = FPS * 2;
  int is_idr = (idx == 0) || (gop > 0 && (idx % (uint32_t)gop) == 0);
  if (is_idr) {
    frame_num = 0;
    frames_since_idr = 0;
  }

  int rec_cur = (int)(idx % REC_SURFS);
  int rec_ref = (int)((idx + REC_SURFS - 1) % REC_SURFS);
  int slot = (int)(idx % DEPTH);
  slot_surf[slot] = src_surf;

  VABufferID bufs[10];
  int nbufs = 0;
  VACK(vaBeginPicture(dpy, enc_ctx, src_surf));

  if (is_idr) {
    VAEncSequenceParameterBufferH264 seq = {0};
    seq.seq_parameter_set_id = 0;
    seq.level_idc = level_idc;
    seq.intra_period = (uint32_t)gop;
    seq.intra_idr_period = (uint32_t)gop;
    seq.ip_period = 1;
    seq.max_num_ref_frames = 1;
    seq.picture_width_in_mbs = (uint16_t)(WA / 16);
    seq.picture_height_in_mbs = (uint16_t)(HA / 16);
    seq.seq_fields.bits.chroma_format_idc = 1;
    seq.seq_fields.bits.frame_mbs_only_flag = 1;
    seq.seq_fields.bits.direct_8x8_inference_flag = 1;
    seq.seq_fields.bits.log2_max_frame_num_minus4 = 4;
    seq.seq_fields.bits.pic_order_cnt_type = 2;
    seq.frame_cropping_flag = (WA != W || HA != H) ? 1 : 0;
    seq.frame_crop_right_offset = (uint32_t)((WA - W) / 2);
    seq.frame_crop_bottom_offset = (uint32_t)((HA - H) / 2);
    seq.vui_parameters_present_flag = 1;
    seq.vui_fields.bits.aspect_ratio_info_present_flag = 1;
    seq.aspect_ratio_idc = 1;
    seq.vui_fields.bits.timing_info_present_flag = 1;
    seq.num_units_in_tick = 1;
    seq.time_scale = (uint32_t)(2 * FPS);
    seq.vui_fields.bits.fixed_frame_rate_flag = 1;
    seq.vui_fields.bits.bitstream_restriction_flag = 1;
    seq.vui_fields.bits.motion_vectors_over_pic_boundaries_flag = 1;
    seq.vui_fields.bits.log2_max_mv_length_horizontal = 16;
    seq.vui_fields.bits.log2_max_mv_length_vertical = 16;
    VABufferID sb;
    VACK(vaCreateBuffer(dpy, enc_ctx, VAEncSequenceParameterBufferType, sizeof seq, 1, &seq, &sb));
    bufs[nbufs++] = sb;
    if (packed_supported & VA_ENC_PACKED_HEADER_SEQUENCE) {
      uint8_t buf[512];
      uint32_t bits = build_sps(buf, sizeof buf);
      create_packed(VAEncPackedHeaderSequence, buf, bits, bufs, &nbufs);
    }
  }

  VAEncPictureParameterBufferH264 pic = {0};
  pic.CurrPic.picture_id = rec_surf[rec_cur];
  pic.CurrPic.TopFieldOrderCnt = (int32_t)(2 * frames_since_idr);
  pic.CurrPic.BottomFieldOrderCnt = pic.CurrPic.TopFieldOrderCnt;
  pic.CurrPic.frame_idx = frame_num & 0xff;
  pic.CurrPic.flags = VA_PICTURE_H264_SHORT_TERM_REFERENCE;
  for (int i = 0; i < 16; i++) {
    pic.ReferenceFrames[i].picture_id = VA_INVALID_ID;
    pic.ReferenceFrames[i].flags = VA_PICTURE_H264_INVALID;
  }
  if (!is_idr) {
    pic.ReferenceFrames[0].picture_id = rec_surf[rec_ref];
    pic.ReferenceFrames[0].TopFieldOrderCnt = (int32_t)(2 * (frames_since_idr - 1));
    pic.ReferenceFrames[0].BottomFieldOrderCnt = pic.ReferenceFrames[0].TopFieldOrderCnt;
    pic.ReferenceFrames[0].frame_idx = (frame_num - 1) & 0xff;
    pic.ReferenceFrames[0].flags = VA_PICTURE_H264_SHORT_TERM_REFERENCE;
  }
  pic.coded_buf = coded_buf[slot];
  pic.pic_parameter_set_id = 0;
  pic.seq_parameter_set_id = 0;
  pic.frame_num = (uint16_t)(frame_num & 0xff);
  pic.pic_init_qp = 26;
  pic.num_ref_idx_l0_active_minus1 = 0;
  pic.num_ref_idx_l1_active_minus1 = 0;
  pic.pic_fields.bits.idr_pic_flag = (uint32_t)is_idr;
  pic.pic_fields.bits.reference_pic_flag = 1;
  pic.pic_fields.bits.entropy_coding_mode_flag = 1;
  pic.pic_fields.bits.transform_8x8_mode_flag = 1;
  pic.pic_fields.bits.deblocking_filter_control_present_flag = 1;
  VABufferID pb;
  VACK(vaCreateBuffer(dpy, enc_ctx, VAEncPictureParameterBufferType, sizeof pic, 1, &pic, &pb));
  bufs[nbufs++] = pb;

  if (is_idr && (packed_supported & VA_ENC_PACKED_HEADER_PICTURE)) {
    uint8_t buf[512];
    uint32_t bits = build_pps(buf, sizeof buf);
    create_packed(VAEncPackedHeaderPicture, buf, bits, bufs, &nbufs);
  }
  if (packed_supported & VA_ENC_PACKED_HEADER_SLICE) {
    uint8_t buf[512];
    uint32_t bits = build_slice_hdr(is_idr, buf, sizeof buf);
    create_packed(VAEncPackedHeaderSlice, buf, bits, bufs, &nbufs);
  }

  VAEncSliceParameterBufferH264 sl = {0};
  sl.macroblock_address = 0;
  sl.num_macroblocks = (uint32_t)((WA / 16) * (HA / 16));
  sl.macroblock_info = VA_INVALID_ID;
  sl.slice_type = is_idr ? 2 : 0; // 2=I, 0=P
  sl.pic_parameter_set_id = 0;
  sl.idr_pic_id = (uint16_t)idr_pic_id;
  sl.pic_order_cnt_lsb = 0;
  sl.num_ref_idx_active_override_flag = 0;
  for (int i = 0; i < 32; i++) {
    sl.RefPicList0[i].picture_id = VA_INVALID_ID;
    sl.RefPicList0[i].flags = VA_PICTURE_H264_INVALID;
    sl.RefPicList1[i].picture_id = VA_INVALID_ID;
    sl.RefPicList1[i].flags = VA_PICTURE_H264_INVALID;
  }
  if (!is_idr) sl.RefPicList0[0] = pic.ReferenceFrames[0];
  sl.slice_qp_delta = (int8_t)(QP - 26);
  sl.disable_deblocking_filter_idc = 0;
  VABufferID slb;
  VACK(vaCreateBuffer(dpy, enc_ctx, VAEncSliceParameterBufferType, sizeof sl, 1, &sl, &slb));
  bufs[nbufs++] = slb;
  VACK(vaRenderPicture(dpy, enc_ctx, bufs, nbufs));

  VACK(vaEndPicture(dpy, enc_ctx));
  for (int i = 0; i < nbufs; i++) vaDestroyBuffer(dpy, bufs[i]);

  if (is_idr) idr_pic_id ^= 1;
  frame_num = (frame_num + 1) & 0xff;
  frames_since_idr++;

  if (nin - npk >= DEPTH) collect_frame(npk);
}

static void handle_frame(const struct msg *m, int fd) {
  double t0 = now_ms();
  struct pollfd pf = {fd, POLLIN, 0};
  int pr = 0;
  for (;;) {
    int rem = 2000 - (int)(now_ms() - t0);
    if (rem <= 0) { pr = 0; break; }
    pr = poll(&pf, 1, rem);
    if (pr >= 0 || errno != EINTR) break;
  }
  if (pr <= 0 || !(pf.revents & POLLIN)) die("dma-buf fence timeout");
  double t = now_ms();
  t_fence += t - t0;
  t0 = t;

  off_t real = lseek(fd, 0, SEEK_END);
  uint64_t obj_size = (real > 0) ? (uint64_t)real : m->size;
  if ((uint64_t)m->offset + (uint64_t)m->stride * (uint64_t)H > obj_size) die("dma-buf frame out of bounds");

  VADRMPRIMESurfaceDescriptor desc = {
    .fourcc = VA_FOURCC_BGRX,
    .width = (uint32_t)W,
    .height = (uint32_t)H,
    .num_objects = 1,
    .objects = {{.fd = fd, .size = (uint32_t)obj_size, .drm_format_modifier = m->modifier}},
    .num_layers = 1,
    .layers = {{
      .drm_format = DRM_FORMAT_XRGB8888,
      .num_planes = 1,
      .object_index = {0},
      .offset = {m->offset},
      .pitch = {m->stride},
    }},
  };
  VASurfaceAttrib sa[2] = {
    {.type = VASurfaceAttribMemoryType, .flags = VA_SURFACE_ATTRIB_SETTABLE,
     .value = {.type = VAGenericValueTypeInteger, .value = {.i = VA_SURFACE_ATTRIB_MEM_TYPE_DRM_PRIME_2}}},
    {.type = VASurfaceAttribExternalBufferDescriptor, .flags = VA_SURFACE_ATTRIB_SETTABLE,
     .value = {.type = VAGenericValueTypePointer, .value = {.p = &desc}}},
  };
  VASurfaceID rgb_surf = VA_INVALID_ID;
  VACK(vaCreateSurfaces(dpy, VA_RT_FORMAT_RGB32, (unsigned)W, (unsigned)H, &rgb_surf, 1, sa, 2));

  uint32_t idx = nin++;
  VASurfaceID yuv_surf = in_surf[idx % IN_SURFS];
  VARectangle rect = {0, 0, (uint16_t)W, (uint16_t)H};
  VAProcPipelineParameterBuffer pp = {0};
  pp.surface = rgb_surf;
  pp.surface_region = &rect;
  pp.output_region = &rect;
  pp.surface_color_standard = VAProcColorStandardBT709;
  pp.input_color_properties.color_range = VA_SOURCE_RANGE_FULL;
  pp.output_color_standard = VAProcColorStandardBT709;
  pp.output_color_properties.color_range = VA_SOURCE_RANGE_REDUCED;
  pp.output_background_color = 0xff000000u;

  VABufferID ppb;
  VACK(vaCreateBuffer(dpy, vpp_ctx, VAProcPipelineParameterBufferType, sizeof pp, 1, &pp, &ppb));
  VACK(vaBeginPicture(dpy, vpp_ctx, yuv_surf));
  VACK(vaRenderPicture(dpy, vpp_ctx, &ppb, 1));
  VACK(vaEndPicture(dpy, vpp_ctx));
  vaDestroyBuffer(dpy, ppb);
  VACK(vaSyncSurface(dpy, yuv_surf));
  vaDestroySurfaces(dpy, &rgb_surf, 1);
  close(fd);

  double t1 = now_ms();
  t_vpp += t1 - t0;
  // The first release also says that this driver encodes: until then the parent can switch to the CPU backend.
  static int proven;
  if (proven) reply(R_RELEASED, 1, 0, NULL);
  encode_frame(yuv_surf, idx);
  if (!proven) {
    collect_frame(npk);
    proven = 1;
    reply(R_RELEASED, 1, 0, NULL);
  }
  t_enc += now_ms() - t1;
}

int main(int c, char **v) {
  if (c < 7) return 2;
  W = atoi(v[1]); H = atoi(v[2]); FPS = atoi(v[3]); QP = atoi(v[4]);
  if (strcmp(v[5], "h264_vaapi") != 0) die("unknown encoder %s", v[5]);
  if (W < 16 || H < 16 || (W | H) & 1 || FPS < 1 || QP < 0 || QP > 51) die("bad size, fps or qp");
  NODE = v[6];

  arc_log = getenv("SEEK2MP4_ARC_HELPER_LOG");
  struct timeval tv = {10, 0};
  setsockopt(3, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
  signal(SIGPIPE, SIG_IGN);
  signal(SIGSEGV, onsig);
  signal(SIGABRT, onsig);
  signal(SIGBUS, onsig);
  init_va();
  reply(R_READY, 0, 0, NULL);

  for (;;) {
    struct msg m;
    char cb[CMSG_SPACE(sizeof(int))];
    struct iovec io = {&m, sizeof m};
    struct msghdr h = {.msg_iov = &io, .msg_iovlen = 1, .msg_control = cb, .msg_controllen = sizeof cb};
    ssize_t n = recvmsg(3, &h, MSG_CMSG_CLOEXEC);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    int fd = -1;
    for (struct cmsghdr *q = CMSG_FIRSTHDR(&h); q; q = CMSG_NXTHDR(&h, q)) {
      if (q->cmsg_type == SCM_RIGHTS) memcpy(&fd, CMSG_DATA(q), sizeof fd);
    }
    if (m.type == M_BEGIN) {
      for (uint32_t i = npk; i < nin; i++) vaSyncSurface(dpy, slot_surf[i % DEPTH]);
      sink_close();
      sink_open(m.path);
      nin = npk = 0;
      t_vpp = t_enc = t_fence = 0;
      frame_num = frames_since_idr = 0;
      idr_pic_id = (m.stride & 1) << 1;
    } else if (m.type == M_FRAME) {
      handle_frame(&m, fd);
    } else if (m.type == M_FINISH) {
      double t = now_ms();
      while (npk < nin) collect_frame(npk);
      sink_close();
      t_enc += now_ms() - t;
      const char *l = getenv("SEEK2MP4_ARC_HELPER_LOG");
      if (l) {
        FILE *x = fopen(l, "a");
        if (x) {
          double d = nin ? (double)nin : 1.0;
          fprintf(x, "pid %d frames %u fence %.1f vpp %.1f enc %.1f ms/frame sigbus-retries %u\n",
                  getpid(), nin, t_fence / d, t_vpp / d, t_enc / d, nbus);
          fclose(x);
        }
      }
      reply(R_FINISHED, nin, npk, NULL);
    }
  }
  return 0;
}
