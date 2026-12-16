// Standalone solver fixtures. From this directory run
// clang++ -std=c++17 -O2 test_surface.cpp -o /tmp/stint-test-surface && /tmp/stint-test-surface
#include "../../Source/StintUE5/StintContact.h"

#include <cassert>
#include <cstdio>

namespace
{
using StintContact::Surface;
using StintContact::Pose;

struct Road
{
    std::vector<std::uint8_t> data=std::vector<std::uint8_t>(16);

    void rectangle(float x1, float y1, float x2, float y2, float z, unsigned layer=0,
                   float across=0, float along=0)
    {
        const auto pos=[&](float x,float y){
            const float v[3]={x,z+x*across+y*along,y};
            const auto* raw=reinterpret_cast<const std::uint8_t*>(v);
            data.insert(data.end(),raw,raw+12);
        };
        const auto finish=[&](){
            const auto* raw=reinterpret_cast<const std::uint8_t*>(&layer);
            data.insert(data.end(),raw,raw+4);
        };
        pos(x1,y1); pos(x1,y2); pos(x2,y1); finish();
        pos(x2,y1); pos(x1,y2); pos(x2,y2); finish();
        std::uint32_t header[4]={0x44525453,1,std::uint32_t((data.size()-16)/40),0};
        std::memcpy(data.data(),header,sizeof(header));
    }
    Surface surface() const
    {
        Surface s;
        assert(s.load(data.data(),data.size()));
        return s;
    }
};

void seated(const Pose& p)
{
    assert(p.mask==15 && p.floorHits>0 && p.floorGap>=.00199);
    for (unsigned i=0; i<4; ++i)
    {
        assert(std::abs(p.gap[i])<.0001);
        assert(std::abs(p.travel[i])<=.09);
    }
}
}

int main()
{
    // Pick top coat on the correct deck, including immediately after a seek.
    Road crossing;
    crossing.rectangle(-6,-6,6,6,0);
    crossing.rectangle(-6,-6,6,6,7);
    crossing.rectangle(-6,-6,6,6,.012f,1);
    auto s=crossing.surface();
    double ground=0;
    unsigned layer=0;
    assert(s.trace({0,0,0},ground,layer) && layer==1 && std::abs(ground-.012)<.00001);
    assert(!s.trace({100,100,0},ground,layer));
    const auto sample=[&](double h){return s.fit(0,0,h,0,0,0,0,0,0,0);};
    for (double z : {-.38, 7.1, .11, 6.6, 0.})
    {
        const auto p=sample(z);
        seated(p);
        assert(std::abs(p.up-(z>4 ? 7. : .012))<.00001);
    }
    assert(sample(3.5).mask==0);
    // Recorded height can be badly biased at the boundary of a continuous
    // run. The car is straddling the road edge with only two right-side hits.
    const auto partial=s.fit(-6.2,0,-1.92,0,0,0,0,0,0,0);
    assert(partial.mask==10 && std::abs(partial.up-.012)<.00001);
    assert(std::abs(partial.gap[1])<.00001 && std::abs(partial.gap[3])<.00001);
    assert(!s.load(crossing.data.data(),crossing.data.size()-1));
    assert(sample(7).mask==0); // rejecting a truncated pack also clears its predecessor

    // Near a tunnel exit both layers can be within range. The higher kerb
    // must not attract a car on the pit deck, even on the first frame of a seek.
    Road tunnel;
    tunnel.rectangle(-4,-4,4,4,11.369f);
    tunnel.rectangle(-4,-4,4,4,8.267f,2);
    tunnel.rectangle(-4,-4,4,4,11.419f,3);
    s=tunnel.surface();
    for (double h : {10.178, 9.1, 10.178})
    {
        const auto car=sample(h);
        seated(car);
        assert(std::abs(car.up-(h>10. ? 11.419 : 8.267))<.00001);
    }

    // The pit survey can be banked and have a different grade from the main road.
    Road pit;
    pit.rectangle(-6,-6,6,6,0,2,.25f,-.11f);
    auto p=pit.surface().fit(0,0,-.11,0,.04,.07,.09,.35,-.25,.85);
    seated(p);
    assert(std::abs(p.up)<.0001);
    assert(std::abs(p.grade-std::atan(.11))<.0001);
    assert(std::abs(p.bank-std::atan(.25*std::cos(p.grade)))<.0001);

    // Three hubs remain on the same plane. A steep sliver below the pivot,
    // typical at a folded apex, must not be extended to the unsupported FL.
    Road bend;
    bend.rectangle(.45f,-2,1,-1.3f,2,0,.03f,-.02f);
    bend.rectangle(-1,1.3f,1,2,2,0,.03f,-.02f);
    bend.rectangle(-.02f,-.02f,.02f,.02f,2,0,.85f,.5f);
    p=bend.surface().fit(0,0,1.96,0,0,0,.1,0,0,0);
    assert(p.mask==14 && std::abs(p.up-2)<.0001);
    assert(std::abs(p.grade-std::atan(.02))<.0001);
    assert(std::abs(p.bank-std::atan(.03*std::cos(p.grade)))<.0001);
    for (unsigned i=1; i<4; ++i) assert(std::abs(p.gap[i])<.0001);

    // A raised patch under the plank must lift the body without lifting its tyres.
    Road crest;
    crest.rectangle(-4,-4,4,4,0);
    crest.rectangle(-.35f,.53f,.35f,.72f,.05f,1);
    p=crest.surface().fit(0,0,0,0,0,0,0,0,0,1);
    seated(p);
    assert(p.up>.03);
    for (double d : p.travel) assert(std::abs(p.up+d)<.00001);

    // A high kerb supporting the chassis can naturally lift the unloaded
    // wheels. Such a pose must keep finite droop and report the actual gap.
    crest.rectangle(-.35f,.53f,.35f,.72f,.14f,3);
    p=crest.surface().fit(0,0,0,0,0,0,0,0,0,0);
    assert(p.floorGap>.00199 && p.floorGap<.00201);
    for (unsigned i=0; i<4; ++i)
    {
        assert(p.travel[i]==-.09);
        assert(std::abs(p.gap[i]-(p.up-.09))<.00001 && p.gap[i]>.02);
    }

    // A kerb touching only the right front shoulder pushes through full bump stop.
    Road edge;
    edge.rectangle(-6,-6,6,6,0);
    edge.rectangle(.88f,-1.95f,1,-1.41f,.12f,3);
    p=edge.surface().fit(0,0,0,0,0,0,0,0,0,0);
    seated(p);
    assert(std::abs(p.travel[1]-.09)<.00001 && std::abs(p.up-.03)<.00001);
    const Pose runoff=edge.surface().fit(30,30,1.2,0,.03,-.2,0,0,0,0);
    assert(runoff.mask==0 && runoff.floorHits==0 && runoff.up==1.2);
    assert(runoff.grade==.03 && runoff.bank==-.2);
    std::puts("Passed contact surface fixtures");
}
