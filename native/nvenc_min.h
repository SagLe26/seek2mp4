#pragma once
// Minimal ABI-stable NVIDIA NVENC API 11.1 definitions for direct in-process D3D11 NV12 encoding
// via C:\Windows\System32\nvEncodeAPI64.dll (compatible with NVIDIA drivers R470..R570+, API 11.1..13.1+).
#include <stdint.h>
#include <guiddef.h>

#define NVENCAPI __stdcall
#define NVENCAPI_MAJOR_VERSION 11
#define NVENCAPI_MINOR_VERSION 1
#define NVENCAPI_VERSION (NVENCAPI_MAJOR_VERSION | (NVENCAPI_MINOR_VERSION << 24))
#define NVENCAPI_STRUCT_VERSION(ver) ((uint32_t)NVENCAPI_VERSION | ((ver) << 16) | (0x7u << 28))

typedef int32_t NVENCSTATUS;
#define NV_ENC_SUCCESS 0
#define NV_ENC_ERR_NEED_MORE_INPUT 17

typedef void* NV_ENC_INPUT_PTR;
typedef void* NV_ENC_OUTPUT_PTR;
typedef void* NV_ENC_REGISTERED_PTR;

enum NV_ENC_DEVICE_TYPE { NV_ENC_DEVICE_TYPE_DIRECTX = 0 };
enum NV_ENC_INPUT_RESOURCE_TYPE { NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX = 0 };
enum NV_ENC_BUFFER_FORMAT { NV_ENC_BUFFER_FORMAT_NV12 = 1 };
enum NV_ENC_TUNING_INFO { NV_ENC_TUNING_INFO_HIGH_QUALITY = 1, NV_ENC_TUNING_INFO_LOW_LATENCY = 2, NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY = 3 };
enum NV_ENC_PARAMS_RC_MODE { NV_ENC_PARAMS_RC_CONSTQP = 0 };
enum NV_ENC_PIC_STRUCT { NV_ENC_PIC_STRUCT_FRAME = 1 };
enum NV_ENC_PIC_FLAGS {
  NV_ENC_PIC_FLAG_FORCEINTRA = 0x1,
  NV_ENC_PIC_FLAG_FORCEIDR = 0x2,
  NV_ENC_PIC_FLAG_OUTPUT_SPSPPS = 0x4,
  NV_ENC_PIC_FLAG_EOS = 0x8
};

static const GUID NV_ENC_CODEC_H264_GUID =
  { 0x6bc82762, 0x4e63, 0x4ca4, { 0xaa, 0x85, 0x1e, 0x50, 0xf3, 0x21, 0xf6, 0xbf } };
static const GUID NV_ENC_H264_PROFILE_HIGH_GUID =
  { 0xe7cbc309, 0x4f7a, 0x4b89, { 0xaf, 0x2a, 0xd5, 0x37, 0xc9, 0x2b, 0xe3, 0x10 } };
static const GUID NV_ENC_PRESET_P1_GUID =
  { 0xfc0a8d3e, 0x45f8, 0x4cf8, { 0x80, 0xc7, 0x29, 0x88, 0x71, 0x59, 0x0e, 0xbf } };
static const GUID NV_ENC_PRESET_P2_GUID =
  { 0xf581cfb8, 0x88d6, 0x4381, { 0x93, 0xf0, 0xdf, 0x13, 0xf9, 0xc2, 0x7d, 0xab } };
static const GUID NV_ENC_PRESET_P3_GUID =
  { 0x36850110, 0x3a07, 0x441f, { 0x94, 0xd5, 0x36, 0x70, 0x63, 0x1f, 0x91, 0xf6 } };
static const GUID NV_ENC_PRESET_P4_GUID =
  { 0x90a7b826, 0xdf06, 0x4862, { 0xb9, 0xd2, 0xcd, 0x6d, 0x73, 0xa0, 0x86, 0x81 } };
static const GUID NV_ENC_PRESET_P5_GUID =
  { 0x21c6e6b4, 0x297a, 0x4cba, { 0x99, 0x8f, 0xb6, 0xcb, 0xde, 0x72, 0xad, 0xe3 } };
static const GUID NV_ENC_PRESET_P6_GUID =
  { 0x8e75c279, 0x6299, 0x4ab6, { 0x83, 0x02, 0x0b, 0x21, 0x5a, 0x33, 0x5c, 0xf5 } };
static const GUID NV_ENC_PRESET_P7_GUID =
  { 0x84848c12, 0x6f71, 0x4c13, { 0x93, 0x1b, 0x53, 0xe2, 0x83, 0xf5, 0x79, 0x74 } };

struct NV_ENC_QP { uint32_t qpInterP, qpInterB, qpIntra; };

