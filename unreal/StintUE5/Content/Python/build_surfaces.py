"""Build photorealistic F1 clear-coat + 2x2 twill carbon, racing surface, water, barriers, catch fences & lights.

W3-MAT: the racing surface, water, chain-link fence and scanned barrier masters read the shared CC0 library that
import_details.py brings in under /Game/Stint/Effects/Surfaces (textures.py --shared) and the per-circuit rubber
data textures (bake-rubber.py). When that library is missing the previous shaders are built instead. After the
masters, the venue glTF material instances that StintLook does not rebind (catch fence, armco, Tecpro, water,
glass, drains, industrial facades) are re-parented onto them, and DirectX-encoded legacy normal maps that the glTF
importer flipped are un-flipped. Every W3-MAT step is failure-tolerant: an error is logged, never raised.

    STINT_MAT_ONLY=1   skip preserve_track_detail() and fleet_lods.py (material iteration runs)
    STINT_MAT_DIR=dir  load cinema_materials.py / ground_materials.py from dir instead of Content/Python
"""
import json
import os
import re
import struct
import traceback
from pathlib import Path

import unreal as ue

assets = ue.EditorAssetLibrary
tools = ue.AssetToolsHelpers.get_asset_tools()
edit = ue.MaterialEditingLibrary
prop = ue.MaterialProperty
sampler = ue.MaterialSamplerType
folder = "/Game/Stint/Effects"
fleet = "/Game/Stint/Fleet/Articulated/MiamiFleet/Textures/TX_miami_"


def _first_existing_texture(candidates):
    for p in candidates:
        if assets.does_asset_exist(p):
            return assets.load_asset(p)
    return None


def preserve_track_detail():
    """Enable 32-bit UVs and disable Nanite on thin multi-kilometre road/barrier ribbons across all imported venues."""
    editor = ue.get_editor_subsystem(ue.StaticMeshEditorSubsystem)
    all_assets = assets.list_assets("/Game/Stint", recursive=True, include_folder=False)
    ribbon_tokens = (
        "Track_Asphalt",
        "Track_WhiteLines",
        "Track_Aprons",
        "Track_TurquoiseAprons",
        "Track_StreetAprons",
        "Track_Kerbs",
        "Track_Drainage",
        "Track_PitLane",
        "Track_EscapeRoads",
        "Track_Barriers",
        "Track_CatchFences",
        "Track_Sponsors",
        "Track_Tecpro",
        "Terrain_Ground",
        "Sponsors",
        "Tecpro",
    )
    uv32_skip = ("Kerbs", "Terrain_Ground", "EscapeRoads")
    count = 0
    for path in all_assets:
        mesh_name = path.rsplit("/", 1)[-1].split(".")[0]
        if not any(tok in mesh_name for tok in ribbon_tokens):
            continue
        asset = assets.load_asset(path)
        if not isinstance(asset, ue.StaticMesh):
            continue
        changed = False
        if not any(s in mesh_name for s in uv32_skip):
            try:
                settings = editor.get_lod_build_settings(asset, 0)
                field = next((n for n in dir(settings) if n.startswith("use_full_precision")), None)
                if field and not settings.get_editor_property(field):
                    settings.set_editor_property(field, True)
                    editor.set_lod_build_settings(asset, 0, settings)
                    changed = True
            except Exception:
                pass
        try:
            nanite = asset.get_editor_property("nanite_settings")
            if nanite and nanite.get_editor_property("enabled"):
                nanite.set_editor_property("enabled", False)
                asset.set_editor_property("nanite_settings", nanite)
                changed = True
        except Exception:
            pass
        if changed:
            assets.save_loaded_asset(asset, False)
            count += 1
    ue.log(f"[Stint] Preserved precision & disabled Nanite on {count} road/ribbon static meshes")


def begin(name, shading):
    path = f"{folder}/{name}"
    if assets.does_asset_exist(path):
        m = assets.load_asset(path)
        edit.delete_all_material_expressions(m)
    else:
        m = tools.create_asset(name, folder, ue.Material, ue.MaterialFactoryNew())
    m.set_editor_property("shading_model", shading)
    m.set_editor_property("two_sided", True)
    # a rebuilt material starts from the defaults of a fresh one (a failed W3-MAT build may have changed them)
    m.set_editor_property("tangent_space_normal", True)
    m.set_editor_property("blend_mode", ue.BlendMode.BLEND_OPAQUE)
    return m


def node(kind, x, y, **props):
    value = edit.create_material_expression(material, kind, x, y)
    for key, v in props.items():
        value.set_editor_property(key, v)
    return value


def custom(code, components, x, y, **inputs):
    args = []
    for name in inputs:
        arg = ue.CustomInput()
        arg.set_editor_property("input_name", name)
        args.append(arg)
    output = getattr(ue.CustomMaterialOutputType, "CMOT_FLOAT" + str(components))
    shader = node(ue.MaterialExpressionCustom, x, y, code=code, inputs=args, output_type=output)
    for name, src in inputs.items():
        assert edit.connect_material_expressions(src, "", shader, name) or \
            edit.connect_material_expressions(src, "return", shader, name), name
    return shader


def sample(texture, kind, x, y, uv=None, param=None):
    if isinstance(texture, str):
        texture = assets.load_asset(texture)
    if not texture:
        raise ValueError("Missing circuit texture")
    cls = ue.MaterialExpressionTextureSampleParameter2D if param else ue.MaterialExpressionTextureSample
    expr = node(cls, x, y, texture=texture, sampler_type=kind)
    if param:
        expr.set_editor_property("parameter_name", param)
    if uv:
        assert edit.connect_material_expressions(uv, "", expr, "UVs")
    return expr


def link(expr, slot, output=""):
    assert edit.connect_material_property(expr, output, slot), (expr, slot)


W3_OK = set()   # W3-MAT masters that compiled and saved in this run


def save(checked=False):
    edit.recompile_material(material)
    if checked:
        # UE 5.9 GetStatistics finishes the compile and raises (or returns zero counts) when the shader map failed,
        # which lets guarded() fall back to the previous shader instead of shipping the default material.
        st = edit.get_statistics(material)
        if st.num_pixel_shader_instructions <= 0:
            raise RuntimeError(f"{material.get_name()} failed to compile (no pixel shader)")
        ue.log(f"[W3MAT] {material.get_name()} ps={st.num_pixel_shader_instructions} samplers={st.num_samplers}")
    assert assets.save_loaded_asset(material, False)
    if checked:
        W3_OK.add(material.get_name())
    ue.log("[Stint] Saved " + material.get_name())



SURF = folder + "/Surfaces"


def surf(name):
    """Shared-library texture (import_details.py) or None."""
    path = f"{SURF}/{name}"
    return assets.load_asset(path) if assets.does_asset_exist(path) else None


def have_surfaces(*names):
    return all(assets.does_asset_exist(f"{SURF}/{n}") for n in names)


