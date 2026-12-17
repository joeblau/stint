#include "StintMode.h"
#include "StintContact.h"
#include "StintIOSurface.h"
#include "Camera/CameraActor.h"
#include "Camera/CameraComponent.h"
#include "Camera/PlayerCameraManager.h"
#include "Components/StaticMeshComponent.h"
#include "Components/InstancedStaticMeshComponent.h"
#include "Components/HierarchicalInstancedStaticMeshComponent.h"
#include "Engine/StaticMesh.h"
#include "Materials/MaterialInstanceDynamic.h"
#include "UObject/ConstructorHelpers.h"
#include "Engine/Engine.h"
#include "Engine/GameViewportClient.h"
#include "Engine/StaticMeshActor.h"
#include "Engine/World.h"
#include "EngineUtils.h"
#include "RenderUtils.h"
#include "DataDrivenShaderPlatformInfo.h"
#include "GameFramework/PlayerController.h"
#include "HAL/IConsoleManager.h"
#include "Kismet/GameplayStatics.h"
#include "Materials/MaterialInterface.h"
#include "Misc/PackageName.h"
#include "Misc/FileHelper.h"
#include "Misc/Paths.h"
#include "StaticMeshResources.h"
#include "DistanceFieldAtlas.h"
#include "RHICommandList.h"
#include "DynamicRHI.h"
#include "RHIGPUReadback.h"
#include "RenderingThread.h"
#include "Scalability.h"
#include "UnrealClient.h"

#if PLATFORM_MAC
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#endif
#include <cstdio>

IMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, StintUE5, "StintUE5");

namespace Stint
{
    struct FPoint
    {
        float East, Up, South;
        FVector World() const { return FVector(East, South, Up) * 100.0; }
    };
    struct FPose
    {
        uint32 Code;
        FPoint Position;
        float Heading, Grade, Roll, Steering, Speed;
    };
    constexpr uint32 MaxSparks = 96;
    struct FSpark
    {
        FPoint Start, End;
        float Diameter, Heat;
    };
    struct FState
    {
        uint32 Magic, Sequence, Count, Daylight;
        FPoint Eye, Target;
        float FieldOfView;
        uint32 Shot;
        FPose Cars[24];
        uint32 SparkCount;
        FSpark Sparks[MaxSparks];
        float TravelX, TravelY, TravelZ, Pan;
        uint32 DisplayHz;
        // Optional backwards-compatible tail inside the 4 KiB state buffer (0 in legacy captures)
        uint32 SurfaceIDs[3];
        float WeatherWetness;
        float ReplaySeconds, Cloud, WindX, WindY;
        uint32 Loads[12]; // two cars per word, signed travel and corner loads per car
        uint32 Presentation; // bit 0 selects an explicit day override, bit 1 holds the starting reds
        float FilmRoll; // camera bank in degrees, zero in legacy captures
    };
    static_assert(offsetof(FState, SparkCount) == 912 && sizeof(FPose) == 36);
    static_assert(offsetof(FState, TravelX) == 3988 && offsetof(FState, DisplayHz) == 4004 && sizeof(FSpark) == 32);
    static_assert(offsetof(FState, Loads)==4040 && offsetof(FState, Presentation)==4088);
    static_assert(offsetof(FState, SurfaceIDs) == 4008 && offsetof(FState, FilmRoll) == 4092 && sizeof(FState) == 4096);
}

class FStintBridge
{
public:
#if PLATFORM_MAC
    struct FMapping
    {
        int FD = -1;
        void* Data = MAP_FAILED;
        size_t Size = 0;
        bool Open(int Descriptor, size_t Bytes)
        {
            FD = dup(Descriptor);
            struct stat Info{};
            if (FD < 0 || fstat(FD, &Info) || !S_ISREG(Info.st_mode) ||
                Info.st_uid != getuid() || Info.st_size != static_cast<off_t>(Bytes)) return false;
            Size = Bytes;
            Data = mmap(nullptr, Size, PROT_READ | PROT_WRITE, MAP_SHARED, FD, 0);
            return Data != MAP_FAILED;
        }
        ~FMapping()
        {
            if (Data != MAP_FAILED) munmap(Data, Size);
            if (FD >= 0) close(FD);
        }
    };
    FMapping State, Video;
    pid_t Parent = -1;
    FDelegateHandle OnPresent;
    // Zero-copy IOSurface ring (primary path when Swift provides SurfaceIDs)
    FStintIOSurfaceRing SurfaceRing;
    FGPUFenceRHIRef SurfaceFences[3];
    uint32 DesiredSurfaces[3] = { 0, 0, 0 };
    uint32 SurfaceSubmitted = 0, SurfaceConsumed = 0;
    // Legacy async GPU readback fallback (used by headless check-renderer.py when SurfaceIDs == 0)
    TUniquePtr<FRHIGPUTextureReadback> Readback[3];
    uint32 Submitted = 0, Consumed = 0, Presented = 0;
    // Film capture is an opt-in file protocol. Tag every asynchronous GPU
    // transfer with the exact pose used to draw that viewport.
    bool Film = false;
    uint32 Width = 1600, Height = 900, Stride = 6400;
    uint32 PoseNumber = 0, ReadbackPoses[3] = {};
    bool LoggedViewport = false;
    TAtomic<bool> bSurfacesPending{ false };

    // Game thread only. Metal compiles pipeline states asynchronously. Until
    // then UE can draw the sky while deferring the venue's scene proxies.
    TArray<TWeakObjectPtr<UStaticMeshComponent>> OpeningMeshes;
    double OpeningTime = 0.0;
    int32 OpeningFrames = 0, ReadyFrames = 0;
    bool bLogOpening = false, bOpeningReady = false;

    bool CanPresent()
    {
        if (Film || bOpeningReady) return true;
        if (!PoseNumber) return false;
        const double Now = FPlatformTime::Seconds();
        if (!OpeningFrames) OpeningTime = Now;
        ++OpeningFrames;
        int32 Visible = 0, Pending = 0, Missing = 0;
        bool bRoadPending = false;
        for (const auto& WeakMesh : OpeningMeshes)
        {
            const auto* Mesh = WeakMesh.Get();
            if (!Mesh || !Mesh->IsRegistered() || !Mesh->ShouldRender() || !Mesh->GetStaticMesh()) continue;
            ++Visible;
            if (Mesh->IsPSOPrecaching()) ++Pending;
            if (!Mesh->GetSceneProxy())
            {
                ++Missing;
                const FName Name = Mesh->GetStaticMesh()->GetFName();
                if (Name == TEXT("Permanent_Track_Asphalt") || Name == TEXT("Track_Asphalt")) bRoadPending = true;
            }
        }
        // Leave a few draws for proxy registration and temporal history. Some
        // optional components (e.g. empty instance batches) never need a proxy.
        ReadyFrames = Pending || bRoadPending || Visible == Missing ? 0 : ReadyFrames + 1;
        bOpeningReady = ReadyFrames >= (Missing ? 8 : 3);
        const double Elapsed = Now - OpeningTime;
        const bool bTimedOut = !bOpeningReady && Elapsed >= 70.0;
        if (bTimedOut || (bLogOpening && (OpeningFrames == 1 || OpeningFrames % 120 == 0 || bOpeningReady)))
            fprintf(stderr, "STINT_WARMUP frame=%d seconds=%.3f visible=%d pendingPSO=%d missingProxy=%d roadPending=%d ready=%d timeout=%d\n",
                    OpeningFrames, Elapsed, Visible, Pending, Missing, int32(bRoadPending), int32(bOpeningReady), int32(bTimedOut));
        // Swift can retry a failed launch, then fall back to the native scene.
        // Never advance its clock by publishing an empty frame on timeout.
        if (bTimedOut) FPlatformMisc::RequestExit(false);
        if (bOpeningReady) OpeningMeshes.Empty();
        return bOpeningReady;
    }

    bool Open()
    {
        Film = FParse::Param(FCommandLine::Get(), TEXT("StintFilm"));
        if (Film)
        {
            const bool Proof = FParse::Param(FCommandLine::Get(), TEXT("StintProof"));
            Width = Proof ? 1280 : 2560;
            Height = Proof ? 540 : 1080;
        }
        else
        {
            uint32 RequestedWidth = 1600, RequestedHeight = 900;
            FParse::Value(FCommandLine::Get(), TEXT("ResX="), RequestedWidth);
            FParse::Value(FCommandLine::Get(), TEXT("ResY="), RequestedHeight);
            const bool Valid = RequestedWidth >= 16 && RequestedWidth <= 7680 &&
                RequestedHeight >= 9 && RequestedHeight <= 4320 &&
                uint64(RequestedWidth) * 9 == uint64(RequestedHeight) * 16;
            if (Valid)
            {
                Width = RequestedWidth;
                Height = RequestedHeight;
            }
        }
        Stride = Width * 4;
        Parent = getppid();
        const bool Mapped = State.Open(STDIN_FILENO, 4096) && Video.Open(STDOUT_FILENO, 16 + Stride * Height);
        dup2(STDERR_FILENO, STDOUT_FILENO);
        return Mapped;
    }