struct NV_ENC_RC_PARAMS {
  uint32_t version, rateControlMode;
  NV_ENC_QP constQP;
  uint32_t averageBitRate, maxBitRate, vbvBufferSize, vbvInitialDelay, flags;
  NV_ENC_QP minQP, maxQP, initialRCQP;
  uint32_t temporallayerIdxMask;
  uint8_t temporalLayerQP[8];
  uint8_t targetQuality, targetQualityLSB;
  uint16_t lookaheadDepth;
  uint32_t lowDelayKeyFrameScale, qpMapMode, multiPass, alphaLayerBitrateRatio;
  uint8_t cbQPIndexOffset, crQPIndexOffset;
  uint16_t reserved2;
  uint32_t reserved[4];
};

struct NV_ENC_CONFIG_H264_VUI_PARAMETERS {
  uint32_t overscanInfoPresentFlag, overscanInfo, videoSignalTypePresentFlag, videoFormat, videoFullRangeFlag;
  uint32_t colourDescriptionPresentFlag, colourPrimaries, transferCharacteristics, colourMatrix;
  uint32_t chromaSampleLocationFlag, chromaSampleLocationTop, chromaSampleLocationBot, bitstreamRestrictionFlag;
  uint32_t reserved[15];
};

struct NV_ENC_CONFIG_H264 {
  uint32_t flags, level, idrPeriod, separateColourPlaneFlag, disableDeblockingFilterIDC, numTemporalLayers, spsId, ppsId;
  uint32_t adaptiveTransformMode, fmoMode, bdirectMode, entropyCodingMode, stereoMode, intraRefreshPeriod, intraRefreshCnt;
  uint32_t maxNumRefFrames, sliceMode, sliceModeData;
  NV_ENC_CONFIG_H264_VUI_PARAMETERS h264VUIParameters;
  uint32_t ltrNumFrames, ltrTrustMode, chromaFormatIDC, maxTemporalLayers, useBFramesAsRef, numRefL0, numRefL1;
  uint32_t reserved1[267];
  void* reserved2[64];
};

union NV_ENC_CODEC_CONFIG {
  NV_ENC_CONFIG_H264 h264Config;
  uint32_t reserved[320];
};

struct NV_ENC_CONFIG {
  uint32_t version;
  GUID profileGUID;
  uint32_t gopLength;
  int32_t frameIntervalP;
  uint32_t monoChromeEncoding, frameFieldMode, mvPrecision;
  NV_ENC_RC_PARAMS rcParams;
  NV_ENC_CODEC_CONFIG encodeCodecConfig;
  uint32_t reserved[278];
  void* reserved2[64];
};

struct NV_ENC_PRESET_CONFIG {
  uint32_t version;
  NV_ENC_CONFIG presetCfg;
  uint32_t reserved1[255];
  void* reserved2[64];
};

struct NV_ENC_INITIALIZE_PARAMS {
  uint32_t version;
  GUID encodeGUID;
  GUID presetGUID;
  uint32_t encodeWidth, encodeHeight, darWidth, darHeight, frameRateNum, frameRateDen, enableEncodeAsync, flags;
  uint32_t privDataSize, reservedPad;
  void* privData;
  NV_ENC_CONFIG* encodeConfig;
  uint32_t maxEncodeWidth, maxEncodeHeight;
  uint32_t maxMEHintCountsPerBlock[8];
  uint32_t tuningInfo, bufferFormat;
  uint32_t reserved[287];
  void* reserved2[64];
};

struct NV_ENC_RECONFIGURE_PARAMS {
  uint32_t version;
  NV_ENC_INITIALIZE_PARAMS reInitEncodeParams;
  uint32_t resetEncoder : 1;
  uint32_t forceIDR : 1;
  uint32_t reservedBitFields : 30;
};

struct NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS {
  uint32_t version, deviceType;
  void* device;
  void* reserved;
  uint32_t apiVersion;
  uint32_t reserved1[253];
  void* reserved2[64];
};

struct NV_ENC_CREATE_BITSTREAM_BUFFER {
  uint32_t version, size, memoryHeap, reserved;
  NV_ENC_OUTPUT_PTR bitstreamBuffer;
  void* bitstreamBufferPtr;
  uint32_t reserved1[58];
  void* reserved2[64];
};

struct NV_ENC_REGISTER_RESOURCE {
  uint32_t version, resourceType, width, height, pitch, subResourceIndex;
  void* resourceToRegister;
  NV_ENC_REGISTERED_PTR registeredResource;
  uint32_t bufferFormat, bufferUsage;
  void* pInputFencePoint;
  uint32_t chromaOffset[2], chromaOffsetIn;
  uint32_t reserved1[244];
  void* reserved2[61];
};

