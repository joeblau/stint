#pragma once

// Standalone so the full replay QA sweep exercises the same code as the renderer.
// Coordinates are east, south, up in metres. A car's local forward axis is -Y.
#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <unordered_map>
#include <vector>

namespace StintContact
{
struct Pose
{
    double up, grade, bank;              // pivot and support plane, before suspension loads
    double travel[4] = {};               // extra movement along local up, FL FR RL RR
    double gap[4] = {};                  // signed remaining clearance at the supporting tread
    double floorGap = 0;
    unsigned mask = 0, floorHits = 0;
};

struct Point
{
    double x, y, z;
};

// Rz(heading) * Rx(-grade) * Ry(-bank), matching the renderer's Turn * Slope * Camber.
struct Frame
{
    Point pivot;
    double ch, sh, cg, sg, cb, sb;

    Frame(Point origin, double heading, double grade, double bank)
        : pivot(origin), ch(std::cos(heading)), sh(std::sin(heading)),
          cg(std::cos(grade)), sg(std::sin(grade)), cb(std::cos(bank)), sb(std::sin(bank)) {}

    Point world(double x, double y, double z) const
    {
        const double across = cb*x - sb*z;
        const double height = sb*x + cb*z;
        const double along = cg*y + sg*height;
        return {pivot.x + ch*across - sh*along, pivot.y + sh*across + ch*along,
                pivot.z + cg*height - sg*y};
    }
};

class Surface
{
    struct Triangle
    {
        double x, y, z, ux, uy, vx, vy, dx, dy;
        unsigned layer;
    };
    struct Plane
    {
        double z = 0, dx = 0, dy = 0;
        unsigned layer = 0;
        bool hit = false;
    };
    std::vector<Triangle> triangles;
    std::unordered_map<std::uint64_t, std::vector<std::uint32_t>> cells;

    static int cell(double coord) { return int(std::floor(coord * .25)); }
    static std::uint64_t key(int x, int y)
    {
        return (std::uint64_t(std::uint32_t(x)) << 32) | std::uint32_t(y);
    }
    // Pick the closest deck in 3D. Within a single deck the visible top layer wins
    // (resurfacing, raised kerb or pit apron). No previous-frame state is involved.
    Plane sample(const Point& p) const
    {
        Plane out;
        const auto it = cells.find(key(cell(p.x),cell(p.y)));
        if (it == cells.end()) return out;
        // Allow short, large elevation errors at the start/end of a recorded
        // run while still rejecting a different road above or below the car.
        constexpr double MaxDeckDistance=2.75;
        double distance = MaxDeckDistance;
        for (const auto index : it->second)
        {
            const auto& t = triangles[index];
            const double x = p.x - t.x, y = p.y - t.y;
            const double u = x*t.ux + y*t.uy, v = x*t.vx + y*t.vy;
            if (u < -1.e-7 || v < -1.e-7 || u+v > 1.0000001) continue;
            const double z = t.z + x*t.dx + y*t.dy;
            const double separation = std::abs(z-p.z);
            if (separation > MaxDeckDistance) continue;
            const bool sameDeck=out.hit && std::abs(z-out.z)<.24;
            if (sameDeck ? z<=out.z : separation>=distance) continue;
            distance = separation;
            out = {z,t.dx,t.dy,t.layer,true};
        }
        return out;
    }

    // Translate the wheel along its suspension axis to touch the plane vertically
    // sampled at the tread. Correct for the change in horizontal position on banking.
    static double support(const Point& p, const Point& axis, const Plane& plane)
    {
        const double slope = axis.z - axis.x*plane.dx - axis.y*plane.dy;
        return (plane.z-p.z) / std::max(.55,slope);
    }

    static constexpr double Front = -1.691, Rear = 1.714;
    static constexpr double halfTrack(int index) { return index<2 ? .807 : .773; }
    static constexpr double lateral(int index) { return index%2 ? halfTrack(index) : -halfTrack(index); }
    static constexpr double along(int index) { return index<2 ? Front : Rear; }
    static Point axleUp(const Frame& frame)
    {
        return {frame.sh * -frame.sg * frame.cb - frame.ch * frame.sb,
                frame.ch * frame.sg * frame.cb - frame.sh * frame.sb, frame.cg * frame.cb};
    }

public:
    // Query from a rendered component's world position for optional diagnostics.
    bool trace(const Point& tread, double& surfaceZ, unsigned& layer) const
    {
        const Plane plane=sample(tread);
        if (!plane.hit) return false;
        surfaceZ=plane.z;
        layer=plane.layer;
        return true;
    }

