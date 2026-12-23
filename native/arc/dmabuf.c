// N-API helper loaded in Electron's main process: reads the frame marker from a dma-buf and passes fds to arcenc.
#include <node_api.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <spawn.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <linux/dma-buf.h>
#include "proto.h"
#include "stillhash.spv.h"
extern char **environ;
static int64_t I(napi_env e, napi_value v) { int64_t x = 0; napi_get_value_int64(e, v, &x); return x; }
static napi_value N(napi_env e, double d) { napi_value v; napi_create_double(e, d, &v); return v; }
#define ARGS(n) size_t c = n; napi_value a[n]; napi_get_cb_info(e, i, &c, a, NULL, NULL)

// start(argv[]) -> [sock, pid]
static napi_value Start(napi_env e, napi_callback_info i) {
  ARGS(1);
  uint32_t n = 0;
  napi_get_array_length(e, a[0], &n);
  char **av = calloc(n + 1, sizeof *av);
  if (!av) { napi_throw_error(e, NULL, "calloc"); return NULL; }
  int sv[2] = {-1, -1}, hi = -1, fa_ok = 0;
  posix_spawn_file_actions_t fa;
  const char *err = NULL;

  for (uint32_t k = 0; k < n; k++) {
    napi_value s;
    napi_get_element(e, a[0], k, &s);
    size_t l = 0;
    napi_get_value_string_utf8(e, s, NULL, 0, &l);
    av[k] = malloc(l + 1);
    if (!av[k]) { err = "malloc"; goto fail; }
    napi_get_value_string_utf8(e, s, av[k], l + 1, &l);
  }
  if (socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0, sv)) { err = "socketpair"; goto fail; }
  struct timeval tv = {10, 0};
  setsockopt(sv[0], SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
  if (posix_spawn_file_actions_init(&fa)) { err = "posix_spawn_file_actions_init"; goto fail; }
  fa_ok = 1;
  hi = fcntl(sv[1], F_DUPFD_CLOEXEC, 64);
  if (hi < 0) { err = "fcntl"; goto fail; }
  if (posix_spawn_file_actions_adddup2(&fa, hi, 3)) { err = "posix_spawn_file_actions_adddup2"; goto fail; }
  pid_t pid;
  int r = posix_spawn(&pid, av[0], &fa, NULL, av, environ);
  close(hi); hi = -1;
  close(sv[1]); sv[1] = -1;
  posix_spawn_file_actions_destroy(&fa); fa_ok = 0;
  if (r) { err = strerror(r); goto fail; }
  for (uint32_t k = 0; k < n; k++) free(av[k]);
  free(av);
  napi_value o;
  napi_create_array(e, &o);
  napi_set_element(e, o, 0, N(e, sv[0]));
  napi_set_element(e, o, 1, N(e, pid));
  return o;

fail:
  if (fa_ok) posix_spawn_file_actions_destroy(&fa);
  if (hi >= 0) close(hi);
  if (sv[0] >= 0) close(sv[0]);
  if (sv[1] >= 0) close(sv[1]);
  for (uint32_t k = 0; k < n; k++) free(av[k]);
  free(av);
  napi_throw_error(e, NULL, err ? err : "start failed");
  return NULL;
}

// ---- 32-byte GPU copy + optional compute hash out of a VRAM-only linear dma-buf ----
#include <dlfcn.h>
#include <vulkan/vulkan.h>

