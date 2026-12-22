// LD_PRELOAD shim for Electron on Linux + Intel Arc without Resizable BAR.
// Chromium's capture buffers come from gbm_bo_create(LINEAR, shared); Mesa lets i915 place such buffers in system
// memory, and then the video engine pulls 33 MB per 4K frame over PCIe. Allocate them in VRAM only (one placement,
// so the kernel cannot move them out) and hand them to Mesa with gbm_bo_import.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/ioctl.h>
#include <drm.h>
#include <i915_drm.h>
struct gbm_device;
struct gbm_bo;
struct fdmod { uint32_t width, height, format, num_fds; int fds[4]; int strides[4]; int offsets[4]; uint64_t modifier; };
#define LINEAR 16u
#define IMPORT_FD_MODIFIER 0x5504
static const uint64_t TILE4 = (1ull << 56) | 9;

static struct gbm_bo *vram_bo(struct gbm_device *g, uint32_t w, uint32_t h, uint32_t f) {
  static int (*getfd)(struct gbm_device *);
  static struct gbm_bo *(*imp)(struct gbm_device *, uint32_t, void *, uint32_t);
  if (!getfd) { getfd = dlsym(RTLD_NEXT, "gbm_device_get_fd"); imp = dlsym(RTLD_NEXT, "gbm_bo_import"); }
  int fd = getfd(g);
  const char *e = getenv("GBMTILE_MODE");
  int tile = e && !strcmp(e, "tile4");
  uint32_t stride = (w * 4 + 255) & ~255u;
  uint64_t size = (uint64_t)stride * (tile ? ((h + 31) & ~31u) : h);
  size = (size + 65535) & ~65535ull;
  struct drm_i915_gem_memory_class_instance r = { I915_MEMORY_CLASS_DEVICE, 0 };
  struct drm_i915_gem_create_ext_memory_regions m = { .base = { .name = I915_GEM_CREATE_EXT_MEMORY_REGIONS }, .num_regions = 1, .regions = (uintptr_t)&r };
  struct drm_i915_gem_create_ext c = { .size = size, .extensions = (uintptr_t)&m };
  if (ioctl(fd, DRM_IOCTL_I915_GEM_CREATE_EXT, &c)) return NULL;
  struct drm_prime_handle p = { .handle = c.handle, .flags = DRM_CLOEXEC | DRM_RDWR };
  struct gbm_bo *b = NULL;
  if (!ioctl(fd, DRM_IOCTL_PRIME_HANDLE_TO_FD, &p)) {
    struct fdmod d = { w, h, f, 1, { p.fd, -1, -1, -1 }, { (int)stride }, { 0 }, tile ? TILE4 : 0 };
    b = imp(g, IMPORT_FD_MODIFIER, &d, 4 /* RENDERING */);
    close(p.fd);
  }
  // On success Mesa's buffer manager owns the handle (same drm file) and closes it with the bo.
  if (!b) { struct drm_gem_close q = { .handle = c.handle }; ioctl(fd, DRM_IOCTL_GEM_CLOSE, &q); }
  return b;
}

struct gbm_bo *gbm_bo_create(struct gbm_device *g, uint32_t w, uint32_t h, uint32_t f, uint32_t fl) {
  static struct gbm_bo *(*real)(struct gbm_device *, uint32_t, uint32_t, uint32_t, uint32_t);
  if (!real) real = dlsym(RTLD_NEXT, "gbm_bo_create");
  struct gbm_bo *b = NULL;
  int rgb = f == 0x34325241 || f == 0x34325258 || f == 0x34324241 || f == 0x34324258;
  if (rgb && w >= 256 && h >= 256 && (fl & LINEAR)) b = vram_bo(g, w, h, f);
  int vram = b != NULL;
  if (!b) b = real(g, w, h, f, fl);
  const char *log = getenv("GBMTILE_LOG");
  if (log && w >= 256) {
    FILE *o = fopen(log, "a");
    if (o) { fprintf(o, "%ux%u fmt %.4s flags %x vram-only %d ok %d\n", w, h, (char *)&f, fl, vram, b != NULL); fclose(o); }
  }
  return b;
}
