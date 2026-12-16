"""Repair at-grade pit transitions against the final film asphalt.

Pit survey heights can follow an adjacent roof or embankment. A downward-only
clamp at a road overlap hides the lane under the race surface but leaves a lip
at its edge. Reconstruct only affected joining strips from the actual road
edges, preserving every station's XZ, pit width, wall footprint and road deck.
"""
import numpy as np
from scipy.interpolate import PchipInterpolator
from scipy.spatial import cKDTree


def _dot(a, b):
    return np.einsum("ij,ij->i", a, b)


def _weights(tri, xz):
    """Barycentric coordinates at points in the XZ footprint of each triangle."""
    a, b, c = tri[:, :, ::2].transpose(1, 0, 2)
    u, v, r = b-a, c-a, xz-a
    det = u[:, 0]*v[:, 1] - u[:, 1]*v[:, 0]
    j = (r[:, 0]*v[:, 1] - r[:, 1]*v[:, 0])/det
    k = (u[:, 0]*r[:, 1] - u[:, 1]*r[:, 0])/det
    return np.clip(np.column_stack((1-j-k, j, k)), 0., 1.)


def clear_pit_overlap(asphalt, points, triangles):
    """Keep pit triangles beneath the main road, including the interior of grid bars.

    Height differences between two planar triangles attain their extrema at
    the vertices of their intersection. A diagonal can cross a banked edge
    even when all three pit vertices are clear. Only lower the offending
    mesh vertices, keeping the surveyed driving line and the road unchanged.
    """
    import shapely as sh

    pit = points[triangles].astype(float)
    road = sh.polygons(asphalt[:, :, ::2])
    lane = sh.polygons(pit[:, :, ::2])
    p, r = sh.STRtree(road).query(lane, predicate="intersects")
    valid = (sh.area(road[r]) > 1e-9) & (sh.area(lane[p]) > 1e-9)
    p, r = p[valid], r[valid]
    xz, pair = sh.get_coordinates(sh.intersection(lane[p], road[r]), return_index=True)
    if not len(pair):
        return 0.
    p, r = p[pair], r[pair]
    w = _weights(pit[p], xz)
    excess = _dot(w, pit[p, :, 1]) - _dot(_weights(asphalt[r], xz), asphalt[r, :, 1])
    # Ignore sub-millimetre roundoff and leave separate overhead decks alone.
    touch = (excess > .001) & (excess < .2)
    if not touch.any():
        return 0.
    # Least-squares correction at each intersection, combined conservatively
    # at shared vertices. Leave 3 mm of depth clearance below the asphalt.
    lower = np.zeros(len(points))
    w = w[touch]
    amounts = (excess[touch] + .003) / _dot(w, w)
    np.maximum.at(lower, triangles[p[touch]], w*amounts[:, None])
    points[:, 1] -= lower
    return float(lower.max())


def _station(points, path, closed=False):
    """Linearly project to the better of both segments beside the nearest vertex."""
    nearest = cKDTree(path).query(points)[1]
    choice = np.stack([nearest - 1, nearest])
    if not closed:
        choice = np.clip(choice, 0, len(path) - 2)
    a = path[choice]
    d = path[(choice + 1) % len(path)] - a
    t = np.clip(np.sum((points - a) * d, axis=2) / np.maximum(1e-9, np.sum(d*d, axis=2)), 0, 1)
    err = np.sum((a + d*t[..., None] - points)**2, axis=2)
    pick = (err.argmin(axis=0), np.arange(len(points)))
    return choice[pick] % len(path), t[pick]


def _road_at(points, left, right):
    """Match station along centre, then iterate across the banked cross section."""
    middle = (left[:, ::2] + right[:, ::2]) * .5
    n = len(middle)
    i, t = _station(points, middle, closed=True)
    # Correct for nonparallel left and right edges at bends and changes of width.
    for _ in range(4):
        j = (i + 1) % n
        l = left[i] + t[:, None]*(left[j] - left[i])
        r = right[i] + t[:, None]*(right[j] - right[i])
        vec = r[:, ::2] - l[:, ::2]
        width2 = np.maximum(.01, _dot(vec, vec))
        u = _dot(points - l[:, ::2], vec) / width2
        capped = np.clip(u, 0, 1)
        q = l + capped[:, None]*(r-l)
        v = ((1-capped[:, None])*(left[j]-left[i]) + capped[:, None]*(right[j]-right[i]))[:, ::2]
        step = _dot(points - q[:, ::2], v) / np.maximum(.01, _dot(v, v))
        s = (i + t + np.clip(step, -1, 1)) % n
        i = np.floor(s).astype(int) % n
        t = s - np.floor(s)
    offset = np.maximum(-u, u-1) * np.sqrt(width2)
    # The final asphalt uses four strips, crowned by 18/25/18 mm.
    crown = np.interp(np.minimum(capped, 1-capped), [0, .25, .5], [0, .018, .025])
    return q[:, 1], offset, v / np.maximum(.001, np.linalg.norm(v, axis=1))[:, None], crown


