#define VK_NO_PROTOTYPES
#include <vulkan/vulkan.h>
#include <vulkan/vk_layer.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MAX_SLOTS 64
#define MAX_STACK_NODES 16

typedef struct {
    void *key;
    PFN_vkGetInstanceProcAddr next_gipa;
    PFN_vkDestroyInstance next_destroy;
} InstanceSlot;

typedef struct {
    void *key;
    PFN_vkGetDeviceProcAddr next_gdpa;
    PFN_vkDestroyDevice next_destroy;
    PFN_vkAllocateMemory next_alloc;
    atomic_uint_fast64_t removals;
} DeviceSlot;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static InstanceSlot g_instances[MAX_SLOTS];
static DeviceSlot g_devices[MAX_SLOTS];
static atomic_bool g_logged_first = false;

static void log_line(const char *msg, uint64_t count) {
    const char *path = getenv("SEEK2MP4_VKLAYER_LOG");
    if (!path || !path[0]) return;
    FILE *f = fopen(path, "a");
    if (!f) return;
    fprintf(f, "[pid=%ld] %s count=%llu\n", (long)getpid(), msg, (unsigned long long)count);
    fclose(f);
}

static InstanceSlot *find_instance(void *key) {
    for (int i = 0; i < MAX_SLOTS; ++i)
        if (g_instances[i].key == key) return &g_instances[i];
    return NULL;
}

static DeviceSlot *find_device(void *key) {
    for (int i = 0; i < MAX_SLOTS; ++i)
        if (g_devices[i].key == key) return &g_devices[i];
    return NULL;
}

static void *find_link_info(const void *pNext, VkStructureType stype) {
    for (const VkBaseInStructure *c = pNext; c; c = c->pNext) {
        if (c->sType == stype && ((const VkLayerInstanceCreateInfo *)c)->function == VK_LAYER_LINK_INFO)
            return (void *)c;
    }
    return NULL;
}

static VKAPI_ATTR VkResult VKAPI_CALL vkimport_CreateInstance(
    const VkInstanceCreateInfo *pCreateInfo, const VkAllocationCallbacks *pAllocator, VkInstance *pInstance) {
    VkLayerInstanceCreateInfo *link = find_link_info(pCreateInfo->pNext, VK_STRUCTURE_TYPE_LOADER_INSTANCE_CREATE_INFO);
    if (!link || !link->u.pLayerInfo) return VK_ERROR_INITIALIZATION_FAILED;
    PFN_vkGetInstanceProcAddr next_gipa = link->u.pLayerInfo->pfnNextGetInstanceProcAddr;
    link->u.pLayerInfo = link->u.pLayerInfo->pNext;

    PFN_vkCreateInstance next_create = (PFN_vkCreateInstance)next_gipa(VK_NULL_HANDLE, "vkCreateInstance");
    if (!next_create) return VK_ERROR_INITIALIZATION_FAILED;
    VkResult res = next_create(pCreateInfo, pAllocator, pInstance);
    if (res != VK_SUCCESS) return res;

    pthread_mutex_lock(&g_lock);
    InstanceSlot *slot = find_instance(NULL);
    if (slot) {
        slot->key = *(void **)*pInstance;
        slot->next_gipa = next_gipa;
        slot->next_destroy = (PFN_vkDestroyInstance)next_gipa(*pInstance, "vkDestroyInstance");
    }
    pthread_mutex_unlock(&g_lock);
    return slot ? VK_SUCCESS : VK_ERROR_OUT_OF_HOST_MEMORY;
}

static VKAPI_ATTR void VKAPI_CALL vkimport_DestroyInstance(
    VkInstance instance, const VkAllocationCallbacks *pAllocator) {
    if (!instance) return;
    pthread_mutex_lock(&g_lock);
    InstanceSlot *slot = find_instance(*(void **)instance);
    PFN_vkDestroyInstance next_destroy = slot ? slot->next_destroy : NULL;
    if (slot) memset(slot, 0, sizeof(*slot));
    pthread_mutex_unlock(&g_lock);
    if (next_destroy) next_destroy(instance, pAllocator);
}