    bool Read(Stint::FState& Out)
    {
        if (getppid() != Parent) { FPlatformMisc::RequestExit(false); return false; }
        if (flock(State.FD, LOCK_SH | LOCK_NB)) return false;
        FMemory::Memcpy(&Out, State.Data, sizeof(Out));
        flock(State.FD, LOCK_UN);
        if (Out.Magic == 0x53544E32 && Out.SurfaceIDs[0] != 0 &&
            (DesiredSurfaces[0] != Out.SurfaceIDs[0] || DesiredSurfaces[1] != Out.SurfaceIDs[1] || DesiredSurfaces[2] != Out.SurfaceIDs[2]))
        {
            DesiredSurfaces[0] = Out.SurfaceIDs[0];
            DesiredSurfaces[1] = Out.SurfaceIDs[1];
            DesiredSurfaces[2] = Out.SurfaceIDs[2];
            bSurfacesPending = true;
        }
        return Out.Magic == 0x53544E32 && Out.Count <= 24 && Out.Sequence != 0
            && Out.SparkCount <= Stint::MaxSparks;
    }

    void ShutdownRenderThread()
    {
        SurfaceRing.Release();
        for (int32 i = 0; i < 3; ++i)
        {
            SurfaceFences[i].SafeRelease();
            Readback[i].Reset();
        }
    }

    // Zero-copy GPU-to-GPU IOSurface blit (STV2) with automatic async mmap fallback (STV1).
    void Present(FRHICommandListImmediate& Commands, FRHITexture* Texture, uint32 Pose)
    {
        using namespace Stint;
        if (!LoggedViewport)
        {
            LoggedViewport = true;
            UE_LOG(LogTemp, Display, TEXT("Stint viewport %d x %d, format %d, expected %d"),
                   Texture ? Texture->GetSizeXYZ().X : 0, Texture ? Texture->GetSizeXYZ().Y : 0,
                   Texture ? int32(Texture->GetFormat()) : -1, int32(PF_B8G8R8A8));
        }
        if (!Texture || Texture->GetFormat() != PF_B8G8R8A8 ||
            Texture->GetSizeXYZ().X != int32(Width) || Texture->GetSizeXYZ().Y != int32(Height)) return;

        // Attach zero-copy IOSurface ring lazily on the render thread once Swift publishes SurfaceIDs
        if (bSurfacesPending.Exchange(false))
        {
            SurfaceRing.Attach(DesiredSurfaces, Width, Height);
            SurfaceSubmitted = 0;
            SurfaceConsumed = 0;
        }

        if (SurfaceRing.IsAttached())
        {
            // Publish any completed GPU blit slot (guaranteed zero tearing & zero CPU pixel copy!)
            while (SurfaceConsumed != SurfaceSubmitted)
            {
                const uint32 Slot = SurfaceConsumed % 3;
                if (!SurfaceFences[Slot].IsValid() || !SurfaceFences[Slot]->Poll())
                    break;
                if (!flock(Video.FD, LOCK_EX | LOCK_NB))
                {
                    auto* Header = static_cast<uint32*>(Video.Data);
                    Header[0] = 0x53545632; // STV2 = Zero-copy IOSurface Metal frame
                    Header[1] = ++Presented;
                    Header[2] = Slot;
                    Header[3] = SurfaceRing.GetSurfaceID(Slot);
                    flock(Video.FD, LOCK_UN);
                }
                ++SurfaceConsumed;
            }
            if (SurfaceSubmitted - SurfaceConsumed < 3)
            {
                const uint32 Slot = SurfaceSubmitted % 3;
                if (FRHITexture* Dst = SurfaceRing.GetRHITexture(Slot))
                {
                    if (!SurfaceFences[Slot].IsValid())
                        SurfaceFences[Slot] = RHICreateGPUFence(TEXT("StintIOSurfaceFence"));
                    SurfaceFences[Slot]->Clear();
                    Commands.CopyTexture(Texture, Dst, FRHICopyTextureInfo());
                    Commands.WriteGPUFence(SurfaceFences[Slot]);
                    ++SurfaceSubmitted;
                }
            }
            return;
        }

        // Fallback STV1 mmap readback path (for headless check-renderer.py or non-IOSurface tools)
        while (Consumed != Submitted && Readback[Consumed % 3]->IsReady())
        {
            auto& Buffer = Readback[Consumed % 3];
            int32 Pitch = 0;
            const uint8* Pixels = static_cast<const uint8*>(Buffer->Lock(Pitch, nullptr));
            if (Pixels && Pitch >= static_cast<int32>(Width) && !flock(Video.FD, LOCK_EX | LOCK_NB))
            {
                auto* Header = static_cast<uint32*>(Video.Data);
                auto* Dest = reinterpret_cast<uint8*>(Header + 4);
                for (uint32 Y = 0; Y < Height; ++Y)
                    FMemory::Memcpy(Dest + Y * Stride, Pixels + Y * Pitch * 4, Stride);
                Header[0] = Film ? 0x53544631 : 0x53545631;
                Header[1] = ++Presented;
                Header[2] = Film ? ReadbackPoses[Consumed % 3] : Width;
                Header[3] = Height;
                flock(Video.FD, LOCK_UN);
            }
            Buffer->Unlock();
            ++Consumed;
        }
        if (Submitted - Consumed >= 3) return;
        auto& Slot = Readback[Submitted % 3];
        if (!Slot) Slot = MakeUnique<FRHIGPUTextureReadback>(FName(TEXT("StintVideo")));
        ReadbackPoses[Submitted % 3] = Pose;
        Slot->EnqueueCopy(Commands, Texture, FResolveRect(0, 0, Width, Height), 0);
        ++Submitted;
    }
#endif
};

AStintInstancedScenery::AStintInstancedScenery()
{
    PrimaryActorTick.bCanEverTick = false;
    InstancedMesh = CreateDefaultSubobject<UHierarchicalInstancedStaticMeshComponent>(TEXT("InstancedMesh"));
    InstancedMesh->SetMobility(EComponentMobility::Static);
    InstancedMesh->SetCollisionEnabled(ECollisionEnabled::NoCollision);
    InstancedMesh->SetCanEverAffectNavigation(false);
    RootComponent = InstancedMesh;
}

AStintMode::AStintMode()
{
    static ConstructorHelpers::FObjectFinder<UStaticMesh> Sphere(TEXT("/Engine/BasicShapes/Sphere.Sphere"));
    SparkShape = Sphere.Object;
    static ConstructorHelpers::FObjectFinder<UStaticMesh> Plane(TEXT("/Engine/BasicShapes/Plane.Plane"));
    SprayPlane = Plane.Object;
    DefaultPawnClass = nullptr;
    HUDClass = nullptr;
    PrimaryActorTick.bCanEverTick = true;
    PrimaryActorTick.bStartWithTickEnabled = true;
}

