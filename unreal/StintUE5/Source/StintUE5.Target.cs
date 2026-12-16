using UnrealBuildTool;

public class StintUE5Target : TargetRules
{
    public StintUE5Target(TargetInfo Target) : base(Target)
    {
        Type = TargetType.Game;
        DefaultBuildSettings = BuildSettingsVersion.Latest;
        ExtraModuleNames.Add("StintUE5");
    }
}
