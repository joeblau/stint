#include "StintSpectators.h"
#include "StintMode.h"
#include "Components/HierarchicalInstancedStaticMeshComponent.h"
#include "Engine/StaticMesh.h"
#include "Engine/World.h"
#include "MassEntitySubsystem.h"
#include "Materials/MaterialInstanceDynamic.h"
#include "Misc/CommandLine.h"
#include "Misc/FileHelper.h"
#include "Misc/Parse.h"
#include "Misc/Paths.h"
#include "Serialization/MemoryReader.h"
#include <cstdio>

void AStintMode::SeatSpectators(UStaticMeshComponent* Detail, const FString& Stem, const FQuat& Basis)
{
    auto* Subsystem = GetWorld()->GetSubsystem<UMassEntitySubsystem>();
    if (!Subsystem || !Spectators.IsEmpty()) return;

    // Fall back to the complete photographed rows if any assets are unavailable.
    UStaticMesh* Models[3];
    for (int32 Pose=0; Pose<3; ++Pose)
    {
        const FString Path = FString::Printf(TEXT("/Game/Stint/Effects/Grandstand/StaticMeshes/Spectator%d.Spectator%d"), Pose, Pose);
        Models[Pose] = LoadObject<UStaticMesh>(nullptr, *Path);
        if (!Models[Pose]) return;
    }
    auto* Near = LoadObject<UMaterialInterface>(nullptr, TEXT("/Game/Stint/Effects/M_Spectator.M_Spectator"));
    auto* Far = LoadObject<UMaterialInterface>(nullptr, TEXT("/Game/Stint/Effects/M_Tribune.M_Tribune"));
    if (!Near || !Far) return;

    TArray<uint8> Data;
    const FString File = FPaths::ProjectContentDir() / TEXT("StintLand") / (Stem + TEXT("Seats.bin"));
    if (!FFileHelper::LoadFileToArray(Data, *File) || Data.Num()<8 || FMemory::Memcmp(Data.GetData(),"SR01",4)) return;
    FMemoryReader Reader(Data);
    Reader.Seek(4);
    int32 Rows = 0;
    Reader << Rows;
    if (Rows<=0 || Rows>20000 || Data.Num()!=8+Rows*28) return;

    struct FRow { FVector3f A, B; float Heading; int32 Seats; };
    TArray<FRow> Layout;
    Layout.Reserve(Rows);
    int32 Total = 0;
    for (int32 I=0; I<Rows; ++I)
    {
        float P[7];
        Reader.Serialize(P,sizeof(P));
        const FVector3f A(P[0],P[2],P[1]), B(P[3],P[5],P[4]);
        const int32 Count = FMath::Clamp(FMath::FloorToInt((B-A).Size()/.62f),1,512);
        Layout.Add({A,B,P[6],Count});
        Total += Count;
    }
    if (Total>180000) return;

    auto& Manager = Subsystem->GetMutableEntityManager();
    const UScriptStruct* Fragments[] = {FStintSpectatorFragment::StaticStruct()};
    const auto Archetype = Manager.CreateArchetype(MakeArrayView(Fragments));
    FRandomStream Random(2026);
    {
        const auto Creation = Manager.BatchCreateEntities(Archetype,Total,Spectators);
        int32 Index = 0;
        for (const FRow& Row : Layout)
        {
            for (int32 Seat=0; Seat<Row.Seats; ++Seat)
            {
                auto& Person = Manager.GetFragmentDataChecked<FStintSpectatorFragment>(Spectators[Index++]);
                const float T = (Seat + Random.FRandRange(.39f,.61f)) / Row.Seats;
                Person.Position = FMath::Lerp(Row.A,Row.B,T)*100.f;
                Person.Yaw = FMath::RadiansToDegrees(Row.Heading) + Random.FRandRange(-14.f,14.f);
                Person.Height = Random.FRandRange(.91f,1.13f);
                Person.Pose = Random.FRand()<.12f ? 2 : Random.RandRange(0,1);
            }
        }
    }

    // Seats are immutable. Publish transforms once and let HISM cull the
    // sections as the camera moves, without ticking thousands of actors.
    TArray<FTransform> Poses[3];
    for (const auto Entity : Spectators)
    {
        const auto& Person = Manager.GetFragmentDataChecked<FStintSpectatorFragment>(Entity);
        Poses[Person.Pose].Emplace(FRotator(0.,Person.Yaw,0.).Quaternion()*Basis,
            FVector(Person.Position),FVector(1.,1.,Person.Height));
    }
    const int32 Range = bPhotoreal ? 11000 : 5800;
    int32 PathSamples = 0;
    const bool PathCapture = FParse::Value(FCommandLine::Get(), TEXT("StintPathSamples="), PathSamples);
    for (int32 Pose=0; Pose<3; ++Pose)
    {
        auto* Group = NewObject<UHierarchicalInstancedStaticMeshComponent>(this);
        Group->SetMobility(EComponentMobility::Static);
        Group->SetStaticMesh(Models[Pose]);
        Group->SetMaterial(0,Near);
        Group->SetCollisionEnabled(ECollisionEnabled::NoCollision);
        Group->SetCanEverAffectNavigation(false);
        Group->SetCastShadow(false);
        Group->SetAffectDistanceFieldLighting(false);
        Group->SetVisibleInRayTracing(PathCapture);
        Group->InstancingRandomSeed = 2026 + Pose;
        Group->SetCullDistances(Range,Range);
        Group->AddInstances(Poses[Pose],false,false,false);
        Group->RegisterComponent();
    }
    auto* DistantRows = UMaterialInstanceDynamic::Create(Far, Detail);
    DistantRows->SetScalarParameterValue(TEXT("StartDistance"), float(Range-150));
    Detail->SetMaterial(0,DistantRows);
    fprintf(stderr,"STINT_CROWD rows=%d entities=%d range=%d\n",Rows,Total,Range);
}

void AStintMode::ReleaseSpectators()
{
    if (Spectators.IsEmpty()) return;
    if (auto* Subsystem = GetWorld()->GetSubsystem<UMassEntitySubsystem>())
        Subsystem->GetMutableEntityManager().BatchDestroyEntities(Spectators);
    Spectators.Reset();
}