void AStintMode::BeginPlay()
{
    Super::BeginPlay();
#if PLATFORM_MAC
    if (!FParse::Param(FCommandLine::Get(), TEXT("StintBridge"))) return;
    FString DesiredMap;
    if (!FParse::Value(FCommandLine::Get(), TEXT("StintMap="), DesiredMap) || DesiredMap.IsEmpty())
    {
        DesiredMap = FPlatformMisc::GetEnvironmentVariable(TEXT("STINT_UE5_MAP"));
    }
    if (!DesiredMap.IsEmpty())
    {
        const FString ShortDesired = FPackageName::GetShortName(DesiredMap);
        const FString CurrentMap = GetWorld() ? FPackageName::GetShortName(GetWorld()->GetMapName()) : FString();
        if (!CurrentMap.EndsWith(ShortDesired))
        {
            UE_LOG(LogTemp, Display, TEXT("Stint switching map from %s to %s"), *CurrentMap, *DesiredMap);
            UGameplayStatics::OpenLevel(this, FName(*DesiredMap), true);
            return;
        }
    }
    Bridge = MakeShared<FStintBridge, ESPMode::ThreadSafe>();
    if (!Bridge->Open())
    {
        Bridge.Reset();
        FPlatformMisc::RequestExit(false);
        return;
    }

    // Detect night-race venues so initial sky/floodlight ambience starts accurately
    const FString MapName = GetWorld() ? GetWorld()->GetMapName() : FString();
    bIsNightVenue = MapName.Contains(TEXT("Singapore")) || MapName.Contains(TEXT("Lasvegas"))
        || MapName.Contains(TEXT("LasVegas")) || MapName.Contains(TEXT("Lusail"))
        || MapName.Contains(TEXT("Yasmarina")) || MapName.Contains(TEXT("YasMarina"));
    // CircuitLook.inl (bake-cinema.py) is authoritative for the night flag, sun scale, exposure and fog.
    ResolveLook();
    const bool CinemaLook = FParse::Param(FCommandLine::Get(), TEXT("StintSpa")) ||
                            FParse::Param(FCommandLine::Get(), TEXT("StintCinema"));
    bPhotoreal = FParse::Param(FCommandLine::Get(), TEXT("StintPhotoreal"));
    bContactLog = FParse::Param(FCommandLine::Get(), TEXT("StintContactLog"));
    bWheelLog = FParse::Param(FCommandLine::Get(), TEXT("StintWheelLog"));

    // Standard uses adaptive TSR + Lumen (mesh SDF tracing) + VSM. It starts at 72% internal resolution;
    // Photoreal and offline Film capture render at 100% with the higher quality presets.
    auto Quality = Scalability::GetQualityLevels();
    Quality.ResolutionQuality = 72.f;
    Quality.AntiAliasingQuality = 2;
    Quality.ShadowQuality = 2;
    Quality.GlobalIlluminationQuality = 2;
    Quality.ReflectionQuality = 2;
    Quality.PostProcessQuality = 2;
    Quality.FoliageQuality = 2;
    Quality.ShadingQuality = 2;
    if (Bridge->Film || bPhotoreal)
    {
        Quality.SetFromSingleQualityLevel(3);
        Quality.ResolutionQuality = 100.f;
    }
    Scalability::SetQualityLevels(Quality);
    CurrentScreenPct = Quality.ResolutionQuality;
    // Floor of the adaptive TSR resolution (real time only); -StintMinScreenPct= overrides it.
    MinScreenPct = (Bridge->Film || bPhotoreal) ? 100.f : 55.f;
    FParse::Value(FCommandLine::Get(), TEXT("StintMinScreenPct="), MinScreenPct);
    MinScreenPct = FMath::Clamp(MinScreenPct, 40.f, 100.f);
    CurrentScreenPct = FMath::Max(CurrentScreenPct, MinScreenPct);

    auto SetCVarFloat = [](const TCHAR* Name, float Val) {
        if (IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(Name))
            Var->Set(Val, ECVF_SetByCode);
    };
    auto SetCVarInt = [](const TCHAR* Name, int32 Val) {
        if (IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(Name))
            Var->Set(Val, ECVF_SetByCode);
    };
    SetCVarFloat(TEXT("r.ScreenPercentage"), CurrentScreenPct);
    // Software Lumen traces the global SDF (built from the mesh distance fields DefaultEngine.ini generates)
    // instead of screen traces only. The mesh-SDF detail traces near the camera cost ~1 ms of GPU at the
    // adaptive floor, which put the season venues over the 120 Hz budget (Stage 3 benchmark: Monaco -12 %,
    // Singapore -26 % against the pre-change build), so real time keeps them only for the Spa survey set
    // (within budget) and Film capture. -StintMeshSDF / -StintNoMeshSDF force either mode.
    int32 MeshSDF = (bPhotoreal || Bridge->Film || FParse::Param(FCommandLine::Get(), TEXT("StintSpa"))) ? 1 : 0;
    if (FParse::Param(FCommandLine::Get(), TEXT("StintMeshSDF"))) MeshSDF = 1;
    if (FParse::Param(FCommandLine::Get(), TEXT("StintNoMeshSDF"))) MeshSDF = 0;
    const bool HardwareLumen = bPhotoreal && IsRayTracingEnabled();
    SetCVarInt(TEXT("r.Lumen.HardwareRayTracing"), HardwareLumen ? 1 : 0);
    SetCVarInt(TEXT("r.Lumen.TraceMeshSDFs"), MeshSDF);
    SetCVarInt(TEXT("r.Lumen.TraceMeshSDFs.Allow"), MeshSDF);
    SetCVarInt(TEXT("r.Lumen.ScreenProbeGather.DownsampleFactor"), 32);
    SetCVarInt(TEXT("r.Lumen.Reflections.DownsampleFactor"), 2);
    SetCVarFloat(TEXT("r.Shadow.Virtual.ResolutionLodBiasLocal"), 1.0f);
    // 0.5 left the car shadows blocky; half a step finer for the directional light in real time (Film uses
    // -1 below; -StintVSMBias= overrides).
    float VsmBias = 0.f;
    FParse::Value(FCommandLine::Get(), TEXT("StintVSMBias="), VsmBias);
    SetCVarFloat(TEXT("r.Shadow.Virtual.ResolutionLodBiasDirectional"), VsmBias);
    SetCVarInt(TEXT("r.VolumetricCloud.ViewRaySampleMaxCount"), 32);
    SetCVarInt(TEXT("r.ContactShadows"), 1);
    // A chase camera can uncover several metres of pavement per frame.
    // Long-lived indirect occlusion leaves successive tyre silhouettes
    // in the road under bridges, even with the replay shutter closed.
    if (HardwareLumen && !Bridge->Film)
    {
        float MaxHistory = 2.f;
        FParse::Value(FCommandLine::Get(), TEXT("StintGatherFrames="), MaxHistory);
        SetCVarFloat(TEXT("r.Lumen.ScreenProbeGather.Temporal.MaxFramesAccumulated"), MaxHistory);
        SetCVarInt(TEXT("r.Lumen.ScreenProbeGather.Temporal.FastUpdateModeUseNeighborhoodClamp"), 1);
        if (MaxHistory <= 0.f) SetCVarInt(TEXT("r.Lumen.ScreenProbeGather.Temporal"), 0);
    }

    int32 RequestedPathSamples = 0;
    const bool OfflineLighting = Bridge->Film ||
        FParse::Value(FCommandLine::Get(), TEXT("StintPathSamples="), RequestedPathSamples);
    if (bPhotoreal || OfflineLighting)
    {
        SetCVarInt(TEXT("r.Lumen.HardwareRayTracing.LightingMode"), OfflineLighting ? 2 : 0);
        SetCVarInt(TEXT("r.Lumen.ScreenProbeGather.ShortRangeAO.HardwareRayTracing"), OfflineLighting ? 1 : 0);
    }
    if (Bridge->Film || bPhotoreal)
    {
        SetCVarInt(TEXT("r.Lumen.Reflections.DownsampleFactor"), 1);
        // Offline capture (100% TSR input): the budget allows the finer Lumen probe grid.
        SetCVarInt(TEXT("r.MaxAnisotropy"), 16);
        SetCVarInt(TEXT("r.Lumen.ScreenProbeGather.DownsampleFactor"), 8);
        SetCVarFloat(TEXT("r.Shadow.Virtual.ResolutionLodBiasDirectional"), -1.f);
        SetCVarFloat(TEXT("r.Tonemapper.Sharpen"), .24f);
    }
    else if (CinemaLook)
    {
        // Preserve the adaptive frame budget and the existing IOSurface ring.
        SetCVarInt(TEXT("r.MaxAnisotropy"), 16);
        SetCVarFloat(TEXT("r.Tonemapper.Sharpen"), .28f);
    }
    // The replay camera integrates scenery separately from wheel rotation.
    SetCVarInt(TEXT("r.MotionBlurQuality"), 0);
    // Calibration and benchmark runs: -StintCVars=r.Name=Value,r.Other=Value applied after the defaults above.
    {
        FString Overrides;
        if (FParse::Value(FCommandLine::Get(), TEXT("StintCVars="), Overrides, false))
        {
            TArray<FString> Pairs;
            Overrides.ParseIntoArray(Pairs, TEXT(","));
            for (const FString& Pair : Pairs)
            {
                FString Name, Value;
                if (!Pair.Split(TEXT("="), &Name, &Value)) continue;
                if (IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(*Name))
                    Var->Set(*Value, ECVF_SetByCode);
            }
        }
    }

    UStaticMesh* Axles[2] = {};
    for (TActorIterator<AStaticMeshActor> It(GetWorld()); It; ++It)
    {
        auto* Mesh = It->GetStaticMeshComponent();
        if (It->ActorHasTag(TEXT("Slick_Front")))
        {
            Axles[0] = Mesh->GetStaticMesh();
            Tyres[0] = Mesh->GetMaterial(0);
        }
        if (It->ActorHasTag(TEXT("Slick_Rear"))) Axles[1] = Mesh->GetStaticMesh();
        if (It->ActorHasTag(TEXT("Slick_Rolling"))) Tyres[1] = Mesh->GetMaterial(0);
        if (It->ActorHasTag(TEXT("Slick_Racing"))) Tyres[2] = Mesh->GetMaterial(0);
        for (const FName& Tag : It->Tags)
        {
            const FString Id = Tag.ToString().ToUpper();
            if (!Id.StartsWith(TEXT("STINT_")) || Id.Len() != 9) continue;
            const uint32 Code = (uint32(Id[6]) << 16) | (uint32(Id[7]) << 8) | uint32(Id[8]);
            auto& Car = Cars.Add(Code);
            Car.Body = *It;
            Car.Basis = It->GetActorQuat();
        }
    }
    if (Cars.Num() != 22 || !Axles[0] || !Axles[1] ||
        !Tyres[0].IsValid() || !Tyres[1].IsValid() || !Tyres[2].IsValid())
    {
        FPlatformMisc::RequestExit(false);
        return;
    }
    auto* TyreMaterial = LoadObject<UMaterialInterface>(nullptr, TEXT("/Game/Stint/Effects/M_RollingTyre.M_RollingTyre"));
    for (auto& Pair : Cars)
    {
        auto& Car = Pair.Value;
        auto* Actor = Car.Body.Get();
        if (TyreMaterial) Car.TyreSurface = UMaterialInstanceDynamic::Create(TyreMaterial, Actor);
        // Moving cars would re-voxelize the global distance field every frame; Lumen screen traces and
        // contact shadows ground them instead.
        Actor->GetStaticMeshComponent()->SetAffectDistanceFieldLighting(false);
        for (int32 I = 0; I < 4; ++I)
        {
            const double Side = (I % 2 == 0) ? -1.0 : 1.0;
            const FVector Hub = I < 2 ? FVector(Side * 80.7, -169.1, 36.1) : FVector(Side * 77.3, 171.4, 35.9);
            auto* Wheel = NewObject<UStaticMeshComponent>(Actor);
            Wheel->SetMobility(EComponentMobility::Movable);
            Wheel->SetCollisionEnabled(ECollisionEnabled::NoCollision);
            Wheel->SetCanEverAffectNavigation(false);
            Wheel->SetStaticMesh(Axles[I / 2]);
            if (Car.TyreSurface.IsValid()) Wheel->SetMaterial(0, Car.TyreSurface.Get());
            Wheel->SetupAttachment(Actor->GetRootComponent());
            Wheel->SetRelativeLocation(Car.Basis.UnrotateVector(Hub));
            Wheel->SetAffectDistanceFieldLighting(false);
            Wheel->RegisterComponent();
            Car.Wheels[I] = Wheel;
        }
    }
    auto* Spark = LoadObject<UMaterialInterface>(nullptr, TEXT("/Game/Stint/Effects/M_SkidSpark.M_SkidSpark"));
    if (Spark && SparkShape)
    {
        SetActorHiddenInGame(false);
        const FLinearColor Heat[] = {{9.f, 1.3f, .05f}, {38.f, 9.f, .5f}, {90.f, 38.f, 6.f}};
        for (int32 I = 0; I < 3; ++I)
        {
            auto* Batch = NewObject<UInstancedStaticMeshComponent>(this);
            Batch->SetMobility(EComponentMobility::Movable);
            Batch->SetCastShadow(false);
            Batch->SetCollisionEnabled(ECollisionEnabled::NoCollision);
            Batch->SetCanEverAffectNavigation(false);
            Batch->SetStaticMesh(SparkShape);
            Batch->SetAffectDistanceFieldLighting(false);
            Batch->SetAffectDynamicIndirectLighting(false);
            auto* Glow = UMaterialInstanceDynamic::Create(Spark, Batch);
            Glow->SetVectorParameterValue(TEXT("Heat"), Heat[I]);
            Batch->SetMaterial(0, Glow);
            Batch->RegisterComponent();
            Trails[I].Reserve(Stint::MaxSparks);
            Streaks[I] = Batch;
        }
    }
    {
        // L_<Stem>GP -> <Stem>; the road the host drives on carries the banking.
        FString Stem = FPackageName::GetShortName(MapName);
        const int32 Prefix = Stem.Find(TEXT("L_"), ESearchCase::CaseSensitive, ESearchDir::FromEnd);
        if (Prefix != INDEX_NONE) Stem = Stem.Mid(Prefix + 2);
        Stem.RemoveFromEnd(TEXT("GP"));
        LoadRoadBank(Stem);
    }
    // Ground truth stills only. Fail explicitly rather than labelling a
    // software fallback as a reference. Each stable view accumulates samples.
    int32 PathSamples = 0;
    if (FParse::Value(FCommandLine::Get(), TEXT("StintPathSamples="), PathSamples))
    {
        auto* Viewport = GetWorld()->GetGameViewport();
        const auto* Enabled = IConsoleManager::Get().FindConsoleVariable(TEXT("r.PathTracing"));
        if (!Viewport || !HardwareLumen || !Enabled || !Enabled->GetInt() ||
            !FDataDrivenShaderPlatformInfo::GetSupportsPathTracing(GMaxRHIShaderPlatform))
        {
            fprintf(stderr, "STINT_PATH unavailable on this GPU or shader platform\n");
            FPlatformMisc::RequestExit(false);
            return;
        }
        PathSamples = FMath::Clamp(PathSamples, 1, 4096);
        SetCVarInt(TEXT("r.PathTracing.SamplesPerPixel"), PathSamples);
        SetCVarInt(TEXT("r.PathTracing.MaxBounces"), 5);
        SetCVarInt(TEXT("r.PathTracing.Denoiser"), 1);
        // The lighting rig captures the dome once. Show that same cubemap
        // behind the path-traced scene without drawing light fixtures.
        SetCVarInt(TEXT("r.PathTracing.VisibleLights"), 2);
        Viewport->EngineShowFlags.SetPathTracing(true);
        fprintf(stderr, "STINT_PATH enabled spp=%d\n", PathSamples);
    }
    if (bLookLog)
    {
        auto EffectiveInt = [](const TCHAR* Name) {
            const IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(Name);
            return Var ? Var->GetInt() : -1;
        };
        auto EffectiveFloat = [](const TCHAR* Name) {
            const IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(Name);
            return Var ? Var->GetFloat() : -1.f;
        };
        const auto EffectiveQuality = Scalability::GetQualityLevels();
        fprintf(stderr, "STINT_QUALITY film=%d photoreal=%d cinema=%d screenPct=%.1f minPct=%.1f adaptive=%d "
                "aa=%d shadows=%d giQuality=%d reflectionQuality=%d giMethod=%d reflectionMethod=%d "
                "lumenHW=%d rtTextureLod=%d lumenLightingMode=%d meshSDF=%d aoMethod=%d contact=%d "
                "ssrQuality=%d shortRangeAOHW=%d path=%d pathSPP=%d\n",
                int32(Bridge->Film), int32(bPhotoreal), int32(CinemaLook),
                EffectiveFloat(TEXT("r.ScreenPercentage")), MinScreenPct, int32(!Bridge->Film && !bPhotoreal),
                EffectiveQuality.AntiAliasingQuality, EffectiveQuality.ShadowQuality,
                EffectiveQuality.GlobalIlluminationQuality, EffectiveQuality.ReflectionQuality,
                EffectiveInt(TEXT("r.DynamicGlobalIlluminationMethod")), EffectiveInt(TEXT("r.ReflectionMethod")),
                EffectiveInt(TEXT("r.Lumen.HardwareRayTracing")), EffectiveInt(TEXT("r.RayTracing.UseTextureLod")),
                EffectiveInt(TEXT("r.Lumen.HardwareRayTracing.LightingMode")), EffectiveInt(TEXT("r.Lumen.TraceMeshSDFs")),
                EffectiveInt(TEXT("r.AmbientOcclusion.Method")), EffectiveInt(TEXT("r.ContactShadows")),
                EffectiveInt(TEXT("r.SSR.Quality")), EffectiveInt(TEXT("r.Lumen.ScreenProbeGather.ShortRangeAO.HardwareRayTracing")),
                int32(PathSamples > 0), EffectiveInt(TEXT("r.PathTracing.SamplesPerPixel")));
    }
    BindSurfaces();
    Lens = GetWorld()->SpawnActor<ACameraActor>();
    Lens->GetCameraComponent()->bConstrainAspectRatio = false;
    if (auto* Fairing = LoadObject<UStaticMesh>(nullptr,
        TEXT("/Game/Stint/Effects/Halo/MiamiCockpit/StaticMeshes/MiamiCockpit.MiamiCockpit")))
    {
        Cockpit = NewObject<UStaticMeshComponent>(this);
        Cockpit->SetMobility(EComponentMobility::Movable);
        Cockpit->SetCollisionEnabled(ECollisionEnabled::NoCollision);
        Cockpit->SetCanEverAffectNavigation(false);
        Cockpit->SetStaticMesh(Fairing);
        Cockpit->SetVisibility(false);
        Cockpit->SetRenderCustomDepth(true);
        Cockpit->SetAffectDistanceFieldLighting(false);
        Cockpit->RegisterComponent();
    }
    auto& Post = Lens->GetCameraComponent()->PostProcessSettings;
    Post.bOverride_MotionBlurAmount = true;
    Post.MotionBlurAmount = 0.f;
    Post.bOverride_MotionBlurMax = true;
    Post.MotionBlurMax = 0.f;
    Post.bOverride_MotionBlurTargetFPS = true;
    Post.MotionBlurTargetFPS = 30;
    if (auto* Material = LoadObject<UMaterialInterface>(nullptr,
        TEXT("/Game/Stint/Effects/M_ReplayShutter.M_ReplayShutter")))
    {
        Shutter = UMaterialInstanceDynamic::Create(Material, Lens);
        ShutterIndex = Post.WeightedBlendables.Array.Add(FWeightedBlendable(0.f, Shutter.Get()));
    }
    if (auto* Controller = GetWorld()->GetFirstPlayerController())
    {
        Controller->bAutoManageActiveCameraTarget = false;
        Controller->SetViewTarget(Lens);
    }
    UE_LOG(LogTemp, Display, TEXT("Stint ready with %d drivers on %s (TSR %.0f%%)"), Cars.Num(), *MapName, CurrentScreenPct);
    {
        // The venue importer merges each layer venue-wide (terrain, buildings, barriers: 0.6-2 km), and a mesh
        // SDF is capped at 128 voxels per axis, so those fields are 5-15 m coarse. -StintMaxSDFExtent= (metres)
        // takes meshes larger than that out of the distance-field scene; the default 0 keeps every mesh (on
        // the M3 Max the exclusion measured no GPU saving, and the coarse fields still occlude the tunnel).
        float MaxExtent = 0.f;
        FParse::Value(FCommandLine::Get(), TEXT("StintMaxSDFExtent="), MaxExtent);
        int32 Dropped = 0;
        for (TActorIterator<AStaticMeshActor> It(GetWorld()); It && MaxExtent > 0.f; ++It)
        {
            UStaticMeshComponent* Component = It->GetStaticMeshComponent();
            if (!Component || !Component->GetStaticMesh() || !Component->bAffectDistanceFieldLighting) continue;
            const float Extent = 2.f * float(Component->Bounds.BoxExtent.GetMax()) / 100.f;
            if (Extent <= MaxExtent) continue;
            Component->SetAffectDistanceFieldLighting(false);
            ++Dropped;
            if (bLookLog)
                fprintf(stderr, "STINT_LOOK sdf-skip %s %.0f m\n", TCHAR_TO_UTF8(*Component->GetStaticMesh()->GetName()), Extent);
        }
        if (bLookLog) fprintf(stderr, "STINT_LOOK sdf-skip count=%d maxExtent=%.0f m\n", Dropped, MaxExtent);
    }
    if (bLookLog)
    {
        // Evidence for the renderer audit: which GI path runs and whether the cooked meshes carry SDFs.
        int32 Meshes = 0, WithField = 0, Active = 0;
        for (TActorIterator<AStaticMeshActor> It(GetWorld()); It; ++It)
        {
            const UStaticMesh* Shape = It->GetStaticMeshComponent() ? It->GetStaticMeshComponent()->GetStaticMesh() : nullptr;
            const FStaticMeshRenderData* Data = Shape ? Shape->GetRenderData() : nullptr;
            if (!Data || Data->LODResources.IsEmpty()) continue;
            ++Meshes;
            const FDistanceFieldVolumeData* Field = Data->LODResources[0].DistanceFieldData;
            if (Field && Field->Mips[0].IndirectionDimensions.X > 0)
            {
                ++WithField;
                if (It->GetStaticMeshComponent()->bAffectDistanceFieldLighting) ++Active;
            }
        }
        auto Int = [](const TCHAR* Name) {
            IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(Name);
            return Var ? Var->GetInt() : -1;
        };
        fprintf(stderr, "STINT_LOOK gi method=%d generateMDF=%d traceMeshSDFs=%d allow=%d downsample=%d screenPct=%.0f min=%.0f "
                "meshesWithSDF=%d/%d inSDFScene=%d roadBank=%d photoreal=%d hardwareLumen=%d nanite=%d tyreSurface=%d shutter=%d\n",
                Int(TEXT("r.DynamicGlobalIlluminationMethod")), Int(TEXT("r.GenerateMeshDistanceFields")),
                Int(TEXT("r.Lumen.TraceMeshSDFs")), Int(TEXT("r.Lumen.TraceMeshSDFs.Allow")),
                Int(TEXT("r.Lumen.ScreenProbeGather.DownsampleFactor")), CurrentScreenPct, MinScreenPct,
                WithField, Meshes, Active, RoadBank.Left.Num(), int32(bPhotoreal),
                int32(HardwareLumen), Int(TEXT("r.Nanite")), int32(TyreMaterial != nullptr), int32(Shutter != nullptr));
    }
    if (!Bridge->Film)
    {
        Bridge->bLogOpening = bLookLog;
        for (TActorIterator<AStaticMeshActor> It(GetWorld()); It; ++It)
        {
            // Include the live terrain and dressing added by BindSurfaces,
            // and wheels attached to the cars in the opening pose.
            TInlineComponentArray<UStaticMeshComponent*> Meshes(*It);
            for (auto* Mesh : Meshes) Bridge->OpeningMeshes.Add(Mesh);
        }
    }
    Bridge->OnPresent = UGameViewportClient::OnViewportRendered()
        .AddLambda([Shared = Bridge](FViewport* Viewport)
        {
            if (!Viewport || !Shared->CanPresent()) return;
            ENQUEUE_RENDER_COMMAND(StintCapture)([Shared, Viewport, Pose = Shared->PoseNumber](FRHICommandListImmediate& Commands)
            {
                Shared->Present(Commands, Viewport->GetRenderTargetTexture().GetReference(), Pose);
            });
        });
#endif
}

