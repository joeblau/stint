"""Season materials. Executed in build_surfaces.py's material graph context."""

def scalar(key, value=0.0):
    return node(ue.MaterialExpressionScalarParameter, -1540, -450, parameter_name=key,default_value=value)

def tint(key, rgb):
    return node(ue.MaterialExpressionVectorParameter, -1500,-310, parameter_name=key,default_value=ue.LinearColor(*rgb,1.0))

def texcoord():
    return node(ue.MaterialExpressionTextureCoordinate, -1550,70)

def finish_color(expr):
    link(custom("return C.rgb;",3,-220,0,C=expr),prop.MP_BASE_COLOR)
    link(custom("return C.a;",1,-220,170,C=expr),prop.MP_ROUGHNESS)

tex_root = "/Game/Stint/Miami/MiamiVenue/Textures/TX_textures_"
_project_root = Path(ue.Paths.convert_relative_path_to_full(ue.Paths.project_dir())).parents[1]


# ---------------------------------------------------------------------------------------------------------------
# Previous shaders (used when the shared surface library is not imported yet)
# ---------------------------------------------------------------------------------------------------------------
def _legacy_track_finish():
    global material
    material = begin("M_TrackFinish",ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    uv = texcoord()
    wet = scalar("Wetness")
    kerb = scalar("Kerb")
    world = node(ue.MaterialExpressionWorldPosition,-1550,400)
    # Real-scale paving texture continues over separate kerb, line and grid box UV islands.
    st = custom("return Pos.xy * .0042;",2,-1300,480,Pos=world)
    grain = sample(tex_root+"asphalt_main_diff",sampler.SAMPLERTYPE_COLOR,-960,120,st)
    normal = sample(tex_root+"asphalt_main_norm",sampler.SAMPLERTYPE_NORMAL,-960,420,st)
    finish_color(custom("""
    float2 edge = min(abs(UV),abs(1-UV));
    float rim = 1.-smoothstep(.003,.028,min(edge.x,edge.y));
    float flake = smoothstep(.09,.19,Pave.g + rim*.046);
    float ribs = .5+.5*cos(UV.y * 50.26548);
    float ridge = ribs*Kerb*saturate(1-fwidth(UV.y)*16.);
    float wear = saturate(.13*rim + flake*.42 + ridge*.10);
    float3 latex = TintColor.rgb * (.84 + .86 * Pave.rgb) * (1.-.26*Rain);
    return float4(lerp(latex, Pave.rgb*.58,wear), lerp(.62+.13*wear,.23+.09*wear,Rain));
    """,4,-580,40,UV=uv,Pave=grain,TintColor=tint("Tint",(.82,.80,.74)),Rain=wet,Kerb=kerb))
    link(custom("""
    float rib = sin(UV.y*50.26548)*.15*Kerb*saturate(1.-fwidth(UV.y)*16.);
    return normalize(float3(N.xy*(.36-.18*Rain)+float2(0,rib),1));
    """,3,-230,410,N=normal,UV=uv,Kerb=kerb,Rain=wet),prop.MP_NORMAL)
    save()


def _legacy_event_boards():
    global material
    material=begin("M_EventBoards",ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    uv=texcoord()
    sign_uv=custom("""
    float dir=ddx(UV.x)*ddy(UV.y)-ddy(UV.x)*ddx(UV.y);
    float u=dir<0 ? -UV.x : UV.x;
    // Buyout panels repeat a single design along a section of barrier.
    // Change creative only every 100 m, and inset the atlas samples.
    float unit=floor(abs(u)/7.);
    float panel=floor(frac((unit+Row)*.618034)*3.);
    float copy=(panel+.016+.968*frac(u*3.))/3.;
    return float2(copy,(Row+.04+saturate(UV.y)*.92)/32.);
    """,2,-1150,-40,UV=uv,Row=scalar("BoardRow"))
    board=sample(folder+"/CircuitBoards",sampler.SAMPLERTYPE_COLOR,-720,-40,sign_uv)
    finish_color(custom("""
    float seam=1-smoothstep(0,.003,abs(frac(UV.x*3.+.5)-.5));
    float shade=1.-.32*pow(saturate(UV.y),4.)-.34*seam;
    return float4(Board.rgb*shade,.42+.16*seam);
    """,4,-460,0,Board=board,UV=uv))
    link(custom("return Board.rgb*Power;",3,-180,320,Board=board,Power=scalar("NightFill")),prop.MP_EMISSIVE_COLOR)
    save()


def _legacy_streetfront():
    global material
    material=begin("M_Streetfront",ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    uv=texcoord()
    wallUV=custom("return float2(Coord.x,-Coord.y)*Scale;",2,-1230,0,Coord=uv,Scale=scalar("Scale",1.0))
    albedo=sample(tex_root+"facade_tower_diff",sampler.SAMPLERTYPE_COLOR,-920,-180,wallUV,"Front")
    vpaint=node(ue.MaterialExpressionVertexColor,-910,0)
    view=node(ue.MaterialExpressionCameraVectorWS,-940,260)
    wn=node(ue.MaterialExpressionPixelNormalWS,-940,440)
    glass=custom("""
    float lum=dot(Front.rgb,float3(.2126,.7152,.0722));
    float pane=smoothstep(.004,.064,Front.b-Front.r*.93)*(1.-smoothstep(.35,.68,lum));
    float grazing=pow(saturate(1.-abs(dot(Eye,Normal))),3.);
    float3 sky=lerp(float3(.04,.075,.11),float3(.38,.51,.63),grazing);
    float3 wall=Front.rgb * Shade.rgb * .90;
    return float4(lerp(wall,wall*.68+sky*.54,pane),lerp(.78,.16,pane));
    """,4,-480,0,Front=albedo,Shade=vpaint,Eye=view,Normal=wn)
    finish_color(glass)
    link(custom("""
    float2 cell=floor(Coord*float2(8.,6.));
    float choice=frac(52.982*frac(dot(cell,float2(.06711,.005837))+Shade.g*5.));
    float light=step(.55,choice)*saturate((.52-Panel.a)*3.5);
    return Power*light*lerp(float3(.18,.24,.32),float3(.53,.32,.13),choice);
    """,3,-220,400,Panel=glass,Coord=wallUV,Power=scalar("NightFill"),Shade=vpaint),prop.MP_EMISSIVE_COLOR)
    save()



# ---------------------------------------------------------------------------------------------------------------
# M_TrackFinish (kerbs, white lines, grid boxes, aprons). Paint albedo = the profile's linear Tint (white capped at
# 0.85), world-metre chipped-paint normal/mask, rubber smears on kerbs, wet gloss. Kerb relief comes from geometry.
# ---------------------------------------------------------------------------------------------------------------
FINISH_HLSL = r"""
float2 m = P.xy * 0.01;
float4 KM = Texture2DSample(KerbM, KerbMSampler, m);
float4 KN = Texture2DSample(KerbN, KerbNSampler, m);
float4 n1 = Texture2DSample(Noise, NoiseSampler, m / 23.0);
float4 n2 = Texture2DSample(Noise, NoiseSampler, m / 4.0 + 0.5);
float3 under = lerp(Texture2DSample(AD, ADSampler, m / 2.0).rgb, float3(0.13, 0.125, 0.12), Kerb);   // grimy concrete under chips
float3 paint = TintColor.rgb;
float L = dot(paint, float3(0.2126, 0.7152, 0.0722));
paint *= min(1.0, 0.85 / max(L, 1e-4));                  // fresh white kerb / line paint ~0.85
paint *= 0.97 + 0.06 * (n2.r - 0.5) * 2.0;
float wearAmt = lerp(0.3, 0.4, Kerb);                     // F1 kerbs are repainted every event: light chipping
float chips = saturate(KM.r * wearAmt * saturate(0.7 + (n1.g - 0.5) * 2.5));
float smear = KM.g * Kerb * saturate((n1.r - 0.48) * 3.0) * 0.8;
float3 col = lerp(paint, under, chips) * (1.0 - 0.55 * smear) * (0.96 + 0.08 * KM.b);
float rough = lerp(lerp(0.62, 0.86, chips), 0.66, smear);   // anti-skid kerb / line paint is matte
float wet = saturate(Rain);
col *= lerp(1.0, 0.86, wet);
rough = lerp(rough, 0.1, wet * (1.0 - 0.5 * chips));
""" + WS_FRAME + r"""
float2 nxy = (KN.xy * 2.0 - 1.0) * lerp(0.35, 0.9, Kerb) * (1.0 - 0.5 * wet);
float3 nt = normalize(float3(nxy, 1.0));
// rumble ribs (8 per kerb element, as before) in the mesh tangent frame, faded before they alias
float rib = sin(UV.y * 50.26548) * 0.15 * Kerb * saturate(1.0 - fwidth(UV.y) * 16.0) * (1.0 - 0.5 * wet);
float3 ribWS = mul(float3(0.0, rib, 0.0), (float3x3)Parameters.TangentToWorld);
NormalWS = normalize(Tw * nt.x + Bw * nt.y + Nv * nt.z + ribWS);
return float4(saturate(col), rough);
"""


def build_track_finish():
    global material
    material = begin("M_TrackFinish", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    material.set_editor_property("tangent_space_normal", False)
    fin = custom_multi(FINISH_HLSL, 4, -600, 0, {"NormalWS": 3},
                       P=node(ue.MaterialExpressionWorldPosition, -1400, -300),
                       Nrm=node(ue.MaterialExpressionVertexNormalWS, -1400, -180), UV=texcoord(),
                       TintColor=tint("Tint", (.82, .80, .74)), Rain=scalar("Wetness"), Kerb=scalar("Kerb"),
                       KerbM=tobj(surf("T_KerbDetail_M"), sampler.SAMPLERTYPE_MASKS, -1400, 200),
                       KerbN=tobj(surf("T_KerbDetail_N"), sampler.SAMPLERTYPE_NORMAL, -1400, 320),
                       Noise=tobj(surf("T_Noise"), sampler.SAMPLERTYPE_MASKS, -1400, 440),
                       AD=tobj(surf("T_AsphaltMain_D"), sampler.SAMPLERTYPE_COLOR, -1400, 560))
    finish_color(fin)
    link(fin, prop.MP_NORMAL, "NormalWS")
    save(checked=True)


# ---------------------------------------------------------------------------------------------------------------
# M_EventBoards: generic trackside boards from T_Boards (invented marks + generic event words, 2 x 16 boards of 8:1).
# Sponsor ribbon UVs: U = 14.29 m along, V = 0.84 m (down). One buyout pair of creatives per 100 m section.
# ---------------------------------------------------------------------------------------------------------------
BOARDS_HLSL = r"""
float dir = ddx(UV.x) * ddy(UV.y) - ddy(UV.x) * ddx(UV.y);
float u = dir < 0.0 ? -UV.x : UV.x;
float section = floor(abs(u) / 7.0);
float k = floor(u * 2.0);
float id = floor(frac((section + Row) * 0.618034) * 32.0);
id = fmod(id + fmod(abs(k), 2.0) * 7.0, 32.0);
float2 cell = float2(fmod(id, 2.0), floor(id / 2.0));
float2 lc = float2(frac(u * 2.0), saturate(UV.y));
float2 inset = float2(6.0 / 1024.0, 3.0 / 128.0);
float2 auv = (cell + inset + lc * (1.0 - 2.0 * inset)) / float2(2.0, 16.0);
float2 g = (1.0 - 2.0 * inset) / float2(2.0, 16.0);
float2 dx = float2(ddx(u * 2.0), ddx(UV.y)) * g;
float2 dy = float2(ddy(u * 2.0), ddy(UV.y)) * g;
dx = clamp(dx, -1.0 / 256.0, 1.0 / 256.0);
dy = clamp(dy, -1.0 / 256.0, 1.0 / 256.0);
float4 B;
// about one section in four carries this circuit's own event board (CircuitBoards row = BoardRow: name / series)
[branch] if (frac(section * 0.377 + Row * 0.131) < 0.26)
{
    float panel = fmod(abs(k), 2.0) < 1.0 ? 0.0 : (frac(section * 0.5) < 0.5 ? 1.0 : 2.0);
    float2 cin = float2(6.0 / 1365.0, 3.0 / 128.0);
    float2 cuv = float2((panel + cin.x + lc.x * (1.0 - 2.0 * cin.x)) / 3.0, (Row + cin.y + lc.y * (1.0 - 2.0 * cin.y)) / 32.0);
    float2 cg = (1.0 - 2.0 * cin) / float2(3.0, 32.0);
    float2 cdx = clamp(float2(ddx(u * 2.0), ddx(UV.y)) * cg, -1.0 / 256.0, 1.0 / 256.0);
    float2 cdy = clamp(float2(ddy(u * 2.0), ddy(UV.y)) * cg, -1.0 / 256.0, 1.0 / 256.0);
    B = CB.SampleGrad(CBSampler, cuv, cdx, cdy);
}
else
{
    B = Boards.SampleGrad(BoardsSampler, auv, dx, dy);
}
float edge = 1.0 - smoothstep(0.0, 0.012, min(lc.x, 1.0 - lc.x));
float shade = 1.0 - 0.28 * pow(saturate(UV.y), 4.0) - 0.4 * edge;
Glow = B.rgb * (1.0 - edge);
return float4(B.rgb * shade, 0.42 + 0.16 * edge);
"""


def build_event_boards():
    global material
    material = begin("M_EventBoards", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    extra = {}
    hlsl = BOARDS_HLSL
    if assets.does_asset_exist(folder + "/CircuitBoards"):
        extra["CB"] = tobj(folder + "/CircuitBoards", sampler.SAMPLERTYPE_COLOR, -1300, 450)
    else:
        hlsl = hlsl.replace("frac(section * 0.377 + Row * 0.131) < 0.26", "false")
        hlsl = hlsl.replace("B = CB.SampleGrad(CBSampler, cuv, cdx, cdy);", "B = 0.0;")
    b = custom_multi(hlsl, 4, -600, 0, {"Glow": 3}, UV=texcoord(), Row=scalar("BoardRow"),
                     Boards=tobj(surf("T_Boards"), sampler.SAMPLERTYPE_COLOR, -1300, 300), **extra)
    finish_color(b)
    glow = node(ue.MaterialExpressionMultiply, -300, 360)
    assert edit.connect_material_expressions(b, "Glow", glow, "A")
    assert edit.connect_material_expressions(scalar("NightFill"), "", glow, "B")
    link(glow, prop.MP_EMISSIVE_COLOR)
    save(checked=True)


# ---------------------------------------------------------------------------------------------------------------
# M_Streetfront: 4 x 4 facade atlas (T_FacadeAtlas_D/N/M; 16 archetypes incl. glass office, concrete grandstand,
# metal-clad pit building, European residential, Japanese, Gulf, Riviera, industrial, exhibition hall, hotel) at
# real metric tile sizes, dielectric glass, deterministic lit windows after dark. "Style" (0-15) picks the
# archetype; when it is left at -1 the facade family is inferred from StintLook's Front texture / Scale and the
# per-building vertex colour picks a member of that family.
# Building UVs: U = 22 m, V = 24 m (V up).
# ---------------------------------------------------------------------------------------------------------------
def _facade_tiles():
    tiles = [(22.0, 24.0)] * 16
    try:
        m = json.loads((_project_root / "unreal/Assets/_shared/textures/manifest.json").read_text())
        got = m["stats"]["FacadeAtlas"]["cell_tile_m"]
        if len(got) == 16:
            tiles = [tuple(float(v) for v in t) for t in got]
    except Exception:
        pass
    return tiles


def build_spectators():
    global material
    material = begin("M_Spectator", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    material.set_editor_property("used_with_instanced_static_meshes", True)
    color = custom("""
const float3 teams[8] = {float3(.47,.02,.015), float3(.025,.075,.145), float3(.84,.22,.018),
    float3(.025,.19,.18), float3(.77,.74,.70),float3(.022,.025,.04),
    float3(.13,.19,.32),float3(.45,.37,.25)};
float3 jersey = teams[(int)min(7.0,floor(RandID*8.0))];
float3 skin = lerp(float3(.14,.062,.032),float3(.76,.44,.26),frac(RandID*193.7));
return jersey*Mask.r + skin*Mask.g + Mask.b;
""", 3, -400, 0, Mask=node(ue.MaterialExpressionVertexColor,-900,0),
                   RandID=node(ue.MaterialExpressionPerInstanceRandom,-900,180))
    link(color, prop.MP_BASE_COLOR)
    link(scalar("Fabric",.82), prop.MP_ROUGHNESS)
    save(checked=True)

    material = begin("M_Tribune", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    material.set_editor_property("blend_mode", ue.BlendMode.BLEND_MASKED)
    rows = tobj(folder+"/VenueDetail/Textures/TX_Textures_Tribune",sampler.SAMPLERTYPE_COLOR,-980,0)
    color = custom_multi("""
float4 rgba = Texture2DSample(Rows, RowsSampler, UV);
Cutout = rgba.a * step(StartDistance, distance(Here, Eye));
return rgba.rgb;
""", 3, -400, 0, {"Cutout":1}, Rows=rows, UV=texcoord(),
        Here=node(ue.MaterialExpressionWorldPosition,-980,210),
        Eye=node(ue.MaterialExpressionCameraPositionWS,-980,420), StartDistance=scalar("StartDistance"))
    link(color, prop.MP_BASE_COLOR)
    link(color, prop.MP_OPACITY_MASK,"Cutout")
    link(scalar("Fabric",.84), prop.MP_ROUGHNESS)
    save(checked=True)


build_spectators()


def build_rolling_tyre():
    """One continuous exposure per tyre, in axle coordinates. Never filter across the tread."""
    global material
    material = begin("M_RollingTyre", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    inputs = {}
    for i, name in enumerate(("Slick", "Rolling", "Racing")):
        inputs[name+"D"] = tobj(fleet+name+"Color", sampler.SAMPLERTYPE_COLOR, -1250, i*300)
        inputs[name+"M"] = tobj(fleet+name+"ORM", sampler.SAMPLERTYPE_LINEAR_COLOR, -1250, i*300+140)
    surface = custom_multi(r"""
float2 wheel = UV + float2(Turns, 0.0);
float rolling = smoothstep(2.0, 16.0, Speed);
float racing = smoothstep(18.0, 54.0, Speed);
float3 d = lerp(Texture2DSample(SlickD, SlickDSampler, wheel).rgb, Texture2DSample(RollingD, RollingDSampler, wheel).rgb, rolling);
float3 m = lerp(Texture2DSample(SlickM, SlickMSampler, wheel).rgb, Texture2DSample(RollingM, RollingMSampler, wheel).rgb, rolling);
m = lerp(m, Texture2DSample(RacingM, RacingMSampler, wheel).rgb, racing);
Metal = m.b;
Occlusion = m.r;
float2 n = Texture2DSample(SlickN, SlickNSampler, wheel).rg * 2.0 - 1.0;
n *= 1.0 - rolling;
WheelNormal = float3(n, sqrt(saturate(1.0-dot(n,n))));
return float4(lerp(d, Texture2DSample(RacingD, RacingDSampler, wheel).rgb, racing), m.g);
""", 4, -600, 0, {"Metal": 1, "Occlusion": 1, "WheelNormal": 3},
                           UV=texcoord(), Turns=scalar("Turns"), Speed=scalar("MetresPerSecond"),
                           SlickN=tobj(fleet+"SlickNormal", sampler.SAMPLERTYPE_NORMAL, -1250, 980), **inputs)
    finish_color(surface)
    link(surface, prop.MP_METALLIC, "Metal")
    link(surface, prop.MP_AMBIENT_OCCLUSION, "Occlusion")
    link(surface, prop.MP_NORMAL, "WheelNormal")
    save(checked=True)


build_rolling_tyre()


def _streetfront_hlsl():
    tiles = ", ".join(f"float2({a:.3f}, {b:.3f})" for a, b in _facade_tiles())
    return r"""
const float2 tiles[16] = { """ + tiles + r""" };
// Select from the appropriate regional materials using the mapped building type.
const float fam[24] = { 6, 10, 3, 13,   0, 14, 9, 14,   11, 0, 14, 9,   2, 15, 0, 14,   12, 9, 14, 0,   9, 14, 9, 0 };
float seed = frac(Shade.r * 97.31 + Shade.g * 13.7 + Shade.b * 3.1);
float idx = Style;
float2 fuv = float2(UV.x, -UV.y) * Scale;
float2 fdx = ddx(fuv), fdy = ddy(fuv);
float2 p = float2(UV.x * 22.0, -UV.y * 24.0);
float2 pdx = ddx(p), pdy = ddy(p);
[branch] if (idx < 0.0 && Family < 0.5 && seed < 0.68)
{
    // Masonry and balconies. Preserve the local window spacing and shade recessed glazing.
    float4 Fr = Front.SampleGrad(FrontSampler, fuv, fdx, fdy);
    float flum = dot(Fr.rgb, float3(0.2126, 0.7152, 0.0722));
    float pane = smoothstep(0.004, 0.064, Fr.b - Fr.r * 0.93) * (1.0 - smoothstep(0.35, 0.68, flum));
    float2 wc = floor(fuv * float2(8.0, 6.0));
    float pick = frac(52.982 * frac(dot(wc, float2(0.06711, 0.005837)) + Shade.g * 5.0));
    float on = step(0.55, pick) * pane;
    Emit = NightFill * on * lerp(float3(0.18, 0.24, 0.32), float3(0.53, 0.32, 0.13), pick);
    float2 edge = float2(Front.SampleGrad(FrontSampler, fuv+float2(.002,0), fdx, fdy).g,
                         Front.SampleGrad(FrontSampler, fuv+float2(0,.002), fdx, fdy).g) - Fr.g;
    NormalTS = normalize(float3(clamp(edge * .4, -.16, .16), 1.0));
    Occlusion = 1.0;
    return float4(saturate(Fr.rgb * lerp(1.0, Shade.rgb, 0.6) * 0.9), lerp(0.78, 0.12, pane));
}
if (idx < 0.0)
{
    float cls = clamp(round(Family), 0.0, 5.0);
    idx = fam[(int)(cls * 4.0 + min(floor(seed * 4.0), 3.0))];
}
idx = clamp(round(idx), 0.0, 15.0);
float2 tile = tiles[(int)idx];
float2 lc = p / tile + seed * float2(7.0, 0.0);
float2 cell = float2(fmod(idx, 4.0), floor(idx / 4.0));
float inset = 16.0 / 1024.0;
float2 auv = (cell + inset + frac(lc) * (1.0 - 2.0 * inset)) / 4.0;
float g = (1.0 - 2.0 * inset) / 4.0;
float2 dx = clamp(pdx / tile * g, -1.0 / 256.0, 1.0 / 256.0);
float2 dy = clamp(pdy / tile * g, -1.0 / 256.0, 1.0 / 256.0);
float4 D = AtlasD.SampleGrad(AtlasDSampler, auv, dx, dy);
float4 Nn = AtlasN.SampleGrad(AtlasNSampler, auv, dx, dy);
float4 M = AtlasM.SampleGrad(AtlasMSampler, auv, dx, dy);
Occlusion = M.a;
float glass = M.r;
float3 wall = D.rgb * lerp(1.0, Shade.rgb, 0.6) * (0.92 + 0.16 * seed);
float3 col = lerp(wall, D.rgb, glass);
float share = 0.22 + 0.3 * frac(seed * 5.3);
float wid = M.b;
// In the scanned cells blue is a continuous emission mask. Unlit glass
// ranges from 0.05 to 0.65, with measured warm panes starting at 0.72.
// Hashing the filtered mask turns its gradients into bright contour lines.
bool scanned = idx == 0.0 || idx == 9.0 || idx == 12.0 || idx == 13.0 || idx == 14.0;
float threshold = scanned ? 0.685 : 1.0 - share;
float lit = smoothstep(threshold - 0.032, threshold + 0.032, wid) * glass;
float tone = frac(seed * 3.7 + floor(lc.x) * 0.37 + floor(lc.y) * 0.71);
if (scanned)
{
    // The shipped scans have no emission channel. Choose occupied rooms
    // once per photographed bay, never per texel. Match the actual spacing
    // in Facade006, 025A, 024A, 018A and 019A including the atlas inset.
    float2 bays = idx == 0.0 ? float2(14,8) : idx == 9.0 ? float2(12,12)
                : idx == 12.0 ? float2(8,12) : float2(6,6);
    float2 bay = (inset + frac(lc) * (1.0 - 2.0 * inset)) * bays;
    float2 room = floor(bay) + floor(lc) * bays;
    float pick = frac(52.982 * frac(dot(room, float2(0.06711, 0.005837)) + seed));
    float2 edge = abs(frac(bay) - 0.5);
    float pane = (1.0 - smoothstep(0.40, 0.48, edge.x)) * (1.0 - smoothstep(0.31, 0.43, edge.y));
    float fade = 1.0 - smoothstep(0.1, 0.6, max(length(pdx / tile * bays), length(pdy / tile * bays)));
    float occupied = lerp(share * 0.12, step(1.0 - share * 0.75, pick) * pane, fade);
    lit = max(lit, occupied * glass * 0.54);
    tone = frac(pick * 5.17 + seed);
}
float3 lamp = lerp(float3(1.0, 0.65, 0.35), float3(0.62, 0.75, 1.0), smoothstep(0.6, 0.9, tone));
Emit = NightFill * lit * lamp * 0.32;
float2 nxy = (Nn.xy * 2.0 - 1.0) * float2(1.0, -1.0);
NormalTS = normalize(float3(nxy, sqrt(saturate(1.0 - dot(nxy, nxy)))));
return float4(saturate(col), clamp(lerp(M.g, 0.06, glass), 0.04, 1.0));
"""


def build_streetfront():
    global material
    material = begin("M_Streetfront", ue.MaterialShadingModel.MSM_DEFAULT_LIT)
    front = tobj(tex_root + "facade_tower_diff", sampler.SAMPLERTYPE_COLOR, -1400, -300, "Front")
    sf = custom_multi(_streetfront_hlsl(), 4, -600, 0, {"Emit": 3, "NormalTS": 3, "Occlusion": 1},
                      UV=texcoord(), Shade=node(ue.MaterialExpressionVertexColor, -1400, -160),
                      Front=front, Family=scalar("Family", 1.0), Scale=scalar("Scale", 1.0), Style=scalar("Style", -1.0), NightFill=scalar("NightFill"),
                      AtlasD=tobj(surf("T_FacadeAtlas_D"), sampler.SAMPLERTYPE_COLOR, -1400, 200),
                      AtlasN=tobj(surf("T_FacadeAtlas_N"), sampler.SAMPLERTYPE_NORMAL, -1400, 320),
                      AtlasM=tobj(surf("T_FacadeAtlas_M"), sampler.SAMPLERTYPE_MASKS, -1400, 440))
    finish_color(sf)
    link(sf, prop.MP_EMISSIVE_COLOR, "Emit")
    link(sf, prop.MP_NORMAL, "NormalTS")
    link(sf, prop.MP_AMBIENT_OCCLUSION, "Occlusion")
    link(node(ue.MaterialExpressionConstant, -300, 500, r=0.0), prop.MP_METALLIC)
    save(checked=True)


for _label, _new, _old, _need in (
        ("M_TrackFinish", build_track_finish, _legacy_track_finish, ("T_KerbDetail_M", "T_KerbDetail_N", "T_Noise", "T_AsphaltMain_D")),
        ("M_EventBoards", build_event_boards, _legacy_event_boards, ("T_Boards",)),
        ("M_Streetfront", build_streetfront, _legacy_streetfront, ("T_FacadeAtlas_D", "T_FacadeAtlas_N", "T_FacadeAtlas_M"))):
    if not (have_surfaces(*_need) and guarded(_label, _new)):
        guarded(_label + " (previous shader)", _old)

# Existing CC0 HDR panorama. Clip the baked solar disk to keep one directional key.
material=begin("M_RaceSky",ue.MaterialShadingModel.MSM_UNLIT)
material.set_editor_property("is_sky",True)
cam=node(ue.MaterialExpressionCameraVectorWS,-1550,-180)
ray=custom("return normalize(float3(-Eye.xy,max(.012,-Eye.z)*1.45));",3,-1260,-180,Eye=cam)
clouds=sample(folder+"/CloudField",sampler.SAMPLERTYPE_LINEAR_COLOR,-930,-180,ray)
link(custom("""
float3 hdr=min(max(0.,Sky.rgb),6.);
float light=dot(hdr,float3(.2126,.7152,.0722));
float altitude=smoothstep(0.,.38,-Eye.z);
float3 day=lerp(float3(.63,.70,.77),pow(hdr*.75,.84),.71+.29*altitude);
float3 storm=float3(.40,.46,.53)*(.46+min(1.6,light)*.50);
float3 dusk=lerp(float3(.042,.036,.054),float3(.004,.009,.021),altitude)*(.6+light*.28);
return lerp(lerp(day,storm,Rain),dusk,Night);
""",3,-440,0,Sky=clouds,Eye=cam,Rain=scalar("Wetness"),Night=scalar("Night")),prop.MP_EMISSIVE_COLOR)
save()

# Translucent, feathered droplets in the wake of wet tyres.
material=begin("M_TyreMist",ue.MaterialShadingModel.MSM_UNLIT)
material.set_editor_property("used_with_instanced_static_meshes",True)
material.set_editor_property("blend_mode",ue.BlendMode.BLEND_TRANSLUCENT)
uv=texcoord()
link(custom("""
float2 p=2.*(UV-.5);
float fade=saturate(1.-dot(p,p));
float cloud=.8+.13*cos(13.*p.x+7.*p.y)+.07*sin(19.*p.y-17.*p.x);
return fade*fade*cloud*Density;
""",1,-320,230,UV=uv,Density=scalar("Density",.2)),prop.MP_OPACITY)
link(tint("MistColor",(.43,.47,.52)),prop.MP_EMISSIVE_COLOR)
save()


# Older levels reference this material directly until runtime surface binding.
material = begin("M_RoadPaint",ue.MaterialShadingModel.MSM_DEFAULT_LIT)
link(tint("Tint",(.84,.83,.78)),prop.MP_BASE_COLOR)
link(scalar("Roughness",.62),prop.MP_ROUGHNESS)
save()