def tobj(texture, kind, x, y, param=None):
    """Texture object (for Custom HLSL: Texture2DSample(Name, NameSampler, uv))."""
    if isinstance(texture, str):
        texture = assets.load_asset(texture) if assets.does_asset_exist(texture) else None
    if not texture:
        raise ValueError("Missing texture for texture object")
    cls = ue.MaterialExpressionTextureObjectParameter if param else ue.MaterialExpressionTextureObject
    expr = node(cls, x, y, texture=texture, sampler_type=kind)
    if param:
        expr.set_editor_property("parameter_name", param)
    return expr


# Tiled textures inside the W3-MAT Custom nodes sample through the view's shared wrap sampler (world-group filtering,
# TSR mip bias), so a node with many texture objects binds one sampler instead of one per texture (Metal allows 16
# per stage). Data / clamped textures keep their own sampler.
SHARED_SAMPLER = "View.MaterialTextureBilinearWrapedSampler"
OWN_SAMPLER = ("Wear", "Survey", "Front", "Layer", "Boards")


def shared_samplers(code, keep=OWN_SAMPLER):
    return re.sub(r"\b(\w+)Sampler\b", lambda mt: mt.group(0) if mt.group(1) in keep else SHARED_SAMPLER, code)


def custom_multi(code, components, x, y, extra, **inputs):
    """Custom node with additional named outputs: extra = {"Name": components}; assign them in the HLSL."""
    shader = custom(shared_samplers(code), components, x, y, **inputs)
    outs = []
    for name, comps in extra.items():
        o = ue.CustomOutput()
        o.set_editor_property("output_name", name)
        o.set_editor_property("output_type", getattr(ue.CustomMaterialOutputType, "CMOT_FLOAT" + str(comps)))
        outs.append(o)
    shader.set_editor_property("additional_outputs", outs)
    return shader


def link_any(expr, slot, names):
    for n in names:
        if edit.connect_material_property(expr, n, slot):
            return True
    raise AssertionError((expr, slot, names))