void AStintMode::UpdateAdaptiveQuality(float DeltaSeconds, float TargetHz)
{
    const float FrameMs = FMath::Clamp(DeltaSeconds * 1000.f, 2.f, 200.f);
    SmoothFrameMs = FMath::Lerp(SmoothFrameMs, FrameMs, 0.08f);
    const double Now = FPlatformTime::Seconds();
    if (Now - LastQualityAdjustTime < 0.75) return;

    const float BudgetMs = 1000.f / FMath::Clamp(TargetHz, 30.f, 120.f);
    float NextPct = CurrentScreenPct;
    if (SmoothFrameMs > BudgetMs * 1.08f)
    {
        NextPct = FMath::Max(MinScreenPct, CurrentScreenPct - 4.f);
    }
    else if (SmoothFrameMs < BudgetMs * 0.76f)
    {
        NextPct = FMath::Min(96.f, CurrentScreenPct + 3.f);
    }
    if (FMath::Abs(NextPct - CurrentScreenPct) >= 1.f)
    {
        CurrentScreenPct = NextPct;
        LastQualityAdjustTime = Now;
        if (IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(TEXT("r.ScreenPercentage")))
        {
            Var->Set(CurrentScreenPct, ECVF_SetByCode);
        }
    }
}

void AStintMode::Tick(float DeltaSeconds)
{
    Super::Tick(DeltaSeconds);
#if PLATFORM_MAC
    Stint::FState Frame;
    if (!Bridge || !Bridge->Read(Frame) || !Lens) return;
    if (Frame.Sequence == LastState)
    {
        // Swift holds the first pose until it actually receives a frame.
        // Start the paused-render throttle only after that warmup.
        if (!Bridge->bOpeningReady && !Bridge->Film) LastChange = FPlatformTime::Seconds();
        if (!Bridge->Film && !Idle && FPlatformTime::Seconds() - LastChange > 0.5)
        {
            Idle = true;
            GEngine->SetMaxFPS(8.f);
        }
        return;
    }
    const float TargetHz = Frame.DisplayHz >= 30 && Frame.DisplayHz <= 120 ? float(Frame.DisplayHz) : 60.f;
    if (Idle || !LastState || GEngine->GetMaxFPS() != TargetHz) GEngine->SetMaxFPS(TargetHz);
    if (!bPhotoreal && !Bridge->Film && !Idle) UpdateAdaptiveQuality(DeltaSeconds, TargetHz);
    if (bLookLog && !Idle)
    {
        // GPU time of the last completed frame (Metal command-buffer timestamps): unlike the delivered frame
        // rate it does not move with CPU contention from other processes.
        GpuFrameMs.Add(FPlatformTime::ToMilliseconds(RHIGetGPUFrameCycles(0)));
        if (GpuFrameMs.Num() >= 120)
        {
            GpuFrameMs.Sort();
            fprintf(stderr, "STINT_GPU p50=%.2f p90=%.2f screenPct=%.0f\n", GpuFrameMs[GpuFrameMs.Num() / 2],
                    GpuFrameMs[GpuFrameMs.Num() * 9 / 10], CurrentScreenPct);
            GpuFrameMs.Reset();
        }
    }
    Idle = false;
    LastChange = FPlatformTime::Seconds();
    LastState = Frame.Sequence;
    Bridge->PoseNumber = LastState;

    const FVector Eye = Frame.Eye.World();
    const bool Cut = LastShot != Frame.Shot ||
        FVector::DistSquared(Lens->GetActorLocation(), Eye) > FMath::Square(2000.0);
    if (Cut)
    {
        auto* Controller = GetWorld()->GetFirstPlayerController();
        if (Controller && Controller->PlayerCameraManager)
            Controller->PlayerCameraManager->SetGameCameraCutThisFrame();
    }
    LastShot = Frame.Shot;
    FRotator Look = (Frame.Target.World() - Eye).Rotation();
    // Banked chase roll: Zandvoort T3 18.5 deg, T14 17.5 deg; SampleBank already allows 0.6 rad. The host sends 0 onboard.
    if (FMath::IsFinite(Frame.FilmRoll)) Look.Roll = FMath::Clamp(Frame.FilmRoll, -35.f, 35.f);
    Lens->SetActorLocationAndRotation(Eye, Look);
    Lens->GetCameraComponent()->SetFieldOfView(Frame.FieldOfView);

    const uint32 CameraMode = Frame.Shot >> 24;
    const uint32 Selected = Frame.Shot & 0xffffff;
    // The host opens the shutter while playing (never with Reduce Motion, never on the aerial camera).
    const bool Travelling = !Cut && (Frame.TravelX != 0.f || Frame.TravelY != 0.f ||
                                     Frame.TravelZ != 0.f || Frame.Pan != 0.f);
    const bool Moving = Shutter && Travelling;
    const Stint::FPose* Followed = nullptr;
    for (uint32 I = 0; I < Frame.Count; ++I)
        if (Frame.Cars[I].Code == Selected) { Followed = &Frame.Cars[I]; break; }

    auto& Post = Lens->GetCameraComponent()->PostProcessSettings;
    if (Shutter)
    {
        Post.WeightedBlendables.Array[ShutterIndex].Weight = Moving ? 1.f : 0.f;
        if (Moving)
        {
            Shutter->SetVectorParameterValue(TEXT("Travel"), FLinearColor(Frame.TravelX, Frame.TravelY, Frame.TravelZ));
            Shutter->SetScalarParameterValue(TEXT("Pan"), Frame.Pan);
        }
    }
    // Depth of field per lens. Only a long lens on a followed car (broadcast trackside or film shot with a
    // narrow field of view) focuses shallow; wide chase, onboard and aerial lenses stay sharp and skip the
    // DoF pass. The f-number opens up as the lens gets longer, as on a broadcast box lens.
    const float Fov = Frame.FieldOfView;
    const bool LongLens = Followed != nullptr && CameraMode != 1 && CameraMode != 3 && Fov > 0.f && Fov < 34.f;
    Post.bOverride_DepthOfFieldFstop = true;
    Post.bOverride_DepthOfFieldFocalDistance = true;
    if (LongLens)
    {
        const float FocusDist = FMath::Clamp(float(FVector::Dist(Eye, Followed->Position.World())), 600.f, 45000.f);
        Post.DepthOfFieldFstop = Fov < 8.f ? 2.8f : Fov < 18.f ? 4.f : 5.6f;
        Post.DepthOfFieldFocalDistance = FocusDist;
    }
    else
    {
        Post.DepthOfFieldFstop = 32.f;
        Post.DepthOfFieldFocalDistance = 0.f;
    }

    const float Wet = FMath::Clamp(Frame.WeatherWetness, 0.f, 1.f);
    const float Cover = FMath::Clamp(FMath::Max(Frame.Cloud,Wet),0.f,1.f);
    const int32 EffectiveDay = bIsNightVenue && !(Frame.Presentation & 1u) ? 0 : (Frame.Daylight ? 1 : 0);
    const bool Changed = LastLighting != EffectiveDay;
    if (Changed)
    {
        LastLighting = EffectiveDay;
        SetLighting(LastLighting != 0);
    }
    if (Changed || FMath::Abs(Wet-LastWetness) > .008f || FMath::Abs(Cover-CloudCover) > .008f)
        SetWeather(Cover,Wet);
    {
        // At night a cockpit camera meters mostly its own unlit bodywork; it keeps part of the stop the
        // trackside and chase cameras give up (-StintOnboardLift= in EV).
        static float OnboardLift = [] { float V = .50f; FParse::Value(FCommandLine::Get(), TEXT("StintOnboardLift="), V); return V; }();
        Post.AutoExposureBias = ExposureBias + (!LastLighting && CameraMode == 1 ? OnboardLift : 0.f);
    }
    PlaceFloodlights(Eye, Look.Vector());
    // A seek can cross lights-out in either direction. Legacy packets and
    // replays that start after the release always leave the gantry dark.
    const int32 StartSignal = int32((Frame.Presentation >> 1) & 1u);
    if (StartLight && (StartSignal != LastStartSignal || Changed))
    {
        // High radiance pushes red into the filmic highlight roll-off, where
        // it turns orange. Compensate for the higher exposure of night views.
        float Power = 2.f;
        FParse::Value(FCommandLine::Get(), TEXT("StintStartPower="), Power);
        Power = FMath::Clamp(Power, .01f, 20.f) * (EffectiveDay ? 1.f : .0625f);
        StartLight->SetVectorParameterValue(TEXT("Radiance"), StartSignal ?
            FLinearColor(Power, .001f, .001f) : FLinearColor(.008f, .003f, .002f));
        LastStartSignal = StartSignal;
        if (bLookLog) fprintf(stderr, "STINT_START seq=%u time=%.3f red=%d power=%.3f\n",
            Frame.Sequence, Frame.ReplaySeconds, StartSignal, Power);
    }
    if (RearLight)
    {
        // The rear warning lamp flashes in rain. It is not a road-car brake lamp.
        const bool Pulse = Wet>.08f && FMath::Frac(Frame.ReplaySeconds*4.f)<.48f;
        RearLight->SetVectorParameterValue(TEXT("Radiance"), Pulse ?
            FLinearColor(46.f,.16f,.025f) : FLinearColor(.21f,.003f,.001f));
    }
    Wakes.Reset();
    bool ShowCockpit = false;
    for (auto& Pair : Cars)
    {
        auto& Car = Pair.Value;
        AStaticMeshActor* Actor = Car.Body.Get();
        if (!Actor) continue;
        const Stint::FPose* Found = nullptr;
        for (uint32 I = 0; I < Frame.Count; ++I)
            if (Frame.Cars[I].Code == Pair.Key) { Found = &Frame.Cars[I]; break; }
        Actor->SetActorHiddenInGame(Found == nullptr);
        if (!Found) continue;
        const FQuat Turn(FVector::UpVector, Found->Heading);
        const FQuat Slope(FVector::ForwardVector, -Found->Grade);
        // A cross-section selects the deck and supplies a fallback if the rendered
        // road does not cover the car. Road frame: X right, -Y forward.
        FStintBankSample Bank;
        if (RoadBank.bBanked) Bank = SampleBank(Found->Position.World(), Car.Station);
        const FQuat& Basis = Car.Basis;
        const int32 Index = int32(Found-Frame.Cars);
        const uint32 Packed = Frame.Loads[Index/2] >> (16*(Index%2));
        const float Dive = float(int8(Packed & 255u))/127.f;
        const float Roll = float(int8((Packed >> 8) & 255u))/127.f;
        const float Pressure = FMath::Square(FMath::Clamp(Found->Speed/93.f,0.f,1.f));
        const FQuat Suspension = FQuat(FVector::ForwardVector, .0085*Dive)
            * FQuat(FVector::RightVector, -.011*Roll);
        const FQuat Flat = Turn * Slope;
        const FVector HostPivot = Found->Position.World();
        const double Base = (HostPivot.Z + Bank.Lift) * .01;
        const StintContact::Pose Ground = ContactRoad
            ? ContactRoad->fit(Found->Position.East, Found->Position.South, Base, Found->Heading,
                               Found->Grade, Bank.Roll, Found->Steering, Dive, Roll, Pressure)
            : StintContact::Pose{Base, Found->Grade, Bank.Roll};
        const FQuat Road = Turn * FQuat(FVector::ForwardVector, -Ground.grade)
            * FQuat(FVector::RightVector, -Ground.bank);
        const FVector Pivot(HostPivot.X, HostPivot.Y, Ground.up * 100.);
        const FVector Drop = Road.RotateVector(FVector(0,0,-.79*Pressure));
        Actor->SetActorLocationAndRotation(Pivot + Drop, Road * Suspension * Basis);
        if (bContactLog)
        {
            fprintf(stderr, "STINT_CONTACT seq=%u code=%06x mask=%u station=%.3f host=%.4f base=%.4f up=%.4f "
                "pitch=%.5f bank=%.5f travelMM=%.2f,%.2f,%.2f,%.2f gapMM=%.2f,%.2f,%.2f,%.2f floorMM=%.2f floorHits=%u\n",
                Frame.Sequence, Found->Code, Ground.mask, Bank.Station, Found->Position.Up, Base, Ground.up,
                Ground.grade, Ground.bank, 1000*Ground.travel[0], 1000*Ground.travel[1],
                1000*Ground.travel[2], 1000*Ground.travel[3], 1000*Ground.gap[0], 1000*Ground.gap[1],
                1000*Ground.gap[2], 1000*Ground.gap[3], 1000*Ground.floorGap, Ground.floorHits);
        }
        if (Pair.Key == Selected && CameraMode == 1)
        {
            // Keep the onboard camera bolted to the sprung chassis, including on a seek and on banking.
            const FQuat Mount = Road*Suspension*Flat.Inverse();
            Lens->SetActorLocationAndRotation(Pivot+Drop+Mount.RotateVector(Eye-HostPivot),
                Mount*Lens->GetActorQuat());
        }
        if (bLookLog && Pair.Key == Selected && (LookLogFrames++ % 20) == 0)
        {
            // Roll measured back from the chassis transform the renderer uses.
            const FQuat Chassis = Actor->GetActorQuat() * Basis.Inverse();
            const double Measured = FMath::RadiansToDegrees(FMath::Asin(FMath::Clamp(Chassis.RotateVector(FVector(1, 0, 0)).Z, -1., 1.)));
            fprintf(stderr, "STINT_BANK seq=%u station=%.2f bankDeg=%.3f rollDeg=%.3f liftCm=%.1f weight=%.2f pos=%.1f,%.1f,%.1f\n",
                    Frame.Sequence, Bank.Station, FMath::RadiansToDegrees(Bank.Roll), Measured, Bank.Lift, Bank.Weight,
                    HostPivot.X, HostPivot.Y, HostPivot.Z);
        }
        // Evaluate spray in replay time. Stationary and distant cars generate no billboards.
        if (Mist && Wet>.02f && Found->Speed>13.f && FVector::DistSquared(Eye,Pivot)<FMath::Square(8500.))
        {
            const float Strength = FMath::Clamp((Found->Speed-13.f)/45.f,0.f,1.f)*FMath::Sqrt(Wet);
            const FVector Wind(Frame.WindX,Frame.WindY,0);
            for (int32 J=0; J<8; ++J)
            {
                const double T = FMath::Frac(double(Frame.ReplaySeconds)*2.8 + J*.125 + (Pair.Key%31)*.031);
                const double Side = (J%2 ? 1. : -1.);
                const double Scale = (1.-T*T)*Strength;
                const FVector Wake = Pivot + Road.RotateVector(FVector(Side*(75.+T*82.),180.+T*Found->Speed*22.,25.+T*86.))
                    + Wind*T*15.;
                if (FVector::DistSquared(Eye,Wake)<FMath::Square(145.)) continue;
                const FQuat Face = FQuat::FindBetweenNormals(FVector::UpVector,(Eye-Wake).GetSafeNormal());
                Wakes.Emplace(Face,Wake,FVector((1.4+4.8*T)*Scale,(1.1+3.*T)*Scale,1.));
            }
        }

        // Protect the camera car and ALL visible cars within 120 m in CustomDepth so
        // the anti-ghosting shutter never smears moving pack cars.
        bool Mask = Moving && (Pair.Key == Selected ||
            FVector::DistSquared(Eye, Found->Position.World()) < FMath::Square(12000.0));
        if (Mask != Car.Masked)
        {
            Actor->GetStaticMeshComponent()->SetRenderCustomDepth(Mask);
            for (auto& Wheel : Car.Wheels) if (Wheel.IsValid()) Wheel->SetRenderCustomDepth(Mask);
            Car.Masked = Mask;
        }
        if (Cockpit && Pair.Key == Selected && CameraMode == 1)
        {
            ShowCockpit = true;
            if (Cockpit->GetAttachParent() != Actor->GetRootComponent())
                Cockpit->AttachToComponent(Actor->GetRootComponent(), FAttachmentTransformRules::SnapToTargetIncludingScale);
        }
        // The slick is a surface of revolution. Move its circumferential UVs
        // instead of emitting a spurious straight-line velocity across the hub.
        // A shared per-car material keeps all four wheel phases in sync.
        auto* Surface = Car.TyreSurface.Get();
        const float Speed = Travelling ? FMath::Abs(Found->Speed) : 0.f;
        if (Surface)
        {
            Surface->SetScalarParameterValue(TEXT("Turns"), FMath::Fmod(Found->Roll, UE_TWO_PI) / UE_TWO_PI);
            Surface->SetScalarParameterValue(TEXT("MetresPerSecond"), Speed);
        }
        const FQuat Spin = Surface ? FQuat::Identity : FQuat(FVector::ForwardVector, Found->Roll);
        const int32 Finish = Speed < 8.f ? 0 : Speed < 32.f ? 1 : 2;
        const double Curvature = FMath::Tan(Found->Steering) / 3.405;
        for (int32 I = 0; I < 4; ++I)
        {
            auto* Wheel = Car.Wheels[I].Get();
            if (!Wheel) continue;
            const double Side = (I % 2 == 0) ? -1.0 : 1.0;
            const double Steering = I < 2 ? FMath::Atan(3.405 * Curvature / (1.0 - Side * .807 * Curvature)) : 0.0;
            // Keep the unsprung wheel centres on the road as the body pitches and rolls.
            // Both meshes have 35.9 cm tread radius. The host does not move the
            // wheels with sprung-body dive or heave, so cancel those transforms.
            const double HubZ = Ground.mask & (1u<<I) ? 35.9 + 100.*Ground.travel[I] : (I<2 ? 36.1 : 35.9);
            const FVector Hub = I < 2 ? FVector(Side*80.7,-169.1,HubZ) : FVector(Side*77.3,171.4,HubZ);
            const FQuat WheelBasis = Basis.Inverse()*Suspension.Inverse();
            Wheel->SetRelativeLocationAndRotation(WheelBasis.RotateVector(Hub+FVector(0,0,.79*Pressure)),
                WheelBasis*FQuat(FVector::UpVector,Steering)*Spin*Basis);
            if (bWheelLog && Pair.Key == Selected)
            {
                // Measure the attached component after parent, mount and steering
                // transforms. Report both edges of the flat tread to expose tilt.
                const FVector Center = Wheel->GetComponentLocation() * .01;
                const FVector Axle = Wheel->GetComponentQuat().RotateVector(Basis.UnrotateVector(FVector::ForwardVector));
                const FVector Tread = Center - Road.RotateVector(FVector::UpVector) * .359;
                for (int32 Shoulder = -1; Shoulder <= 1; ++Shoulder)
                {
                    const FVector Foot = Tread + Axle * (Shoulder * (I < 2 ? .117 : .1565));
                    double GroundZ = 0.;
                    unsigned Layer = 0;
                    const bool Hit = ContactRoad && ContactRoad->trace({Foot.X, Foot.Y, Foot.Z}, GroundZ, Layer);
                    fprintf(stderr, "STINT_WHEEL seq=%u code=%06x wheel=%d shoulder=%d hub=%.5f,%.5f,%.5f "
                        "axle=%.5f,%.5f,%.5f tread=%.5f,%.5f,%.5f hit=%d layer=%u surface=%.5f gapMM=%.3f\n",
                        Frame.Sequence, Found->Code, I, Shoulder, Center.X, Center.Y, Center.Z, Axle.X, Axle.Y,
                        Axle.Z, Foot.X, Foot.Y, Foot.Z, int32(Hit), Layer, GroundZ, Hit ? (Foot.Z-GroundZ)*1000. : 0.);
                }
            }
            if (!Surface && Finish != Car.Finish) Wheel->SetMaterial(0, Tyres[Finish].Get());
        }
        Car.Finish = Finish;
    }
    if (Cockpit && Cockpit->IsVisible() != ShowCockpit) Cockpit->SetVisibility(ShowCockpit);
    if (Mist)
    {
        if (Mist->IsVisible() != !Wakes.IsEmpty()) Mist->SetVisibility(!Wakes.IsEmpty());
        if (!Wakes.IsEmpty())
        {
            while (Mist->GetInstanceCount()<Wakes.Num()) Mist->AddInstance(Wakes[Mist->GetInstanceCount()]);
            const FTransform Empty(FQuat::Identity,Wakes[0].GetLocation(),FVector::ZeroVector);
            while (Wakes.Num()<Mist->GetInstanceCount()) Wakes.Add(Empty);
            Mist->BatchUpdateInstancesTransforms(0,Wakes,false,true,true);
        }
    }
    if (!Streaks[0]) return;
    for (auto& Batch : Trails) Batch.Reset();
    for (uint32 I = 0; I < Frame.SparkCount; ++I)
    {
        const auto& Particle = Frame.Sparks[I];
        const FVector A = Particle.Start.World(), B = Particle.End.World();
        const int32 Band = Particle.Heat < .32f ? 0 : Particle.Heat < .70f ? 1 : 2;
        const FVector Scale((B - A).Size() * .01, Particle.Diameter, Particle.Diameter);
        Trails[Band].Emplace((B - A).ToOrientationQuat(), (A + B) * .5, Scale);
    }
    for (int32 I = 0; I < 3; ++I)
    {
        auto* Batch = Streaks[I].Get();
        auto& Transforms = Trails[I];
        if (Transforms.IsEmpty())
        {
            if (Batch->IsVisible()) Batch->SetVisibility(false);
            continue;
        }
        if (!Batch->IsVisible()) Batch->SetVisibility(true);
        const int32 Live = Transforms.Num();
        while (Batch->GetInstanceCount() < Live) Batch->AddInstance(Transforms[Batch->GetInstanceCount()]);
        const FTransform Hidden(FQuat::Identity, Transforms[0].GetTranslation(), FVector::ZeroVector);
        while (Transforms.Num() < Batch->GetInstanceCount()) Transforms.Add(Hidden);
        Batch->BatchUpdateInstancesTransforms(0, Transforms, false, true, true);
    }
#endif
}

