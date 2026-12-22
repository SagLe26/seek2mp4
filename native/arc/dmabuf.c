// N-API helper loaded in Electron's main process: reads the frame marker from a dma-buf and passes fds to arcenc.
#include <node_api.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <spawn.h>
#include <signal.h>
#include <sys/mman.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <linux/dma-buf.h>
#include "proto.h"
extern char**environ;
static int64_t I(napi_env e,napi_value v){int64_t x=0;napi_get_value_int64(e,v,&x);return x;}
static napi_value N(napi_env e,double d){napi_value v;napi_create_double(e,d,&v);return v;}
#define ARGS(n) size_t c=n;napi_value a[n];napi_get_cb_info(e,i,&c,a,NULL,NULL)
// start(argv[]) -> [sock, pid]
static napi_value Start(napi_env e,napi_callback_info i){ARGS(1);uint32_t n;napi_get_array_length(e,a[0],&n);char**av=calloc(n+1,sizeof*av);
  for(uint32_t k=0;k<n;k++){napi_value s;napi_get_element(e,a[0],k,&s);size_t l;napi_get_value_string_utf8(e,s,NULL,0,&l);av[k]=malloc(l+1);napi_get_value_string_utf8(e,s,av[k],l+1,&l);}
  int sv[2];if(socketpair(AF_UNIX,SOCK_SEQPACKET|SOCK_CLOEXEC,0,sv)){napi_throw_error(e,NULL,"socketpair");return NULL;}
  posix_spawn_file_actions_t fa;posix_spawn_file_actions_init(&fa);int hi=fcntl(sv[1],F_DUPFD_CLOEXEC,64);posix_spawn_file_actions_adddup2(&fa,hi,3);
  pid_t pid;int r=posix_spawn(&pid,av[0],&fa,NULL,av,environ);close(hi);close(sv[1]);posix_spawn_file_actions_destroy(&fa);
  if(r){close(sv[0]);napi_throw_error(e,NULL,strerror(r));return NULL;}
  napi_value o;napi_create_array(e,&o);napi_set_element(e,o,0,N(e,sv[0]));napi_set_element(e,o,1,N(e,pid));return o;}
