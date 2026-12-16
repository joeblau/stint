using UnrealBuildTool;

public class StintUE5 : ModuleRules
{
    public StintUE5(ReadOnlyTargetRules target) : base(target)
    {
        PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
        PublicDependencyModuleNames.AddRange(new[] { "Core", "CoreUObject", "Engine", "MassCore" });
        PrivateDependencyModuleNames.AddRange(new[] { "MassEntity", "Json", "RHI", "RenderCore", "Slate", "SlateCore" });
        if (target.Platform == UnrealTargetPlatform.Mac)
        {
            PrivateDependencyModuleNames.Add("MetalRHI");
            PublicFrameworks.AddRange(new[] { "IOSurface", "CoreVideo", "Metal", "Foundation" });
        }
    }
}