static struct {
  int ok;
  int hash_ok;
  uint32_t fam;
  uint32_t max_storage_range;
  VkDevice d;
  VkQueue q;
  VkCommandPool cp;
  VkCommandBuffer cb;
  VkFence f;
  VkBuffer hb;
  VkDeviceMemory hm;
  void *map;
  VkPhysicalDeviceMemoryProperties mp;
  VkShaderModule sm;
  VkDescriptorSetLayout dsl;
  VkPipelineLayout pl;
  VkPipeline pipe;
  VkDescriptorPool dp;
  VkDescriptorSet ds;
#define F(X) \
  X(vkCreateBuffer) X(vkDestroyBuffer) X(vkGetBufferMemoryRequirements) \
  X(vkAllocateMemory) X(vkFreeMemory) X(vkBindBufferMemory) X(vkMapMemory) \
  X(vkCreateCommandPool) X(vkAllocateCommandBuffers) X(vkBeginCommandBuffer) X(vkEndCommandBuffer) \
  X(vkCmdCopyBuffer) X(vkCmdFillBuffer) X(vkCmdPipelineBarrier) \
  X(vkQueueSubmit) X(vkCreateFence) X(vkWaitForFences) X(vkResetFences) \
  X(vkGetDeviceQueue) X(vkGetMemoryFdPropertiesKHR) \
  X(vkCreateShaderModule) X(vkDestroyShaderModule) \
  X(vkCreateDescriptorSetLayout) X(vkCreatePipelineLayout) X(vkCreateComputePipelines) \
  X(vkCreateDescriptorPool) X(vkAllocateDescriptorSets) X(vkUpdateDescriptorSets) \
  X(vkCmdBindPipeline) X(vkCmdBindDescriptorSets) X(vkCmdPushConstants) X(vkCmdDispatch)
#define D(n) PFN_##n n;
  F(D)
} V;

static void vk_init_hash(void) {
  VkShaderModuleCreateInfo smi = {
    .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO,
    .codeSize = sizeof(stillhash_spv),
    .pCode = stillhash_spv,
  };
  if (V.vkCreateShaderModule(V.d, &smi, NULL, &V.sm)) return;

  VkDescriptorSetLayoutBinding b[2] = {
    {.binding = 0, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .descriptorCount = 1, .stageFlags = VK_SHADER_STAGE_COMPUTE_BIT},
    {.binding = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .descriptorCount = 1, .stageFlags = VK_SHADER_STAGE_COMPUTE_BIT},
  };
  VkDescriptorSetLayoutCreateInfo dsli = {
    .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
    .bindingCount = 2,
    .pBindings = b,
  };
  if (V.vkCreateDescriptorSetLayout(V.d, &dsli, NULL, &V.dsl)) return;

  VkPushConstantRange pcr = {.stageFlags = VK_SHADER_STAGE_COMPUTE_BIT, .offset = 0, .size = 16};
  VkPipelineLayoutCreateInfo pli = {
    .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
    .setLayoutCount = 1,
    .pSetLayouts = &V.dsl,
    .pushConstantRangeCount = 1,
    .pPushConstantRanges = &pcr,
  };
  if (V.vkCreatePipelineLayout(V.d, &pli, NULL, &V.pl)) return;

  VkComputePipelineCreateInfo cpi = {
    .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
    .stage = {
      .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO,
      .stage = VK_SHADER_STAGE_COMPUTE_BIT,
      .module = V.sm,
      .pName = "main",
    },
    .layout = V.pl,
  };
  if (V.vkCreateComputePipelines(V.d, VK_NULL_HANDLE, 1, &cpi, NULL, &V.pipe)) return;

  VkDescriptorPoolSize dps = {.type = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .descriptorCount = 2};
  VkDescriptorPoolCreateInfo dpi = {
    .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO,
    .maxSets = 1,
    .poolSizeCount = 1,
    .pPoolSizes = &dps,
  };
  if (V.vkCreateDescriptorPool(V.d, &dpi, NULL, &V.dp)) return;

  VkDescriptorSetAllocateInfo dsai = {
    .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO,
    .descriptorPool = V.dp,
    .descriptorSetCount = 1,
    .pSetLayouts = &V.dsl,
  };
  if (V.vkAllocateDescriptorSets(V.d, &dsai, &V.ds)) return;

  V.hash_ok = 1;
}