void AStintMode::LoadRoadBank(const FString& Stem)
{
    RoadBank = FStintRoadBank();
    ContactRoad.Reset();
    // The film road the host drives on (FilmRoads, or SpaSurvey for the live Spa set). Its XZ matches the base
    // road the plain look uses, and only relative heights are taken from it, so it serves both looks.
    TArray<FString> Dirs;
    FString Override;
    if (FParse::Value(FCommandLine::Get(), TEXT("StintRoadDir="), Override) && !Override.IsEmpty()) Dirs.Add(Override);
    if (FParse::Param(FCommandLine::Get(), TEXT("StintSpa"))) Dirs.Add(FPaths::ProjectContentDir() / TEXT("SpaSurvey"));
    Dirs.Add(FPaths::ProjectContentDir() / TEXT("FilmRoads"));
    // The first folder with a valid <Stem>Road.bin wins; its <Stem>Bank.bin (same station count) is optional.
    for (const FString& Dir : Dirs)
    {
        TArray<uint8> Road, Bank;
        if (!FFileHelper::LoadFileToArray(Road, *(Dir / Stem + TEXT("Road.bin")), FILEREAD_Silent))
            continue;
        const int32 N = Road.Num() / 20;
        if (N < 3 || Road.Num() != N * 20)
        {
            UE_LOG(LogTemp, Warning, TEXT("Stint bank: %s has %d road bytes, ignored"), *Dir, Road.Num());
            continue;
        }
        const bool Banked = FFileHelper::LoadFileToArray(Bank, *(Dir / Stem + TEXT("Bank.bin")), FILEREAD_Silent) &&
                            Bank.Num() == N * 12;
        if (!Banked && Bank.Num() > 0)
            UE_LOG(LogTemp, Warning, TEXT("Stint bank: %s has %d bank bytes for %d stations, ignored"), *Dir, Bank.Num(), N);
        RoadBank.Left.SetNum(N);
        RoadBank.Right.SetNum(N);
        RoadBank.CenterZ.SetNum(N);
        RoadBank.BankRad.SetNum(N);
        RoadBank.bBanked = Banked;
        for (int32 I = 0; I < N; ++I)
        {
            float R[5], B[3] = {0.f, 0.f, 0.f};
            FMemory::Memcpy(R, Road.GetData() + I * 20, 20);
            if (Banked) FMemory::Memcpy(B, Bank.GetData() + I * 12, 12);
            else B[0] = B[1] = R[4];
            // Files are east, up, south metres; UE is east, south, up centimetres.
            RoadBank.Left[I] = FVector3f(R[0], R[1], B[0]) * 100.f;
            RoadBank.Right[I] = FVector3f(R[2], R[3], B[1]) * 100.f;
            RoadBank.CenterZ[I] = R[4] * 100.f;
            RoadBank.BankRad[I] = FMath::IsFinite(B[2]) ? B[2] : 0.f;
        }
        // Load contact geometry from exactly the survey the host selected.
        // The plain maps may have different absolute elevations.
        if (FParse::Param(FCommandLine::Get(), TEXT("StintCinema")) ||
            FParse::Param(FCommandLine::Get(), TEXT("StintSpa")) || !Override.IsEmpty())
        {
            TArray<uint8> ContactData;
            const FString Path = Dir / Stem + TEXT("Contact.bin");
            if (FFileHelper::LoadFileToArray(ContactData, *Path, FILEREAD_Silent))
            {
                auto Surface = MakeShared<StintContact::Surface>();
                if (Surface->load(ContactData.GetData(), ContactData.Num())) ContactRoad = Surface;
            }
            if (bContactLog || bLookLog)
                fprintf(stderr, "STINT_LOOK contact file=%s triangles=%d loaded=%d\n", TCHAR_TO_UTF8(*Path),
                    FMath::Max(0, (ContactData.Num()-16)/40), int32(ContactRoad.IsValid()));
        }
        if (bLookLog) fprintf(stderr, "STINT_LOOK road file=%s stations=%d banked=%d\n", TCHAR_TO_UTF8(*(Dir / Stem)), N, int32(Banked));
        return;
    }
}

