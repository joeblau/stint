"""Physical-scale road shoulders and terrain. Uses the build_surfaces graph helpers."""


def ground_samples():
    # The glTF UVs span a circuit or store shoulder data. Sample in metres to
    # avoid stretching the grass when a verge narrows or the car turns.
    pos = node(ue.MaterialExpressionWorldPosition, -1920, 400)
    metres = custom("return P.xy * .01;", 2, -1660, 400, P=pos)
    turf_uv = custom("return M / 2.51;", 2, -1420, 160, M=metres)
    dry_uv = custom("return float2(.8*M.x-.6*M.y,.6*M.x+.8*M.y)*.438;", 2, -1420, 340, M=metres)
    broad_uv = custom("return M*.053;", 2, -1420, 520, M=metres)
    large_uv = custom("return M.yx*.011;", 2, -1420, 700, M=metres)
    return dict(
        Metres=metres,
        Grass=sample(folder + "/Turf", sampler.SAMPLERTYPE_COLOR, -1120, 20, turf_uv),
        Earth=sample(folder + "/Soil", sampler.SAMPLERTYPE_COLOR, -1120, 260, dry_uv),
        Patch=sample(folder + "/Turf", sampler.SAMPLERTYPE_COLOR, -1120, 500, broad_uv),
        Field=sample(folder + "/Soil", sampler.SAMPLERTYPE_COLOR, -1120, 740, large_uv),
    ), turf_uv


# Both PBR scans contain brown soil. Use their channel differences to retain
# earth in the gaps, with chlorophyll tint only on the vegetated fraction.
sward = """
float patch = saturate(.44 + 4.0*(Patch.g-.115) + 3.5*(Field.r-.079));
float blade = saturate(.52 + 6.*(Grass.g-Grass.r+.020) + 3.*(Earth.g-Earth.r+.018));
float variance = clamp(.72+2.0*Earth.g+1.7*(Patch.g-.095)+1.25*(Field.g-.05),.47,1.41);
float3 hay = Grass.rgb*float3(.81,.74,.52);
float3 leaf = float3(.027,.071,.009)*clamp(Grass.g*9.8,.4,1.65);
float3 meadow = lerp(hay,leaf,saturate(.56+.46*blade+.32*patch))*variance;
"""

