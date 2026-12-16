using UnrealBuildTool;

public class StintUE5EditorTarget : TargetRules
{
    public StintUE5EditorTarget(TargetInfo Target) : base(Target)
    {
        Type = TargetType.Editor;
        DefaultBuildSettings = BuildSettingsVersion.Latest;
        ExtraModuleNames.Add("StintUE5");
    }
}
