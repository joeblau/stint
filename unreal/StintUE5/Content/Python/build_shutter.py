"""Build the replay camera's anti-ghosting depth-aware shutter."""
import unreal

assets = unreal.EditorAssetLibrary
edit = unreal.MaterialEditingLibrary
folder = "/Game/Stint/Effects"
name = "M_ReplayShutter"
asset = f"{folder}/{name}"
if assets.does_asset_exist(asset):
    material = assets.load_asset(asset)
    edit.delete_all_material_expressions(material)
else:
    material = unreal.AssetToolsHelpers.get_asset_tools().create_asset(
        name, folder, unreal.Material, unreal.MaterialFactoryNew()
    )
material.set_editor_property("material_domain", unreal.MaterialDomain.MD_POST_PROCESS)
material.set_editor_property("blendable_location", unreal.BlendableLocation.BL_SCENE_COLOR_AFTER_TONEMAPPING)


def expression(kind, x, y, **props):
    node = edit.create_material_expression(material, kind, x, y)
    for prop, value in props.items():
        node.set_editor_property(prop, value)
    return node


def texture(slot, y):
    return expression(unreal.MaterialExpressionSceneTexture, -850, y, scene_texture_id=slot)


inputs = {
    "ImageNow": texture(unreal.SceneTextureId.PPI_POST_PROCESS_INPUT0, -520),
    "ViewDepth": texture(unreal.SceneTextureId.PPI_SCENE_DEPTH, -280),
    "CarDepth": texture(unreal.SceneTextureId.PPI_CUSTOM_DEPTH, -40),
    "Travel": expression(unreal.MaterialExpressionVectorParameter, -850, 200, parameter_name="Travel"),
    "Pan": expression(unreal.MaterialExpressionScalarParameter, -850, 420, parameter_name="Pan"),
}

code = """
float3 center = ImageNow.rgb;
float z = max(1.0, ViewDepth.r);
float2 uv = GetViewportUV(Parameters);
float2 px = View.ViewSizeAndInvSize.zw;

// Protect EVERY F1 car up to 120 m (12000 cm) AND guard a 1.5-pixel silhouette margin
// around wings, rear diffuser and tyres so TSR anti-aliased fringe pixels NEVER ghost
// or bleed trails onto the asphalt behind moving cars.
float carHere = CarDepth.r;
if (carHere < 12000.0 && carHere <= z + 28.0) return center;

// Dilated 4-neighbor car silhouette guard (eliminates dark/colored halo edge behind diffuser & wing)
float2 off1 = px * 1.5;
float cL = SceneTextureLookup(ViewportUVToSceneTextureUV(saturate(uv - float2(off1.x, 0)), PPI_CustomDepth), PPI_CustomDepth, false).r;
float cR = SceneTextureLookup(ViewportUVToSceneTextureUV(saturate(uv + float2(off1.x, 0)), PPI_CustomDepth), PPI_CustomDepth, false).r;
float cU = SceneTextureLookup(ViewportUVToSceneTextureUV(saturate(uv - float2(0, off1.y)), PPI_CustomDepth), PPI_CustomDepth, false).r;
float cD = SceneTextureLookup(ViewportUVToSceneTextureUV(saturate(uv + float2(0, off1.y)), PPI_CustomDepth), PPI_CustomDepth, false).r;
float minCarNbr = min(min(cL, cR), min(cU, cD));

if (minCarNbr < 12000.0 && minCarNbr <= z + 28.0) return center;

float2 delta = ((uv - 0.5) * Travel.z + Travel.xy) / z + float2(Pan, 0);
float len = length(delta * View.ViewSizeAndInvSize.xy);

if (len < 0.85) return center;
delta *= min(1.0, 10.0 / len);

// Smooth 8-tap Gaussian-weighted directional shutter with strict bilateral depth + dilated car rejection
float3 sum = center * 1.35;
float weight = 1.35;
[unroll]
for (int k = -4; k <= 4; ++k)
{
    if (k == 0) continue;
    float fk = (float)k * 0.125;
    float2 q = saturate(uv + delta * fk);
    float2 dUV = ViewportUVToSceneTextureUV(q, PPI_SceneDepth);
    float sampleZ = SceneTextureLookup(dUV, PPI_SceneDepth, false).r;
    float carZ = SceneTextureLookup(ViewportUVToSceneTextureUV(q, PPI_CustomDepth), PPI_CustomDepth, false).r;
    // Check 1-px neighbor at tap too so tap never pulls a TSR car edge pixel
    float carZ2 = SceneTextureLookup(ViewportUVToSceneTextureUV(saturate(q + float2(0, px.y)), PPI_CustomDepth), PPI_CustomDepth, false).r;
    float cTap = min(carZ, carZ2);
    float gauss = exp(-0.14 * (float)(k * k));
    float depthW = saturate(1.15 - abs(sampleZ - z) * 5.5 / max(120.0, z));
    float w = gauss * depthW;
    if (cTap < 12000.0 && cTap <= sampleZ + 28.0) w = 0.0;
    float2 tap = ClampSceneTextureUV(ViewportUVToSceneTextureUV(q, PPI_PostProcessInput0), PPI_PostProcessInput0);
    sum += w * SceneTextureLookup(tap, PPI_PostProcessInput0, true).rgb;
    weight += w;
}
return sum / weight;
"""

args = []
for key in inputs:
    item = unreal.CustomInput()
    item.set_editor_property("input_name", key)
    args.append(item)
node = expression(
    unreal.MaterialExpressionCustom,
    -300,
    0,
    code=code,
    inputs=args,
    output_type=unreal.CustomMaterialOutputType.CMOT_FLOAT3,
)
for key, source in inputs.items():
    if not edit.connect_material_expressions(source, "", node, key):
        raise RuntimeError(f"Cannot connect {key}")
if not edit.connect_material_property(node, "", unreal.MaterialProperty.MP_EMISSIVE_COLOR):
    raise RuntimeError("Cannot connect shutter output")
edit.recompile_material(material)
if not assets.save_loaded_asset(material, False):
    raise RuntimeError("Cannot save shutter")
unreal.log("[Stint] Saved anti-ghosting replay shutter")