struct NV_ENC_MAP_INPUT_RESOURCE {
  uint32_t version, subResourceIndex;
  void* inputResource;
  NV_ENC_REGISTERED_PTR registeredResource;
  NV_ENC_INPUT_PTR mappedResource;
  uint32_t mappedBufferFmt;
  uint32_t reserved1[251];
  void* reserved2[63];
};

struct NV_ENC_PIC_PARAMS {
  uint32_t version, inputWidth, inputHeight, inputPitch, encodePicFlags, frameIdx;
  uint64_t inputTimeStamp, inputDuration;
  NV_ENC_INPUT_PTR inputBuffer;
  NV_ENC_OUTPUT_PTR outputBitstream;
  void* completionEvent;
  uint32_t bufferFmt, pictureStruct, pictureType;
  uint8_t codecPicParams[1024];
  uint32_t meHintCountsPerBlock[8];
  void* meExternalHints;
  uint32_t reserved1[6];
  void* reserved2[2];
  int8_t* qpDeltaMap;
  uint32_t qpDeltaMapSize, reservedBitFields;
  uint16_t meHintRefPicDist[2];
  uint32_t reserved4;
  NV_ENC_INPUT_PTR alphaBuffer;
  uint32_t reserved3[284];
  void* reserved5[60];
};

struct NV_ENC_LOCK_BITSTREAM {
  uint32_t version, flags;
  NV_ENC_OUTPUT_PTR outputBitstream;
  uint32_t* sliceOffsets;
  uint32_t frameIdx, hwEncodeStatus, numSlices, bitstreamSizeInBytes;
  uint64_t outputTimeStamp, outputDuration;
  void* bitstreamBufferPtr;
  uint32_t pictureType, pictureStruct, frameAvgQP, frameSatd, ltrFrameIdx, ltrFrameBitmap, temporalId;
  uint32_t reserved[12];
  uint32_t intraMBCount, interMBCount;
  int32_t averageMVX, averageMVY;
  uint32_t reserved1[219];
  void* reserved2[64];
};

struct NV_ENCODE_API_FUNCTION_LIST {
  uint32_t version, reserved;
  void* f0[11];
  NVENCSTATUS (NVENCAPI* nvEncInitializeEncoder)(void*, NV_ENC_INITIALIZE_PARAMS*);
  void* f12[2];
  NVENCSTATUS (NVENCAPI* nvEncCreateBitstreamBuffer)(void*, NV_ENC_CREATE_BITSTREAM_BUFFER*);
  NVENCSTATUS (NVENCAPI* nvEncDestroyBitstreamBuffer)(void*, NV_ENC_OUTPUT_PTR);
  NVENCSTATUS (NVENCAPI* nvEncEncodePicture)(void*, NV_ENC_PIC_PARAMS*);
  NVENCSTATUS (NVENCAPI* nvEncLockBitstream)(void*, NV_ENC_LOCK_BITSTREAM*);
  NVENCSTATUS (NVENCAPI* nvEncUnlockBitstream)(void*, NV_ENC_OUTPUT_PTR);
  void* f19[6];
  NVENCSTATUS (NVENCAPI* nvEncMapInputResource)(void*, NV_ENC_MAP_INPUT_RESOURCE*);
  NVENCSTATUS (NVENCAPI* nvEncUnmapInputResource)(void*, NV_ENC_INPUT_PTR);
  NVENCSTATUS (NVENCAPI* nvEncDestroyEncoder)(void*);
  void* f28;
  NVENCSTATUS (NVENCAPI* nvEncOpenEncodeSessionEx)(NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS*, void**);
  NVENCSTATUS (NVENCAPI* nvEncRegisterResource)(void*, NV_ENC_REGISTER_RESOURCE*);
  NVENCSTATUS (NVENCAPI* nvEncUnregisterResource)(void*, NV_ENC_REGISTERED_PTR);
  NVENCSTATUS (NVENCAPI* nvEncReconfigureEncoder)(void*, NV_ENC_RECONFIGURE_PARAMS*);
  void* f33[4];
  const char* (NVENCAPI* nvEncGetLastErrorString)(void*);
  void* f38;
  NVENCSTATUS (NVENCAPI* nvEncGetEncodePresetConfigEx)(void*, GUID, GUID, uint32_t, NV_ENC_PRESET_CONFIG*);
  void* f40;
  void* reserved2[279];
};

typedef NVENCSTATUS (NVENCAPI* PFN_NvEncodeAPICreateInstance)(NV_ENCODE_API_FUNCTION_LIST*);
typedef NVENCSTATUS (NVENCAPI* PFN_NvEncodeAPIGetMaxSupportedVersion)(uint32_t*);
