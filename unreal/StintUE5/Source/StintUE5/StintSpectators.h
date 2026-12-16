#pragma once

#include "CoreMinimal.h"
#include "Mass/EntityFragments.h"
#include "StintSpectators.generated.h"

/** Fixed seat in the replay world. Pose and clothing remain stable across seeks. */
USTRUCT()
struct FStintSpectatorFragment : public FMassFragment
{
    GENERATED_BODY()

    FVector3f Position = FVector3f::ZeroVector;
    float Yaw = 0.f;
    float Height = 1.f;
    uint8 Pose = 0;
};