def guarded(label, fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
        return True
    except Exception:
        ue.log_error(f"[Stint] W3-MAT step '{label}' failed:\n" + traceback.format_exc())
        return False


# World-space tangent frame for world-aligned (metre) UVs: x -> +X, y -> +Y, around the vertex normal.
WS_FRAME = """
float3 Nv = normalize(Nrm);
float3 Tw = normalize(float3(1.0, 0.0, 0.0) - Nv * Nv.x);
float3 Bw = cross(Nv, Tw);
"""


def _legacy_racing_surface_shader(mat_name="M_RacingSurface"):
    """Photorealistic multi-scale racing asphalt with rubbered groove, aggregate normal, and live Wetness."""
    global material
    diff_tex = _first_existing_texture([
        "/Game/Stint/Miami/MiamiVenue/Textures/TX_textures_asphalt_main_diff",
        "/Game/Stint/Monaco/MonacoVenue/Textures/TX_textures_asphalt_main_diff",
        "/Game/Stint/Miami/MiamiVenue/Textures/TX_clean_asphalt_Diffuse",
    ])
    norm_tex = _first_existing_texture([
        "/Game/Stint/Miami/MiamiVenue/Textures/TX_asphalt_track_nor_gl",
        "/Game/Stint/Monaco/MonacoVenue/Textures/TX_asphalt_track_nor_gl",
        "/Game/Stint/Miami/MiamiVenue/Textures/TX_textures_asphalt_main_norm",
        "/Game/Stint/Miami/MiamiVenue/Textures/TX_clean_asphalt_nor_gl",
    ])
    if not diff_tex or not norm_tex:
        ue.log_warning(f"[Stint] Skipping {mat_name}: asphalt textures not yet imported")
        return

    material = begin(mat_name, ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    tex = node(ue.MaterialExpressionTextureCoordinate, -1520, 60)
    wet = node(ue.MaterialExpressionScalarParameter, -1520, -280, parameter_name="Wetness", default_value=0.0)
    # Preserve physical grain size through kerb pinches and wider straights.
    world = node(ue.MaterialExpressionWorldPosition,-1540,380)
    micro = custom("return P.xy*.005;", 2, -1240, 260, P=world)
    macro = custom("return Coord * float2(0.85, 0.45);", 2, -1240, -100, Coord=tex)
    base = sample(diff_tex, sampler.SAMPLERTYPE_COLOR, -960, -140, macro)
    grain = sample(diff_tex, sampler.SAMPLERTYPE_COLOR, -960, 140, micro)
    n_micro = sample(norm_tex, sampler.SAMPLERTYPE_NORMAL, -960, 440, micro)
    n_macro = sample(norm_tex, sampler.SAMPLERTYPE_NORMAL, -960, 700, macro)

    # The venue baker encodes station in seven-metre tiles. Recover a
    # normalized lap distance so each racing groove follows its own corners.
    station = node(ue.MaterialExpressionScalarParameter, -1500, -490, parameter_name="StationScale", default_value=1.0/750.0)
    patch = node(ue.MaterialExpressionScalarParameter, -1500, -620, parameter_name="Fresh", default_value=0.0)
    path_uv = custom("return float2(Coord.x, Coord.y*Scale);", 2, -1250, -380, Coord=tex,Scale=station)
    rubber = sample(folder+"/MiamiRubber",sampler.SAMPLERTYPE_COLOR,-965,-355,path_uv,"Wear")
    surface = custom("""
float groove=saturate((.745-Wear.r)*2.55);
float track=saturate(1.-abs(Coord.x-.5)*2.);
float marble=smoothstep(.135,.225,Aggregate.r)*(1.-smoothstep(.05,.38,track));
float patchiness=saturate(.52+(Paving.g-.105)*1.8+.08*sin(Coord.y*.67));
float3 stone=max(.011,lerp(Paving.rgb,Aggregate.rgb,.59));
float edge = (1.-smoothstep(.02,.31,track));
float debris = smoothstep(.13,.19,Aggregate.r)*edge;
stone *= clamp(.92 + (Aggregate.g-.1)*2.1 - .25*debris,.57,1.32);
float3 tone=stone * float3(.84,.88,.93) * (1.-.42*groove-.27*marble-.16*Fresh);
float film=saturate(Wet*(.65+patchiness*.72-.18*groove));
float dryRough=clamp(.74-.20*groove+(Aggregate.g-.11)*1.1-.06*Fresh,.4,.88);
return float4(tone*lerp(1.,.36,film),lerp(dryRough,.095+.08*groove,film));
""",4,-560,0,Coord=tex,Paving=base,Aggregate=grain,Wet=wet,Wear=rubber,Fresh=patch)

    link(custom("return Road.rgb;", 3, -240, -60, Road=surface), prop.MP_BASE_COLOR)
    link(custom("return Road.a;", 1, -240, 140, Road=surface), prop.MP_ROUGHNESS)
    link(custom("return lerp(0.45, 0.85, saturate(Wet));", 1, -240, 320, Wet=wet), prop.MP_SPECULAR)
    link(
        custom(
            "float3 n = normalize(float3((N1.xy * 0.62 + N2.xy * 0.32) * (1.0 - 0.65 * saturate(Wet)), 1.0)); return n;",
            3, -240, 520, N1=n_micro, N2=n_macro, Wet=wet,
        ),
        prop.MP_NORMAL,
    )
    save()



RACING_HLSL = r"""
// ---- uniform selections: street (rubber data set B alpha), resurfaced (Fresh)
float4 meta = Wear.SampleLevel(WearSampler, float2(0.5 / 4096.0, 8.5 / 16.0), 0.0);
float street = meta.a;
float2 m = P.xy * 0.01;                                   // metres
// ---- rubber / racing-line data: 32768 texels per lap, bilinear along the lap only
float t = frac(UV.y * Scale);
float x = t * 32768.0 - 0.5;
float i0 = floor(x);
float f = x - i0;
float j0 = i0 < 0.0 ? i0 + 32768.0 : i0;
float j1 = j0 + 1.0 >= 32768.0 ? 0.0 : j0 + 1.0;
float2 c0 = float2((fmod(j0, 4096.0) + 0.5) / 4096.0, (floor(j0 / 4096.0) + 0.5) / 16.0);
float2 c1 = float2((fmod(j1, 4096.0) + 0.5) / 4096.0, (floor(j1 / 4096.0) + 0.5) / 16.0);
float4 A = lerp(Wear.SampleLevel(WearSampler, c0, 0.0), Wear.SampleLevel(WearSampler, c1, 0.0), f);
float4 B = lerp(Wear.SampleLevel(WearSampler, c0 + float2(0.0, 0.5), 0.0), Wear.SampleLevel(WearSampler, c1 + float2(0.0, 0.5), 0.0), f);
// Pit lane: StintLook "PitLane" = 1, or a road object much smaller than the lap. Bounding radius / lap: every full-lap
// asphalt mesh >= 0.107 (Sepang), every film-set / Spa pit lane <= 0.051; resurfaced patches (Fresh) are lap sections.
// The pit lane gets a centred lane of rubber, no racing-line, brake, traction or marble marks.
float pit = max(PitLane, (Radius * 0.0014 * Scale < 0.085 && Fresh < 0.5) ? 1.0 : 0.0);
A.r = lerp(A.r, 0.5, pit); A.b *= 1.0 - pit; B.r *= 1.0 - pit; B.b *= 1.0 - pit;
float w = max(A.a * 32.0, 4.0);
float lat = (UV.x - A.r) * w;                             // metres from the racing line, + toward the right edge
float along = UV.y / 0.14;                                // metres along the lap
float edgeDist = min(UV.x, 1.0 - UV.x) * w;
// ---- world-space breakup
float4 n1 = Texture2DSample(Noise, NoiseSampler, m / 23.0);
float4 n2 = Texture2DSample(Noise, NoiseSampler, m / 3.1 + 0.37);
float4 n3 = Texture2DSample(Noise, NoiseSampler, m / 170.0 + 0.71);
float breakup = saturate(0.55 + (n1.r - 0.5) * 2.6 + (n2.g - 0.5) * 1.4);
float q0 = (abs(lat) - 0.8) / 0.33, q1 = lat / 1.5, q2 = (abs(lat) - 0.8) / 0.22;
float lanes = exp(-q0 * q0) * 0.7 + exp(-q1 * q1) * 0.45;
float rubber = saturate(A.g * lanes * (0.55 + 0.8 * breakup));
float streaks = saturate((Texture2DSample(Noise, NoiseSampler, float2(lat / 6.0, along / 160.0)).r - 0.42) * 3.2);
float tyreLane = exp(-q2 * q2);
float brake = saturate(A.b * tyreLane * streaks * 1.5);
float trac = saturate(B.b * tyreLane * streaks * 1.2);
float sgn = B.g * 2.0 - 1.0;
float outLat = lat * (sgn >= 0.0 ? 1.0 : -1.0);
float marbleZone = B.r * saturate(abs(sgn) * 2.0) * saturate((outLat - 1.6) / 1.2) * saturate(edgeDist / 0.6);
float marbles = marbleZone * saturate((n2.a - 0.5) * 6.0 + marbleZone * 2.2 - 1.4);
float dust = saturate((abs(lat) - 2.6) / 2.5) * saturate(1.0 - edgeDist / 2.5 + 0.35) * (1.0 - 0.5 * A.g);
// ---- scanned asphalt, two rotated scales (anti-tiling)
float tile = Fresh > 0.5 ? 2.1 : (street > 0.5 ? 4.04 : 2.0);
float2 u1 = m / tile;
float2 u2 = float2(0.799 * m.x - 0.602 * m.y, 0.602 * m.x + 0.799 * m.y) / (tile * 2.63) + 0.31;
float2 d1x = ddx(u1), d1y = ddy(u1), d2x = ddx(u2), d2y = ddy(u2);
float4 D1 = 0.0, D2 = 0.0, N1 = 0.5, N2 = 0.5, M1 = 1.0;
[branch] if (Fresh > 0.5)
{
    D1 = FD.SampleGrad(FDSampler, u1, d1x, d1y); D2 = FD.SampleGrad(FDSampler, u2, d2x, d2y);
    N1 = FN.SampleGrad(FNSampler, u1, d1x, d1y); N2 = FN.SampleGrad(FNSampler, u2, d2x, d2y);
    M1 = FM.SampleGrad(FMSampler, u1, d1x, d1y);
}
else if (street > 0.5)
{
    D1 = SD.SampleGrad(SDSampler, u1, d1x, d1y); D2 = SD.SampleGrad(SDSampler, u2, d2x, d2y);
    N1 = SN.SampleGrad(SNSampler, u1, d1x, d1y); N2 = SN.SampleGrad(SNSampler, u2, d2x, d2y);
    M1 = SM.SampleGrad(SMSampler, u1, d1x, d1y);
}
else
{
    D1 = MD.SampleGrad(MDSampler, u1, d1x, d1y); D2 = MD.SampleGrad(MDSampler, u2, d2x, d2y);
    N1 = MN.SampleGrad(MNSampler, u1, d1x, d1y); N2 = MN.SampleGrad(MNSampler, u2, d2x, d2y);
    M1 = MM.SampleGrad(MMSampler, u1, d1x, d1y);
}
float mixw = smoothstep(0.38, 0.62, n1.b * 0.7 + n3.g * 0.6 - 0.15);
float3 alb = lerp(D1.rgb, D2.rgb, mixw);
// macro tone (+-8 %) and race-weekend rubber dust over the whole width (scan 0.082 -> ~0.071 on a raced track;
// resurfaced sections stay as scanned)
alb *= (0.92 + 0.16 * n3.r) * lerp(0.86, 1.0, saturate(Fresh));
float rough = M1.g;
// ---- rubber, brake/traction streaks, marbles, off-line dust
alb *= (1.0 - 0.36 * rubber) * (1.0 - 0.45 * brake) * (1.0 - 0.35 * trac) * (1.0 - 0.6 * marbles) * (1.0 + 0.12 * dust);
rough = lerp(rough, 0.58, saturate(rubber * 0.7 + brake * 0.6));
rough = lerp(rough, 0.93, saturate(marbles + dust * 0.4));
// ---- wet: porous darkening, a drying line, puddles in low spots, rain ripples
float wet = saturate(Wet);
float lineDry = saturate(A.g * lanes * 1.3) * saturate((0.6 - wet) * 3.0);
float damp = saturate(wet * 2.2) * (1.0 - 0.8 * lineDry);
// puddles only form once the surface is properly wet (none at all when dry: they were mirror patches at grazing angles)
float pud = saturate((wet * 1.2 - 0.42 - M1.b * 0.45 - (n1.b - 0.5) * 0.8 + (n3.b - 0.5) * 0.5) * 4.0) * (1.0 - lineDry)
          * saturate((wet - 0.3) * 5.0);
alb *= lerp(1.0, 0.52, damp) * lerp(1.0, 0.86, pud);
rough = lerp(rough, 0.3, damp);
rough = lerp(rough, 0.035, pud);
float2 nxy = (N1.xy * 2.0 - 1.0) * (1.0 - mixw) + (N2.xy * 2.0 - 1.0) * mixw;
nxy *= (1.0 - 0.45 * damp) * (1.0 - pud);
float rain = saturate(wet * 2.0 - 0.6) * pud;
float2 ru = m / 0.6;
float2 rdx = ddx(ru) / 4.0, rdy = ddy(ru) / 4.0;
[branch] if (rain > 0.001)
{
    float frame = floor(frac(Time * 1.35) * 16.0);
    float2 ruv = (frac(ru) + float2(fmod(frame, 4.0), floor(frame / 4.0))) / 4.0;
    float4 R = Rip.SampleGrad(RipSampler, ruv, rdx, rdy);
    nxy += (R.xy * 2.0 - 1.0) * rain * 0.8;
}
""" + WS_FRAME + r"""
float3 nt = normalize(float3(nxy, 1.0));
NormalWS = normalize(Tw * nt.x + Bw * nt.y + Nv * nt.z);
Occlusion = lerp(1.0, M1.r, 0.6);
return float4(saturate(alb), clamp(rough, 0.03, 1.0));
"""


def build_racing_surface_shader(mat_name="M_RacingSurface"):
    """Scanned CC0 asphalt (world metres, two rotated scales), per-circuit racing-line rubber / brake / marbles data,
    porous wet darkening, drying line, puddles and rain ripples. World-space normal output."""
    global material
    need = ["T_AsphaltMain_D", "T_AsphaltMain_N", "T_AsphaltMain_M", "T_AsphaltStreet_D", "T_AsphaltStreet_N",
            "T_AsphaltStreet_M", "T_AsphaltFresh_D", "T_AsphaltFresh_N", "T_AsphaltFresh_M", "T_Noise", "T_Ripples_N"]
    wear_default = next((p for p in (folder + "/MonzaRubber", folder + "/MiamiRubber") if assets.does_asset_exist(p)), None)
    if not have_surfaces(*need) or not wear_default:
        ue.log_warning(f"[Stint] {mat_name}: shared surface library missing, building the previous shader")
        return _legacy_racing_surface_shader(mat_name)
    material = begin(mat_name, ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    material.set_editor_property("two_sided", False)
    material.set_editor_property("tangent_space_normal", False)
    S = sampler
    C, N, Mk = S.SAMPLERTYPE_COLOR, S.SAMPLERTYPE_NORMAL, S.SAMPLERTYPE_MASKS
    ins = dict(
        UV=node(ue.MaterialExpressionTextureCoordinate, -1700, -600),
        P=node(ue.MaterialExpressionWorldPosition, -1700, -480),
        Nrm=node(ue.MaterialExpressionVertexNormalWS, -1700, -360),
        Wet=node(ue.MaterialExpressionScalarParameter, -1700, -240, parameter_name="Wetness", default_value=0.0),
        Scale=node(ue.MaterialExpressionScalarParameter, -1700, -120, parameter_name="StationScale", default_value=1.0 / 750.0),
        Fresh=node(ue.MaterialExpressionScalarParameter, -1700, 0, parameter_name="Fresh", default_value=0.0),
        PitLane=node(ue.MaterialExpressionScalarParameter, -1700, 60, parameter_name="PitLane", default_value=0.0),
        Radius=(node(ue.MaterialExpressionObjectRadius, -1700, 180) if hasattr(ue, "MaterialExpressionObjectRadius")
                else node(ue.MaterialExpressionConstant, -1700, 180, r=1.0e9)),
        Time=node(ue.MaterialExpressionTime, -1700, 120),
        Wear=tobj(wear_default, S.SAMPLERTYPE_LINEAR_COLOR, -1700, 240, "Wear"),
        MD=tobj(surf("T_AsphaltMain_D"), C, -1400, -600), MN=tobj(surf("T_AsphaltMain_N"), N, -1400, -480),
        MM=tobj(surf("T_AsphaltMain_M"), Mk, -1400, -360),
        SD=tobj(surf("T_AsphaltStreet_D"), C, -1400, -240), SN=tobj(surf("T_AsphaltStreet_N"), N, -1400, -120),
        SM=tobj(surf("T_AsphaltStreet_M"), Mk, -1400, 0),
        FD=tobj(surf("T_AsphaltFresh_D"), C, -1400, 120), FN=tobj(surf("T_AsphaltFresh_N"), N, -1400, 240),
        FM=tobj(surf("T_AsphaltFresh_M"), Mk, -1400, 360),
        Noise=tobj(surf("T_Noise"), Mk, -1400, 480), Rip=tobj(surf("T_Ripples_N"), N, -1400, 600),
    )
    road = custom_multi(RACING_HLSL, 4, -700, 0, {"NormalWS": 3, "Occlusion": 1}, **ins)
    link(custom("return Road.rgb;", 3, -300, -100, Road=road), prop.MP_BASE_COLOR)
    link(custom("return Road.a;", 1, -300, 60, Road=road), prop.MP_ROUGHNESS)
    link(road, prop.MP_NORMAL, "NormalWS")
    link(road, prop.MP_AMBIENT_OCCLUSION, "Occlusion")
    link(node(ue.MaterialExpressionConstant, -300, 300, r=0.5), prop.MP_SPECULAR)
    save(checked=True)


MAT_ONLY = os.environ.get("STINT_MAT_ONLY") == "1"
if os.environ.get("STINT_DETAILS_ONLY") != "1" and not MAT_ONLY:
    preserve_track_detail()
for _name in ("M_RacingSurface", "M_MonacoRacingSurface"):
    if not guarded(_name, build_racing_surface_shader, _name):
        guarded(_name + " (previous shader)", _legacy_racing_surface_shader, _name)

# ---------------------------------------------------------------------------
# M_Bodywork: Photorealistic Dual-Lobe Metallic Clear Coat + 2x2 Twill Carbon Weave!
# Automatically detects bare carbon (Packed.g in [0.44, 0.62] and Packed.b < 0.22)
# and applies true anisotropic 2x2 woven carbon-fibre normals & specular sheen!
# ---------------------------------------------------------------------------
if assets.does_asset_exist(fleet + "NOR") and assets.does_asset_exist(fleet + "PaintORM"):
    material = begin("M_Bodywork", ue.MaterialShadingModel.MSM_CLEAR_COAT)
    paint = sample(fleet + "NOR", sampler.SAMPLERTYPE_COLOR, -1100, -520, param="Livery")
    shade = node(ue.MaterialExpressionVertexColor, -1100, -180)
    orm = sample(fleet + "PaintORM", sampler.SAMPLERTYPE_LINEAR_COLOR, -1100, 140)
    wpos = node(ue.MaterialExpressionWorldPosition, -1100, 400)
    objpos = node(ue.MaterialExpressionObjectPositionWS, -1100, 620)

    # Object-locked, derivative-antialiased 2x2 twill carbon weave:
    # Moves rigidly with the car at 330 km/h and smoothly fades before Nyquist aliasing!
    carbon = custom("""
float isCarbon = smoothstep(0.42, 0.50, Packed.g) * (1.0 - smoothstep(0.56, 0.66, Packed.g)) * (1.0 - smoothstep(0.18, 0.34, Packed.b));
float3 rel = WPos - ObjPos;
float2 p = (rel.xy + rel.yz * 0.65) * 0.62;
float fw = max(length(ddx(p)), length(ddy(p)));
float aa = saturate(1.0 - fw * 1.8) * isCarbon;
float u = p.x + p.y;
float v = p.y - p.x;
float warp = step(fmod(abs(floor(u) - floor(v)), 4.0), 1.99);
float across = lerp(v, u, warp);
float cell = frac(across);
float relief = pow(sin(3.14159265 * cell), 0.7);
float dRelief = cos(3.14159265 * cell) * 0.22;
float nx = lerp(dRelief, -dRelief, warp) * aa;
float ny = lerp(-dRelief, dRelief, warp) * aa;
float sheen = lerp(1.0, 0.84 + 0.22 * warp + 0.10 * relief, aa);
return float4(nx, ny, sheen, isCarbon);
""", 4, -660, 260, Packed=orm, WPos=wpos, ObjPos=objpos)

    link(
        custom(
            "float3 col = Pigment.rgb * saturate(Occlusion.rgb * 1.06); float3 carb = col * Carbon.z; return lerp(col, carb, Carbon.w);",
            3, -300, -420, Pigment=paint, Occlusion=shade, Carbon=carbon,
        ),
        prop.MP_BASE_COLOR,
    )
    link(
        custom("return lerp(Packed.b, 0.0, Carbon.w);", 1, -300, -260, Packed=orm, Carbon=carbon),
        prop.MP_METALLIC,
    )
    link(
        custom(
            "float r = Packed.g; float rCarb = clamp(0.28 + 0.14 * (1.0 - Carbon.z), 0.18, 0.48); return lerp(r, rCarb, Carbon.w);",
            1, -300, -100, Packed=orm, Carbon=carbon,
        ),
        prop.MP_ROUGHNESS,
    )
    link(orm, prop.MP_AMBIENT_OCCLUSION, "R")
    link(
        custom(
            "return normalize(float3(Carbon.x, Carbon.y, 1.0));",
            3, -300, 140, Carbon=carbon,
        ),
        prop.MP_NORMAL,
    )
    # Deep automotive clear coat on painted bodywork + satin resin clear coat on carbon!
    link(
        custom(
            "float paintCC = (1.0 - smoothstep(0.32, 0.50, Packed.g)) * (1.0 - smoothstep(0.45, 0.72, Packed.b)) * 0.94;"
            "return max(paintCC, Carbon.w * 0.42);",
            1, -300, 360, Packed=orm, Carbon=carbon,
        ),
        prop.MP_CUSTOM_DATA0,
    )
    link(
        custom(
            "return lerp(0.115, 0.25, Carbon.w);",
            1, -300, 560, Carbon=carbon,
        ),
        prop.MP_CUSTOM_DATA1,
    )
    # Soft sky highlights for polished panels, including surfaces outside the SSR image.
    if assets.does_asset_exist(folder + "/CloudField"):
        reflected = node(ue.MaterialExpressionReflectionVectorWS, -1580, 860)
        sky_ray = custom("return normalize(float3(R.xy,max(.012,R.z)*1.45));",3,-1290,800,R=reflected)
        sky = sample(folder + "/CloudField",sampler.SAMPLERTYPE_LINEAR_COLOR,-950,870,sky_ray)
        fill = node(ue.MaterialExpressionScalarParameter,-900,1090,parameter_name="NightFill",default_value=0.0)
        link(custom("""
float gloss = 1.-smoothstep(.24,.55,Packed.g);
float daylight = 1.-saturate(NightFill*2.38);
return min(Sky.rgb,4.)*smoothstep(0.,.24,R.z)*gloss*daylight*.038;
""",3,-490,860,Sky=sky,R=reflected,Packed=orm,NightFill=fill),prop.MP_EMISSIVE_COLOR)
    save()

# ---------------------------------------------------------------------------
# M_Practical: Emissive practical lights (start gantry, rain LEDs, tunnel & floodlights)
# ---------------------------------------------------------------------------
material = begin("M_Practical", ue.MaterialShadingModel.MSM_UNLIT)
link(
    node(
        ue.MaterialExpressionVectorParameter,
        -320,
        0,
        parameter_name="Radiance",
        default_value=ue.LinearColor(8.0, 0.04, 0.008, 1.0),
    ),
    prop.MP_EMISSIVE_COLOR,
)
save()

# ---------------------------------------------------------------------------
# M_Harbor: Single Layer Water, three world-aligned octaves of a directional wave spectrum (T_WaterN), with
# Pool/Harbour colour parameters so venue pool and lake instances can share it. Previous shader as fallback.
# ---------------------------------------------------------------------------
def _legacy_harbor():
    global material
    material = begin("M_Harbor", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    tex = node(ue.MaterialExpressionTextureCoordinate, -1060, 0)
    clock = node(ue.MaterialExpressionTime, -1060, 220)
    camv = node(ue.MaterialExpressionCameraVectorWS, -1060, 440)
    waves = custom("""
    float2 p = Coord * 12.0;
    float2 grad = max(abs(ddx(p)), abs(ddy(p)));
    float4 freq = float4(2.8, 7.6, 19.5, 39.0);
    float4 phase = float4(p.x + 0.48 * p.y, p.y - 0.62 * p.x, p.x + 0.18 * p.y, p.y + 0.87 * p.x);
    float4 slope = cos(phase * freq + Seconds * float4(1.1, -2.5, 3.8, -5.2)
                   + sin(phase.wxyz * 1.35 + Seconds * 0.48)) * saturate(1.0 - freq * length(grad) * 0.34);
    return normalize(float3(dot(slope, float4(0.038, -0.022, 0.064, 0.034)),
                            dot(slope, float4(0.022, 0.048, 0.018, 0.044)), 1.0));
    """, 3, -580, 80, Coord=tex, Seconds=clock)

    link(waves, prop.MP_NORMAL)
    # Beer-Lambert deep sapphire/emerald shifting with grazing Fresnel view angle!
    link(
        custom(
            "float ndv = saturate(abs(CamV.z));"
            "float fres = pow(1.0 - ndv, 3.2);"
            "float3 deep = float3(0.004, 0.048, 0.088);"
            "float3 shallow = float3(0.016, 0.135, 0.175);"
            "return lerp(deep, shallow, saturate(fres * 0.72 + Wave.x * 1.4));",
            3, -240, -180, CamV=camv, Wave=waves,
        ),
        prop.MP_BASE_COLOR,
    )
    link(node(ue.MaterialExpressionConstant, -240, 260, r=0.095), prop.MP_ROUGHNESS)
    link(node(ue.MaterialExpressionConstant, -240, 420, r=0.52), prop.MP_SPECULAR)
    save()



WATER_HLSL = r"""
float2 m = P.xy * 0.01;
float2 wind = float2(0.83, 0.56);
float2 a = m / 1.6 + wind * Time * 0.045;
float2 b = float2(0.6 * m.x - 0.8 * m.y, 0.8 * m.x + 0.6 * m.y) / 7.0 - wind * Time * 0.021;
float2 c = m / 31.0 + float2(-wind.y, wind.x) * Time * 0.008;
float dist = length(P - Eye) * 0.01;
float fine = 1.0 - smoothstep(60.0, 420.0, dist);
float2 n = (Texture2DSample(W, WSampler, a).xy * 2.0 - 1.0) * 0.55 * fine
         + (Texture2DSample(W, WSampler, b).xy * 2.0 - 1.0) * 0.75
         + (Texture2DSample(W, WSampler, c).xy * 2.0 - 1.0) * 0.6;
n *= Chop;
""" + WS_FRAME + r"""
float3 nt = normalize(float3(n, 1.0));
return normalize(Tw * nt.x + Bw * nt.y + Nv * nt.z);
"""


def build_harbor():
    global material
    if not have_surfaces("T_WaterN") or not hasattr(ue, "MaterialExpressionSingleLayerWaterMaterialOutput"):
        return _legacy_harbor()
    material = begin("M_Harbor", ue.MaterialShadingModel.MSM_SINGLE_LAYER_WATER)
    material.set_editor_property("two_sided", False)
    material.set_editor_property("tangent_space_normal", False)
    out = node(ue.MaterialExpressionSingleLayerWaterMaterialOutput, -200, 400)
    scat = node(ue.MaterialExpressionVectorParameter, -600, 360, parameter_name="Scattering",
                default_value=ue.LinearColor(0.00005, 0.0003, 0.00035, 1.0))
    absb = node(ue.MaterialExpressionVectorParameter, -600, 520, parameter_name="Absorption",
                default_value=ue.LinearColor(0.0045, 0.0009, 0.0006, 1.0))
    for src, pin in ((scat, "ScatteringCoefficients"), (absb, "AbsorptionCoefficients"),
                     (node(ue.MaterialExpressionConstant, -600, 680, r=0.1), "PhaseG")):
        assert edit.connect_material_expressions(src, "", out, pin), pin
    # Venue water planes often sit a few centimetres over un-carved terrain (Miami's marina, park lakes): with physical
    # absorption alone that water is clear and the ground shows through. Scale what is seen through the surface as if
    # the water were at least murky-harbour deep; deep water is unchanged in look (its bottom is already absorbed).
    behind = node(ue.MaterialExpressionScalarParameter, -600, 800, parameter_name="BehindScale", default_value=0.3)
    if not edit.connect_material_expressions(behind, "", out, "ColorScaleBehindWater"):
        ue.log_warning("[Stint] M_Harbor: SLW output has no ColorScaleBehindWater pin")
    waves = custom(WATER_HLSL, 3, -700, 200,
                   P=node(ue.MaterialExpressionWorldPosition, -1300, 0),
                   Eye=node(ue.MaterialExpressionCameraPositionWS, -1300, 120),
                   Nrm=node(ue.MaterialExpressionVertexNormalWS, -1300, 240),
                   Time=node(ue.MaterialExpressionTime, -1300, 360),
                   Chop=node(ue.MaterialExpressionScalarParameter, -1300, 480, parameter_name="Chop", default_value=1.0),
                   W=tobj(surf("T_WaterN"), sampler.SAMPLERTYPE_NORMAL, -1300, 600))
    link(node(ue.MaterialExpressionConstant3Vector, -400, -200, constant=ue.LinearColor(0.0, 0.0, 0.0, 1.0)), prop.MP_BASE_COLOR)
    link(waves, prop.MP_NORMAL)
    link(node(ue.MaterialExpressionScalarParameter, -400, -60, parameter_name="Roughness", default_value=0.045), prop.MP_ROUGHNESS)
    link(node(ue.MaterialExpressionConstant, -400, 40, r=0.0), prop.MP_METALLIC)
    link(node(ue.MaterialExpressionConstant, -400, 180, r=0.5), prop.MP_SPECULAR)
    save(checked=True)


if not guarded("M_Harbor (single layer water)", build_harbor):
    guarded("M_Harbor (previous shader)", _legacy_harbor)


# ---------------------------------------------------------------------------
# M_ChainLink: 50 mm diamond debris fence, analytically box-filtered wires (no moire), posts and cables; fractional
# coverage uses UE-managed raster dithering and path-traced stochastic opacity instead of solid panels.
# UVs of Temporary_Track_CatchFences: U = 4.546 m along, V = 2.46 m up.
# ---------------------------------------------------------------------------
FENCE_HLSL = r"""
float2 mm = float2(UV.x * 4.546, UV.y * 2.46);
float s = 0.0354;                       // spacing between parallel wires (50 mm diamond)
float2 q = float2(mm.x + mm.y, mm.x - mm.y) * (0.70710678 / s);
float2 fw = max(fwidth(q), 1e-4);
float facing = max(abs(dot(normalize(Nw), normalize(V))), 0.22);
float cw = saturate(0.0034 / s / facing);   // wire 3.4 mm, thicker in projection at grazing angles
// box-filtered pulse train: integral F(x) = floor(x)*c + min(frac(x), c)
float2 lo = q - fw * 0.5, hi = q + fw * 0.5;
float2 Fh = floor(hi) * cw + min(frac(hi), cw);
float2 Fl = floor(lo) * cw + min(frac(lo), cw);
float2 cov = saturate((Fh - Fl) / fw);
float meshCov = 1.0 - (1.0 - cov.x) * (1.0 - cov.y);
// posts every 2.273 m (U 0 / 0.5), 60 mm; cables at 0.04, 1.25, 2.42 m
float px = mm.x / 2.273;
float pfw = max(fwidth(px), 1e-4);
float pc = 0.06 / 2.273;
float pp = saturate(((floor(px + pfw * 0.5) * pc + min(frac(px + pfw * 0.5), pc)) - (floor(px - pfw * 0.5) * pc + min(frac(px - pfw * 0.5), pc))) / pfw);
float cab = 0.0;
float yfw = max(fwidth(mm.y), 1e-4);
cab = max(cab, saturate(1.0 - abs(mm.y - 0.04) / max(0.012, yfw)));
cab = max(cab, saturate(1.0 - abs(mm.y - 1.25) / max(0.008, yfw)) * 0.8);
cab = max(cab, saturate(1.0 - abs(mm.y - 2.42) / max(0.012, yfw)));
float solid = max(pp, cab);
float alpha = max(meshCov, solid);
Mask = alpha;
Solid = solid;
return lerp(float3(0.46, 0.47, 0.48), float3(0.34, 0.35, 0.36), solid) * (0.85 + 0.3 * frac(sin(dot(floor(px), float2(12.9898, 78.233))) * 43758.5453));
"""


def build_chain_link():
    global material
    material = begin("M_ChainLink", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    material.set_editor_property("blend_mode", ue.BlendMode.BLEND_MASKED)
    material.set_editor_property("opacity_mask_clip_value", 0.5)
    material.set_editor_property("dither_opacity_mask", True)
    fence = custom_multi(FENCE_HLSL, 3, -600, 0, {"Mask": 1, "Solid": 1},
                         UV=node(ue.MaterialExpressionTextureCoordinate, -1100, -200),
                         Nw=node(ue.MaterialExpressionVertexNormalWS, -1100, 0),
                         V=node(ue.MaterialExpressionCameraVectorWS, -1100, 200))
    link_any(fence, prop.MP_BASE_COLOR, ("", "return"))
    link(fence, prop.MP_OPACITY_MASK, "Mask")
    link(custom("return lerp(0.75, 0.35, S);", 1, -250, 200, S=fence_out(fence, "Solid")), prop.MP_METALLIC)
    link(custom("return lerp(0.42, 0.55, S);", 1, -250, 320, S=fence_out(fence, "Solid")), prop.MP_ROUGHNESS)
    save(checked=True)


def fence_out(expr, name):
    """Route a named Custom output through a pass-through node (so it can feed further Custom inputs)."""
    passthru = node(ue.MaterialExpressionMultiply, -420, 260, const_b=1.0)
    assert edit.connect_material_expressions(expr, name, passthru, "A"), name
    return passthru


# ---------------------------------------------------------------------------
# M_ScanBarrier: scanned/painted barrier textures in barrier UVs (U = 4 m along, V up, V 0 = bottom) with
# world-space grime breakup. Texture parameters: BarrierD / BarrierN / BarrierM (AO, rough, metal, height).
# ---------------------------------------------------------------------------
def build_scan_barrier():
    global material
    material = begin("M_ScanBarrier", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    uv = node(ue.MaterialExpressionTextureCoordinate, -1300, 0)
    d = sample(surf("T_Armco_D"), sampler.SAMPLERTYPE_COLOR, -1000, -300, uv, "BarrierD")
    n = sample(surf("T_Armco_N"), sampler.SAMPLERTYPE_NORMAL, -1000, 0, uv, "BarrierN")
    mk = sample(surf("T_Armco_M"), sampler.SAMPLERTYPE_MASKS, -1000, 300, uv, "BarrierM")
    pos = node(ue.MaterialExpressionWorldPosition, -1300, 600)
    grime_uv = custom("return float2(P.x + P.y, P.z) * 0.01 / 9.0;", 2, -1150, 600, P=pos)
    grime = sample(surf("T_Noise"), sampler.SAMPLERTYPE_MASKS, -1000, 600, grime_uv)
    metal_scale = node(ue.MaterialExpressionScalarParameter, -1000, 820, parameter_name="MetalScale", default_value=1.0)
    link(custom("return D.rgb * (0.88 + 0.24 * G.r) * lerp(1.0, 0.8, saturate((G.b - 0.55) * 3.0) * saturate(1.0 - UV.y * 1.6));",
                3, -500, -300, D=d, G=grime, UV=uv), prop.MP_BASE_COLOR)
    link(custom("return M.b * Scale;", 1, -500, -100, M=mk, Scale=metal_scale), prop.MP_METALLIC)
    # weathered galvanised rails are duller than the scan's 0.37 mean (+0.15 on metal; painted/plastic barriers unchanged)
    link(custom("return saturate(M.g + 0.15 * Scale + (G.g - 0.5) * 0.15);", 1, -500, 60, M=mk, G=grime, Scale=metal_scale),
         prop.MP_ROUGHNESS)
    link(custom("return lerp(1.0, M.r, 0.8);", 1, -500, 200, M=mk), prop.MP_AMBIENT_OCCLUSION)
    link(n, prop.MP_NORMAL)
    save(checked=True)


if have_surfaces("T_Noise"):
    guarded("M_ChainLink", build_chain_link)
if have_surfaces("T_Armco_D", "T_Armco_N", "T_Armco_M", "T_Noise"):
    guarded("M_ScanBarrier", build_scan_barrier)



# ---------------------------------------------------------------------------
# Venue glTF material instances that StintLook does not rebind: re-parent onto the W3-MAT masters / fix PBR.
# ---------------------------------------------------------------------------
def _venue_material_dirs():
    out = []
    for path in assets.list_assets("/Game/Stint", recursive=True, include_folder=True):
        p = path.rstrip("/")
        if p.endswith("Venue/Materials") and p.count("/") == 5:
            out.append(p)
    return sorted(set(out))


def _mic(path):
    if not assets.does_asset_exist(path):
        return None
    m = assets.load_asset(path)
    return m if isinstance(m, ue.MaterialInstanceConstant) else None


def _set_scalar(mic, names, value):
    for n in names:
        try:
            if edit.set_material_instance_scalar_parameter_value(mic, n, value):
                return True
        except Exception:
            pass
    return False


def _set_vector(mic, names, value):
    for n in names:
        try:
            if edit.set_material_instance_vector_parameter_value(mic, n, value):
                return True
        except Exception:
            pass
    return False


def _clear_overrides(mic):
    """glTF instances override blend mode / clip value / two-sidedness; let the new parent decide."""
    try:
        o = mic.get_editor_property("base_property_overrides")
        for f in ("override_blend_mode", "override_opacity_mask_clip_value", "override_shading_model",
                  "override_dithered_lod_transition", "override_output_translucent_velocity"):
            try:
                o.set_editor_property(f, False)
            except Exception:
                pass
        mic.set_editor_property("base_property_overrides", o)
    except Exception as exc:
        ue.log_warning(f"[Stint] {mic.get_name()}: could not clear overrides ({exc})")


def _commit(mic):
    try:
        edit.update_material_instance(mic)
    except Exception:
        pass
    assets.save_loaded_asset(mic, False)


def _reparent(mic, parent):
    edit.set_material_instance_parent(mic, parent)
    _clear_overrides(mic)


def retarget_venue_materials():
    report = {}
    def master(name):   # only masters that compiled in this run (a failed one may sit half-built in memory)
        return assets.load_asset(f"{folder}/{name}") if name in W3_OK and assets.does_asset_exist(f"{folder}/{name}") else None
    chain, barrier, harbor, street, foliage = (master(n) for n in ("M_ChainLink", "M_ScanBarrier", "M_Harbor", "M_Streetfront",
                                                                   "M_VenueFoliage"))
    harbor_slw = harbor is not None and harbor.get_editor_property("shading_model") == ue.MaterialShadingModel.MSM_SINGLE_LAYER_WATER
    # M_ConcreteBarrier: only when the venue builder gives concrete barriers their own material (M_Concrete is shared
    # with grandstands, pit wall and overpasses, so it keeps its glTF parent).
    barrier_sets = {"M_Armco": ("T_Armco", 1.0), "M_Tecpro": ("T_Tecpro", 0.0), "M_ConcreteBarrier": ("T_Concrete", 0.0)}
    for d in _venue_material_dirs():
        done = []
        if chain and (mic := _mic(d + "/M_CatchFence")):
            _reparent(mic, chain)
            _commit(mic)
            done.append("CatchFence")
        for name, (stem, metal) in barrier_sets.items():
            mic = _mic(f"{d}/{name}")
            if barrier and mic and have_surfaces(stem + "_D", stem + "_N", stem + "_M"):
                _reparent(mic, barrier)
                edit.set_material_instance_texture_parameter_value(mic, "BarrierD", surf(stem + "_D"))
                edit.set_material_instance_texture_parameter_value(mic, "BarrierN", surf(stem + "_N"))
                edit.set_material_instance_texture_parameter_value(mic, "BarrierM", surf(stem + "_M"))
                edit.set_material_instance_scalar_parameter_value(mic, "MetalScale", metal)
                _commit(mic)
                done.append(name[2:])
        if harbor_slw:
            # coefficients per centimetre (SingleLayerWaterShading.ush: OpticalDepth = Extinction * depth in cm)
            for name, scat, absb in (("M_Water", (0.00005, 0.0003, 0.00035), (0.0045, 0.0009, 0.0006)),
                                     ("M_PoolWater", (0.0002, 0.0009, 0.001), (0.004, 0.0006, 0.0004))):
                mic = _mic(f"{d}/{name}")
                if mic:
                    _reparent(mic, harbor)
                    edit.set_material_instance_vector_parameter_value(mic, "Scattering", ue.LinearColor(*scat, 1.0))
                    edit.set_material_instance_vector_parameter_value(mic, "Absorption", ue.LinearColor(*absb, 1.0))
                    if name == "M_PoolWater":
                        edit.set_material_instance_scalar_parameter_value(mic, "Chop", 0.35)
                    _commit(mic)
                    done.append(name[2:])
        if street and (mic := _mic(d + "/M_Facade_Industrial")):
            _reparent(mic, street)
            edit.set_material_instance_scalar_parameter_value(mic, "Style", 7.0)
            _commit(mic)
            done.append("Facade_Industrial")
        if foliage:
            for name in ("M_Shrub_0", "M_Foliage"):
                mic = _mic(f"{d}/{name}")
                if not mic:
                    continue
                keep_t = {}
                for t in ("BaseColorTexture", "NormalTexture"):
                    try:
                        v = edit.get_material_instance_texture_parameter_value(mic, t)
                        if v:
                            keep_t[t] = v
                    except Exception:
                        pass
                keep_v = {}
                try:
                    keep_v["BaseColorFactor"] = edit.get_material_instance_vector_parameter_value(mic, "BaseColorFactor")
                except Exception:
                    pass
                keep_s = {}
                for sname in ("NormalScale", "RoughnessFactor"):
                    try:
                        keep_s[sname] = edit.get_material_instance_scalar_parameter_value(mic, sname)
                    except Exception:
                        pass
                _reparent(mic, foliage)
                for t, v in keep_t.items():
                    edit.set_material_instance_texture_parameter_value(mic, t, v)
                for vname, v in keep_v.items():
                    edit.set_material_instance_vector_parameter_value(mic, vname, v)
                for sname, v in keep_s.items():
                    edit.set_material_instance_scalar_parameter_value(mic, sname, v)
                _commit(mic)
                done.append(name[2:])
        # PBR: glass and concrete drains are dielectrics
        for name, rough in (("M_GlassDark", 0.06), ("M_DrainChannel", 0.72)):
            mic = _mic(f"{d}/{name}")
            if mic and _set_scalar(mic, ("MetallicFactor", "Metallic", "metallicFactor"), 0.0):
                _set_scalar(mic, ("RoughnessFactor", "Roughness", "roughnessFactor"), rough)
                if name == "M_GlassDark":
                    _set_vector(mic, ("BaseColorFactor", "BaseColor", "baseColorFactor"), ue.LinearColor(0.025, 0.03, 0.035, 1.0))
                _commit(mic)
                done.append(name[2:])
        report[d] = done
    out = Path(ue.Paths.convert_relative_path_to_full(ue.Paths.project_dir())).parents[1] / "build/track-audit/_look/materials"
    try:
        out.mkdir(parents=True, exist_ok=True)
        (out / "retarget.json").write_text(json.dumps(report, indent=1))
    except Exception:
        pass
    ue.log(f"[Stint] Re-parented venue materials in {len(report)} venues")


def fix_legacy_normals():
    """Legacy textures.py normal maps are DirectX-encoded, but the glTF importer flips the green channel of every
    glTF normal texture (glTF is OpenGL). Un-flip exactly those; CC0 *_nor_gl maps stay flipped (correct)."""
    legacy = ("TX_textures_asphalt_main_norm", "TX_textures_concrete_norm", "TX_textures_armco_norm",
              "TX_textures_tecpro_norm", "TX_textures_water_normal")
    fixed = []
    for path in assets.list_assets("/Game/Stint", recursive=True, include_folder=False):
        name = path.rsplit("/", 1)[-1].split(".")[0]
        if not (name in legacy or (name.startswith("TX_textures_facade_") and name.endswith("_norm"))):
            continue
        tex = assets.load_asset(path)
        if isinstance(tex, ue.Texture2D) and tex.get_editor_property("flip_green_channel"):
            tex.set_editor_property("flip_green_channel", False)
            assets.save_loaded_asset(tex, False)
            fixed.append(path)
    ue.log(f"[Stint] Un-flipped {len(fixed)} DirectX-encoded legacy normal maps")


project_python = Path(ue.Paths.convert_relative_path_to_full(ue.Paths.project_dir())) / "Content/Python"
mat_dir = Path(os.environ["STINT_MAT_DIR"]) if os.environ.get("STINT_MAT_DIR") else project_python
cinema = mat_dir / "cinema_materials.py"
exec(compile(cinema.read_text(), str(cinema), "exec"))
ground = mat_dir / "ground_materials.py"
exec(compile(ground.read_text(), str(ground), "exec"))
if not MAT_ONLY:
    fleet_lods = project_python / "fleet_lods.py"
    exec(compile(fleet_lods.read_text(), str(fleet_lods), "exec"))
guarded("venue material retarget", retarget_venue_materials)
guarded("legacy normal-map green channel", fix_legacy_normals)
# project_python = <repo>/unreal/StintUE5/Content/Python, so parents[3] is the repo root (the pre-W3 code
# used cinema_materials.py.parents[4], one level deeper).
detail_output = project_python.parents[3] / "build/cinema/art"
if detail_output.is_dir():
    (detail_output / "materials.txt").write_text("Ready")
ue.log("[Stint] Finished season material pass")
