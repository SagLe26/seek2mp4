// Minimal runtime-loaded declarations for AMD Advanced Media Framework (AMF) H.264 encoding.
// Taken from AMD's official public AMF headers (MIT license) at github.com/GPUOpen-LibrariesAndSDKs/AMF.
// No SDK build or link dependency: amfrt64.dll is loaded with LoadLibraryW at run time on AMD GPUs.
//
// Notice Regarding Standards.  AMD does not provide a license or sublicense to
// any Intellectual Property Rights relating to any standards, including but not
// limited to any audio and/or video codec technologies such as MPEG-2, MPEG-4;
// AVC/H.264; HEVC/H.265; AAC decode/FFMPEG; AAC encode/FFMPEG; VC-1; and MP3
// (collectively, the "Media Technologies"). For clarity, you will pay any
// royalties due for such third party technologies, which may include the Media
// Technologies that are owed as a result of AMD providing the Software to you.
//
// MIT license
//
// Copyright (c) 2017-2024 Advanced Micro Devices, Inc. All rights reserved.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.  IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

#pragma once

#include <stdint.h>
#include <stddef.h>

#define AMF_STD_CALL __stdcall
#define AMF_CDECL_CALL __cdecl
#define AMF_NO_VTABLE __declspec(novtable)

#define AMF_MAKE_FULL_VERSION(VERSION_MAJOR, VERSION_MINOR, VERSION_RELEASE, VERSION_BUILD_NUM) \
  (((amf_uint64)(VERSION_MAJOR) << 48ull) | ((amf_uint64)(VERSION_MINOR) << 32ull) | \
   ((amf_uint64)(VERSION_RELEASE) << 16ull) | (amf_uint64)(VERSION_BUILD_NUM))

#define AMF_FULL_VERSION AMF_MAKE_FULL_VERSION(1, 5, 3, 0)
#define AMF_MIN_INIT_VERSION AMF_MAKE_FULL_VERSION(1, 4, 0, 0)

typedef int64_t amf_int64;
typedef int32_t amf_int32;
typedef uint64_t amf_uint64;
typedef uint32_t amf_uint32;
typedef uint8_t amf_uint8;
typedef size_t amf_size;
typedef void* amf_handle;
typedef double amf_double;
typedef float amf_float;
typedef bool amf_bool;
typedef long amf_long;
typedef unsigned int amf_uint;
typedef amf_int64 amf_pts;
typedef amf_uint32 amf_flags;

