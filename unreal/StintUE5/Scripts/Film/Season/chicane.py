"""Correct pinched inside edges where track height samples double back in plan."""
import numpy as np

# Local XZ of the fold, surrounding edge fit radius, full grade radius and
# outer blend radius (metres), optionally a left edge and a raised kerb.
GRADES = {
    # Austin T1. The left edge rises 105 mm in 94 mm of travel.
    # Keep the yellow 140 mm kerb at its prescribed height above the grade.
    'austin': ((-226.24, 590.75), 12., 2.25, 5.5, True, 'Permanent_Track_Kerbs_C'),
    # Miami T14–15. Stations 1757 and 1758 descend 140 mm over a
    # reversed 130 mm section on the inside edge of the chicane.
    'miami': ((744.62, -21.60), 12., 2.25, 6.25),
    # T3. The inside kerb advances only 95 mm as its two centreline
    # stations climb 163 mm. Fit the transition over the full hairpin.
    'spielberg': ((-598.706, -331.317), 12., 2.25, 6.25),
}


class ChicaneGrade:
    """Blend a single world-space grade across a folded inside edge.

    A descent sampled at regular intervals on the centreline can produce
    nearly coincident vertices at several different heights on a tight
    inside edge. Work from the final asphalt, including the film profile.
    Keep every XZ, the road crown, centre heights and outer half unchanged.
    """

    def __init__(self, road, origin, fit_radius, core, radius, left=False, raised_kerb=None):
        self.road = road
        self.origin = np.asarray(origin)
        self.fit_radius = fit_radius
        self.core = core
        self.radius = radius
        self.left = left
        self.raised_kerb = raised_kerb
        self.edge = None

    def grade_at(self, xz, y, lift=0.):
        local = xz - self.origin
        t = np.clip((self.radius - np.linalg.norm(local, axis=1)) / (self.radius - self.core), 0., 1.)
        target = local @ self.grade[:2] + self.grade[2] + lift
        return t*t*(3.-2.*t) * (target-y)

    def update(self, name, p, uv):
        if name == 'Permanent_Track_Asphalt':
            # Four crowned ribbons per lap, each closed with a copy of row zero.
            rows = p.reshape(4, len(self.road)+1, 2, 3)
            if self.left:
                rows = rows[::-1, :, ::-1]
            inside = rows[3, :, 1]
            local = inside[:-1, ::2] - self.origin
            near = np.linalg.norm(local, axis=1) < self.fit_radius
            fit = np.c_[local[near], np.ones(near.sum())]
            self.grade, _, rank, _ = np.linalg.lstsq(fit, inside[:-1, 1][near], rcond=None)
            if rank != 3:
                raise ValueError(f'Cannot grade inside edge near {self.origin}')
            self.edge = self.grade_at(inside[:, ::2], inside[:, 1])
            rows[2, :, 1, 1] += self.edge*.5
            rows[3, :, 0, 1] += self.edge*.5
            rows[3, :, 1, 1] += self.edge
        elif name == 'Permanent_Track_WhiteLines':
            # Two ribbons, paint 0.24 m and 0.05 m inside the edge.
            rows = p.reshape(2, len(self.road)+1, 2, 3)
            if self.left:
                rows = rows[::-1, :, ::-1]
            width = np.linalg.norm(self.road[:, :2]-self.road[:, 2:4], axis=1)
            half = .5*np.r_[width, width[0]]
            rows[1, :, :, 1] += self.edge[:, None]*(1.-np.array([.24, .05])/half[:, None])
        elif name.startswith(('Permanent_Track_Kerbs_', 'Permanent_Track_Drainage')):
            # _quad_up may reverse winding, retaining the first corner.
            # Project both lips to the grade using the offsets from _kerb_run.
            if name == self.raised_kerb:
                # Two consecutive quads span the 0.6 m raised kerb. They
                # share the crest, with different near and far lip heights.
                a = np.tile([.015, .140], len(p)//8)
                b = np.tile([.140, .030], len(p)//8)
            elif name.endswith('Drainage'):
                a, b = (.030 if self.raised_kerb else .075), .005
            else:
                a, b = .015, .075
            q = p[:, 1].reshape(-1, 4)
            far = abs(q[:, 1]-q[:, 0]-(b-a)) < abs(q[:, 3]-q[:, 0]-(b-a))
            lift = np.empty_like(q)
            lift[:, 0], lift[:, 2] = a, b
            lift[:, 1], lift[:, 3] = np.where(far, b, a), np.where(far, a, b)
            p[:, 1] += self.grade_at(p[:, ::2], p[:, 1], lift.ravel())
        elif name.startswith('Shoulder_'):
            # UV.u is distance from the edge. Shift each row with its edge
            # and taper away before the outer margin and terrain skirt.
            starts = np.flatnonzero(uv[:, 0] < 1.e-3)
            rows = np.cumsum(uv[:, 0] < 1.e-3)-1
            dy = self.grade_at(p[starts, ::2], p[starts, 1], -.020)
            p[:, 1] += dy[rows] * np.clip(1.-uv[:, 0]/3., 0., 1.)

    def bank(self, bank):
        dy = self.edge[:-1]
        m = dy != 0.
        width = np.linalg.norm(self.road[m, 2:4]-self.road[m, :2], axis=1)
        bank[m, 0 if self.left else 1] += dy[m]
        bank[m, 2] = np.arctan2(bank[m, 1]-bank[m, 0], width)
        key = "leftEdgeCount" if self.left else "rightEdgeCount"
        return {key: int(m.sum()), "maxAdjustmentM": round(float(abs(dy).max()), 4)}
