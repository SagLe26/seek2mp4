// arcenc: receives Chromium dma-buf frames over a unix SEQPACKET socket (fd 3) and encodes them on the
// GPU: dma-buf -> VAAPI surface (import, no copy) -> VPP RGB->NV12 BT.709 tv -> H.264/HEVC (VAAPI or QSV).
// usage: arcenc W H fps qp encoder render_node
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <unistd.h>
#include <errno.h>
#include <time.h>
#include <poll.h>
#include <sys/socket.h>
#include <libavcodec/avcodec.h>
#include <libavfilter/avfilter.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_drm.h>
#include <libavutil/hwcontext_vaapi.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>
#include <va/va.h>
#include "proto.h"

static int W, H, FPS, QP; static const char *ENC, *NODE; static int is_qsv;
static AVBufferRef *drm_dev, *drm_frames; static AVFilterGraph *graph; static AVFilterContext *src, *sink;
static AVCodecContext *enc; static FILE *out; static AVPacket *pkt; static uint32_t nin, npk;
static double t_vpp, t_enc, t_fence;
static double now(void){struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);return t.tv_sec*1e3+t.tv_nsec/1e6;}
static void reply(uint32_t type,uint32_t a,uint32_t b,const char*msg){struct rep r={0};r.type=type;r.a=a;r.b=b;r.t_vpp=t_vpp;r.t_enc=t_enc;if(msg)snprintf(r.msg,sizeof r.msg,"%s",msg);while(send(3,&r,sizeof r,MSG_NOSIGNAL)<0&&errno==EINTR);}
static void die(const char*what,int e){char b[200],m[256];av_strerror(e,b,sizeof b);snprintf(m,sizeof m,"%s: %s",what,b);fprintf(stderr,"arcenc: %s\n",m);{const char*l=getenv("ARC_LOG");if(l){FILE*x=fopen(l,"a");if(x){fprintf(x,"pid %d ERROR %s\n",getpid(),m);fclose(x);}}}reply(R_ERROR,0,0,m);exit(1);}
#define CK(x) do{int e_=(x);if(e_<0)die(#x,e_);}while(0)