static int vk_init(void) {
  if (V.ok) return V.ok > 0;
  V.ok = -1;
  // The system loader first; the bare name finds the copy Electron ships.
  void *l = dlopen("/usr/lib/x86_64-linux-gnu/libvulkan.so.1", RTLD_NOW | RTLD_LOCAL);
  if (!l) l = dlopen("/usr/lib64/libvulkan.so.1", RTLD_NOW | RTLD_LOCAL);
  if (!l) l = dlopen("libvulkan.so.1", RTLD_NOW | RTLD_LOCAL);
  if (!l) return 0;
  PFN_vkGetInstanceProcAddr gi = (void *)dlsym(l, "vkGetInstanceProcAddr");
  VkInstance in;
  VkApplicationInfo ai = {VK_STRUCTURE_TYPE_APPLICATION_INFO, .apiVersion = VK_API_VERSION_1_1};
  VkInstanceCreateInfo ii = {VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, .pApplicationInfo = &ai};
  if (((PFN_vkCreateInstance)gi(NULL, "vkCreateInstance"))(&ii, NULL, &in)) return 0;
#define G(n) PFN_##n n = (void *)gi(in, #n)
  G(vkEnumeratePhysicalDevices); G(vkGetPhysicalDeviceProperties2);
  G(vkGetPhysicalDeviceQueueFamilyProperties); G(vkGetPhysicalDeviceMemoryProperties);
  G(vkCreateDevice); G(vkGetDeviceProcAddr);
  VkPhysicalDevice pd[8], p = 0;
  const char *node = getenv("SEEK2MP4_VAAPI_DEVICE");
  struct stat st;
  if (stat(node && *node ? node : "/dev/dri/renderD128", &st)) return 0;
  uint32_t n = 8;
  vkEnumeratePhysicalDevices(in, &n, pd);
  for (uint32_t i = 0; i < n; i++) {
    // The GPU behind the render node that also encodes.
    VkPhysicalDeviceDrmPropertiesEXT dr = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRM_PROPERTIES_EXT};
    VkPhysicalDeviceProperties2 q = {.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2, .pNext = &dr};
    vkGetPhysicalDeviceProperties2(pd[i], &q);
    if (dr.hasRender && dr.renderMajor == (int64_t)major(st.st_rdev) && dr.renderMinor == (int64_t)minor(st.st_rdev)) {
      p = pd[i];
      V.max_storage_range = q.properties.limits.maxStorageBufferRange;
      break;
    }
  }
  if (!p) return 0;
  VkQueueFamilyProperties qf[8];
  n = 8;
  vkGetPhysicalDeviceQueueFamilyProperties(p, &n, qf);
  uint32_t fam = UINT32_MAX, fallback = UINT32_MAX;
  for (uint32_t i = 0; i < n; i++) {
    if (qf[i].queueFlags & VK_QUEUE_COMPUTE_BIT) {
      if (!(qf[i].queueFlags & VK_QUEUE_GRAPHICS_BIT)) { fam = i; break; }
      if (fallback == UINT32_MAX) fallback = i;
    }
  }
  if (fam == UINT32_MAX) fam = fallback;
  if (fam == UINT32_MAX) return 0;
  V.fam = fam;
  float pr = 1;
  VkDeviceQueueCreateInfo qc = {VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueFamilyIndex = fam, .queueCount = 1, .pQueuePriorities = &pr};
  const char *ex[] = {"VK_KHR_external_memory_fd", "VK_EXT_external_memory_dma_buf"};
  VkDeviceCreateInfo dc = {VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .queueCreateInfoCount = 1, .pQueueCreateInfos = &qc, .enabledExtensionCount = 2, .ppEnabledExtensionNames = ex};
  if (vkCreateDevice(p, &dc, NULL, &V.d)) return 0;
