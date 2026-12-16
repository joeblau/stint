#pragma once

#include "CoreMinimal.h"
#include "GameFramework/GameModeBase.h"
#include "Mass/EntityHandle.h"
#include "StintMode.generated.h"

class ACameraActor;
class AStaticMeshActor;
class FStintBridge;
namespace StintContact { class Surface; }
class UStaticMeshComponent;
class UInstancedStaticMeshComponent;
class UHierarchicalInstancedStaticMeshComponent;
class UMaterialInterface;
class UMaterialInstanceDynamic;

/** Lightweight level actor holding one HISM component for fast instanced venue scenery. */
UCLASS()
class AStintInstancedScenery : public AActor
{
    GENERATED_BODY()
public:
    AStintInstancedScenery();

    UPROPERTY(VisibleAnywhere, BlueprintReadOnly, Category = "Stint")
    TObjectPtr<UHierarchicalInstancedStaticMeshComponent> InstancedMesh;
};

struct FStintCar
{
    TWeakObjectPtr<AStaticMeshActor> Body;
    FQuat Basis = FQuat::Identity;
    TWeakObjectPtr<UStaticMeshComponent> Wheels[4];
    TWeakObjectPtr<UMaterialInstanceDynamic> TyreSurface;
    int32 Finish = -1;
    bool Masked = false;
    // Last road station found for this car (-1 = search the whole lap).
    int32 Station = -1;
};

/** Cross-section of the road the host drives on, from <Stem>Road.bin and <Stem>Bank.bin. */
struct FStintRoadBank
{
    // Per station, UE centimetres: left and right asphalt edges (with their banked heights) and the centre height.
    TArray<FVector3f> Left, Right;
    TArray<float> CenterZ, BankRad;
    // False when only <Stem>Road.bin was found: the edges then sit at the centre height and nothing rolls,
    // but the night rig still aims its floodlights at the road.
    bool bBanked = false;
    bool IsValid() const { return Left.Num() > 2; }
};

/** Result of placing a car on the banked cross-section. */
struct FStintBankSample
{
    float Roll = 0.f;      // radians, + raises the car's right side
    float Lift = 0.f;      // centimetres to add to the host's centre-line height
    float Weight = 0.f;    // 0 off the road (pit lane, run-off), 1 on the asphalt
    float Station = -1.f;  // fractional station
};

/** One floodlight or street lamp head of the level, used by the night rig. */
struct FStintLamp
{
    FVector Head = FVector::ZeroVector;
    FRotator Aim = FRotator::ZeroRotator;
    bool Flood = true;
};