for spa in (False, True):
    material = begin("M_SpaVerge" if spa else "M_TrackVerge", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    uv = texcoord()
    wet = scalar("Wetness")
    scans, turf_uv = ground_samples()
    gravel_uv = custom("return M*.5;", 2, -1420, 910, M=scans["Metres"])
    gravel = sample(folder + "/Stones", sampler.SAMPLERTYPE_COLOR, -1080, 960, gravel_uv)
    aggregate = sample(tex_root + "asphalt_main_diff", sampler.SAMPLERTYPE_COLOR, -890, 1170, turf_uv)
    markings = ""
    if spa:
        # Approximate the two painted wedges traced on SPW Orthophotos 2024.
        # Local axes run along and across the climb. Use distance from the
        # white line for the stripes, so their edges stay sharp at car height.
        markings = """
    float2 offset = Metres - float2(107.,-788.);
    float s = dot(offset,float2(.47,.883));
    float t = dot(offset,float2(.883,-.47));
    float c = lerp(-5.,30.,saturate(s/63.));
    c += 8.*smoothstep(63.,104.,s)-28.*smoothstep(117.,223.,s)+6.*smoothstep(223.,327.,s);
    float left = step(c,t);
    float run = lerp(smoothstep(193.,232.,s)*(1.-smoothstep(285.,326.,s)),
                     smoothstep(8.,48.,s)*(1.-smoothstep(151.,190.,s)),left);
    float width = run * 6.4;
    float across = (x-.91)/max(.05,width);
    float aa = clamp(fwidth(across),.003,.07);
    float3 paint = lerp(float3(.52,.016,.003),float3(.78,.51,.011),
                       smoothstep(.46-aa,.46+aa,across));
    paint = lerp(paint,float3(.021,.022,.026),smoothstep(.84-aa,.84+aa,across));
    float border = 1.-smoothstep(.035,.085,abs(x-.96));
    float mask = smoothstep(-aa,aa,across)*(1.-smoothstep(1.-aa,1.+aa,across));
    float strength = mask*step(abs(t-c),21.)*smoothstep(.02,.11,run);
    color = lerp(color,lerp(paint,float3(.68,.66,.58),border)*(.66+1.84*Pave.g),strength);
    turf *= 1.-strength;
    grit *= 1.-strength;
    """
    finish_color(
        custom(
            sward
            + """
    float x = UV.x;
    float fringe = saturate(1.-smoothstep(.015,.30,x+1.1*(Earth.r-.065)));
    float grit = smoothstep(.04,.93,-UV.y+(Grass.r-.16)*1.35);
    float turf = smoothstep(.05,.89,UV.y+(Earth.g-.07)*1.6);
    float dirt = saturate(fringe*.83 + (1.-blade)*.21);
    float mower = .964+.036*tanh(4.*sin(3.1*x+.55*(Field.g-.08)));
    float3 grass = lerp(meadow*mower, Earth.rgb*float3(.73,.61,.43),dirt);
    float3 shingle = Stones.rgb * float3(1.04,.88,.68) * (.79+.36*patch);
    float3 road = Paint.rgb*clamp(.58+3.15*Pave.g+.85*(Field.r-.07),.38,1.25);
    float tyre = 1.-.24*saturate(fringe+smoothstep(.12,.25,Earth.r));
    float3 color = lerp(lerp(road*tyre,shingle,grit),grass,turf);
    """
            + markings
            + """
    float rough = lerp(.66,.92,max(turf,grit));
    return float4(color*(1.-Rain*lerp(.54,.27,turf)),lerp(rough,.18+.45*turf+.25*grit,Rain));
    """,
            4,
            -580,
            60,
            UV=uv,
            Rain=wet,
            Paint=tint("Paving", (0.115, 0.119, 0.122)),
            Stones=gravel,
            Pave=aggregate,
            **scans,
        )
    )
    turf_n = sample(folder + "/Turf_N", sampler.SAMPLERTYPE_NORMAL, -970, 1390, turf_uv)
    stone_n = sample(folder + "/Stones_N", sampler.SAMPLERTYPE_NORMAL, -970, 1620, gravel_uv)
    pave_n = sample(tex_root + "asphalt_main_norm", sampler.SAMPLERTYPE_NORMAL, -970, 1850, turf_uv)
    link(
        custom(
            """
    float2 n=lerp(lerp(P.xy*.48,S.xy*.96,saturate(-UV.y)),G.xy*.88,saturate(UV.y));
    return normalize(float3(n*(1.-.39*Rain),1));
    """,
            3,
            -250,
            540,
            P=pave_n,
            G=turf_n,
            S=stone_n,
            UV=uv,
            Rain=wet,
        ),
        prop.MP_NORMAL,
    )
    link(custom("return .35-.15*saturate(UV.y);", 1, -240, 740, UV=uv), prop.MP_SPECULAR)
    save()

def _legacy_race_terrain():
    global material
    material = begin("M_RaceTerrain", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    wet = scalar("Wetness")
    scans, turf_uv = ground_samples()
    survey = sample(folder + "/SpaOrtho", sampler.SAMPLERTYPE_COLOR, -1020, -410, param="Survey")
    finish_color(
        custom(
            sward
            + """
    float green = smoothstep(-.015,.026,Photo.g-Photo.r)*smoothstep(-.018,.020,Photo.g-Photo.b);
    float forest = (1.-smoothstep(.033,.088,Photo.g))*green;
    float weight = 1.-smoothstep(45.,310.,Dist*.01);
    float3 dry = lerp(Earth.rgb,Grass.rgb,.38)*variance*float3(.94,.91,.82);
    float3 base = lerp(dry,meadow,green);
    // Retain grey hardscape, dense development and sand on city tracks.
    // The survey is macro colour, never the source of the micro normal.
    float built = (1.-green)*(1.-smoothstep(.016,.069,abs(Photo.r-Photo.b)));
    float3 pavement = lerp(float3(.065,.069,.073),Photo.rgb*.64,.62)*clamp(.67+2.8*Grass.g,.6,1.27);
    float3 nearColor = lerp(lerp(base,Photo.rgb*.74,.24+.35*forest),pavement,built);
    float3 detail = lerp(Photo.rgb*.69,nearColor,weight*.91);
    return float4(detail*(1.-.28*Rain),.92-.25*Rain);
    """,
            4,
            -550,
            30,
            Photo=survey,
            Dist=node(ue.MaterialExpressionPixelDepth, -1200, -640),
            Rain=wet,
            **scans,
        )
    )
    terrain_n = sample(folder + "/Soil_N", sampler.SAMPLERTYPE_NORMAL, -970, 1100, turf_uv)
    link(custom("return normalize(float3(N.xy*.67,1.));", 3, -290, 490, N=terrain_n), prop.MP_NORMAL)
    link(node(ue.MaterialExpressionConstant, -240, 670, r=0.19), prop.MP_SPECULAR)
    save()



# M_RaceTerrain: survey photo (Survey) for macro colour everywhere, classified into land cover (leafy grass, dry
# grass / scrub, sand, gravel, paved) for near-field detail. Each detail layer contributes only its normalised
# texture (layer / layer mean), so the macro colour stays the photo's while the micro detail is a CC0 scan.
# World-space detail normals (grass vs mineral) over the ortho.
TERRAIN_HLSL = r"""
float2 m = P.xy * 0.01;
float3 ph = max(Photo.rgb, 0.0);
float lum = dot(ph, float3(0.2126, 0.7152, 0.0722));
float gx = ph.g - max(ph.r, ph.b);
float warm = ph.r - ph.b;
float veg = smoothstep(-0.006, 0.018, gx);
float leafy = veg * smoothstep(0.004, 0.03, ph.g - ph.r);
float dry = saturate(veg - leafy) + (1.0 - veg) * smoothstep(0.012, 0.05, warm) * (1.0 - smoothstep(0.16, 0.3, lum));
float sand = (1.0 - veg) * smoothstep(0.03, 0.08, warm) * smoothstep(0.16, 0.3, lum);
float neutral = (1.0 - veg) * (1.0 - smoothstep(0.012, 0.045, abs(warm)));
float gravel = neutral * smoothstep(0.12, 0.24, lum);
float paved = neutral * (1.0 - smoothstep(0.12, 0.24, lum));
float4 wgt = float4(leafy, dry, sand, gravel) + 1e-4;
float tot = wgt.x + wgt.y + wgt.z + wgt.w + paved;
wgt /= tot; paved /= tot;
float nearW = 1.0 - smoothstep(45.0, 310.0, Dist * 0.01);
float4 nz = Texture2DSample(Noise, NoiseSampler, m / 41.0);
float2 r1 = float2(0.8 * m.x - 0.6 * m.y, 0.6 * m.x + 0.8 * m.y);
float2 uL = m / 2.0, uD = r1 / 2.0 + 0.5, uS = m / 4.0, uG = r1 / 2.5, uP = m / 4.04;
float3 acc = 0.0;
float2 nacc = 0.0;
float2 dLx = ddx(uL), dLy = ddy(uL), dDx = ddx(uD), dDy = ddy(uD), dSx = ddx(uS), dSy = ddy(uS);
float2 dGx = ddx(uG), dGy = ddy(uG), dPx = ddx(uP), dPy = ddy(uP);
[branch] if (nearW > 0.001)
{
    if (wgt.x > 0.02) { acc += wgt.x * GL.SampleGrad(GLSampler, uL, dLx, dLy).rgb / float3(0.315, 0.232, 0.103);
                        nacc += wgt.x * (GLN.SampleGrad(GLNSampler, uL, dLx, dLy).xy * 2.0 - 1.0); }
    else acc += wgt.x;
    if (wgt.y > 0.02) { acc += wgt.y * GD.SampleGrad(GDSampler, uD, dDx, dDy).rgb / float3(0.419, 0.298, 0.196);
                        float2 nd = GDN.SampleGrad(GDNSampler, uD, dDx, dDy).xy * 2.0 - 1.0;
                        nacc += wgt.y * float2(0.8 * nd.x + 0.6 * nd.y, -0.6 * nd.x + 0.8 * nd.y) * 0.8; }
    else acc += wgt.y;
    if (wgt.z > 0.02) acc += wgt.z * SA.SampleGrad(SASampler, uS, dSx, dSy).rgb / float3(0.224, 0.171, 0.107);
    else acc += wgt.z;
    if (wgt.w > 0.02) { acc += wgt.w * GR.SampleGrad(GRSampler, uG, dGx, dGy).rgb / float3(0.261, 0.254, 0.233);
                        float2 ng = GRN.SampleGrad(GRNSampler, uG, dGx, dGy).xy * 2.0 - 1.0;
                        nacc += wgt.w * float2(0.8 * ng.x + 0.6 * ng.y, -0.6 * ng.x + 0.8 * ng.y); }
    else acc += wgt.w;
    if (paved > 0.02) acc += paved * AS.SampleGrad(ASSampler, uP, dPx, dPy).rgb / float3(0.092, 0.090, 0.086);
    else acc += paved;
}
else
{
    acc = 1.0;
}
acc = lerp(1.0, clamp(acc, 0.25, 2.2), nearW);
float3 base = ph * 0.72 * (0.94 + 0.12 * nz.r);
float3 col = base * acc;
float wet = saturate(Rain);
col *= 1.0 - 0.28 * wet;
""" + WS_FRAME + r"""
float3 nt = normalize(float3(nacc * nearW * 0.8 * (1.0 - 0.3 * wet), 1.0));
NormalWS = normalize(Tw * nt.x + Bw * nt.y + Nv * nt.z);
return float4(saturate(col), 0.92 - 0.25 * wet);
"""


def build_race_terrain():
    global material
    material = begin("M_RaceTerrain", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    material.set_editor_property("tangent_space_normal", False)
    survey = sample(folder + "/SpaOrtho", sampler.SAMPLERTYPE_COLOR, -1300, -600, param="Survey")
    C, N, Mk = sampler.SAMPLERTYPE_COLOR, sampler.SAMPLERTYPE_NORMAL, sampler.SAMPLERTYPE_MASKS
    ter = custom_multi(TERRAIN_HLSL, 4, -600, 0, {"NormalWS": 3},
                       Photo=survey, P=node(ue.MaterialExpressionWorldPosition, -1300, -460),
                       Nrm=node(ue.MaterialExpressionVertexNormalWS, -1300, -340),
                       Dist=node(ue.MaterialExpressionPixelDepth, -1300, -220), Rain=scalar("Wetness"),
                       Noise=tobj(surf("T_Noise"), Mk, -1300, -100),
                       GL=tobj(surf("T_GrassLeafy_D"), C, -1300, 20), GLN=tobj(surf("T_GrassLeafy_N"), N, -1300, 140),
                       GD=tobj(surf("T_GrassDry_D"), C, -1300, 260), GDN=tobj(surf("T_GrassDry_N"), N, -1300, 380),
                       SA=tobj(surf("T_Sand_D"), C, -1300, 500), GR=tobj(surf("T_Gravel_D"), C, -1300, 620),
                       GRN=tobj(surf("T_Gravel_N"), N, -1300, 740), AS=tobj(surf("T_AsphaltStreet_D"), C, -1300, 860))
    finish_color(ter)
    link(ter, prop.MP_NORMAL, "NormalWS")
    link(node(ue.MaterialExpressionConstant, -240, 670, r=0.19), prop.MP_SPECULAR)
    save(checked=True)


if not (have_surfaces("T_Noise", "T_GrassLeafy_D", "T_GrassLeafy_N", "T_GrassDry_D", "T_GrassDry_N", "T_Sand_D",
                      "T_Gravel_D", "T_Gravel_N", "T_AsphaltStreet_D") and guarded("M_RaceTerrain", build_race_terrain)):
    guarded("M_RaceTerrain (previous shader)", _legacy_race_terrain)

# Monaco's rock cuts and retaining walls can rise by more than ten metres
# between consecutive terrain samples. Project detail in metres on all three
# axes. Close to the road the aerial image supplies only the planting mask.
def monaco_surface_scan(name, scale):
    return f"""(Texture2DSample({name}, {name}Sampler, m.yz/{scale}).rgb*w.x +
                Texture2DSample({name}, {name}Sampler, m.xz/{scale}).rgb*w.y +
                Texture2DSample({name}, {name}Sampler, m.xy/{scale}).rgb*w.z)"""


MONACO_TERRAIN = r"""
float3 m = P.xyz * .01;
float3 face = abs(cross(ddx(m), ddy(m)));
face /= max(length(face), 1e-7);
float3 w = pow(max(face, .001), 4.0);
w /= w.x + w.y + w.z;
float steep = 1. - smoothstep(.57, .95, face.z);
float3 ph = max(Photo.rgb, 0.);
float green = smoothstep(.002, .028, ph.g - max(ph.r, ph.b));
float pattern = Texture2DSample(Noise, NoiseSampler, m.xy/13.7 + m.z*.017).g;
""" + f"""
float3 slab = {monaco_surface_scan("Slab", 3.8)};
float3 chips = {monaco_surface_scan("Stone", 2.3)};
float3 scrub = {monaco_surface_scan("Shrub", 3.1)};
""" + r"""
float3 asphalt = Texture2DSample(Street, StreetSampler, m.xy/4.04).rgb;
float3 rock = lerp(slab, chips, .37) * float3(.71,.65,.57) * (.81+.31*pattern);
float3 pavement = lerp(asphalt, slab, .22) * (.87+.17*pattern);
float3 leaves = scrub * float3(.16,.35,.14) * (.61+.69*pattern);
float3 mineral = lerp(pavement, rock, steep);
// Tents and temporary structures in the low-lying paddock and port should
// not tint the pavement or classify it as vegetation.
float planting = smoothstep(5., 10., m.z) * green;
float3 localBase = lerp(mineral, leaves, planting * (1.-.35*steep));
float aerial = smoothstep(120., 450., Dist*.01) * (1.-steep);
float wet = saturate(Rain);
return float4(lerp(localBase, .70*ph, aerial) * (1.-.26*wet), .91-.25*wet);
"""


def build_monaco_terrain():
    global material
    material = begin("M_MonacoTerrain", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    c = sampler.SAMPLERTYPE_COLOR
    surface = custom(
        shared_samplers(MONACO_TERRAIN), 4, -600, 0,
        Photo=sample(folder + "/SpaOrtho", c, -1300, -600, param="Survey"),
        P=node(ue.MaterialExpressionWorldPosition, -1300, -460),
        Dist=node(ue.MaterialExpressionPixelDepth, -1300, -220), Rain=scalar("Wetness"),
        Noise=tobj(surf("T_Noise"), sampler.SAMPLERTYPE_MASKS, -1300, -100),
        Slab=tobj(surf("T_Concrete_D"), c, -1300, 20),
        Stone=tobj(surf("T_Gravel_D"), c, -1300, 140),
        Shrub=tobj(surf("T_Scrub_D"), c, -1300, 260),
        Street=tobj(surf("T_AsphaltStreet_D"), c, -1300, 380))
    finish_color(surface)
    link(node(ue.MaterialExpressionConstant, -240, 670, r=.19), prop.MP_SPECULAR)
    save(checked=True)


if have_surfaces("T_Noise", "T_Concrete_D", "T_Gravel_D", "T_Scrub_D", "T_AsphaltStreet_D"):
    guarded("M_MonacoTerrain", build_monaco_terrain)

material = begin("M_GrassTufts", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
material.set_editor_property("used_with_instanced_static_meshes", True)
uv = texcoord()
wet = scalar("Wetness")
seed = node(ue.MaterialExpressionPerInstanceRandom, -1050, -160)
link(
    custom(
        """
float3 root = float3(.023,.060,.008);
float3 tip = float3(.068,.141,.021);
return lerp(root,tip,saturate(UV.y))*(.74+.56*Seed)*(1.-.31*Rain);
""",
        3,
        -400,
        0,
        UV=uv,
        Seed=seed,
        Rain=wet,
    ),
    prop.MP_BASE_COLOR,
)
# Stagger the fade before each cluster reaches its draw distance. Move
# blades under the ground so the vertex cost stays low and no alpha noise
# or hard horizontal cut is visible at speed.
link(
    custom(
        """
float taper = smoothstep(1050.+Seed*480., 2850.+Seed*510.,length(P-Eye));
return float3(0.,0.,-13.*taper);
""",
        3,
        -470,
        540,
        P=node(ue.MaterialExpressionWorldPosition, -1180, 570),
        Eye=node(ue.MaterialExpressionCameraPositionWS, -1180, 860),
        Seed=seed,
    ),
    prop.MP_WORLD_POSITION_OFFSET,
)
link(custom("return lerp(.91, .48, saturate(Rain));", 1, -240, 240, Rain=wet), prop.MP_ROUGHNESS)
link(custom("return lerp(.13, .25, saturate(Rain));", 1, -240, 410, Rain=wet), prop.MP_SPECULAR)
save()


# The glTF material instances do not have a cooked instancing permutation.
# Bind a shared masked material explicitly on hierarchical instance batches.
# W3-MAT: two-sided foliage shading (light through the leaves) and no emissive term.
material = begin("M_Canopy", ue.MaterialShadingModel.MSM_TWO_SIDED_FOLIAGE)
material.set_editor_property("used_with_instanced_static_meshes", True)
material.set_editor_property("blend_mode", ue.BlendMode.BLEND_MASKED)
material.set_editor_property("opacity_mask_clip_value", 0.19)
crown = sample(folder + "/Ground/Textures/TX_art_Fir0", sampler.SAMPLERTYPE_COLOR, -820, 0, param="Layer")
seed = node(ue.MaterialExpressionPerInstanceRandom, -1240, -360)
link(crown, prop.MP_OPACITY_MASK, "A")
leaves = custom(
    """
float3 color = Layer.rgb*float3(.77,.94,.74);
return color*lerp(.71,1.28,Seed)*lerp(.69,1.15,1.-UV.y);
""",
    3,
    -430,
    0,
    Layer=crown,
    Seed=seed,
    UV=texcoord(),
)
link(leaves, prop.MP_BASE_COLOR)
link(custom("return C * float3(.55, .75, .32);", 3, -240, 190, C=leaves), prop.MP_SUBSURFACE_COLOR)
link(node(ue.MaterialExpressionConstant, -240, 350, r=0.84), prop.MP_ROUGHNESS)
link(node(ue.MaterialExpressionConstant, -240, 480, r=0.13), prop.MP_SPECULAR)
save()


# ---------------------------------------------------------------------------------------------------------------
# M_VenueFoliage: venue glTF shrubs / palm fronds (M_Shrub_0, M_Foliage) re-parented by build_surfaces.py from the
# Interchange default lit parent onto two-sided foliage shading. Parameter names match the Interchange glTF
# instance so the imported textures / factors carry over. No emissive input.
# ---------------------------------------------------------------------------------------------------------------
def build_venue_foliage():
    global material
    material = begin("M_VenueFoliage", ue.MaterialShadingModel.MSM_TWO_SIDED_FOLIAGE)
    material.set_editor_property("used_with_instanced_static_meshes", True)
    material.set_editor_property("blend_mode", ue.BlendMode.BLEND_MASKED)
    material.set_editor_property("opacity_mask_clip_value", 0.4)
    white = "/Engine/EngineResources/WhiteSquareTexture"
    flat = "/Engine/EngineMaterials/DefaultNormal"
    uv = texcoord()
    base = sample(white, sampler.SAMPLERTYPE_COLOR, -900, -300, uv, "BaseColorTexture")
    nrm = sample(flat, sampler.SAMPLERTYPE_NORMAL, -900, 100, uv, "NormalTexture")
    factor = tint("BaseColorFactor", (1.0, 1.0, 1.0))
    col = custom("return B.rgb * F.rgb;", 3, -500, -300, B=base, F=factor)
    link(col, prop.MP_BASE_COLOR)
    alpha = node(ue.MaterialExpressionMultiply, -500, -120)
    assert edit.connect_material_expressions(base, "A", alpha, "A")
    assert edit.connect_material_expressions(factor, "A", alpha, "B")
    link(alpha, prop.MP_OPACITY_MASK)
    link(custom("return C * float3(.62, .8, .4);", 3, -300, 60, C=col), prop.MP_SUBSURFACE_COLOR)
    link(custom("return normalize(float3(N.xy * S, 1.0));", 3, -500, 100, N=nrm, S=scalar("NormalScale", 1.0)), prop.MP_NORMAL)
    link(scalar("RoughnessFactor", 0.75), prop.MP_ROUGHNESS)
    link(node(ue.MaterialExpressionConstant, -240, 480, r=0.3), prop.MP_SPECULAR)
    save(checked=True)


if assets.does_asset_exist("/Engine/EngineResources/WhiteSquareTexture") and assets.does_asset_exist("/Engine/EngineMaterials/DefaultNormal"):
    guarded("M_VenueFoliage", build_venue_foliage)