#define L(n) V.n = (void *)vkGetDeviceProcAddr(V.d, #n); if (!V.n) return 0;
  F(L)
  vkGetPhysicalDeviceMemoryProperties(p, &V.mp);
  V.vkGetDeviceQueue(V.d, fam, 0, &V.q);
  VkCommandPoolCreateInfo pc = {VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, .flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT, .queueFamilyIndex = fam};
  if (V.vkCreateCommandPool(V.d, &pc, NULL, &V.cp)) return 0;
  VkCommandBufferAllocateInfo ca = {VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = V.cp, .commandBufferCount = 1};
  if (V.vkAllocateCommandBuffers(V.d, &ca, &V.cb)) return 0;
  VkFenceCreateInfo fc = {VK_STRUCTURE_TYPE_FENCE_CREATE_INFO};
  if (V.vkCreateFence(V.d, &fc, NULL, &V.f)) return 0;
  VkBufferCreateInfo bc = {
    VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO,
    .size = 4096,
    .usage = VK_BUFFER_USAGE_TRANSFER_DST_BIT | VK_BUFFER_USAGE_STORAGE_BUFFER_BIT,
  };
  if (V.vkCreateBuffer(V.d, &bc, NULL, &V.hb)) return 0;
  VkMemoryRequirements mr;
  V.vkGetBufferMemoryRequirements(V.d, V.hb, &mr);
  int t = -1, fb = -1;
  for (uint32_t i = 0; i < V.mp.memoryTypeCount; i++) {
    VkMemoryPropertyFlags w = V.mp.memoryTypes[i].propertyFlags;
    if ((mr.memoryTypeBits >> i & 1) && (w & VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT) &&
        (w & VK_MEMORY_PROPERTY_HOST_COHERENT_BIT)) {
      if (!(w & VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT)) { t = (int)i; break; }
      if (fb < 0) fb = (int)i;
    }
  }
  if (t < 0) t = fb;
  if (t < 0) return 0;
  VkMemoryAllocateInfo ma = {VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = mr.size, .memoryTypeIndex = (uint32_t)t};
  if (V.vkAllocateMemory(V.d, &ma, NULL, &V.hm) || V.vkBindBufferMemory(V.d, V.hb, V.hm, 0) ||
      V.vkMapMemory(V.d, V.hm, 0, VK_WHOLE_SIZE, 0, &V.map)) return 0;

  vk_init_hash();
  V.ok = 1;
  return 1;
}