static VKAPI_ATTR VkResult VKAPI_CALL vkimport_CreateDevice(
    VkPhysicalDevice physicalDevice, const VkDeviceCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkDevice *pDevice) {
    VkLayerDeviceCreateInfo *link = find_link_info(pCreateInfo->pNext, VK_STRUCTURE_TYPE_LOADER_DEVICE_CREATE_INFO);
    if (!link || !link->u.pLayerInfo) return VK_ERROR_INITIALIZATION_FAILED;
    PFN_vkGetInstanceProcAddr next_gipa = link->u.pLayerInfo->pfnNextGetInstanceProcAddr;
    PFN_vkGetDeviceProcAddr next_gdpa = link->u.pLayerInfo->pfnNextGetDeviceProcAddr;
    link->u.pLayerInfo = link->u.pLayerInfo->pNext;

    PFN_vkCreateDevice next_create = (PFN_vkCreateDevice)next_gipa(VK_NULL_HANDLE, "vkCreateDevice");
    if (!next_create) return VK_ERROR_INITIALIZATION_FAILED;
    VkResult res = next_create(physicalDevice, pCreateInfo, pAllocator, pDevice);
    if (res != VK_SUCCESS) return res;

    pthread_mutex_lock(&g_lock);
    DeviceSlot *slot = find_device(NULL);
    if (slot) {
        slot->key = *(void **)*pDevice;
        slot->next_gdpa = next_gdpa;
        slot->next_destroy = (PFN_vkDestroyDevice)next_gdpa(*pDevice, "vkDestroyDevice");
        slot->next_alloc = (PFN_vkAllocateMemory)next_gdpa(*pDevice, "vkAllocateMemory");
        atomic_init(&slot->removals, 0);
    }
    pthread_mutex_unlock(&g_lock);
    return slot ? VK_SUCCESS : VK_ERROR_OUT_OF_HOST_MEMORY;
}

static VKAPI_ATTR void VKAPI_CALL vkimport_DestroyDevice(
    VkDevice device, const VkAllocationCallbacks *pAllocator) {
    if (!device) return;
    pthread_mutex_lock(&g_lock);
    DeviceSlot *slot = find_device(*(void **)device);
    PFN_vkDestroyDevice next_destroy = slot ? slot->next_destroy : NULL;
    uint64_t count = slot ? atomic_load(&slot->removals) : 0;
    if (slot) memset(slot, 0, sizeof(*slot));
    pthread_mutex_unlock(&g_lock);
    log_line("vkDestroyDevice", count);
    if (next_destroy) next_destroy(device, pAllocator);
}

typedef union {
    VkBaseOutStructure base;
    VkMemoryDedicatedAllocateInfo dedicated;
    VkImportMemoryFdInfoKHR import_fd;
    VkMemoryAllocateFlagsInfo flags;
    VkMemoryPriorityAllocateInfoEXT priority;
    VkMemoryOpaqueCaptureAddressAllocateInfo opaque;
} StackNode;

static bool copy_known_node(StackNode *dst, const VkBaseInStructure *src) {
    switch (src->sType) {
    case VK_STRUCTURE_TYPE_MEMORY_DEDICATED_ALLOCATE_INFO: memcpy(&dst->dedicated, src, sizeof(dst->dedicated)); return true;
    case VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR: memcpy(&dst->import_fd, src, sizeof(dst->import_fd)); return true;
    case VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_FLAGS_INFO: memcpy(&dst->flags, src, sizeof(dst->flags)); return true;
    case VK_STRUCTURE_TYPE_MEMORY_PRIORITY_ALLOCATE_INFO_EXT: memcpy(&dst->priority, src, sizeof(dst->priority)); return true;
    case VK_STRUCTURE_TYPE_MEMORY_OPAQUE_CAPTURE_ADDRESS_ALLOCATE_INFO: memcpy(&dst->opaque, src, sizeof(dst->opaque)); return true;
    default: return false;
    }
}