    // STRD v1. Sixteen-byte header then three east/up/south float triples and
    // a 32-bit layer number per triangle. Ignore edges with no supporting area.
    bool load(const void* bytes, std::size_t length)
    {
        cells.clear();
        triangles.clear();
        if (!bytes || length < 16) return false;
        const auto* raw = static_cast<const std::uint8_t*>(bytes);
        std::uint32_t header[4];
        std::memcpy(header,raw,16);
        if (header[0] != 0x44525453 || header[1] != 1 || header[2] > 2000000 ||
            length != 16 + std::size_t(header[2])*40) return false;
        triangles.reserve(header[2]);
        cells.reserve(header[2]/2);
        for (std::uint32_t i=0; i<header[2]; ++i)
        {
            const auto* row = raw + 16 + 40*i;
            float coords[9];
            std::uint32_t layer;
            std::memcpy(coords,row,36);
            std::memcpy(&layer,row+36,4);
            if (layer>3 || !std::all_of(coords,coords+9,[](float v){return std::abs(v)<100000.f;})) continue;
            const double x=coords[0], y=coords[2], z=coords[1];
            const double ax=coords[3]-x, ay=coords[5]-y, az=coords[4]-z;
            const double bx=coords[6]-x, by=coords[8]-y, bz=coords[7]-z;
            const double den=ax*by-ay*bx;
            if (std::abs(den)<1.e-9) continue;
            const double dx=(az*by-ay*bz)/den, dy=(ax*bz-az*bx)/den;
            if (dx*dx+dy*dy>4.) continue; // near-vertical kerb walls
            const int x0=cell(x+std::min({0.,ax,bx})), x1=cell(x+std::max({0.,ax,bx}));
            const int y0=cell(y+std::min({0.,ay,by})), y1=cell(y+std::max({0.,ay,by}));
            if (std::int64_t(x1-x0+1)*(y1-y0+1)>4096) continue;
            const auto index=std::uint32_t(triangles.size());
            triangles.push_back({x,y,z,by/den,-bx/den,-ay/den,ax/den,dx,dy,layer});
            for (int cy=y0; cy<=y1; ++cy)
                for (int cx=x0; cx<=x1; ++cx)
                    cells[key(cx,cy)].push_back(index);
        }
        return !triangles.empty();
    }