static int vk_read(int fd, uint64_t off, uint64_t size, uint64_t stride, uint32_t w, uint32_t h, uint32_t *px, uint32_t *hash_out, int *did_hash) {
  if (did_hash) *did_hash = 0;
  if (!vk_init()) return -3;
  int r = -4;
  VkBuffer b = 0;
  VkDeviceMemory m = 0;
  int own = fcntl(fd, F_DUPFD_CLOEXEC, 3);
  if (own < 0) return -5;

  struct pollfd pfd = {.fd = own, .events = POLLIN};
  int pr;
  do { pr = poll(&pfd, 1, 2000); } while (pr < 0 && errno == EINTR);
  if (pr <= 0 || !(pfd.revents & POLLIN)) { r = -7; goto end; }

  off_t real = lseek(own, 0, SEEK_END);
  if (real > 0) {
    if (off + 32 > (uint64_t)real) goto end;
    if ((uint64_t)real > size) size = (uint64_t)real;
  }

  VkMemoryFdPropertiesKHR fp = {VK_STRUCTURE_TYPE_MEMORY_FD_PROPERTIES_KHR};
  if (V.vkGetMemoryFdPropertiesKHR(V.d, VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT, own, &fp)) goto end;

  int do_hash = (w > 0 && h > 0 && V.hash_ok && size <= V.max_storage_range && off >= (uint64_t)h * stride);
  VkBufferUsageFlags usage = VK_BUFFER_USAGE_TRANSFER_SRC_BIT | (do_hash ? VK_BUFFER_USAGE_STORAGE_BUFFER_BIT : 0);
  VkExternalMemoryBufferCreateInfo eb = {VK_STRUCTURE_TYPE_EXTERNAL_MEMORY_BUFFER_CREATE_INFO, .handleTypes = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT};
  VkBufferCreateInfo bc = {VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .pNext = &eb, .size = size, .usage = usage};
  if (V.vkCreateBuffer(V.d, &bc, NULL, &b)) { b = 0; goto end; }

  VkMemoryRequirements mr;
  V.vkGetBufferMemoryRequirements(V.d, b, &mr);
  uint32_t bits = mr.memoryTypeBits & fp.memoryTypeBits;
  if (!bits) goto end;
  uint64_t alloc_size = real > 0 ? (uint64_t)real : mr.size;
  if (mr.size > alloc_size) goto end;
  VkImportMemoryFdInfoKHR im = {VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR, .handleType = VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT, .fd = own};
  VkMemoryAllocateInfo ma = {VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .pNext = &im, .allocationSize = alloc_size, .memoryTypeIndex = (uint32_t)__builtin_ctz(bits)};
  if (V.vkAllocateMemory(V.d, &ma, NULL, &m)) { m = 0; goto end; }
  own = -1;
  if (V.vkBindBufferMemory(V.d, b, m, 0)) goto end;

  if (do_hash) {
    VkDescriptorBufferInfo dbi[2] = {
      {.buffer = b, .offset = 0, .range = size},
      {.buffer = V.hb, .offset = 256, .range = 8},
    };
    VkWriteDescriptorSet wds[2] = {
      {.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = V.ds, .dstBinding = 0, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &dbi[0]},
      {.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = V.ds, .dstBinding = 1, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &dbi[1]},
    };
    V.vkUpdateDescriptorSets(V.d, 2, wds, 0, NULL);
  }

  VkCommandBufferBeginInfo bi = {VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO, .flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT};
  if (V.vkBeginCommandBuffer(V.cb, &bi)) { V.ok = -1; r = -6; goto end; }

  VkBufferMemoryBarrier acq = {
    .sType = VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER,
    .srcAccessMask = 0,
    .dstAccessMask = VK_ACCESS_TRANSFER_READ_BIT | (do_hash ? VK_ACCESS_SHADER_READ_BIT : 0),
    .srcQueueFamilyIndex = VK_QUEUE_FAMILY_EXTERNAL,
    .dstQueueFamilyIndex = V.fam,
    .buffer = b,
    .offset = 0,
    .size = VK_WHOLE_SIZE,
  };
  V.vkCmdPipelineBarrier(V.cb, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT,
                         VK_PIPELINE_STAGE_TRANSFER_BIT | (do_hash ? VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT : 0),
                         0, 0, NULL, 1, &acq, 0, NULL);

  VkBufferCopy copy = {off, 0, 32};
  V.vkCmdCopyBuffer(V.cb, b, V.hb, 1, &copy);

  if (do_hash) {
    V.vkCmdFillBuffer(V.cb, V.hb, 256, 8, 0);
    VkMemoryBarrier pre = {
      .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER,
      .srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT,
      .dstAccessMask = VK_ACCESS_SHADER_READ_BIT | VK_ACCESS_SHADER_WRITE_BIT,
    };
    V.vkCmdPipelineBarrier(V.cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, 0, 1, &pre, 0, NULL, 0, NULL);

    V.vkCmdBindPipeline(V.cb, VK_PIPELINE_BIND_POINT_COMPUTE, V.pipe);
    V.vkCmdBindDescriptorSets(V.cb, VK_PIPELINE_BIND_POINT_COMPUTE, V.pl, 0, 1, &V.ds, 0, NULL);
    uint32_t pc[4] = {
      (uint32_t)((off - (uint64_t)h * stride) / 4),
      (uint32_t)(stride / 4),
      w,
      h,
    };
    V.vkCmdPushConstants(V.cb, V.pl, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof pc, pc);
    V.vkCmdDispatch(V.cb, (w + 7) / 8, (h + 7) / 8, 1);
  }

  VkBufferMemoryBarrier rel = {
    .sType = VK_STRUCTURE_TYPE_BUFFER_MEMORY_BARRIER,
    .srcAccessMask = VK_ACCESS_TRANSFER_READ_BIT | (do_hash ? VK_ACCESS_SHADER_READ_BIT : 0),
    .dstAccessMask = 0,
    .srcQueueFamilyIndex = V.fam,
    .dstQueueFamilyIndex = VK_QUEUE_FAMILY_EXTERNAL,
    .buffer = b,
    .offset = 0,
    .size = VK_WHOLE_SIZE,
  };
  VkMemoryBarrier post = {
    .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER,
    .srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT | (do_hash ? VK_ACCESS_SHADER_WRITE_BIT : 0),
    .dstAccessMask = VK_ACCESS_HOST_READ_BIT,
  };
  V.vkCmdPipelineBarrier(V.cb,
                         VK_PIPELINE_STAGE_TRANSFER_BIT | (do_hash ? VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT : 0),
                         VK_PIPELINE_STAGE_HOST_BIT | VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT,
                         0, 1, &post, 1, &rel, 0, NULL);
  if (V.vkEndCommandBuffer(V.cb)) { V.ok = -1; r = -6; goto end; }

  VkSubmitInfo si = {VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &V.cb};
  if (V.vkQueueSubmit(V.q, 1, &si, V.f)) goto end;
  if (V.vkWaitForFences(V.d, 1, &V.f, 1, 2000000000ull) == 0) {
    memcpy(px, V.map, 32);
    if (do_hash && hash_out) {
      memcpy(hash_out, (const uint8_t *)V.map + 256, 8);
      if (did_hash) *did_hash = 1;
    }
    r = 0;
  } else {
    // The GPU may still be reading: leave the objects alone. The caller fails the render.
    V.ok = -1;
    return -6;
  }
  if (V.vkResetFences(V.d, 1, &V.f)) { V.ok = -1; r = -6; goto end; }

end:
  if (b) V.vkDestroyBuffer(V.d, b, NULL);
  if (m) V.vkFreeMemory(V.d, m, NULL);
  if (own >= 0) close(own);
  return r;
}

