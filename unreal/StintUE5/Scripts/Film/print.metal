#include <metal_stdlib>
using namespace metal;

// Work on original RGB frames before subsampling. Exposure, vehicle masks
// and the depth-dependent shutter are baked in Unreal. This is the lens
// and final display transform, with no previous-frame buffer to ghost at cuts.
constant float3 luma(0.2126,0.7152,0.0722);
constexpr sampler tap(coord::normalized,address::clamp_to_edge,filter::linear);
float randomUnit(uint x) {
    x ^= x >> 16; x *= 0x7feb352du;
    x ^= x >> 15; x *= 0x846ca68bu; x ^= x >> 16;
    return float(x >> 8) / 16777216.f;
}
kernel void expose(texture2d<float,access::sample> image [[texture(0)]],
                   device uchar4 *dst [[buffer(0)]],
                   constant uint &frame [[buffer(1)]],uint2 p [[thread_position_in_grid]]) {
    uint w=image.get_width(), h=image.get_height();
    if (p.x>=w || p.y>=h) return;
    float2 uv=(float2(p)+.5f)/float2(w,h);
    float2 q=2.f*uv-1.f;
    float rr=dot(q,q)*.5f;
    // Keep wheel silhouettes aligned with their Unreal depth samples.
    float3 color=image.read(p).rgb;
    float3 light=0.f;
    for (int j=0;j<16;j++) {
        float2 off=float2(cos(2.39996f*j),sin(2.39996f*j))*sqrt((float(j)+.5f)/16.f);
        float3 t=image.sample(tap,uv+off*float2(.009f,.014f)).rgb;
        light+=t*smoothstep(.64f,.99f,dot(t,luma));
    }
    light*=.0625f;
    color+=light*float3(.108f,.068f,.036f)*(1.f-color);
    // Edge falloff, lifted toe, cool neutral blacks and warm highlights.
    color*=1.f-.128f*rr*rr;
    float y=dot(color,luma);
    float toe=1.f-smoothstep(.035f,.47f,y);
    float shoulder=smoothstep(.59f,1.f,y);
    float3 tint=float3(-.014f,.005f,.011f)*toe + float3(.012f,.004f,-.009f)*shoulder;
    float3 c=mix(float3(y),color,1.065f-.16f*shoulder-.13f*toe);
    c=(c-.40f)*1.082f+.392f;
    c+=float3(.054f,.052f,.052f)*exp(-7.f*max(0.f,y))+tint;
    c-=float3(.052f,.051f,.05f)*shoulder;
    // Independent, luma-weighted emulsion grain, approximately one code value.
    uint i=p.y*w+p.x;
    uint seed=i+frame*374761393u;
    float grain=randomUnit(seed)+randomUnit(seed^0x4ad22743u)-1.f;
    c+=grain*(.005f+.007f*(1.f-abs(y*2.f-1.f)));
    dst[i]=uchar4(float4(saturate(c.bgr),1.f)*255.f+.5f);
}