/** Offscreen game driven by the Stint display clock. The host also owns audio and the HUD. */
UCLASS()
class AStintMode : public AGameModeBase
{
    GENERATED_BODY()
public:
    AStintMode();
    virtual void BeginPlay() override;
    virtual void Tick(float DeltaSeconds) override;
    virtual void EndPlay(const EEndPlayReason::Type EndPlayReason) override;
private:
    TSharedPtr<FStintBridge, ESPMode::ThreadSafe> Bridge;
    TMap<uint32, FStintCar> Cars;
    TWeakObjectPtr<UMaterialInterface> Tyres[3];
    UPROPERTY() TObjectPtr<UStaticMesh> SparkShape;
    UPROPERTY() TObjectPtr<UStaticMesh> SprayPlane;
    UPROPERTY() TObjectPtr<UInstancedStaticMeshComponent> Streaks[3];
    TArray<FTransform> Trails[3];
    UPROPERTY() TObjectPtr<ACameraActor> Lens;
    UPROPERTY() TObjectPtr<UStaticMeshComponent> Cockpit;
    UPROPERTY() TObjectPtr<UMaterialInstanceDynamic> Shutter;
    int32 ShutterIndex = INDEX_NONE;
    void BindSurfaces();
    TArray<FMassEntityHandle> Spectators;
    void SeatSpectators(UStaticMeshComponent* Detail, const FString& Stem, const FQuat& Basis);
    void ReleaseSpectators();
    void SetLighting(bool Day);
    void UpdateAdaptiveQuality(float DeltaSeconds, float TargetHz);
    UPROPERTY() TObjectPtr<UMaterialInstanceDynamic> RacingSurfaceMat;
    UPROPERTY() TObjectPtr<UMaterialInstanceDynamic> SkyMaterial;
    UPROPERTY() TObjectPtr<UMaterialInstanceDynamic> MistMaterial;
    UPROPERTY() TObjectPtr<UInstancedStaticMeshComponent> Mist;
    UPROPERTY() TArray<TObjectPtr<UMaterialInstanceDynamic>> WetSurfaces;
    UPROPERTY() TArray<TObjectPtr<UMaterialInstanceDynamic>> LitSurfaces;
    TArray<FStintLamp> Lamps;
    TArray<int32> PoolLamp;     // lamp index held by each pool light, -1 when free
    TArray<FTransform> Wakes;
    FVector LastPoolOrigin = FVector(1.e7);
    FVector LastPoolForward = FVector::ZeroVector;
    double LastShadowSwap = 0.0;
    void PlaceFloodlights(const FVector& Eye, const FVector& Forward);
    void CollectLamps();
    float SunPitch = -36.f, SunYaw = -52.f, CloudCover = -1.f;
    float SunBase = 10.5f;
    void SetWeather(float Cloud, float Rain);
    UPROPERTY() TObjectPtr<UMaterialInstanceDynamic> StreetGlass;
    UPROPERTY() TObjectPtr<UMaterialInstanceDynamic> RearLight;
    UPROPERTY() TObjectPtr<UMaterialInstanceDynamic> StartLight;
    int32 LastStartSignal = INDEX_NONE;
    UPROPERTY() TObjectPtr<UMaterialInstanceDynamic> TunnelLight;
    UPROPERTY() TObjectPtr<UMaterialInstanceDynamic> FloodlightMat;
    // Night rig: a budgeted pool of spot lights placed at the level's floodlight and lamp heads.
    UPROPERTY() TArray<TObjectPtr<class USpotLightComponent>> StreetLights;
    // Per-circuit look (CircuitLook.inl, generated by bake-cinema.py).
    void ResolveLook();
    float LookSunScale = .76f, LookMinEV = 10.f, LookMaxEV = 14.f, LookFog = .015f, LookTemperature = 5120.f;
    bool bLookFound = false;
    // Values SetLighting chose; SetWeather blends from these instead of overwriting them.
    float KeyTemperature = 5380.f, FogBase = .013f, FogOpacity = .71f;
    // Exposure compensation SetLighting chose; Tick adds the onboard lift at night.
    float ExposureBias = 0.f;
    // Car roll and lift on banked road (<Stem>Bank.bin).
    FStintRoadBank RoadBank;
    TSharedPtr<StintContact::Surface> ContactRoad;
    bool bContactLog = false;
    bool bWheelLog = false;
    void LoadRoadBank(const FString& Stem);
    FStintBankSample SampleBank(const FVector& Position, int32& Station) const;
    bool bLookLog = false;
    int32 LookLogFrames = 0;
    TArray<float> GpuFrameMs;   // -StintLookLog: GPU frame time samples for STINT_GPU lines
    int32 LastLighting = -1;
    float LastWetness = -1.f;
    uint32 LastState = 0;
    uint32 LastShot = 0;
    double LastChange = 0;
    bool Idle = false;
    // Adaptive TSR quality scaler state (keeps frame pacing smoothly inside 60/90/120 Hz budgets)
    float SmoothFrameMs = 12.f;
    float CurrentScreenPct = 72.f;
    float MinScreenPct = 55.f;
    double LastQualityAdjustTime = 0.0;
    bool bIsNightVenue = false;
    // Native (velocity-buffer) motion blur replaces the post-tonemap shutter in live playback.
    bool bPhotoreal = false;
};