// marker(fd, byteOffset, size[, strideBytes, W, H])
// 3 args -> number (24-bit value, -1 when 8 px disagree, < -1 on failure)
// 6 args with W > 0 -> [marker, hashHex16 | null]
static napi_value Marker(napi_env e, napi_callback_info i) {
  ARGS(6);
  int want_hash = (c >= 6 && I(e, a[4]) > 0);
  int fd = (int)I(e, a[0]);
  uint64_t off = (uint64_t)I(e, a[1]);
  uint64_t size = (uint64_t)I(e, a[2]);
  uint64_t stride = want_hash ? (uint64_t)I(e, a[3]) : 0;
  uint32_t w = want_hash ? (uint32_t)I(e, a[4]) : 0;
  uint32_t h = want_hash ? (uint32_t)I(e, a[5]) : 0;

  uint32_t px[8], hash[2] = {0, 0};
  int did_hash = 0;
  int r = vk_read(fd, off, size, stride, w, h, px, hash, &did_hash);

  double mval;
  if (r) {
    mval = r;
  } else {
    int disagree = 0;
    for (int k = 1; k < 8; k++) {
      if ((px[k] ^ px[0]) & 0xffffff) { disagree = 1; break; }
    }
    if (disagree) {
      mval = -1;
    } else {
      uint32_t v = px[0];
      mval = (double)(((v >> 16) & 255) | (v & 0xff00) | ((v & 255) << 16));
    }
  }

  if (!want_hash) return N(e, mval);

  napi_value arr, hv;
  napi_create_array(e, &arr);
  napi_set_element(e, arr, 0, N(e, mval));
  if (r == 0 && did_hash) {
    char hex[17];
    snprintf(hex, sizeof hex, "%08x%08x", hash[0], hash[1]);
    napi_create_string_utf8(e, hex, 16, &hv);
  } else {
    napi_get_null(e, &hv);
  }
  napi_set_element(e, arr, 1, hv);
  return arr;
}

