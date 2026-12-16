#include "StintIOSurface.h"

#if PLATFORM_MAC

#include "IMetalDynamicRHI.h"
#import <CoreVideo/CoreVideo.h>
#import <IOSurface/IOSurface.h>
#import <Metal/Metal.h>

FStintIOSurfaceRing::~FStintIOSurfaceRing()
{
    Release();
}

bool FStintIOSurfaceRing::Attach(const uint32 InSurfaceIDs[SlotCount], uint32 InWidth, uint32 InHeight)
{
    if (bAttached && Width == InWidth && Height == InHeight &&
        SurfaceIDs[0] == InSurfaceIDs[0] && SurfaceIDs[1] == InSurfaceIDs[1] && SurfaceIDs[2] == InSurfaceIDs[2])
    {
        return true;
    }

    Release();

    if (!IsRHIMetal() || InWidth == 0 || InHeight == 0)
    {
        return false;
    }
    for (int32 i = 0; i < SlotCount; ++i)
    {
        if (InSurfaceIDs[i] == 0)
        {
            return false;
        }
    }

    IMetalDynamicRHI* MetalRHI = GetIMetalDynamicRHI();
    MTL::Device* CppDevice = MetalRHI ? MetalRHI->RHIGetDevice() : nullptr;
    id<MTLDevice> Device = (__bridge id<MTLDevice>)CppDevice;
    if (!Device)
    {
        return false;
    }

    CVMetalTextureCacheRef Cache = nullptr;
    if (CVMetalTextureCacheCreate(kCFAllocatorDefault, nullptr, Device, nullptr, &Cache) != kCVReturnSuccess || !Cache)
    {
        UE_LOG(LogTemp, Warning, TEXT("[Stint] Failed to create CVMetalTextureCache"));
        return false;
    }
    TextureCache = Cache;

    for (int32 i = 0; i < SlotCount; ++i)
    {
        IOSurfaceRef Surf = IOSurfaceLookup(static_cast<IOSurfaceID>(InSurfaceIDs[i]));
        if (!Surf)
        {
            UE_LOG(LogTemp, Warning, TEXT("[Stint] IOSurfaceLookup(%u) failed, falling back to mmap"), InSurfaceIDs[i]);
            Release();
            return false;
        }
        Surfaces[i] = Surf;

        CVPixelBufferRef PixBuf = nullptr;
        if (CVPixelBufferCreateWithIOSurface(kCFAllocatorDefault, Surf, nullptr, &PixBuf) != kCVReturnSuccess || !PixBuf)
        {
            UE_LOG(LogTemp, Warning, TEXT("[Stint] CVPixelBufferCreateWithIOSurface(%u) failed"), InSurfaceIDs[i]);
            Release();
            return false;
        }
        PixelBuffers[i] = PixBuf;

        CVMetalTextureRef CVTex = nullptr;
        CVReturn Ret = CVMetalTextureCacheCreateTextureFromImage(
            kCFAllocatorDefault,
            Cache,
            PixBuf,
            nullptr,
            MTLPixelFormatBGRA8Unorm,
            InWidth,
            InHeight,
            0,
            &CVTex
        );
        if (Ret != kCVReturnSuccess || !CVTex)
        {
            UE_LOG(LogTemp, Warning, TEXT("[Stint] CVMetalTextureCacheCreateTextureFromImage(%u) failed (%d)"), InSurfaceIDs[i], int32(Ret));
            Release();
            return false;
        }
        CVTextures[i] = CVTex;

        FTextureRHIRef RHITex = MetalRHI->RHICreateTexture2DFromCVMetalTexture(
            PF_B8G8R8A8,
            TexCreate_RenderTargetable | TexCreate_ShaderResource,
            FClearValueBinding::None,
            CVTex
        );
        if (!RHITex.IsValid())
        {
            UE_LOG(LogTemp, Warning, TEXT("[Stint] RHICreateTexture2DFromCVMetalTexture(%u) failed"), InSurfaceIDs[i]);
            Release();
            return false;
        }
        RHITextures[i] = RHITex;
        SurfaceIDs[i] = InSurfaceIDs[i];
    }

    Width = InWidth;
    Height = InHeight;
    bAttached = true;
    UE_LOG(LogTemp, Display, TEXT("[Stint] Attached zero-copy IOSurface Metal ring (%u, %u, %u) %ux%u"),
           SurfaceIDs[0], SurfaceIDs[1], SurfaceIDs[2], Width, Height);
    return true;
}

void FStintIOSurfaceRing::Release()
{
    for (int32 i = 0; i < SlotCount; ++i)
    {
        RHITextures[i].SafeRelease();
        if (CVTextures[i])
        {
            CFRelease(static_cast<CFTypeRef>(CVTextures[i]));
            CVTextures[i] = nullptr;
        }
        if (PixelBuffers[i])
        {
            CFRelease(static_cast<CFTypeRef>(PixelBuffers[i]));
            PixelBuffers[i] = nullptr;
        }
        if (Surfaces[i])
        {
            CFRelease(static_cast<CFTypeRef>(Surfaces[i]));
            Surfaces[i] = nullptr;
        }
        SurfaceIDs[i] = 0;
    }
    if (TextureCache)
    {
        CFRelease(static_cast<CFTypeRef>(TextureCache));
        TextureCache = nullptr;
    }
    Width = 0;
    Height = 0;
    bAttached = false;
}

#endif