namespace amf {

typedef struct AMFGuid {
  amf_uint32 data1;
  uint16_t data2;
  uint16_t data3;
  amf_uint8 data41;
  amf_uint8 data42;
  amf_uint8 data43;
  amf_uint8 data44;
  amf_uint8 data45;
  amf_uint8 data46;
  amf_uint8 data47;
  amf_uint8 data48;
  AMFGuid(amf_uint32 d1, uint16_t d2, uint16_t d3,
          amf_uint8 d41, amf_uint8 d42, amf_uint8 d43, amf_uint8 d44,
          amf_uint8 d45, amf_uint8 d46, amf_uint8 d47, amf_uint8 d48)
    : data1(d1), data2(d2), data3(d3),
      data41(d41), data42(d42), data43(d43), data44(d44),
      data45(d45), data46(d46), data47(d47), data48(d48) {}
} AMFGuid;

typedef struct AMFRect { amf_int32 left, top, right, bottom; } AMFRect;
typedef struct AMFSize { amf_int32 width, height; } AMFSize;
typedef struct AMFPoint { amf_int32 x, y; } AMFPoint;
typedef struct AMFFloatPoint2D { amf_float x, y; } AMFFloatPoint2D;
typedef struct AMFFloatSize { amf_float width, height; } AMFFloatSize;
typedef struct AMFFloatPoint3D { amf_float x, y, z; } AMFFloatPoint3D;
typedef struct AMFFloatVector4D { amf_float x, y, z, w; } AMFFloatVector4D;
typedef struct AMFRate { amf_uint32 num, den; } AMFRate;
typedef struct AMFRatio { amf_uint32 num, den; } AMFRatio;

#pragma pack(push, 1)
typedef struct AMFColor {
  union {
    struct { amf_uint8 r, g, b, a; };
    amf_uint32 rgba;
  };
} AMFColor;
#pragma pack(pop)

enum AMF_RESULT {
  AMF_OK = 0,
  AMF_FAIL,
  AMF_UNEXPECTED,
  AMF_ACCESS_DENIED,
  AMF_INVALID_ARG,
  AMF_OUT_OF_RANGE,
  AMF_OUT_OF_MEMORY,
  AMF_INVALID_POINTER,
  AMF_NO_INTERFACE,
  AMF_NOT_IMPLEMENTED,
  AMF_NOT_SUPPORTED,
  AMF_NOT_FOUND,
  AMF_ALREADY_INITIALIZED,
  AMF_NOT_INITIALIZED,
  AMF_INVALID_FORMAT,
  AMF_WRONG_STATE,
  AMF_FILE_NOT_OPEN,
  AMF_NO_DEVICE,
  AMF_DIRECTX_FAILED,
  AMF_OPENCL_FAILED,
  AMF_GLX_FAILED,
  AMF_XV_FAILED,
  AMF_ALSA_FAILED,
  AMF_EOF,
  AMF_REPEAT,
  AMF_INPUT_FULL,
};

enum AMF_VARIANT_TYPE {
  AMF_VARIANT_EMPTY = 0,
  AMF_VARIANT_BOOL = 1,
  AMF_VARIANT_INT64 = 2,
  AMF_VARIANT_DOUBLE = 3,
  AMF_VARIANT_RECT = 4,
  AMF_VARIANT_SIZE = 5,
  AMF_VARIANT_POINT = 6,
  AMF_VARIANT_RATE = 7,
  AMF_VARIANT_RATIO = 8,
  AMF_VARIANT_COLOR = 9,
  AMF_VARIANT_STRING = 10,
  AMF_VARIANT_WSTRING = 11,
  AMF_VARIANT_INTERFACE = 12,
  AMF_VARIANT_FLOAT = 13,
  AMF_VARIANT_FLOAT_SIZE = 14,
  AMF_VARIANT_FLOAT_POINT2D = 15,
  AMF_VARIANT_FLOAT_POINT3D = 16,
  AMF_VARIANT_FLOAT_VECTOR4D = 17
};

class AMFInterface;
class AMFPropertyStorageObserver;
class AMFPropertyInfo;
class AMFDataAllocatorCB;
class AMFComponentOptimizationCallback;
class AMFBufferObserver;
class AMFSurfaceObserver;
class AMFPlane;
class AMFCaps;
class AMFContext;
class AMFDebug;
class AMFTrace;
class AMFPrograms;
class AMFCompute;
class AMFComputeDevice;
class AMFComputeFactory;
class AMFAudioBuffer;

typedef struct AMFVariantStruct {
  AMF_VARIANT_TYPE type;
  union {
    amf_bool boolValue;
    amf_int64 int64Value;
    amf_double doubleValue;
    char* stringValue;
    wchar_t* wstringValue;
    AMFInterface* pInterface;
    AMFRect rectValue;
    AMFSize sizeValue;
    AMFPoint pointValue;
    AMFRate rateValue;
    AMFRatio ratioValue;
    AMFColor colorValue;
    amf_float floatValue;
    AMFFloatSize floatSizeValue;
    AMFFloatPoint2D floatPoint2DValue;
    AMFFloatPoint3D floatPoint3DValue;
    AMFFloatVector4D floatVector4DValue;
  };
} AMFVariantStruct;

static inline AMFVariantStruct amf_var_bool(amf_bool v) { AMFVariantStruct s = {}; s.type = AMF_VARIANT_BOOL; s.boolValue = v; return s; }
static inline AMFVariantStruct amf_var_int64(amf_int64 v) { AMFVariantStruct s = {}; s.type = AMF_VARIANT_INT64; s.int64Value = v; return s; }
static inline AMFVariantStruct amf_var_size(amf_int32 w, amf_int32 h) { AMFVariantStruct s = {}; s.type = AMF_VARIANT_SIZE; s.sizeValue = { w, h }; return s; }
static inline AMFVariantStruct amf_var_rate(amf_uint32 num, amf_uint32 den) { AMFVariantStruct s = {}; s.type = AMF_VARIANT_RATE; s.rateValue = { num, den }; return s; }

enum AMF_SURFACE_FORMAT {
  AMF_SURFACE_UNKNOWN = 0,
  AMF_SURFACE_NV12 = 1,
};

enum AMF_DATA_TYPE { AMF_DATA_BUFFER = 0, AMF_DATA_SURFACE = 1 };

enum AMF_MEMORY_TYPE {
  AMF_MEMORY_UNKNOWN = 0,
  AMF_MEMORY_HOST = 1,
  AMF_MEMORY_DX9 = 2,
  AMF_MEMORY_DX11 = 3,
};

enum AMF_DX_VERSION {
  AMF_DX9 = 90,
  AMF_DX9_EX = 91,
  AMF_DX11_0 = 110,
  AMF_DX11_1 = 111,
  AMF_DX12 = 120,
};

enum AMF_PLANE_TYPE { AMF_PLANE_PACKED = 0 };
enum AMF_FRAME_TYPE { AMF_FRAME_STEREO_FLAG = 0x10000000 };
enum AMF_AUDIO_FORMAT { AMFAF_UNKNOWN = -1 };

class AMF_NO_VTABLE AMFInterface {
public:
  virtual amf_long AMF_STD_CALL Acquire() = 0;
  virtual amf_long AMF_STD_CALL Release() = 0;
  virtual AMF_RESULT AMF_STD_CALL QueryInterface(const AMFGuid& interfaceID, void** ppInterface) = 0;
};

class AMF_NO_VTABLE AMFPropertyStorage : public AMFInterface {
public:
  virtual AMF_RESULT AMF_STD_CALL SetProperty(const wchar_t* name, AMFVariantStruct value) = 0;
  virtual AMF_RESULT AMF_STD_CALL GetProperty(const wchar_t* name, AMFVariantStruct* pValue) const = 0;
  virtual amf_bool AMF_STD_CALL HasProperty(const wchar_t* name) const = 0;
  virtual amf_size AMF_STD_CALL GetPropertyCount() const = 0;
  virtual AMF_RESULT AMF_STD_CALL GetPropertyAt(amf_size index, wchar_t* name, amf_size nameSize, AMFVariantStruct* pValue) const = 0;
  virtual AMF_RESULT AMF_STD_CALL Clear() = 0;
  virtual AMF_RESULT AMF_STD_CALL AddTo(AMFPropertyStorage* pDest, amf_bool overwrite, amf_bool deep) const = 0;
  virtual AMF_RESULT AMF_STD_CALL CopyTo(AMFPropertyStorage* pDest, amf_bool deep) const = 0;
  virtual void AMF_STD_CALL AddObserver(AMFPropertyStorageObserver* pObserver) = 0;
  virtual void AMF_STD_CALL RemoveObserver(AMFPropertyStorageObserver* pObserver) = 0;
};

// MSVC places overloaded virtual methods in the vtable in reverse declaration order, matching
// AMD's official PropertyStorageEx.h (#if defined(_MSC_VER) || !defined(_WIN32)).
class AMF_NO_VTABLE AMFPropertyStorageEx : public AMFPropertyStorage {
public:
  virtual amf_size AMF_STD_CALL GetPropertiesInfoCount() const = 0;
#if defined(_MSC_VER) || !defined(_WIN32)
  virtual AMF_RESULT AMF_STD_CALL GetPropertyInfo(amf_size index, const AMFPropertyInfo** ppInfo) const = 0;
  virtual AMF_RESULT AMF_STD_CALL GetPropertyInfo(const wchar_t* name, const AMFPropertyInfo** ppInfo) const = 0;
#else
  virtual AMF_RESULT AMF_STD_CALL GetPropertyInfo(const wchar_t* name, const AMFPropertyInfo** ppInfo) const = 0;
  virtual AMF_RESULT AMF_STD_CALL GetPropertyInfo(amf_size index, const AMFPropertyInfo** ppInfo) const = 0;
#endif
  virtual AMF_RESULT AMF_STD_CALL ValidateProperty(const wchar_t* name, AMFVariantStruct value, AMFVariantStruct* pOutValidated) const = 0;
};

class AMF_NO_VTABLE AMFData : public AMFPropertyStorage {
public:
  virtual AMF_MEMORY_TYPE AMF_STD_CALL GetMemoryType() = 0;
  virtual AMF_RESULT AMF_STD_CALL Duplicate(AMF_MEMORY_TYPE type, AMFData** ppData) = 0;
  virtual AMF_RESULT AMF_STD_CALL Convert(AMF_MEMORY_TYPE type) = 0;
  virtual AMF_RESULT AMF_STD_CALL Interop(AMF_MEMORY_TYPE type) = 0;
  virtual AMF_DATA_TYPE AMF_STD_CALL GetDataType() = 0;
  virtual amf_bool AMF_STD_CALL IsReusable() = 0;
  virtual void AMF_STD_CALL SetPts(amf_pts pts) = 0;
  virtual amf_pts AMF_STD_CALL GetPts() = 0;
  virtual void AMF_STD_CALL SetDuration(amf_pts duration) = 0;
  virtual amf_pts AMF_STD_CALL GetDuration() = 0;
};

class AMF_NO_VTABLE AMFBuffer : public AMFData {
public:
  static inline const AMFGuid& IID() {
    static const AMFGuid iid(0xb04b7248, 0xb6f0, 0x4321, 0xb6, 0x91, 0xba, 0xa4, 0x74, 0xf, 0x9f, 0xcb);
    return iid;
  }
  virtual AMF_RESULT AMF_STD_CALL SetSize(amf_size newSize) = 0;
  virtual amf_size AMF_STD_CALL GetSize() = 0;
  virtual void* AMF_STD_CALL GetNative() = 0;
  virtual void AMF_STD_CALL AddObserver(AMFBufferObserver* pObserver) = 0;
  virtual void AMF_STD_CALL RemoveObserver(AMFBufferObserver* pObserver) = 0;
};

class AMF_NO_VTABLE AMFSurface : public AMFData {
public:
  virtual AMF_SURFACE_FORMAT AMF_STD_CALL GetFormat() = 0;
  virtual amf_size AMF_STD_CALL GetPlanesCount() = 0;
  virtual AMFPlane* AMF_STD_CALL GetPlaneAt(amf_size index) = 0;
  virtual AMFPlane* AMF_STD_CALL GetPlane(AMF_PLANE_TYPE type) = 0;
  virtual AMF_FRAME_TYPE AMF_STD_CALL GetFrameType() = 0;
  virtual void AMF_STD_CALL SetFrameType(AMF_FRAME_TYPE type) = 0;
  virtual AMF_RESULT AMF_STD_CALL SetCrop(amf_int32 x, amf_int32 y, amf_int32 width, amf_int32 height) = 0;
  virtual AMF_RESULT AMF_STD_CALL CopySurfaceRegion(AMFSurface* pDest, amf_int32 dstX, amf_int32 dstY, amf_int32 srcX, amf_int32 srcY, amf_int32 width, amf_int32 height) = 0;
  virtual void AMF_STD_CALL AddObserver(AMFSurfaceObserver* pObserver) = 0;
  virtual void AMF_STD_CALL RemoveObserver(AMFSurfaceObserver* pObserver) = 0;
};

class AMF_NO_VTABLE AMFContext : public AMFPropertyStorage {
public:
  virtual AMF_RESULT AMF_STD_CALL Terminate() = 0;
  virtual AMF_RESULT AMF_STD_CALL InitDX9(void* pDX9Device) = 0;
  virtual void* AMF_STD_CALL GetDX9Device(AMF_DX_VERSION dxVersionRequired = AMF_DX9) = 0;
  virtual AMF_RESULT AMF_STD_CALL LockDX9() = 0;
  virtual AMF_RESULT AMF_STD_CALL UnlockDX9() = 0;
  virtual AMF_RESULT AMF_STD_CALL InitDX11(void* pDX11Device, AMF_DX_VERSION dxVersionRequired = AMF_DX11_0) = 0;
  virtual void* AMF_STD_CALL GetDX11Device(AMF_DX_VERSION dxVersionRequired = AMF_DX11_0) = 0;
  virtual AMF_RESULT AMF_STD_CALL LockDX11() = 0;
  virtual AMF_RESULT AMF_STD_CALL UnlockDX11() = 0;
  virtual AMF_RESULT AMF_STD_CALL InitOpenCL(void* pCommandQueue = nullptr) = 0;
  virtual void* AMF_STD_CALL GetOpenCLContext() = 0;
  virtual void* AMF_STD_CALL GetOpenCLCommandQueue() = 0;
  virtual void* AMF_STD_CALL GetOpenCLDeviceID() = 0;
  virtual AMF_RESULT AMF_STD_CALL GetOpenCLComputeFactory(AMFComputeFactory** ppFactory) = 0;
  virtual AMF_RESULT AMF_STD_CALL InitOpenCLEx(AMFComputeDevice* pDevice) = 0;
  virtual AMF_RESULT AMF_STD_CALL LockOpenCL() = 0;
  virtual AMF_RESULT AMF_STD_CALL UnlockOpenCL() = 0;
  virtual AMF_RESULT AMF_STD_CALL InitOpenGL(amf_handle hOpenGLContext, amf_handle hWindow, amf_handle hDC) = 0;
  virtual amf_handle AMF_STD_CALL GetOpenGLContext() = 0;
  virtual amf_handle AMF_STD_CALL GetOpenGLDrawable() = 0;
  virtual AMF_RESULT AMF_STD_CALL LockOpenGL() = 0;
  virtual AMF_RESULT AMF_STD_CALL UnlockOpenGL() = 0;
  virtual AMF_RESULT AMF_STD_CALL InitXV(void* pXVDevice) = 0;
  virtual void* AMF_STD_CALL GetXVDevice() = 0;
  virtual AMF_RESULT AMF_STD_CALL LockXV() = 0;
  virtual AMF_RESULT AMF_STD_CALL UnlockXV() = 0;
  virtual AMF_RESULT AMF_STD_CALL InitGralloc(void* pGrallocDevice) = 0;
  virtual void* AMF_STD_CALL GetGrallocDevice() = 0;
  virtual AMF_RESULT AMF_STD_CALL LockGralloc() = 0;
  virtual AMF_RESULT AMF_STD_CALL UnlockGralloc() = 0;
  virtual AMF_RESULT AMF_STD_CALL AllocBuffer(AMF_MEMORY_TYPE type, amf_size size, AMFBuffer** ppBuffer) = 0;
  virtual AMF_RESULT AMF_STD_CALL AllocSurface(AMF_MEMORY_TYPE type, AMF_SURFACE_FORMAT format, amf_int32 width, amf_int32 height, AMFSurface** ppSurface) = 0;
  virtual AMF_RESULT AMF_STD_CALL AllocAudioBuffer(AMF_MEMORY_TYPE type, AMF_AUDIO_FORMAT format, amf_int32 samples, amf_int32 sampleRate, amf_int32 channels, AMFAudioBuffer** ppAudioBuffer) = 0;
  virtual AMF_RESULT AMF_STD_CALL CreateBufferFromHostNative(void* pHostBuffer, amf_size size, AMFBuffer** ppBuffer, AMFBufferObserver* pObserver) = 0;
  virtual AMF_RESULT AMF_STD_CALL CreateSurfaceFromHostNative(AMF_SURFACE_FORMAT format, amf_int32 width, amf_int32 height, amf_int32 hPitch, amf_int32 vPitch, void* pData, AMFSurface** ppSurface, AMFSurfaceObserver* pObserver) = 0;
  virtual AMF_RESULT AMF_STD_CALL CreateSurfaceFromDX9Native(void* pDX9Surface, AMFSurface** ppSurface, AMFSurfaceObserver* pObserver) = 0;
  virtual AMF_RESULT AMF_STD_CALL CreateSurfaceFromDX11Native(void* pDX11Surface, AMFSurface** ppSurface, AMFSurfaceObserver* pObserver) = 0;
  virtual AMF_RESULT AMF_STD_CALL CreateSurfaceFromOpenGLNative(AMF_SURFACE_FORMAT format, amf_handle hGLTextureID, AMFSurface** ppSurface, AMFSurfaceObserver* pObserver) = 0;
  virtual AMF_RESULT AMF_STD_CALL CreateSurfaceFromGrallocNative(amf_handle hGrallocSurface, AMFSurface** ppSurface, AMFSurfaceObserver* pObserver) = 0;
  virtual AMF_RESULT AMF_STD_CALL CreateSurfaceFromOpenCLNative(AMF_SURFACE_FORMAT format, amf_int32 width, amf_int32 height, void** pClPlanes, AMFSurface** ppSurface, AMFSurfaceObserver* pObserver) = 0;
  virtual AMF_RESULT AMF_STD_CALL CreateBufferFromOpenCLNative(void* pCLBuffer, amf_size size, AMFBuffer** ppBuffer) = 0;
  virtual AMF_RESULT AMF_STD_CALL GetCompute(AMF_MEMORY_TYPE eMemType, AMFCompute** ppCompute) = 0;
};

class AMF_NO_VTABLE AMFComponent : public AMFPropertyStorageEx {
public:
  virtual AMF_RESULT AMF_STD_CALL Init(AMF_SURFACE_FORMAT format, amf_int32 width, amf_int32 height) = 0;
  virtual AMF_RESULT AMF_STD_CALL ReInit(amf_int32 width, amf_int32 height) = 0;
  virtual AMF_RESULT AMF_STD_CALL Terminate() = 0;
  virtual AMF_RESULT AMF_STD_CALL Drain() = 0;
  virtual AMF_RESULT AMF_STD_CALL Flush() = 0;
  virtual AMF_RESULT AMF_STD_CALL SubmitInput(AMFData* pData) = 0;
  virtual AMF_RESULT AMF_STD_CALL QueryOutput(AMFData** ppData) = 0;
  virtual AMFContext* AMF_STD_CALL GetContext() = 0;
  virtual AMF_RESULT AMF_STD_CALL SetOutputDataAllocatorCB(AMFDataAllocatorCB* callback) = 0;
  virtual AMF_RESULT AMF_STD_CALL GetCaps(AMFCaps** ppCaps) = 0;
  virtual AMF_RESULT AMF_STD_CALL Optimize(AMFComponentOptimizationCallback* pCallback) = 0;
};

class AMF_NO_VTABLE AMFFactory {
public:
  virtual AMF_RESULT AMF_STD_CALL CreateContext(AMFContext** ppContext) = 0;
  virtual AMF_RESULT AMF_STD_CALL CreateComponent(AMFContext* pContext, const wchar_t* id, AMFComponent** ppComponent) = 0;
  virtual AMF_RESULT AMF_STD_CALL SetCacheFolder(const wchar_t* path) = 0;
  virtual const wchar_t* AMF_STD_CALL GetCacheFolder() = 0;
  virtual AMF_RESULT AMF_STD_CALL GetDebug(AMFDebug** ppDebug) = 0;
  virtual AMF_RESULT AMF_STD_CALL GetTrace(AMFTrace** ppTrace) = 0;
  virtual AMF_RESULT AMF_STD_CALL GetPrograms(AMFPrograms** ppPrograms) = 0;
};

} // namespace amf