// send(sock,type,fd,stride,offset,size,modifier(BigInt|number string),path)
static napi_value Send(napi_env e, napi_callback_info i) {
  ARGS(8);
  struct msg m = {0};
  m.type = (uint32_t)I(e, a[1]);
  int fd = (int)I(e, a[2]);
  m.stride = (uint32_t)I(e, a[3]);
  m.offset = (uint32_t)I(e, a[4]);
  m.size = (uint32_t)I(e, a[5]);
  char b[32] = "0";
  size_t l;
  napi_get_value_string_utf8(e, a[6], b, sizeof b, &l);
  m.modifier = strtoull(b, NULL, 10);
  napi_get_value_string_utf8(e, a[7], m.path, sizeof m.path, &l);
  char cb[CMSG_SPACE(sizeof(int))] = {0};
  struct iovec io = {&m, sizeof m};
  struct msghdr h = {.msg_iov = &io, .msg_iovlen = 1};
  if (fd >= 0) {
    h.msg_control = cb;
    h.msg_controllen = sizeof cb;
    struct cmsghdr *q = CMSG_FIRSTHDR(&h);
    q->cmsg_level = SOL_SOCKET;
    q->cmsg_type = SCM_RIGHTS;
    q->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(q), &fd, sizeof fd);
  }
  ssize_t r;
  do r = sendmsg((int)I(e, a[0]), &h, MSG_NOSIGNAL); while (r < 0 && errno == EINTR);
  return N(e, r < 0 ? -errno : 0);
}

// recv(sock,timeoutMs) -> null | [type,a,b,tVpp,tEnc,msg]
static napi_value Recv(napi_env e, napi_callback_info i) {
  ARGS(2);
  int s = (int)I(e, a[0]);
  struct pollfd p = {s, POLLIN, 0};
  napi_value o;
  int r;
  do r = poll(&p, 1, (int)I(e, a[1])); while (r < 0 && errno == EINTR);
  if (r <= 0) { napi_get_null(e, &o); return o; }
  struct rep q = {0};
  ssize_t n;
  do n = recv(s, &q, sizeof q, 0); while (n < 0 && errno == EINTR);
  // A helper that died with frames unread resets the socket; its error message is still queued behind that.
  if (n < 0 && errno == ECONNRESET) {
    do n = recv(s, &q, sizeof q, 0); while (n < 0 && errno == EINTR);
  }
  if (n <= 0) { q.type = R_ERROR; strcpy(q.msg, "arcenc exited"); }
  q.msg[sizeof(q.msg) - 1] = 0;
  napi_create_array(e, &o);
  napi_set_element(e, o, 0, N(e, q.type));
  napi_set_element(e, o, 1, N(e, q.a));
  napi_set_element(e, o, 2, N(e, q.b));
  napi_set_element(e, o, 3, N(e, q.t_vpp));
  napi_set_element(e, o, 4, N(e, q.t_enc));
  napi_value s2;
  napi_create_string_utf8(e, q.msg, NAPI_AUTO_LENGTH, &s2);
  napi_set_element(e, o, 5, s2);
  return o;
}

// stop(sock, pid[, force]): closing the socket makes the helper exit; force kills it at once. Never waits for long:
// this runs on Electron's main thread, and a child that is not reaped here is reaped when Electron exits.
static napi_value Stop(napi_env e, napi_callback_info i) {
  ARGS(3);
  close((int)I(e, a[0]));
  int st;
  pid_t p = (pid_t)I(e, a[1]);
  int force = I(e, a[2]) != 0;
  if (force) kill(p, SIGKILL);
  for (int k = 0, max = force ? 20 : 400; k < max; k++) {
    if (!force && k == 200) kill(p, SIGKILL);
    if (waitpid(p, &st, WNOHANG) != 0) return NULL;
    usleep(5000);
  }
  return NULL;
}

NAPI_MODULE_INIT() {
  struct { const char *n; napi_callback f; } t[] = {
    {"start", Start}, {"marker", Marker}, {"send", Send}, {"recv", Recv}, {"stop", Stop}
  };
  for (int k = 0; k < 5; k++) {
    napi_value f;
    napi_create_function(env, t[k].n, NAPI_AUTO_LENGTH, t[k].f, NULL, &f);
    napi_set_named_property(env, exports, t[k].n, f);
  }
  return exports;
}