// ---- 32-byte GPU copy out of a VRAM-only linear dma-buf (a CPU mapping would make i915 move the whole buffer) ----
#include <dlfcn.h>
#include <vulkan/vulkan.h>
static struct{int ok;VkDevice d;VkQueue q;VkCommandPool cp;VkCommandBuffer cb;VkFence f;VkBuffer hb;VkDeviceMemory hm;void*map;VkPhysicalDeviceMemoryProperties mp;
#define F(X) X(vkCreateBuffer)X(vkDestroyBuffer)X(vkGetBufferMemoryRequirements)X(vkAllocateMemory)X(vkFreeMemory)X(vkBindBufferMemory)X(vkMapMemory)X(vkCreateCommandPool)X(vkAllocateCommandBuffers)X(vkBeginCommandBuffer)X(vkEndCommandBuffer)X(vkCmdCopyBuffer)X(vkCmdPipelineBarrier)X(vkQueueSubmit)X(vkCreateFence)X(vkWaitForFences)X(vkResetFences)X(vkGetDeviceQueue)X(vkGetMemoryFdPropertiesKHR)
#define D(n) PFN_##n n;
F(D)}V;
static int vk_init(void){
  if(V.ok)return V.ok>0;V.ok=-1;void*l=dlopen("/usr/lib/x86_64-linux-gnu/libvulkan.so.1",RTLD_NOW|RTLD_LOCAL);if(!l)return 0;
  PFN_vkGetInstanceProcAddr gi=(void*)dlsym(l,"vkGetInstanceProcAddr");VkInstance in;
  VkApplicationInfo ai={VK_STRUCTURE_TYPE_APPLICATION_INFO,.apiVersion=VK_API_VERSION_1_1};VkInstanceCreateInfo ii={VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO,.pApplicationInfo=&ai};
  if(((PFN_vkCreateInstance)gi(NULL,"vkCreateInstance"))(&ii,NULL,&in))return 0;
#define G(n) PFN_##n n=(void*)gi(in,#n)
  G(vkEnumeratePhysicalDevices);G(vkGetPhysicalDeviceProperties);G(vkGetPhysicalDeviceQueueFamilyProperties);G(vkGetPhysicalDeviceMemoryProperties);G(vkCreateDevice);G(vkGetDeviceProcAddr);
  VkPhysicalDevice pd[8],p=0;uint32_t n=8;vkEnumeratePhysicalDevices(in,&n,pd);for(uint32_t i=0;i<n;i++){VkPhysicalDeviceProperties q;vkGetPhysicalDeviceProperties(pd[i],&q);if(q.vendorID==0x8086&&q.deviceType==VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU){p=pd[i];break;}}if(!p)return 0;
  VkQueueFamilyProperties qf[8];n=8;vkGetPhysicalDeviceQueueFamilyProperties(p,&n,qf);uint32_t fam=0;for(uint32_t i=0;i<n;i++)if((qf[i].queueFlags&VK_QUEUE_COMPUTE_BIT)&&!(qf[i].queueFlags&VK_QUEUE_GRAPHICS_BIT))fam=i;
  float pr=1;VkDeviceQueueCreateInfo qc={VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO,.queueFamilyIndex=fam,.queueCount=1,.pQueuePriorities=&pr};const char*ex[]={"VK_KHR_external_memory_fd","VK_EXT_external_memory_dma_buf"};
  VkDeviceCreateInfo dc={VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,.queueCreateInfoCount=1,.pQueueCreateInfos=&qc,.enabledExtensionCount=2,.ppEnabledExtensionNames=ex};if(vkCreateDevice(p,&dc,NULL,&V.d))return 0;
#define L(n) V.n=(void*)vkGetDeviceProcAddr(V.d,#n);if(!V.n)return 0;
  F(L)
  vkGetPhysicalDeviceMemoryProperties(p,&V.mp);V.vkGetDeviceQueue(V.d,fam,0,&V.q);
  VkCommandPoolCreateInfo pc={VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO,.flags=VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT,.queueFamilyIndex=fam};if(V.vkCreateCommandPool(V.d,&pc,NULL,&V.cp))return 0;
  VkCommandBufferAllocateInfo ca={VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO,.commandPool=V.cp,.commandBufferCount=1};if(V.vkAllocateCommandBuffers(V.d,&ca,&V.cb))return 0;
  VkFenceCreateInfo fc={VK_STRUCTURE_TYPE_FENCE_CREATE_INFO};if(V.vkCreateFence(V.d,&fc,NULL,&V.f))return 0;
  VkBufferCreateInfo bc={VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO,.size=4096,.usage=VK_BUFFER_USAGE_TRANSFER_DST_BIT};if(V.vkCreateBuffer(V.d,&bc,NULL,&V.hb))return 0;
  VkMemoryRequirements mr;V.vkGetBufferMemoryRequirements(V.d,V.hb,&mr);int t=-1;for(uint32_t i=0;i<V.mp.memoryTypeCount;i++){VkMemoryPropertyFlags w=V.mp.memoryTypes[i].propertyFlags;if((mr.memoryTypeBits>>i&1)&&(w&VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT)&&(w&VK_MEMORY_PROPERTY_HOST_COHERENT_BIT)&&!(w&VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT))t=i;}if(t<0)return 0;
  VkMemoryAllocateInfo ma={VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,.allocationSize=mr.size,.memoryTypeIndex=t};if(V.vkAllocateMemory(V.d,&ma,NULL,&V.hm)||V.vkBindBufferMemory(V.d,V.hb,V.hm,0)||V.vkMapMemory(V.d,V.hm,0,VK_WHOLE_SIZE,0,&V.map))return 0;
  V.ok=1;return 1;}
static int vk_read(int fd,uint64_t off,uint64_t size,uint32_t*px){
  if(!vk_init())return -3;int r=-4;VkBuffer b=0;VkDeviceMemory m=0;int own=fcntl(fd,F_DUPFD_CLOEXEC,3);if(own<0)return -5;
  VkMemoryFdPropertiesKHR fp={VK_STRUCTURE_TYPE_MEMORY_FD_PROPERTIES_KHR};if(V.vkGetMemoryFdPropertiesKHR(V.d,VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,own,&fp))goto end;
  VkExternalMemoryBufferCreateInfo eb={VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_BUFFER_CREATE_INFO,.handleTypes=VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT};
  VkBufferCreateInfo bc={VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO,.pNext=&eb,.size=size,.usage=VK_BUFFER_USAGE_TRANSFER_SRC_BIT};if(V.vkCreateBuffer(V.d,&bc,NULL,&b))goto end;
  VkMemoryRequirements mr;V.vkGetBufferMemoryRequirements(V.d,b,&mr);uint32_t bits=mr.memoryTypeBits&fp.memoryTypeBits;if(!bits)goto end;
  off_t real=lseek(own,0,SEEK_END);VkImportMemoryFdInfoKHR im={VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR,.handleType=VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT,.fd=own};
  VkMemoryAllocateInfo ma={VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,.pNext=&im,.allocationSize=real>0?(uint64_t)real:mr.size,.memoryTypeIndex=__builtin_ctz(bits)};if(V.vkAllocateMemory(V.d,&ma,NULL,&m))goto end;own=-1;
  if(V.vkBindBufferMemory(V.d,b,m,0))goto end;
  VkCommandBufferBeginInfo bi={VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO,.flags=VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT};V.vkBeginCommandBuffer(V.cb,&bi);
  VkBufferCopy c={off,0,32};V.vkCmdCopyBuffer(V.cb,b,V.hb,1,&c);VkMemoryBarrier mb={VK_STRUCTURE_TYPE_MEMORY_BARRIER,.srcAccessMask=VK_ACCESS_TRANSFER_WRITE_BIT,.dstAccessMask=VK_ACCESS_HOST_READ_BIT};
  V.vkCmdPipelineBarrier(V.cb,VK_PIPELINE_STAGE_TRANSFER_BIT,VK_PIPELINE_STAGE_HOST_BIT,0,1,&mb,0,NULL,0,NULL);V.vkEndCommandBuffer(V.cb);
  VkSubmitInfo si={VK_STRUCTURE_TYPE_SUBMIT_INFO,.commandBufferCount=1,.pCommandBuffers=&V.cb};if(V.vkQueueSubmit(V.q,1,&si,V.f))goto end;
  if(V.vkWaitForFences(V.d,1,&V.f,1,2000000000ull)==0){memcpy(px,V.map,32);r=0;}V.vkResetFences(V.d,1,&V.f);
end:if(b)V.vkDestroyBuffer(V.d,b,NULL);if(m)V.vkFreeMemory(V.d,m,NULL);if(own>=0)close(own);return r;}
// marker(fd, byteOffset, size) -> 24-bit value, -1 when the 8 px disagree, < -1 on failure
static napi_value Marker(napi_env e,napi_callback_info i){ARGS(3);int fd=I(e,a[0]);uint32_t px[8];int r=vk_read(fd,I(e,a[1]),I(e,a[2]),px);if(r)return N(e,r);
  for(int k=1;k<8;k++)if((px[k]^px[0])&0xffffff)return N(e,-1);
  uint32_t v=px[0];return N(e,((v>>16)&255)|(v&0xff00)|((v&255)<<16));}
