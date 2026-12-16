#pragma once
// Minimal ABI-stable NVIDIA Optical Flow SDK 5.0 (D3D11) and NVML definitions for seek2mp4.
// Loaded dynamically from C:\Windows\System32\nvofapi64.dll and nvml.dll (zero SDK dependency).
#include <stdint.h>
#include <d3d11.h>

#define NVOFAPI __stdcall
typedef int32_t NV_OF_STATUS;
typedef void* NvOFHandle;
typedef void* NvOFGPUBufferHandle;

#define NV_OF_SUCCESS 0
#define NV_OF_API_VERSION_5_0 0x50u
#define NV_OF_API_VERSION_4_0 0x40u
#define NV_OF_API_VERSION_3_0 0x30u

enum NV_OF_MODE {
  NV_OF_MODE_OPTICALFLOW = 1
};
enum NV_OF_PERF_LEVEL {
  NV_OF_PERF_LEVEL_SLOW = 5,
  NV_OF_PERF_LEVEL_MEDIUM = 10,
  NV_OF_PERF_LEVEL_FAST = 20
};
enum NV_OF_OUTPUT_VECTOR_GRID_SIZE {
  NV_OF_OUTPUT_VECTOR_GRID_SIZE_1 = 1,
  NV_OF_OUTPUT_VECTOR_GRID_SIZE_2 = 2,
  NV_OF_OUTPUT_VECTOR_GRID_SIZE_4 = 4
};
enum NV_OF_BUFFER_FORMAT {
  NV_OF_BUFFER_FORMAT_GRAYSCALE8 = 1,
  NV_OF_BUFFER_FORMAT_NV12 = 2,
  NV_OF_BUFFER_FORMAT_ABGR8 = 3,
  NV_OF_BUFFER_FORMAT_SHORT2 = 5
};

struct NV_OF_INIT_PARAMS {
  uint32_t width;
  uint32_t height;
  uint32_t outGridSize;
  uint32_t hintGridSize;
  uint32_t mode;
  uint32_t perfLevel;
  uint32_t enableExternalHints;
  uint32_t enableOutputCost;
  void* hPrivData;
  uint32_t disparityRange;
  uint32_t inputBufferFormat; // byte offset 44 in NVOF SDK 5.0
  uint32_t enableRoi;
  uint32_t predDirection;
  uint32_t enableGlobalFlow;
  uint32_t reserved[8];
};

struct NV_OF_EXECUTE_INPUT_PARAMS {
  NvOFGPUBufferHandle inputFrame;
  NvOFGPUBufferHandle referenceFrame;
  NvOFGPUBufferHandle externalHints;
  uint32_t disableTemporalHints;
  uint32_t padding;
  void* hPrivData;
  uint32_t padding2;
  uint32_t numRois;
  void* roiData;
};

struct NV_OF_EXECUTE_OUTPUT_PARAMS {
  NvOFGPUBufferHandle outputBuffer;
  NvOFGPUBufferHandle outputCostBuffer;
  void* hPrivData;
  NvOFGPUBufferHandle bwdOutputBuffer;
  NvOFGPUBufferHandle bwdOutputCostBuffer;
  NvOFGPUBufferHandle globalFlowBuffer;
};

struct NV_OF_D3D11_API_FUNCTION_LIST {
  NV_OF_STATUS (NVOFAPI* nvCreateOpticalFlowD3D11)(ID3D11Device*, ID3D11DeviceContext*, NvOFHandle*);
  NV_OF_STATUS (NVOFAPI* nvOFInit)(NvOFHandle, const NV_OF_INIT_PARAMS*);
  NV_OF_STATUS (NVOFAPI* nvOFGetSurfaceFormatCountD3D11)(NvOFHandle, uint32_t, uint32_t, uint32_t*);
  NV_OF_STATUS (NVOFAPI* nvOFGetSurfaceFormatD3D11)(NvOFHandle, uint32_t, uint32_t, DXGI_FORMAT*);
  NV_OF_STATUS (NVOFAPI* nvOFRegisterResourceD3D11)(NvOFHandle, ID3D11Resource*, NvOFGPUBufferHandle*);
  NV_OF_STATUS (NVOFAPI* nvOFUnregisterResourceD3D11)(NvOFGPUBufferHandle);
  NV_OF_STATUS (NVOFAPI* nvOFExecute)(NvOFHandle, const NV_OF_EXECUTE_INPUT_PARAMS*, NV_OF_EXECUTE_OUTPUT_PARAMS*);
  NV_OF_STATUS (NVOFAPI* nvOFDestroy)(NvOFHandle);
  NV_OF_STATUS (NVOFAPI* nvOFGetLastError)(NvOFHandle, char*, uint32_t*);
  NV_OF_STATUS (NVOFAPI* nvOFGetCaps)(NvOFHandle, uint32_t, uint32_t*, uint32_t*);
};

typedef NV_OF_STATUS (NVOFAPI* PFN_NvOFGetMaxSupportedApiVersion)(uint32_t*);
typedef NV_OF_STATUS (NVOFAPI* PFN_NvOFAPICreateInstanceD3D11)(uint32_t, NV_OF_D3D11_API_FUNCTION_LIST*);

// Minimal NVML ABI for exact physical NVIDIA GPU enumeration without DXGI hybrid duplicates.
typedef int (*PFN_nvmlInit_v2)();
typedef int (*PFN_nvmlShutdown)();
typedef int (*PFN_nvmlDeviceGetCount_v2)(unsigned int*);
typedef int (*PFN_nvmlDeviceGetHandleByIndex_v2)(unsigned int, void**);
typedef int (*PFN_nvmlDeviceGetName)(void*, char*, unsigned int);
typedef struct nvmlMemory_st {
  unsigned long long total;
  unsigned long long free;
  unsigned long long used;
} nvmlMemory_t;
typedef int (*PFN_nvmlDeviceGetMemoryInfo)(void*, nvmlMemory_t*);