FStintBankSample AStintMode::SampleBank(const FVector& Position, int32& Station) const
{
    FStintBankSample Out;
    const int32 N = RoadBank.Left.Num();
    if (N < 3) return Out;
    auto Mid = [this](int32 I) { return FVector3f((RoadBank.Left[I] + RoadBank.Right[I]) * .5f); };
    auto Dist2 = [&](int32 I) {
        const FVector3f M = Mid(I);
        const double DX = M.X - Position.X, DY = M.Y - Position.Y, DZ = RoadBank.CenterZ[I] - Position.Z;
        return DX * DX + DY * DY + DZ * DZ;
    };
    // Follow the car from its last station; search the whole lap after a seek or a jump. The 3D distance
    // keeps a crossover's upper and lower roads apart.
    int32 Best = INDEX_NONE;
    double BestD = TNumericLimits<double>::Max();
    if (Station >= 0 && Station < N)
    {
        for (int32 K = -40; K <= 40; ++K)
        {
            const int32 I = (Station + K + N) % N;
            const double D = Dist2(I);
            if (D < BestD) { BestD = D; Best = I; }
        }
        if (BestD > FMath::Square(2500.)) Best = INDEX_NONE;
    }
    if (Best == INDEX_NONE)
    {
        BestD = TNumericLimits<double>::Max();
        for (int32 I = 0; I < N; ++I)
        {
            const double D = Dist2(I);
            if (D < BestD) { BestD = D; Best = I; }
        }
    }
    Station = Best;
    // Interpolate along the segment on the side of the nearest station the car is on.
    const FVector2f P(Position.X, Position.Y);
    auto Project = [&](int32 A, int32 B, float& T) {
        const FVector2f From(Mid(A).X, Mid(A).Y), To(Mid(B).X, Mid(B).Y);
        const FVector2f Seg = To - From;
        T = FMath::Clamp(FVector2f::DotProduct(P - From, Seg) / FMath::Max(Seg.SizeSquared(), 1.f), 0.f, 1.f);
        return (From + Seg * T - P).SizeSquared();
    };
    const int32 Prev = (Best + N - 1) % N, Next = (Best + 1) % N;
    float T0 = 0.f, T1 = 0.f;
    const float D0 = Project(Prev, Best, T0), D1 = Project(Best, Next, T1);
    const int32 A = D1 <= D0 ? Best : Prev, B = D1 <= D0 ? Next : Best;
    const float T = D1 <= D0 ? T1 : T0;
    const FVector3f L = FMath::Lerp(RoadBank.Left[A], RoadBank.Left[B], T);
    const FVector3f R = FMath::Lerp(RoadBank.Right[A], RoadBank.Right[B], T);
    const float CenterZ = FMath::Lerp(RoadBank.CenterZ[A], RoadBank.CenterZ[B], T);
    const float Angle = FMath::Lerp(RoadBank.BankRad[A], RoadBank.BankRad[B], T);
    const FVector2f Across(R.X - L.X, R.Y - L.Y);
    const float Width2 = Across.SizeSquared();
    if (Width2 < 1.f) return Out;
    // 0 on the left edge, 1 on the right edge. Pit lane and run-off cars fade out of the banking.
    const float U = FVector2f::DotProduct(P - FVector2f(L.X, L.Y), Across) / Width2;
    const float Outside = FMath::Max(-U, U - 1.f);
    Out.Weight = 1.f - FMath::SmoothStep(.08f, .45f, Outside);
    const float Surface = FMath::Lerp(L.Z, R.Z, FMath::Clamp(U, 0.f, 1.f));
    Out.Lift = FMath::Clamp(Surface - CenterZ, -250.f, 250.f) * Out.Weight;
    Out.Roll = FMath::Clamp(Angle, -.6f, .6f) * Out.Weight;
    Out.Station = float(A) + (B == A ? 0.f : T);
    return Out;
}

void AStintMode::EndPlay(const EEndPlayReason::Type Reason)
{
#if PLATFORM_MAC
    if (Bridge)
    {
        UGameViewportClient::OnViewportRendered().Remove(Bridge->OnPresent);
        TSharedPtr<FStintBridge, ESPMode::ThreadSafe> Shared = Bridge;
        ENQUEUE_RENDER_COMMAND(StintReleaseIOSurface)([Shared](FRHICommandListImmediate&)
        {
            Shared->ShutdownRenderThread();
        });
        FlushRenderingCommands();
    }
    Bridge.Reset();
#endif
    ReleaseSpectators();
    Super::EndPlay(Reason);
}