// send(sock,type,fd,stride,offset,size,modifier(BigInt|number string),path)
static napi_value Send(napi_env e,napi_callback_info i){ARGS(8);struct msg m={0};m.type=I(e,a[1]);int fd=I(e,a[2]);m.stride=I(e,a[3]);m.offset=I(e,a[4]);m.size=I(e,a[5]);
  char b[32]="0";size_t l;napi_get_value_string_utf8(e,a[6],b,sizeof b,&l);m.modifier=strtoull(b,NULL,10);napi_get_value_string_utf8(e,a[7],m.path,sizeof m.path,&l);
  char cb[CMSG_SPACE(sizeof(int))]={0};struct iovec io={&m,sizeof m};struct msghdr h={.msg_iov=&io,.msg_iovlen=1};
  if(fd>=0){h.msg_control=cb;h.msg_controllen=sizeof cb;struct cmsghdr*q=CMSG_FIRSTHDR(&h);q->cmsg_level=SOL_SOCKET;q->cmsg_type=SCM_RIGHTS;q->cmsg_len=CMSG_LEN(sizeof(int));memcpy(CMSG_DATA(q),&fd,sizeof fd);}
  ssize_t r;do r=sendmsg(I(e,a[0]),&h,MSG_NOSIGNAL);while(r<0&&errno==EINTR);return N(e,r<0?-errno:0);}
// recv(sock,timeoutMs) -> null | [type,a,b,tVpp,tEnc,msg]
static napi_value Recv(napi_env e,napi_callback_info i){ARGS(2);int s=I(e,a[0]);struct pollfd p={s,POLLIN,0};napi_value o;int r;do r=poll(&p,1,I(e,a[1]));while(r<0&&errno==EINTR);
  if(r<=0){napi_get_null(e,&o);return o;}struct rep q={0};ssize_t n=recv(s,&q,sizeof q,0);if(n<=0){q.type=R_ERROR;strcpy(q.msg,"arcenc exited");}
  napi_create_array(e,&o);napi_set_element(e,o,0,N(e,q.type));napi_set_element(e,o,1,N(e,q.a));napi_set_element(e,o,2,N(e,q.b));napi_set_element(e,o,3,N(e,q.t_vpp));napi_set_element(e,o,4,N(e,q.t_enc));
  napi_value s2;napi_create_string_utf8(e,q.msg,NAPI_AUTO_LENGTH,&s2);napi_set_element(e,o,5,s2);return o;}
static napi_value Stop(napi_env e,napi_callback_info i){ARGS(2);close(I(e,a[0]));int st;pid_t p=I(e,a[1]);for(int k=0;k<200;k++){if(waitpid(p,&st,WNOHANG)!=0)return NULL;usleep(5000);}kill(p,9);waitpid(p,&st,0);return NULL;}
NAPI_MODULE_INIT(){struct{const char*n;napi_callback f;}t[]={{"start",Start},{"marker",Marker},{"send",Send},{"recv",Recv},{"stop",Stop}};
  for(int k=0;k<5;k++){napi_value f;napi_create_function(env,t[k].n,NAPI_AUTO_LENGTH,t[k].f,NULL,&f);napi_set_named_property(env,exports,t[k].n,f);}return exports;}