static void init_graph(void){
  CK(av_hwdevice_ctx_create(&drm_dev,AV_HWDEVICE_TYPE_DRM,NODE,NULL,0));
  drm_frames=av_hwframe_ctx_alloc(drm_dev); AVHWFramesContext*f=(void*)drm_frames->data;
  f->format=AV_PIX_FMT_DRM_PRIME;f->sw_format=AV_PIX_FMT_BGR0;f->width=W;f->height=H; CK(av_hwframe_ctx_init(drm_frames));
  graph=avfilter_graph_alloc();
  src=avfilter_graph_alloc_filter(graph,avfilter_get_by_name("buffer"),"in");
  AVBufferSrcParameters*p=av_buffersrc_parameters_alloc();
  p->format=AV_PIX_FMT_DRM_PRIME;p->width=W;p->height=H;p->time_base=(AVRational){1,FPS};p->frame_rate=(AVRational){FPS,1};p->hw_frames_ctx=drm_frames;
  p->color_space=AVCOL_SPC_RGB;p->color_range=AVCOL_RANGE_JPEG;
  CK(av_buffersrc_parameters_set(src,p));av_free(p);CK(avfilter_init_str(src,NULL));
  CK(avfilter_graph_create_filter(&sink,avfilter_get_by_name("buffersink"),"out",NULL,NULL,graph));
  AVFilterInOut*o=avfilter_inout_alloc(),*i=avfilter_inout_alloc();
  o->name=av_strdup("in");o->filter_ctx=src;o->pad_idx=0;o->next=NULL;i->name=av_strdup("out");i->filter_ctx=sink;i->pad_idx=0;i->next=NULL;
  char d[400];snprintf(d,sizeof d,"hwmap=derive_device=vaapi,scale_vaapi=format=%s:out_color_matrix=bt709:out_range=tv:out_color_primaries=bt709:out_color_transfer=bt709:extra_hw_frames=%d%s",strstr(ENC,"main10")?"p010":"nv12",getenv("ARC_XF")?atoi(getenv("ARC_XF")):6,getenv("ARC_VPP")?getenv("ARC_VPP"):"");
  CK(avfilter_graph_parse_ptr(graph,d,&i,&o,NULL));CK(avfilter_graph_config(graph,NULL));
}
static AVBufferRef*qsv_dev,*qsv_frames;
static void open_enc(void){
  const AVCodec*c=avcodec_find_encoder_by_name(ENC);if(!c)die("encoder",AVERROR_ENCODER_NOT_FOUND);
  enc=avcodec_alloc_context3(c);AVBufferRef*va=av_buffersink_get_hw_frames_ctx(sink);
  enc->width=W;enc->height=H;enc->time_base=(AVRational){1,FPS};enc->framerate=(AVRational){FPS,1};
  enc->color_range=AVCOL_RANGE_MPEG;enc->colorspace=AVCOL_SPC_BT709;enc->color_primaries=AVCOL_PRI_BT709;enc->color_trc=AVCOL_TRC_BT709;
  enc->gop_size=FPS*2;enc->global_quality=QP;
  if(is_qsv){
    if(!qsv_dev){CK(av_hwdevice_ctx_create_derived(&qsv_dev,AV_HWDEVICE_TYPE_QSV,((AVHWFramesContext*)va->data)->device_ref,0));
      CK(av_hwframe_ctx_create_derived(&qsv_frames,AV_PIX_FMT_QSV,qsv_dev,va,AV_HWFRAME_MAP_READ));}
    enc->pix_fmt=AV_PIX_FMT_QSV;enc->hw_frames_ctx=av_buffer_ref(qsv_frames);av_opt_set(enc->priv_data,"preset","medium",0);
  }else{
    enc->pix_fmt=AV_PIX_FMT_VAAPI;enc->hw_frames_ctx=av_buffer_ref(va);
    enc->max_b_frames=getenv("ARC_BF")?atoi(getenv("ARC_BF")):0;
    av_opt_set(enc->priv_data,"rc_mode",getenv("ARC_RC")?getenv("ARC_RC"):"CQP",0);av_opt_set_int(enc->priv_data,"async_depth",getenv("ARC_ASYNC")?atoi(getenv("ARC_ASYNC")):2,0);
    if(strstr(ENC,"h264"))enc->profile=AV_PROFILE_H264_HIGH;
  }
  CK(avcodec_open2(enc,c,NULL));
}
static void drain(void){for(;;){int e=avcodec_receive_packet(enc,pkt);if(e==AVERROR(EAGAIN)||e==AVERROR_EOF)return;if(e<0)die("receive_packet",e);npk++;fwrite(pkt->data,1,pkt->size,out);av_packet_unref(pkt);}}
static void free_desc(void*o,uint8_t*d){AVDRMFrameDescriptor*x=(void*)d;close(x->objects[0].fd);av_free(x);}

#include <dirent.h>
#include <signal.h>
#include <execinfo.h>
// Without Resizable BAR only 256 MB of VRAM is CPU-visible. When every page of that window is busy for a moment the
// driver's write faults with SIGBUS; returning from the handler retries the same instruction. Give up after 5 s in a row.
static volatile unsigned nbus;static volatile double bus_first,bus_last;
static void onsig(int g){
  if(g==SIGBUS){double t=now();if(t-bus_last>200)bus_first=t;bus_last=t;nbus++;if(t-bus_first<5000){struct timespec d={0,1000000};nanosleep(&d,NULL);return;}}
  char m[128];snprintf(m,sizeof m,"signal %d",g);const char*l=getenv("ARC_LOG");if(l){FILE*x=fopen(l,"a");if(x){fprintf(x,"pid %d CRASH signal %d\n",getpid(),g);void*b[40];int n=backtrace(b,40);fflush(x);backtrace_symbols_fd(b,n,fileno(x));fclose(x);}}reply(R_ERROR,0,0,m);_exit(1);}