class PitMerge:
    def __init__(self, cid, station_count, lane):
        self.cid = cid
        self.station_count = station_count
        self.lane = lane
        self.active = False
        self.repaired_sections = None
        self.report = {"stations": 0}

    def update(self, name, p, triangles=None):
        """Called in source layer order after the film elevation shift."""
        if name == "Permanent_Track_Asphalt":
            if triangles is not None:
                self.asphalt = p[triangles].astype(float)
            cells = p.reshape(-1, self.station_count + 1, 2, 3)
            self.left = cells[0, :-1, 0].copy()
            self.right = cells[-1, :-1, 1].copy()
        elif name == "Permanent_Track_PitLane":
            self._lane(p)
            if triangles is not None:
                depth = clear_pit_overlap(self.asphalt, p, triangles)
                if depth:
                    self.report["pitOverlapLoweredM"] = round(depth, 5)
        elif name == "Permanent_Track_PitWall" and self.active:
            i, t = _station(p[:, ::2], self.xz)
            dy = self.delta[i] + t*(self.delta[i+1]-self.delta[i])
            old = self.old[i] + t*(self.old[i+1]-self.old[i])
            # Extend the wall into its old footing when the surface moves up.
            p[:, 1] += np.where(p[:, 1] > old + .5, dy, np.minimum(0, dy))

    def _clear_diagonals(self, ribbon, joined):
        # On a steep, banked bend both ends of a pit edge can be flush,
        # while its middle cuts through the asphalt. Probe the four sides
        # and the shared diagonal used by the two exported triangles.
        cells = np.flatnonzero(joined[1:] | joined[:-1])
        p = ribbon.reshape(-1, 3)
        a = 2*cells[:, None] + np.array([0, 1, 3, 2, 0])
        b = 2*cells[:, None] + np.array([1, 3, 2, 0, 3])
        t = np.linspace(0., 1., 41)[:, None]
        probes = p[a, None] + t*(p[b, None] - p[a, None])
        flat = probes.reshape(-1, 3)
        y, gap, _, _ = _road_at(flat[:, ::2], self.left, self.right)
        excess = np.where(gap <= .05, flat[:, 1] - y + .002, 0.)
        amount = np.zeros(len(ribbon))
        edge = excess.reshape(probes.shape[:-1]).max(axis=2)
        for indices in (a, b):
            np.maximum.at(amount, indices//2, edge)
        # Ease into the correction over the neighbouring stations.
        pad = np.pad(amount, 1)
        amount = np.maximum(amount, .5*np.maximum(pad[2:], pad[:-2]))
        ribbon[:, :, 1] -= amount[:, None]
        self.lane[:, 1] -= amount

    def _lane(self, points):
        lane = self.lane
        xz = lane[:, ::2].astype(float)
        ribbon = points.reshape(len(lane), 2, 3)
        along = np.gradient(xz, axis=0)
        along /= np.maximum(np.linalg.norm(along, axis=1), 1e-8)[:, None]
        distance = np.r_[0., np.cumsum(np.linalg.norm(np.diff(xz, axis=0), axis=1))]
        ends = np.minimum(distance, distance[-1]-distance)
        road_y, offset, tangent, crown = _road_at(points[:, ::2], self.left, self.right)
        gap = offset.reshape(-1, 2)
        # Keep the pit under the top road at an overlap. The road crown itself
        # stays above this plane by up to 25 mm towards the centreline.
        target = road_y.reshape(-1, 2) - .008
        error = target - ribbon[:, :, 1]
        aligned = (_dot(tangent, np.repeat(along, 2, axis=0)).reshape(-1, 2) > .65).all(1)
        # Yas Marina's tunnel crosses the track in the interior. Isolated
        # overpasses or parallel roads are not a join, even at the same XZ.
        joins = (ends <= .25*distance[-1]) & (aligned | (ends < 25)) & (gap.min(axis=1) <= .3)
        # Recorded transfers straddle a shoulder before the ribbons touch.
        # Only extend the measured end of each join. At Yas the tunnel and
        # at Zandvoort the banked main straight must stay separate.
        transfers = {"lusail": (False, 1.5), "yasmarina": (True, 2.), "zandvoort": (False, 2.25)}
        if self.cid in transfers:
            entry, width = transfers[self.cid]
            approach = distance if entry else distance[-1]-distance
            joins |= (approach < .2*distance[-1]) & aligned & (gap.min(axis=1) <= width)
        # Baku follows the same level boulevard, with just a narrow separator
        # between the two ribbons. Recorded transfers occur alongside the wall
        # as well as at the ends. Both edges need a single boulevard profile.
        if self.cid == "baku":
            joins |= aligned & (gap.min(axis=1) < 1.5)
        lip = np.abs(error + .008 + crown.reshape(-1, 2))
        affected = joins & np.any((gap < .3) & ((np.abs(error) > .09) | (lip > .095)), axis=1)
        # A downward clamp can conceal a steep drop just before a
        # join. The ribbon itself agrees with the asphalt, but its centreline
        # diverges from the survey. Include the approach in the smooth ramp.
        if self.cid in ("madrid", "sepang", "lasvegas", "mexicocity"):
            affected |= joins & (np.abs(lane[:, 1] + .015 - ribbon[:, :, 1].mean(1)) > .1)
        if self.cid == "baku":
            affected |= joins
        if self.cid in transfers:
            affected |= joins & (approach < .2*distance[-1]) & (np.max(np.abs(error), axis=1) > .1)
        if not affected.any():
            return
        # Select only faulty joins, keeping sound joins at the other end intact.
        active = np.zeros(len(lane), bool)
        for run in np.split(np.arange(len(lane)), np.flatnonzero(np.diff(joins)) + 1):
            if affected[run].any():
                active[run] = True
        # Smoothly return to the survey on the separated side. Projecting the
        # separated part onto the nearest road can jump onto a different bend.
        # Interpolate the unknown heights between the two known grades instead.
        ds, ii = cKDTree(distance[active, None]).query(distance[:, None])
        ramp = np.clip(20. + 17.*np.abs(error[active][ii]).max(1), 24., 95.)
        taper = (~active) & (ds < ramp) & (ends > 0)
        # An isolated jump from the film height correction near another branch
        # makes the Interlagos pit ribbon drop 1.49 m in a single 3 m interval.
        # Bridge that discontinuity without touching the surveyed tunnel at Yas.
        if self.cid == "interlagos":
            grade = np.abs(np.diff(lane[:, 1]) / np.maximum(.01, np.diff(distance)))
            for j in np.flatnonzero(grade > .30):
                taper |= (~active) & (np.abs(distance - distance[j]) < 32.) & (ends > 0)
            # A neighbouring branch can also receive just one edge of the
            # ribbon, leaving the survey smooth but a 2.38 m step on one side.
            side_error = np.max(np.abs(ribbon[:, :, 1] - lane[:, None, 1] - .015), axis=1)
            self.repaired_sections = (gap.min(axis=1) > 5) & (side_error > .1) & (ends > 0)
            taper |= self.repaired_sections
        self.old = lane[:, 1].astype(float)
        ribbon[active, :, 1] = target[active]
        lane[active, 1] = target[active].mean(1) - .015
        if taper.any():
            heights = np.column_stack((ribbon[:, :, 1], lane[:, 1]))
            profile = PchipInterpolator(distance[~taper], heights[~taper])
            blend = profile(distance[taper])
            ribbon[taper, :, 1] = blend[:, :2]
            lane[taper, 1] = blend[:, 2]
        if self.cid in ("austin", "madrid"):
            self._clear_diagonals(ribbon, active)
        self.delta = lane[:, 1] - self.old
        self.active = True
        self.xz = xz
        self.report = {"stations": int(active.sum()), "taper": int(taper.sum()),
                       "maxHeightAdjustmentM": round(float(np.max(np.abs(self.delta))), 4)}