#define AMF_INIT_FUNCTION_NAME "AMFInit"
typedef amf::AMF_RESULT (AMF_CDECL_CALL *AMFInit_Fn)(amf_uint64 version, amf::AMFFactory** ppFactory);

#define AMFVideoEncoderVCE_AVC L"AMFVideoEncoderVCE_AVC"

// Color space enums (components/ColorSpace.h)
#define AMF_VIDEO_CONVERTER_COLOR_PROFILE_709 1
#define AMF_COLOR_PRIMARIES_BT709 1
#define AMF_COLOR_TRANSFER_CHARACTERISTIC_BT709 1
#define AMF_COLOR_MATRIX_COEFF_BT_709 1

// VideoEncoderVCE enums (components/VideoEncoderVCE.h)
#define AMF_VIDEO_ENCODER_USAGE_TRANSCODING 0
#define AMF_VIDEO_ENCODER_PROFILE_HIGH 100
#define AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD_CONSTANT_QP 0
#define AMF_VIDEO_ENCODER_QUALITY_PRESET_BALANCED 0
#define AMF_VIDEO_ENCODER_QUALITY_PRESET_SPEED 1
#define AMF_VIDEO_ENCODER_QUALITY_PRESET_QUALITY 2
#define AMF_VIDEO_ENCODER_CABAC 1
#define AMF_VIDEO_ENCODER_OUTPUT_DATA_TYPE_IDR 0

