"""
Unreal Engine 5 startup hook executed automatically by PythonScriptPlugin when StintUE5 opens.
On first launch (before /Game/Maps/L_MiamiGP exists), automatically imports MiamiVenue.glb and
builds the complete Miami International Autodrome level with lighting and 20 broadcast cameras.
"""

import unreal  # type: ignore
import import_miami


def _auto_setup_miami_if_missing() -> None:
    if unreal.EditorAssetLibrary.does_asset_exist(import_miami.MAP_ASSET_PATH):
        unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).load_level(import_miami.MAP_ASSET_PATH)
        unreal.log(
            f"[Stint] {import_miami.MAP_ASSET_PATH} already exists. "
            "To re-import after re-baking, run: import import_miami; import_miami.import_and_build_miami_level(True)"
        )
        return

    unreal.log("[Stint] First launch detected — auto-importing offline Miami International Autodrome...")
    try:
        import_miami.import_and_build_miami_level(force_reimport=True)
    except Exception as exc:
        unreal.log_error(f"[Stint] Auto-import failed: {exc}")


if not any(arg in unreal.SystemLibrary.get_command_line().lower() for arg in ("-executepythonscript", "-run=", "-game")):
    _auto_setup_miami_if_missing()