static void memlog(const char*w){if(!getenv("ARC_MEM"))return;DIR*d=opendir("/proc/self/fdinfo");struct dirent*e;while((e=readdir(d))){char p[300],l[200];snprintf(p,sizeof p,"/proc/self/fdinfo/%s",e->d_name);FILE*f=fopen(p,"r");if(!f)continue;while(fgets(l,sizeof l,f))if(strstr(l,"drm-total")||strstr(l,"drm-resident")||strstr(l,"drm-shared"))if(!strstr(l,"stolen"))fprintf(stderr,"MEM %s fd%s %s",w,e->d_name,l);fclose(f);}closedir(d);}
static void frame(struct msg*m,int fd){
  double t0=now();struct pollfd pf={fd,POLLIN,0};poll(&pf,1,2000);{double t=now();t_fence+=t-t0;t0=t;}
  AVDRMFrameDescriptor*d=av_mallocz(sizeof *d);
  d->nb_objects=1;d->objects[0].fd=fd;d->objects[0].size=m->size;d->objects[0].format_modifier=m->modifier;
  d->nb_layers=1;d->layers[0].format=0x34325258/*XR24*/;d->layers[0].nb_planes=1;d->layers[0].planes[0].offset=m->offset;d->layers[0].planes[0].pitch=m->stride;
  AVFrame*f=av_frame_alloc();f->format=AV_PIX_FMT_DRM_PRIME;f->width=W;f->height=H;f->data[0]=(void*)d;f->buf[0]=av_buffer_create((void*)d,sizeof *d,free_desc,NULL,0);
  f->hw_frames_ctx=av_buffer_ref(drm_frames);f->pts=nin++;
  f->colorspace=AVCOL_SPC_RGB;f->color_range=AVCOL_RANGE_JPEG;f->color_primaries=AVCOL_PRI_BT709;f->color_trc=AVCOL_TRC_BT709;
  CK(av_buffersrc_add_frame(src,f));av_frame_free(&f);
  AVFrame*g=av_frame_alloc();CK(av_buffersink_get_frame(sink,g));
  AVHWFramesContext*fc=(void*)g->hw_frames_ctx->data;VADisplay dpy=((AVVAAPIDeviceContext*)fc->device_ctx->hwctx)->display;
  VAStatus s=vaSyncSurface(dpy,(VASurfaceID)(uintptr_t)g->data[3]);if(s)die(vaErrorStr(s),AVERROR_EXTERNAL);
  double t1=now();t_vpp+=t1-t0;if(nin==1||nin==40)memlog(nin==1?"n1":"n40");
  reply(R_RELEASED,1,0,NULL);           // the input texture can go back to Chromium
  g->pict_type=AV_PICTURE_TYPE_NONE;
  if(is_qsv){AVFrame*q=av_frame_alloc();q->format=AV_PIX_FMT_QSV;q->hw_frames_ctx=av_buffer_ref(qsv_frames);CK(av_hwframe_map(q,g,AV_HWFRAME_MAP_READ));q->pts=g->pts;CK(avcodec_send_frame(enc,q));av_frame_free(&q);}
  else CK(avcodec_send_frame(enc,g));
  av_frame_free(&g);drain();t_enc+=now()-t1;
}
int main(int c,char**v){
  if(c<7)return 2;W=atoi(v[1]);H=atoi(v[2]);FPS=atoi(v[3]);QP=atoi(v[4]);ENC=v[5];NODE=v[6];is_qsv=!!strstr(ENC,"qsv");
  signal(SIGSEGV,onsig);signal(SIGABRT,onsig);signal(SIGBUS,onsig);av_log_set_level(getenv("ARC_DEBUG")?AV_LOG_VERBOSE:AV_LOG_ERROR);pkt=av_packet_alloc();init_graph();memlog("start");reply(R_READY,0,0,NULL);
  for(;;){
    struct msg m;char cb[CMSG_SPACE(sizeof(int))];struct iovec io={&m,sizeof m};struct msghdr h={.msg_iov=&io,.msg_iovlen=1,.msg_control=cb,.msg_controllen=sizeof cb};
    ssize_t n=recvmsg(3,&h,MSG_CMSG_CLOEXEC);if(n<0&&errno==EINTR)continue;if(n<=0)break;
    int fd=-1;for(struct cmsghdr*q=CMSG_FIRSTHDR(&h);q;q=CMSG_NXTHDR(&h,q))if(q->cmsg_type==SCM_RIGHTS)memcpy(&fd,CMSG_DATA(q),sizeof fd);
    if(m.type==M_BEGIN){if(out)fclose(out);if(enc)avcodec_free_context(&enc);out=fopen(m.path,"wb");if(!out)die("open output",AVERROR(errno));nin=npk=0;t_vpp=t_enc=t_fence=0;open_enc();}
    else if(m.type==M_FRAME)frame(&m,fd);
    else if(m.type==M_FINISH){double t=now();CK(avcodec_send_frame(enc,NULL));drain();avcodec_free_context(&enc);fclose(out);out=NULL;t_enc+=now()-t;{const char*l=getenv("ARC_LOG");if(l){FILE*x=fopen(l,"a");fprintf(x,"pid %d frames %u fence %.1f vpp %.1f enc %.1f ms/frame sigbus-retries %u\n",getpid(),nin,t_fence/nin,t_vpp/nin,t_enc/nin,nbus);fclose(x);}}reply(R_FINISHED,nin,npk,NULL);}
  }
  return 0;
}