    Pose fit(double east, double south, double up, double heading, double grade,
             double bankRoll, double steering, double dive, double roll, double pressure) const
    {
        Pose pose{up, grade, bankRoll};
        if (triangles.empty() || !std::isfinite(east) || !std::isfinite(south) ||
            !std::isfinite(up) || !std::isfinite(heading) || !std::isfinite(grade) ||
            !std::isfinite(bankRoll) || !std::isfinite(steering) || !std::isfinite(dive) ||
            !std::isfinite(roll) || !std::isfinite(pressure) ||
            std::abs(east)>100000. || std::abs(south)>100000.) return pose;

        // Fit the four support points in the car's frame. Pitch and roll alter
        // their projected XY positions, so resample after each angular update.
        // Close a missing corner from the other axle's crossfall. Extrapolating
        // a single triangle can produce a very steep false tangent on the inside
        // of a tight bend where adjacent strips fold over one another.
        for (int pass=0; pass<3; ++pass)
        {
            const Frame frame({east,south,pose.up},heading,pose.grade,pose.bank);
            const Point normal=axleUp(frame);
            double height[4] = {};
            unsigned hits=0, mask=0;
            double offset=0;
            for (int i=0; i<4; ++i)
            {
                const Point foot=frame.world(lateral(i),along(i),0.);
                const Plane ground=sample(foot);
                if (!ground.hit) continue;
                offset+=ground.z-foot.z;
                ++hits;
                mask|=1u<<i;
                height[i]=support(foot,normal,ground);
            }
            if (hits<2)
            {
                // A single support constrains height, not the vehicle attitude.
                const Plane centre=sample(frame.pivot);
                if (centre.hit) pose.up=centre.z;
                else if (hits) pose.up+=offset;
                break;
            }
            if (hits<4)
            {
                for (int i=0; i<4; ++i)
                {
                    if (mask&(1u<<i)) continue;
                    // Index xor 1 changes side, xor 2 changes axle.
                    if (hits==3)
                        height[i]=height[i^1]+(height[i^2]-height[i^3])*halfTrack(i)/halfTrack(i^2);
                    else if (mask==3 || mask==12)
                        height[i]=height[i^2]; // one axle measured, retain incoming grade
                    else
                        height[i]=height[i^1]; // one wheel per axle, retain incoming bank
                }
            }
            const double front=.5*(height[0]+height[1]), rear=.5*(height[2]+height[3]);
            const double pitch=(front-rear)/(Rear-Front);
            const double camber=.25*((height[1]-height[0])/halfTrack(0)+(height[3]-height[2])/halfTrack(2));
            const double heave=(front+Front*pitch)/std::max(.7,normal.z);
            pose.up+=heave;
            pose.grade=std::clamp(pose.grade+std::atan(pitch)/frame.cb,-.55,.55);
            pose.bank=std::clamp(pose.bank+std::atan(camber),-.65,.65);
            if (std::abs(heave)<.0001 && std::abs(pitch)+std::abs(camber)<.0001) break;
        }

        // Probe the loaded, sprung chassis at actual low points of car-detail.meshbin
        // and the titanium strips from fleet_detail.py. A crest may lie between axles.
        Frame frame({east,south,pose.up},heading,pose.grade,pose.bank);
        const Frame spring({0,0,-.0079*pressure},0,-.0085*dive,.011*roll);
        static constexpr Point floorPoints[] = {
            {0,-2.819,.0847},{0,-1.382,.0486},{0,-.85,.028},{0,-.35,.028},
            {0,.10,.028},{-.235,.629,.0227},{.235,.629,.0227},{0,1.15,.028},{0,1.65,.028},
            {0,1.781,.025},{-.81,-.38,.0446},{.81,-.38,.0446},{-.89,.37,.0422},{.89,.37,.0422},
            {-.88,1.29,.0484},{.88,1.29,.0484}
        };
        for (const Point& vertex : floorPoints)
        {
            const Point local=spring.world(vertex.x,vertex.y,vertex.z);
            const Point p=frame.world(local.x,local.y,local.z);
            const Plane ground=sample(p);
            if (!ground.hit) continue;
            const double clearance=p.z-ground.z;
            if (!pose.floorHits || clearance<pose.floorGap) pose.floorGap=clearance;
            ++pose.floorHits;
        }
        if (pose.floorHits && pose.floorGap<.002)
        {
            // At a raised kerb the floor can ride over the peak between the
            // wheels. Bounded wheel droop then allows genuine wheel lift.
            const double compression=.002-pose.floorGap;
            pose.floorGap+=compression;
            pose.up+=compression;
            frame.pivot.z+=compression;
        }

        // Transfer compression past the bump stop to the body, e.g. when the
        // inside shoulder runs up a kerb that the hub and skid strips miss.
        const double bump=seatWheels(frame,steering,pose);
        if (bump>.0005)
        {
            const double rise=bump;
            pose.up+=rise;
            if (pose.floorHits) pose.floorGap+=rise;
            frame.pivot.z+=rise;
            seatWheels(frame,steering,pose);
        }
        return pose;
    }

private:
    // Resolve non-planarity using independent, bounded suspension movement.
    // Check the flat section of the slick at both shoulders as well as its centre.
    double seatWheels(const Frame& frame, double steering, Pose& pose) const
    {
        double bump=0;
        pose.mask=0;
        const Point normal=axleUp(frame);
        const double curvature=std::tan(steering)/(Rear-Front);
        for (int i=0; i<4; ++i)
        {
            const double steer=i<2 ? std::atan((Rear-Front)*curvature/(1.-lateral(i)*curvature)) : 0.;
            const double shoulder=i<2 ? .117 : .1565;
            const double widthX=shoulder*std::cos(steer), widthY=shoulder*std::sin(steer);
            const unsigned bit=1u<<i;
            // Suspension movement also changes the tread's XY position on a
            // bank. Re-sample there so a strip boundary or kerb face crossing
            // leaves a measurable residual instead of reporting a perfect fit.
            pose.travel[i]=pose.gap[i]=0;
            for (int pass=0; pass<3; ++pass)
            {
                double demand=0;
                double depth=0;
                bool supported=false;
                for (int side=-1; side<=1; ++side)
                {
                    const Point foot=frame.world(lateral(i)+side*widthX,along(i)+side*widthY,pose.travel[i]);
                    const Plane ground=sample(foot);
                    if (!ground.hit) continue;
                    const double delta=support(foot,normal,ground);
                    depth=std::max(depth,ground.z-foot.z);
                    if (!supported || delta>demand) demand=delta;
                    supported=true;
                }
                if (!supported) break;
                if (pass==0 || (pass==1 && demand>.0005 && pose.travel[i]<.09))
                    pose.travel[i]=std::clamp(pose.travel[i]+demand,-.09,.09);
                else
                {
                    pose.mask|=bit;
                    pose.gap[i]=-demand;
                    bump=std::max(bump,depth);
                    break;
                }
            }
            if (!(pose.mask&bit)) pose.travel[i]=0;
        }
        return bump;
    }
};
}