// VideoEncoderVCE property names (components/VideoEncoderVCE.h)
#define AMF_VIDEO_ENCODER_FRAMESIZE L"FrameSize"
#define AMF_VIDEO_ENCODER_FRAMERATE L"FrameRate"
#define AMF_VIDEO_ENCODER_USAGE L"Usage"
#define AMF_VIDEO_ENCODER_PROFILE L"Profile"
#define AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD L"RateControlMethod"
#define AMF_VIDEO_ENCODER_QUALITY_PRESET L"QualityPreset"
#define AMF_VIDEO_ENCODER_QP_I L"QPI"
#define AMF_VIDEO_ENCODER_QP_P L"QPP"
#define AMF_VIDEO_ENCODER_B_PIC_PATTERN L"BPicturesPattern"
#define AMF_VIDEO_ENCODER_IDR_PERIOD L"IDRPeriod"
#define AMF_VIDEO_ENCODER_CABAC_ENABLE L"CABACEnable"
#define AMF_VIDEO_ENCODER_INPUT_FULL_RANGE_COLOR L"InputFullRangeColor"
#define AMF_VIDEO_ENCODER_OUTPUT_FULL_RANGE_COLOR L"FullRangeColor"
#define AMF_VIDEO_ENCODER_INPUT_COLOR_PROFILE L"InColorProfile"
#define AMF_VIDEO_ENCODER_OUTPUT_COLOR_PROFILE L"OutColorProfile"
#define AMF_VIDEO_ENCODER_INPUT_TRANSFER_CHARACTERISTIC L"InColorTransferChar"
#define AMF_VIDEO_ENCODER_OUTPUT_TRANSFER_CHARACTERISTIC L"OutColorTransferChar"
#define AMF_VIDEO_ENCODER_INPUT_COLOR_PRIMARIES L"InColorPrimaries"
#define AMF_VIDEO_ENCODER_OUTPUT_COLOR_PRIMARIES L"OutColorPrimaries"
#define AMF_VIDEO_ENCODER_INPUT_MATRIX_COEFF L"InMatrixCoeff"
#define AMF_VIDEO_ENCODER_OUTPUT_MATRIX_COEFF L"OutMatrixCoeff"
#define AMF_VIDEO_ENCODER_OUTPUT_DATA_TYPE L"OutputDataType"
#define AMF_VIDEO_ENCODER_QUERY_TIMEOUT L"QueryTimeout"
#define AMF_VIDEO_ENCODER_CAP_QUERY_TIMEOUT_SUPPORT L"QueryTimeoutSupport"
