#pragma once

#include "CoreMinimal.h"
#include "RHI.h"

#if PLATFORM_MAC

/**
 * Zero-copy triple-buffered IOSurface -> CVMetalTexture -> FRHITexture ring.
 * Allows UE5's Metal RHI to GPU-blit the rendered viewport directly into a
 * Swift-owned IOSurface without GPU->CPU readback or main-thread pixel copies.
 */
class FStintIOSurfaceRing
{
public:
    static constexpr int32 SlotCount = 3;

    FStintIOSurfaceRing() = default;
    ~FStintIOSurfaceRing();

    /** Bind to 3 Swift-created global IOSurfaceIDs for the given BGRA8 dimensions. */
    bool Attach(const uint32 InSurfaceIDs[SlotCount], uint32 InWidth, uint32 InHeight);

    /** Release all RHI textures, CVMetalTexture refs, and IOSurface refs. */
    void Release();

    bool IsAttached() const { return bAttached; }
    uint32 GetSurfaceID(int32 Slot) const { return SurfaceIDs[Slot % SlotCount]; }
    FRHITexture* GetRHITexture(int32 Slot) const { return RHITextures[Slot % SlotCount].GetReference(); }

private:
    bool bAttached = false;
    uint32 Width = 0;
    uint32 Height = 0;
    uint32 SurfaceIDs[SlotCount] = { 0, 0, 0 };
    void* TextureCache = nullptr;                 // CVMetalTextureCacheRef
    void* Surfaces[SlotCount] = {};               // IOSurfaceRef
    void* PixelBuffers[SlotCount] = {};           // CVPixelBufferRef
    void* CVTextures[SlotCount] = {};             // CVMetalTextureRef
    FTextureRHIRef RHITextures[SlotCount];
};

#endif
