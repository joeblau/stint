"""Build the Monaco surroundings from the same origin as the racing line."""
import gzip
import json
import math

import numpy as np
from PIL import Image
from scipy.ndimage import map_coordinates
from scipy.spatial import cKDTree
import shapely as geo

from race_detail import ASSETS, Y


class Riviera:
    def __init__(self, origin, path):
        # The live imagery cache is gitignored. Keep an offline snapshot
        # for clean builds, and prefer a locally refreshed survey.
        if path.is_file():
            self.osm = json.loads(path.read_text())
        else:
            with gzip.open(ASSETS / 'MonacoContext.json.gz', 'rt') as source:
                self.osm = json.load(source)
        self.origin = origin
        coast = geo.line_merge(geo.MultiLineString([self.project(a['coords']) for a in self.osm['coastlines']]))
        # Close the open survey against the seaward edge. A nearest segment's
        # signed distance was ambiguous opposite the harbour breakwaters.
        assert coast.geom_type == 'LineString'
        line = list(coast.coords)
        if line[0][1] < line[-1][1]:
            line.reverse()
        self.sea = geo.Polygon(line + [(1600,-1200),(1600,950),(200,950)]).buffer(0)
        geo.prepare(self.sea)

    def project(self, coords):
        o = self.origin
        return ((np.array(coords) - [o['longitude'],o['latitude']]) *
                [o['lonMetersPerDeg'], -o['latMetersPerDeg']])

    def ground(self, world, p, spatial):
        """Blend the fitted track apron into the surveyed hinterland.

        The 12/2132/1493 Terrarium tile covers Monaco. Decode elevation as
        data, with one surrounding tile in every direction for the horizon.
        """
        tiles = []
        for j in range(1492,1495):
            row = []
            for i in range(2131,2134):
                with Image.open(ASSETS / f'Relief/{i}-{j}.png') as tile:
                    a = np.asarray(tile, dtype=float)
                    row.append(a[:,:,0]*256 + a[:,:,1] + a[:,:,2]/256 - 32768)
            tiles.append(np.hstack(row))
        heights = np.vstack(tiles)
        pitch = math.cos(math.radians(self.origin['latitude']))*40075016.686/2**20
        ox = ((self.origin['longitude']+180)/360*4096 - 2131)*256 - .5
        oz = ((1-math.asinh(math.tan(math.radians(self.origin['latitude'])))/math.pi)*2048 - 1492)*256 - .5

        def elevate(x,z):
            return map_coordinates(heights, [oz+z/pitch,ox+x/pitch], order=1,mode='nearest')
        distance = spatial.query(p[:,[0,2]])[0]
        blend = np.clip((distance-40)/185,0,1)
        blend = blend*blend*(3-2*blend)
        sea = geo.contains_xy(self.sea,p[:,0],p[:,2])
        p[:,1] += blend*(np.maximum(1.25,elevate(p[:,0],p[:,2]))-p[:,1])
        p[sea,1] = -2.4
        self.ground_pts = p
        self.ground_tree = cKDTree(p[:,[0,2]])
        nx = len(np.unique(p[:,0]))
        grid = p.reshape(-1,nx,3)
        self.normals = normals(grid).reshape(-1,3)
        # Weld a coarser ring around the edge of the local orthophoto.
        def extend(x):
            return np.r_[x[0]-np.arange(7500,0,-75), x, x[-1]+np.arange(75,7501,75)]
        x,z = np.meshgrid(extend(grid[0,:,0]),extend(grid[:,0,2]))
        h = elevate(x,z)
        h[h<1] = -4
        h[100:-100,100:-100] = grid[:,:,1]
        far = np.stack([x,h,z],axis=2)
        n = normals(far)
        idx = np.arange(h.size).reshape(h.shape)[:-1,:-1].copy()
        idx[100:-100,100:-100] = -1
        faces = idx[idx>=0,None] + np.array([0,x.shape[1],1,1,x.shape[1],x.shape[1]+1])
        # Distant vegetation, rock outcrops and haze vary with relief.
        slope = np.clip((1-n[:,:,1])*3.15,0,1)[:,:,None]
        rgb = np.array([.063,.112,.073]) + slope*[.24,.17,.16]
        rgb *= np.random.default_rng(871).uniform(.78,1.19,x.shape)[:,:,None]
        color = np.column_stack([rgb.reshape(-1,3),np.ones(h.size)])
        world.mat('Alpes', rough=.93)
        world.mesh('Alpes', [world.primitive(far.reshape(-1,3),n.reshape(-1,3),
                    far[:,:,[0,2]].reshape(-1,2)/300,faces,'Alpes',color)])

    def city(self, world, detail, road, rows, pit, tunnel_tree, project_uv, obstacles):
        """Clip individual OSM footprints to the open road and pit lane.
        Keep real buildings over the tunnel, including their support clearance.
        """
        world.mat('RivieraPhoto', diffuse=ASSETS/'Textures/Riviera.png',rough=.73)
        world.mat('Limestone', (.78,.65,.48))
        world.mat('Verdigris', (.10,.27,.235),rough=.49,metal=.52)
        # The survey contains the outer edges of the roof, not its centre.
        # Project them onto the road to find the first and last covered stations.
        spatial = cKDTree(road[:,[0,2]])
        ids = spatial.query(tunnel_tree.data)[1]
        under = np.zeros(len(road), dtype=bool)
        under[ids.min():ids.max()+1] = True
        print('Tunnel portals:', ids.min(), ids.max())
        streets = geo.union_all([geo.LineString(points[:,[0,2]]).buffer(2.95)
                        for points in [rows[:,0],rows[:,4]]])
        # An annular polygon needs both complete boundaries. Construct the
        # lane as individual ribbons so the join at the start stays open.
        edges = rows[:,[0,4]][:,:,[0,2]]
        ribbon = geo.union_all(geo.polygons(np.concatenate([edges,np.roll(edges,-1,axis=0)[:,::-1]],axis=1)))
        open_road = geo.union_all([streets,ribbon])
        tunnel = geo.LineString(road[under][:,[0,2]]).buffer(11,cap_style='flat')
        pit_zone = geo.LineString(pit[:,[0,2]]).buffer(5.5)
        clear = geo.union_all([open_road.difference(tunnel),pit_zone]+obstacles).simplify(.28)
        geo.prepare(clear)
        self.blocks = []
        roofs, wall_sets = [], {}
        rng = np.random.default_rng(2388)
        def block(poly, height, anchor=None, style=None):
            if poly.area < 16:
                return
            ring = np.asarray(geo.orient_polygons(poly).exterior.coords)
            distance, ids = spatial.query(ring[:-1])
            ground = self.ground_pts[self.ground_tree.query(ring[:-1])[1],1]
            base = max(1.2, float(np.median(ground)))
            closest = ids[distance.argmin()]
            if distance.min() < 18 and not under[closest]:
                base = float(road[closest,1])
            if anchor is not None:
                base = anchor
            inside = tunnel.intersects(poly)
            low = max(16.55,base-5) if inside else min(base-4,float(ground.min())-1)
            high = max(base+height, low+5)
            height = high - base
            floors = max(1,round(height/3.3))
            pitch = height / floors
            style = style or ('Facade_Tower' if height>36 else
                      rng.choice(['Facade_Riviera','Facade_BelleEpoque','RivieraPhoto','RivieraPhoto']))
            self.blocks.append(poly)
            cap = geo.constrained_delaunay_triangles(poly)
            triangles = geo.get_coordinates(cap).reshape(-1,4,2)[:,:3].copy()
            a,b = triangles[:,1]-triangles[:,0], triangles[:,2]-triangles[:,0]
            reverse = a[:,0]*b[:,1] > a[:,1]*b[:,0]
            triangles[reverse] = triangles[reverse,::-1]
            pts = triangles.reshape(-1,2)
            if len(pts):
                roofs.append(np.column_stack([pts[:,0],np.full(len(pts),high),pts[:,1]]))
            e = ring[1:]-ring[:-1]
            lengths = np.linalg.norm(e,axis=1)
            for j,(point,d,l) in enumerate(zip(ring,e,lengths)):
                if l < .02:
                    continue
                a = np.array([point[0],low,point[1]])
                b = a + [d[0],0,d[1]]
                u = max(.25,round(l/3.35)*.25)
                v = ((high-low)/pitch)/4
                wall_sets.setdefault(style,[]).append(([a,b,b+Y*(high-low),a+Y*(high-low)],
                                                         [[0,v],[u,v],[u,0],[0,0]]))
                if l<4.8 or distance.min()>95:
                    continue
                mid = (a+b)*.5
                yaw = math.atan2(d[1],d[0])
                f,r = detail.axis(yaw)
                out = -r
                dist,ix = spatial.query(mid[[0,2]])
                if dist>92 or np.dot(road[ix]-mid,out)<-3:
                    continue
                cornice = 'Gelcoat' if style=='Facade_Tower' else 'Limestone'
                detail.box(cornice,mid+Y*(high-low)+out*.22,(l,.47,.82),yaw)
                if dist>55:
                    continue
                for k in range(min(floors,12)):
                    y = high-pitch*(k+1)
                    if y<low:
                        break
                    p = mid+Y*(y-low)
                    depth = 1.14 if style=='Facade_Tower' else .75
                    detail.box(cornice,p+out*depth*.47,(l,.21,depth+.15),yaw)
                    # A narrow metal rail casts a real shadow over the photograph.
                    detail.box('Shade',p+out*depth+Y*1.01,(l,.066,.066),yaw)
                    if k == 0 or (k%4==2 and dist<33):
                        for side in (-1,1):
                            detail.box(cornice,p+f*(l*.5-.17)*side+out*.18+Y*pitch*.5,(.31,pitch,.45),yaw)
                    if dist<34 and l>7 and rng.random()<.29:
                        a = p-f*(l*.35)+Y*(pitch-.35)
                        b = a+f*l*.7
                        drop = out*1.6-Y*.68
                        detail.quad('Canvas',b,a,a+drop,b+drop)
                    if dist<37 and l>9 and rng.random()<.22:
                        detail.spectators(p+out*.48+Y*.16,f,-out,-l*.42,l*.42)
            if poly.area>240 and distance.min()<240:
                pt = poly.representative_point()
                detail.box('Concrete',[pt.x,high+.71,pt.y],(5,1.42,3.3))
                detail.box('Steel',[pt.x,high+1.57,pt.y],(4.2,.32,2.75))

        for entry in self.osm['buildings']:
            poly = geo.Polygon(self.project(entry['ring'])).buffer(0)
            if poly.is_empty:
                continue
            x,z = poly.centroid.coords[0]
            casino = math.hypot(x-585,z+494)<4
            if clear.intersects(poly):
                poly = poly.difference(clear)
            for part in geo.get_parts(poly):
                if part.geom_type != 'Polygon':
                    continue
                if casino:
                    block(part,16.5,42.1,'Facade_BelleEpoque')
                elif math.hypot(x-542,z+553)<4:
                    block(part,18,41.8,'RivieraPhoto')
                else:
                    block(part, max(4.,entry['heightMeters']))
        # Major omissions in the source building layer. Hand-placed envelopes
        # on the west side of Casino Square and above the Fairmont hairpin.
        for x,z,yaw,w,d,h,base,style in [
            (466,-425,-.94,62,52,27,41,'RivieraPhoto'),
            (428,-461,-.94,68,41,25,42,'Facade_BelleEpoque'),
            (459,-388,-.25,62,31,31,40,'RivieraPhoto'),
            (479,-662,-.92,78,23,42,38,'Facade_Tower'),
            (595,-637,-.66,54,25,27,26,'RivieraPhoto'),
            (608,-601,-.66,51,27,24,25,'Facade_Tower'),
            (694,-567,-1.3,86,53,23,20,'Facade_Tower'),
            (684,-503,-1.3,55,43,22,20,'Facade_Tower'),
            (666,-458,-1.1,37,31,21,19,'RivieraPhoto'),
            (617,-413,-.67,66,26,19,18,'Facade_Tower')]:
            f,r = detail.axis(yaw)
            poly = geo.Polygon([(np.array([x,base,z])+f*i*w/2+r*j*d/2)[[0,2]]
                               for i,j in [(1,1),(-1,1),(-1,-1),(1,-1)]])
            taken = [p for p in self.blocks if p.intersects(poly)]
            poly = poly.difference(geo.union_all([clear]+taken))
            for part in geo.get_parts(poly):
                if part.geom_type=='Polygon':
                    block(part,h,base,style)
        self.casino(detail)
        pieces = []
        for mat,quads in wall_sets.items():
            p,uv = map(np.array,zip(*quads))
            n = np.cross(p[:,1]-p[:,0],p[:,2]-p[:,0])
            n /= np.maximum(1e-8,np.linalg.norm(n,axis=1)[:,None])
            idx = np.arange(len(p))[:,None]*4+np.array([0,1,2,0,2,3])
            pieces.append(world.primitive(p.reshape(-1,3),n.repeat(4,axis=0),uv.reshape(-1,2),idx,mat))
        world.mesh('Monaco_Buildings',pieces)
        p = np.vstack(roofs)
        world.mesh('Monaco_Roofs',[world.primitive(p,np.tile(Y,(len(p),1)),project_uv(p),
                   np.arange(len(p)).reshape(-1,3),'MonacoOrthoRoofs')])
        print('Monaco building envelopes:',len(self.blocks))

    def harbor(self, detail, road, obstacles):
        """Stern-to berths. Keep hulls off land, other boats and pontoons."""
        rng = np.random.default_rng(1911)
        piers = [geo.LineString(self.project(p['coords'])).buffer(2.05) for p in self.osm['piers']]
        forbidden = geo.union_all(piers+obstacles+[geo.LineString(road[:,[0,2]]).buffer(9)])
        geo.prepare(forbidden)
        occupied = []
        # Quays and the fingers on either side of the fairway, in local X,Z.
        for start,end,heading,nominal in [
            ((78,-202),(244,-224),1.43,44),
            ((54,-175),(49,-94),.13,28),
            ((78,-185),(196,-201),1.43,29),
            ((99,-133),(117,-9),-.14,24),
            ((82,-130),(100,-26),3.01,23),
            ((125,-134),(141,-39),2.98,24),
            ((132,-126),(149,-10),-.14,41),
            ((160,34),(178,120),-.24,33),
            ((120,41),(137,133),-.23,21),
            ((153,39),(170,113),2.94,18),
            ((250,-213),(266,-92),3.,32),
            ((267,-215),(285,-95),-.13,39),
            ((302,-230),(432,-251),1.41,47),
            ((490,-250),(612,-284),1.31,34),
            ((452,-240),(468,-133),2.99,39),
            ((282,188),(467,136),-1.81,38),
            ((198,183),(267,163),-1.83,28),
            ((184,211),(256,191),-1.83,29),
            ((323,165),(298,70),-.25,35),
            ((390,152),(365,90),-.26,27),
            ((510,43),(495,-5),-.19,40),
            ((665,-176),(618,-274),-.38,38),
            ((582,58),(838,-178),-2.39,43),
            ((611,51),(838,-164),-2.44,34),
            ((465,-94),(364,-68),1.34,32),
            ((493,-266),(598,-293),1.34,24)]:
            along = np.subtract(end,start)
            span = np.linalg.norm(along)
            steps = int(span/(nominal*.31))
            for j in range(steps):
                x,z = np.array(start)+along*((j+.5)/steps)
                yaw = heading + rng.uniform(-.02,.02)
                f,r = detail.axis(yaw)
                stern = np.array([x,0,z])
                for scale in (1.,.8,.63):
                    length = nominal*scale*rng.uniform(.86,1.04)
                    c = stern + f*(length*.5+2)
                    hull = geo.Polygon([(c+f*l*length+r*w*length)[[0,2]] for l,w in
                                        [(-.523,-.133),(.523,-.133),(.523,.133),(-.523,.133)]])
                    if not self.sea.contains(hull) or forbidden.intersects(hull):
                        continue
                    if any(hull.intersects(prev) for prev in occupied):
                        continue
                    detail.yacht(c,yaw,length,len(occupied))
                    occupied.append(hull)
                    break
        # Fill the vertical gap between the mesh at sea level and the
        # mapped edge of the quay. Tie bollards and rails follow the shore.
        for entry in self.osm['coastlines']:
            pts = self.project(entry['coords'])
            for a,b in zip(pts,pts[1:]):
                if not (-10<a[0]<880 and -320<a[1]<310):
                    continue
                dx,dz = b-a
                length = np.linalg.norm(b-a)
                if length < .8:
                    continue
                c = np.array([a[0]+dx*.5,.16,a[1]+dz*.5])
                yaw = math.atan2(dz,dx)
                detail.box('Concrete',c,(length+.18,3.35,2.76),yaw)
                detail.box('Limestone',c+Y*1.72,(length+.18,.22,2.95),yaw)
                if length>5:
                    for j in range(int(length/7)):
                        p = c+detail.axis(yaw)[0]*(j*7+3-length*.5)
                        detail.box('Shade',p+Y*1.95,(.36,.37,.31),yaw)
        print('Clear berths:', len(occupied))
        return len(occupied)

    def garden(self, place, spatial, pit):
        rng = np.random.default_rng(413)
        buildings = geo.union_all(self.blocks)
        geo.prepare(buildings)
        for x,z,radius,count in [(340,-496,115,78),(482,-604,59,42),(556,-679,34,20),
                              (635,-575,56,41),(613,-650,27,25),(385,-383,54,25),
                              (82,-344,99,65),(-110,263,147,86),(90,394,137,75)]:
            for px,pz in rng.uniform(-radius,radius,(count,2))+[x,z]:
                pt = geo.Point(px,pz)
                if buildings.contains(pt) or self.sea.contains(pt):
                    continue
                if spatial.query([px,pz])[0]<11 or pit.query([px,pz])[0]<7:
                    continue
                y = self.ground_pts[self.ground_tree.query([px,pz])[1],1]
                place('Island',[px,y-.7,pz],rng.uniform(-3,3),rng.uniform(1.3,3.6))

    @staticmethod
    def casino(detail):
        # Place du Casino: copper cupolas, limestone drums and balustrade.
        yaw = -.922
        f,r = detail.axis(yaw)
        c = np.array([563.,58.6,-496.])
        for side in [-1,1]:
            p = c+f*side*17
            detail.box('Limestone',p,(10,7,10),yaw)
            detail.box('Canvas',p+Y*3.6,(11,1,11),yaw)
            for a in np.arange(20)*math.pi/10:
                def radial(theta):
                    return f*math.cos(theta)+r*math.sin(theta)
                u,v = radial(a),radial(a+math.pi/10)
                profile = [(3.9,5.1),(6,4.95),(9,4.23),(11,2.83),(12,1.2),(14,.85),(15,.24)]
                for (h,r0),(k,r1) in zip(profile,profile[1:]):
                    detail.quad('Verdigris',p+Y*h+v*r0,p+Y*h+u*r0,p+Y*k+u*r1,p+Y*k+v*r1)
                if round(a*10/math.pi)%2==0:
                    detail.beam('Limestone',p+u*5+Y*4,p+u*4.3+Y*9,.19)
            detail.beam('Chrome',p+Y*14,p+Y*18,.14)
        detail.box('Limestone',c,(25,3,9),yaw)
        for i in range(-12,13,3):
            detail.box('Limestone',c+f*i-r*5-Y*7,(.74,15,.75),yaw)


def normals(grid):
    z,x = np.gradient(grid,axis=(0,1))
    n = np.cross(z,x)
    return n/np.maximum(1e-8,np.linalg.norm(n,axis=2)[:,:,None])
