"""Cook a single unlit, depth-tested additive material for the skid block particles."""
import unreal

library = unreal.EditorAssetLibrary
editor = unreal.MaterialEditingLibrary
folder = "/Game/Stint/Effects"
name = "M_SkidSpark"
asset = f"{folder}/{name}"
if library.does_asset_exist(asset):
    material = library.load_asset(asset)
    editor.delete_all_material_expressions(material)
else:
    material = unreal.AssetToolsHelpers.get_asset_tools().create_asset(
        name, folder, unreal.Material, unreal.MaterialFactoryNew()
    )
material.set_editor_property("blend_mode", unreal.BlendMode.BLEND_ADDITIVE)
material.set_editor_property("shading_model", unreal.MaterialShadingModel.MSM_UNLIT)
material.set_editor_property("used_with_instanced_static_meshes", True)
heat = editor.create_material_expression(material, unreal.MaterialExpressionVectorParameter, -300, 0)
heat.set_editor_property("parameter_name", "Heat")
heat.set_editor_property("default_value", unreal.LinearColor(25, 6, 0.5, 1))
assert editor.connect_material_property(heat, "", unreal.MaterialProperty.MP_EMISSIVE_COLOR)
editor.recompile_material(material)
assert library.save_loaded_asset(material, False)
unreal.log("[Stint] Saved skid spark material")
