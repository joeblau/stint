/// Offscreen tests of the actual renderer's tyre solver, independent of Metal.
/// Wire-format bridge between test.py, Export.swift and StintContact::Surface.
#include "StintContact.h"
#include <cmath>
#include <cstdint>
#include <fstream>
#include <limits>
#include <stdexcept>
#include <string>
#include <cstdio>

namespace {
struct Input {
    uint32_t tick, driver, pit, station;
    float east, up, south, heading, grade, steering, speed, dive, roll;
};
struct Result {
    float station, base, up, grade, bank, mask, floorHits, floorGap, travel[4], gap[4];
    float seekHeight, seekRotation;
};
static_assert(sizeof(Input) == 13 * sizeof(float));
static_assert(sizeof(Result) == 18 * sizeof(float));

template<class T> std::vector<T> read(const std::string& path) {
    std::ifstream f(path, std::ios::binary|std::ios::ate);
    auto bytes = std::streamoff(f.tellg());
    if (bytes <= 0 || bytes%sizeof(T)) throw std::runtime_error("Missing or malformed " + path);
    f.seekg(0);
    std::vector<T> out(bytes / sizeof(T));
    if (!f.read(reinterpret_cast<char*>(out.data()), bytes)) throw std::runtime_error("Short read " + path);
    return out;
}

struct Road { float lx, lz, rx, rz, h; };
struct Bank { float left, right, angle; };
struct Station { float x, z, up; };
struct Support { float station, lift, roll; };

struct Replay {
    std::vector<Road> road;
    std::vector<Bank> bank;
    std::vector<Station> mid;
    StintContact::Surface surface;

    explicit Replay(const std::string& path) {
        road = read<Road>(path+"Road.bin");
        bank = read<Bank>(path+"Bank.bin");
        if (road.size()<3 || bank.size()!=road.size()) throw std::runtime_error("Road count mismatch");
        for (auto r : road) mid.push_back({(r.lx+r.rx)*.5f,(r.lz+r.rz)*.5f,r.h});
        auto triangles = read<uint8_t>(path+"Contact.bin");
        if (!surface.load(triangles.data(),triangles.size())) throw std::runtime_error("Invalid contact file");
    }

    // Mirror StintMode::SampleBank, including cached travel and the 25 m seek threshold.
    // Data here are in metres, while the game does these calculations in centimetres.
    Support project(const Input& p, int& cache) const {
        const int n = int(mid.size());
        double best = std::numeric_limits<double>::max();
        int idx = -1;
        auto visit = [&](int i) {
            double dx=mid[i].x-p.east, dz=mid[i].z-p.south, dy=mid[i].up-p.up;
            double distance=dx*dx+dy*dy+dz*dz;
            if (distance<best) {best=distance;idx=i;}
        };
        if (cache>=0) for (int k=-40;k<=40;++k) visit((cache+n+k)%n);
        if (best>625) for(int k=0;k<n;++k) visit(k);
        if (idx<0) throw std::runtime_error("Non-finite input position");
        cache=idx;
        auto distance2 = [&](int a, int b, float& t) {
            float dx=mid[b].x-mid[a].x, dz=mid[b].z-mid[a].z;
            float x=p.east-mid[a].x, z=p.south-mid[a].z;
            t=std::clamp((dx*x+dz*z)/std::max(.0001f,dx*dx+dz*dz),0.f,1.f);
            x-=t*dx; z-=t*dz;
            return x*x+z*z;
        };
        const int prev=(idx+n-1)%n, next=(idx+1)%n;
        float t0=0,t1=0;
        auto d0=distance2(prev,idx,t0), d1=distance2(idx,next,t1);
        int a=d1<=d0 ? idx : prev, b=d1<=d0 ? next : idx;
        float t=d1<=d0?t1:t0;
        auto interp=[t](float a,float b){return a+t*(b-a);};
        float x=interp(road[a].lx,road[b].lx), z=interp(road[a].lz,road[b].lz);
        float dx=interp(road[a].rx,road[b].rx)-x, dz=interp(road[a].rz,road[b].rz)-z;
        float u=((p.east-x)*dx+(p.south-z)*dz)/std::max(.0001f,dx*dx+dz*dz);
        float f=std::clamp((std::max(-u,u-1.f)-.08f)/.37f,0.f,1.f);
        float weight=1.f-f*f*(3.f-2.f*f);
        float l=interp(bank[a].left,bank[b].left),r=interp(bank[a].right,bank[b].right);
        float up=l+std::clamp(u,0.f,1.f)*(r-l)-interp(road[a].h,road[b].h);
        return {float(a)+t,std::clamp(up,-2.5f,2.5f)*weight,
                std::clamp(interp(bank[a].angle,bank[b].angle),-.6f,.6f)*weight};
    }
    StintContact::Pose solve(const Input& p, const Support& s) const {
        const float q=std::clamp(p.speed/93.f,0.f,1.f);
        return surface.fit(p.east,p.south,double(p.up)+s.lift,p.heading,p.grade,s.roll,
                           p.steering,p.dive,p.roll,q*q);
    }
};
}

extern "C" int evaluate(const char* path, const Input* data, Result* out, size_t count, unsigned seekEvery) {
    try {
        Replay track(path);
        std::unordered_map<uint32_t,int> last;
        for (size_t row=0;row<count;++row) {
            const auto& in=data[row];
            auto& cache=last.try_emplace(in.driver,-1).first->second;
            const Support support=track.project(in,cache);
            const auto fitted=track.solve(in,support);
            auto& r=out[row];
            r.station=support.station; r.base=in.up+support.lift;
            r.up=float(fitted.up); r.grade=float(fitted.grade); r.bank=float(fitted.bank);
            r.mask=float(fitted.mask); r.floorHits=float(fitted.floorHits); r.floorGap=float(fitted.floorGap);
            for(int j=0;j<4;++j) {
                r.travel[j]=float(fitted.travel[j]); r.gap[j]=float(fitted.gap[j]);
            }
            r.seekHeight=r.seekRotation=-1;
            if (seekEvery && in.tick%seekEvery==0) {
                int fresh=-1;
                const auto seek=track.solve(in,track.project(in,fresh));
                r.seekHeight=float(std::abs(fitted.up-seek.up));
                for(int j=0;j<4;++j) r.seekHeight=std::max(r.seekHeight,float(std::abs(fitted.travel[j]-seek.travel[j])));
                r.seekRotation=float(std::max(std::abs(fitted.grade-seek.grade),std::abs(fitted.bank-seek.bank)));
            }
        }
        return 0;
    }
    catch(const std::exception& e) {std::fprintf(stderr,"%s\n",e.what());return 1;}
}
