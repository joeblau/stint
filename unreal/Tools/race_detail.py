"""Shared geometry for the two race weekends. Metres, Y up, +Z south.

All small details join the venue's existing material batches at bake time.
"""
import math
from pathlib import Path
import numpy as np

Y = np.array([0., 1., 0.])
ASSETS = Path(__file__).parent / 'Venue'


class RaceDetail:
    def __init__(self, world, box, beam, quad, uv_quad, axis):
        self.box, self.beam, self.quad, self.uv, self.axis = box, beam, quad, uv_quad, axis
        self.rng = np.random.default_rng(87127)
        world.mat('Spectators', diffuse=ASSETS / 'Textures/Tribune.png', mask=True)
        world.mat('Canvas', (.85,.77,.57))
        world.mat('Iroko', (.43, .25, .13), rough=.57)
        world.mat('Gelcoat', (.82, .84, .82), rough=.23)
        world.mat('Pilothouse', (.008, .033, .047), rough=.09, metal=.32)

    def spectators(self, o, f, r, left, right):
        # Four independent rows of 14 seats. Short runs at
        # different depths break up tiling and leave actual gaps at the aisles.
        seats = max(1, round((right - left) / .56))
        width = (right - left) / seats
        start = 0
        while start < seats:
            count = min(seats - start, self.rng.integers(4, 9))
            row = self.rng.integers(4)
            idx = self.rng.integers(15 - count)
            u, v = idx / 14, row / 4
            a = o + f*(left + width*start) + r*self.rng.uniform(-.11, .11)
            b = a + f*(width*count)
            height = Y*self.rng.uniform(1.21, 1.35) + r*.11
            uv = (u, u + count/14)
            self.uv('Spectators', a, b, b+height, a+height, *uv[::self.rng.choice([-1, 1])],
                    v + .021, v + .247)
            start += count
        a, b = (o + f*x + r*.24 for x in (left, right))
        self.quad('Shade', a, b, b+Y*.48, a+Y*.48)

    def pit(self, o, f, r, width, yaw, levels):
        for k in range(1, levels+1):
            p = o - r*.88 + Y*(3.6*k+.12)
            self.spectators(p, f, r, -width*.49, width*.49)
            for h in [.25, 1.]:
                self.box('Chrome', p - r*.38 + Y*h, (width, .046, .046), yaw)
            for j in np.arange(-width/2, width/2, 2.5):
                self.box('Steel', p - r*.38 + Y*.5 + f*j, (.054, 1, .054), yaw)
        for j in range(round(width / 6)):
            p = o + f*(j*6 - width/2 + 3) - r*.86
            self.box('Pilothouse', p+Y*1.28, (4.87, 2.47, .12), yaw)
            self.box('Canopy', p+Y*2.55, (4.89, .06, .31), yaw)
            for s in [-1, 1]:
                self.box('Steel', p+f*(2.46*s)+Y*1.3, (.11, 2.6, .16), yaw)
                # Tyre racks at garage openings.
                for h in range(4):
                    self.box('Shade', p+f*(2.06*s)-r*.24+Y*(h*.3+.16), (.63, .28, .58), yaw)

    def yacht(self, c, yaw, length, index):
        """Loft deck contours from transom to bow. Stern towards the quay."""
        f, r = self.axis(yaw)
        scale = length / 30
        def pt(x, h, z=0):
            return c + scale*(x*f + h*Y + z*r)

        def deck(x, height, z, runs, mat, beam, rake):
            # Curved chines, rising sheer line and raked windscreens.
            def edge(u, w, t, side):
                return pt(x + runs*u + rake*t*(.5-u), height + t*z + max(0, u-.64)**2*beam*.94,
                          side*beam*w*(1.0 - rake*.038*t))
            stations = [(0,.82),(.055,.99),(.43,1),(.71,.94),(.86,.75),(.96,.41),(1,.055)]
            for (u,w),(v,q) in zip(stations, stations[1:]):
                for side in [-1, 1]:
                    a, b = edge(u,w,0,side), edge(v,q,0,side)
                    d, e = edge(u,w,1,side), edge(v,q,1,side)
                    if side < 0:
                        self.quad(mat, b, a, d, e)
                    else:
                        self.quad(mat, a, b, e, d)
                self.quad('Iroko' if height < 1 else mat, edge(u,w,1,1), edge(v,q,1,1),
                          edge(v,q,1,-1), edge(u,w,1,-1))
            for u,w in [stations[0],stations[-1]]:
                self.quad(mat, edge(u,w,0,-1), edge(u,w,0,1), edge(u,w,1,1), edge(u,w,1,-1))

        hull = ['Gelcoat', 'NavyHull', 'Gelcoat', 'Steel', 'Gelcoat'][index%5]
        deck(-14.5, -.45, 2.48, 29.5, hull, 3.52, -1.25)
        # Aft glazing, upper deck shade and narrow varnished rails.
        for s in (-1,1):
            self.box('Chrome',pt(-8.4,.6,3.62*s),np.array([9.2,.075,.09])*scale,yaw)
            self.box('Pilothouse',pt(-14.61,1.39,1.56*s),np.array([.09,.43,1.72])*scale,yaw)
        self.box('Iroko', pt(-14.3,.55), np.array([2.1,.19,5.78])*scale, yaw)
        for s in [-1,1]:
            self.box('Pilothouse', pt(-5.9,1.39,3.62*s), np.array([11.7,.36,.09])*scale,yaw)
            self.beam('Chrome',pt(-13,2.9,s*3.36),pt(5,2.9,s*3.36),.052*scale)
            self.beam('Chrome',pt(5,2.9,s*3.36),pt(14.6,3.33,0),.052*scale)
            for x in [-12, -4, 4]:
                self.beam('Chrome',pt(x,2,s*3.36),pt(x,2.9,s*3.36),.055*scale)
        sail = index%7 == 2
        floors = 1 if sail or length < 19 else 2 + int(length > 40)
        for i in range(floors):
            h = 2 + 2.16*i
            deck(-10+i*1.8,h,.61,18-3*i,'Gelcoat',3.1-i*.4, .4)
            deck(-9.9+i*1.8,h+.61,1.19,17.8-3*i,'Pilothouse',3.04-i*.4, 3.)
            deck(-12+i*2.1,h+1.8,.36,19-3*i,'Gelcoat',3.22-i*.4,.33)
            for s in [-1,1]:
                self.beam('Gelcoat',pt(-11+i*2,h,2.58*s),pt(-9+i*2,h+2,2.58*s),.22*scale)
        top = floors*2.16+2
        if not sail:
            canopy = ['NavyHull','Canvas','Pilothouse','Gelcoat'][index % 4]
            self.box(canopy,pt(-4,top+1.4),np.array([4.9,.17,3.6])*scale,yaw)
            for z in (-1.45,1.45):
                self.beam('Chrome',pt(-5,top,z),pt(-6,top+1.4,z),.087*scale)
            self.box('Iroko',pt(7.4,2.37),np.array([3.91,.13,3.71])*scale,yaw)
            for z in [-.83,.83]:
                self.box('Gelcoat',pt(7.4,2.54,z),np.array([2.3,.18,1.1])*scale,yaw)
        if sail:
            self.beam('Canopy',pt(0,top),pt(0,29),.21*scale)
            self.beam('Canopy',pt(0,top+.9),pt(-11,top+.9),.27*scale)
            for h in [13,22]:
                self.beam('Steel',pt(0,h,-2.4),pt(0,h,2.4),.11*scale)
            for x in (-13,14):
                self.beam('Steel',pt(x,2.2),pt(0,29),.035*scale)
        else:
            self.beam('Gelcoat',pt(-1,top),pt(-3,top+2.15),.56*scale,1.13*scale)
            self.beam('Chrome',pt(-3,top+2),pt(-3,top+3.49),.076*scale)
            self.box('Gelcoat',pt(-3,top+2.07),np.array([.36,.25,3])*scale,yaw)
            for side in [-1,1]:
                self.box('Gelcoat',pt(-3,top+2.52,1.06*side),np.array([.68,.72,.68])*scale,yaw)
        if length > 24 and not sail:
            self.spectators(pt(-10.6,2.03),r,f,-2.25,2.25)