static VKAPI_ATTR VkResult VKAPI_CALL vkimport_AllocateMemory(
    VkDevice device, const VkMemoryAllocateInfo *pAllocateInfo,
    const VkAllocationCallbacks *pAllocator, VkDeviceMemory *pMemory) {
    pthread_mutex_lock(&g_lock);
    DeviceSlot *slot = find_device(*(void **)device);
    PFN_vkAllocateMemory next_alloc = slot ? slot->next_alloc : NULL;
    pthread_mutex_unlock(&g_lock);
    if (!next_alloc) return VK_ERROR_INITIALIZATION_FAILED;

    bool has_dmabuf_import = false;
    const VkBaseInStructure *export_node = NULL;
    for (const VkBaseInStructure *n = pAllocateInfo->pNext; n; n = n->pNext) {
        if (n->sType == VK_STRUCTURE_TYPE_IMPORT_MEMORY_FD_INFO_KHR) {
            const VkImportMemoryFdInfoKHR *imp = (const VkImportMemoryFdInfoKHR *)n;
            if (imp->handleType == VK_EXTERNAL_MEMORY_HANDLE_TYPE_DMA_BUF_BIT_EXT && imp->fd >= 0)
                has_dmabuf_import = true;
        } else if (n->sType == VK_STRUCTURE_TYPE_EXPORT_MEMORY_ALLOCATE_INFO && !export_node) {
            export_node = n;
        }
    }
    if (!has_dmabuf_import || !export_node)
        return next_alloc(device, pAllocateInfo, pAllocator, pMemory);

    // Copy prefix nodes onto the stack so we never mutate the caller's const chain.
    StackNode nodes[MAX_STACK_NODES];
    int count = 0;
    for (const VkBaseInStructure *n = pAllocateInfo->pNext; n != export_node; n = n->pNext) {
        if (count >= MAX_STACK_NODES || !copy_known_node(&nodes[count], n))
            return next_alloc(device, pAllocateInfo, pAllocator, pMemory);
        if (count > 0) nodes[count - 1].base.pNext = &nodes[count].base;
        count++;
    }
    VkMemoryAllocateInfo alloc_copy = *pAllocateInfo;
    if (count > 0) {
        nodes[count - 1].base.pNext = (VkBaseOutStructure *)export_node->pNext;
        alloc_copy.pNext = &nodes[0];
    } else {
        alloc_copy.pNext = export_node->pNext;
    }
    uint64_t total = atomic_fetch_add(&slot->removals, 1) + 1;
    if (!atomic_exchange(&g_logged_first, true)) log_line("first_export_removed", total);
    return next_alloc(device, &alloc_copy, pAllocator, pMemory);
}

static VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL vkimport_GetDeviceProcAddr(VkDevice device, const char *pName) {
    if (strcmp(pName, "vkGetDeviceProcAddr") == 0) return (PFN_vkVoidFunction)vkimport_GetDeviceProcAddr;
    if (strcmp(pName, "vkDestroyDevice") == 0) return (PFN_vkVoidFunction)vkimport_DestroyDevice;
    if (strcmp(pName, "vkAllocateMemory") == 0) return (PFN_vkVoidFunction)vkimport_AllocateMemory;
    pthread_mutex_lock(&g_lock);
    DeviceSlot *slot = device ? find_device(*(void **)device) : NULL;
    PFN_vkGetDeviceProcAddr next_gdpa = slot ? slot->next_gdpa : NULL;
    pthread_mutex_unlock(&g_lock);
    return next_gdpa ? next_gdpa(device, pName) : NULL;
}

static VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL vkimport_GetInstanceProcAddr(VkInstance instance, const char *pName) {
    if (strcmp(pName, "vkGetInstanceProcAddr") == 0) return (PFN_vkVoidFunction)vkimport_GetInstanceProcAddr;
    if (strcmp(pName, "vkCreateInstance") == 0) return (PFN_vkVoidFunction)vkimport_CreateInstance;
    if (strcmp(pName, "vkDestroyInstance") == 0) return (PFN_vkVoidFunction)vkimport_DestroyInstance;
    if (strcmp(pName, "vkCreateDevice") == 0) return (PFN_vkVoidFunction)vkimport_CreateDevice;
    if (strcmp(pName, "vkGetDeviceProcAddr") == 0) return (PFN_vkVoidFunction)vkimport_GetDeviceProcAddr;
    if (strcmp(pName, "vkDestroyDevice") == 0) return (PFN_vkVoidFunction)vkimport_DestroyDevice;
    if (strcmp(pName, "vkAllocateMemory") == 0) return (PFN_vkVoidFunction)vkimport_AllocateMemory;
    pthread_mutex_lock(&g_lock);
    InstanceSlot *slot = instance ? find_instance(*(void **)instance) : NULL;
    PFN_vkGetInstanceProcAddr next_gipa = slot ? slot->next_gipa : NULL;
    pthread_mutex_unlock(&g_lock);
    return next_gipa ? next_gipa(instance, pName) : NULL;
}

__attribute__((visibility("default")))
VKAPI_ATTR VkResult VKAPI_CALL vkNegotiateLoaderLayerInterfaceVersion(VkNegotiateLayerInterface *pVersionStruct) {
    if (!pVersionStruct || pVersionStruct->sType != LAYER_NEGOTIATE_INTERFACE_STRUCT)
        return VK_ERROR_INITIALIZATION_FAILED;
    if (pVersionStruct->loaderLayerInterfaceVersion > 2) pVersionStruct->loaderLayerInterfaceVersion = 2;
    pVersionStruct->pfnGetInstanceProcAddr = vkimport_GetInstanceProcAddr;
    pVersionStruct->pfnGetDeviceProcAddr = vkimport_GetDeviceProcAddr;
    pVersionStruct->pfnGetPhysicalDeviceProcAddr = NULL;
    return VK_SUCCESS;
}
