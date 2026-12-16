# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy"]
# ///
"""Check both trackside shots at 8 Hz against triangles in each local film set."""
import sys,json,time
import numpy as np
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from geometry import read_glb

work=Path(__file__).resolve().parents[5]/'build/season-film'
def spatial_subset(sets,targets):
    # Include the road width and space to raise the tripod, but discard the
    # rest of the circuit before testing individual triangles.
    low=targets.min(axis=0)-[24,10,24]
    high=targets.max(axis=0)+[24,32,24]
    triangles=[]
    for name,groups in sets:
        for tri,data in groups:
            v=data['POSITION']
            inside=np.all((v>low)&(v<high),axis=1)
            nearby=tri[np.any(inside[tri],axis=1)]
            if len(nearby): triangles.append(v[nearby])
    a,b,c=np.concatenate(triangles).astype(float).transpose(1,0,2)
    return a,b-a,c-a

def blocked(mesh,eye,targets):
    # Segment version of Möller–Trumbore, including back faces.
    a,u,v=mesh
    s=eye-a
    q=np.cross(s,u)
    dot=lambda x,y: np.einsum('ij,ij->i',x,y)
    depth=dot(v,q)
    hits=0
    for ray in targets-eye:
        p=np.cross(ray,v)
        det=dot(u,p)
        sign=np.sign(det)
        extent=abs(det)
        x=sign*dot(s,p)
        y=sign*dot(q,np.broadcast_to(ray,q.shape))
        hits+=int(np.any((extent>1e-8)&(x>=0)&(y>=0)&(x+y<=extent)&
                         (depth*sign>0.0005*extent)&(depth*sign<.999*extent)))
    return hits

def review(cid):
    path=work/'sets'/('Film'+cid.capitalize()+'.glb')
    if cid=='spafrancorchamps': return
    if not path.exists(): raise FileNotFoundError(path)
    rows=np.array(json.loads((work/'rays'/(cid+'.json')).read_text()))
    sets=list(read_glb(path,cid.capitalize()))
    result=[]
    for a,b,t in [(20,36,32),(148,170,176)]:
        targets=rows[a:b,4:7]
        mesh=spatial_subset(sets, np.vstack((targets,rows[t,7:10])))
        original=rows[a,1:4]
        hits=blocked(mesh,original,targets)
        if not hits:
            result.append('clear')
            continue
        options=[]
        for tick in ([32,30,34,28,36] if a==20 else [176,174,172,178,180,184]):
            row=rows[tick]
            for height in [6,9,13,17,22,30]:
                for side in [1,-1,0]:
                    if a == 20 and side == 0: continue
                    pos=row[7:10]+row[10:13]*side*(row[13]-.9)+[0,height,0]
                    cost=abs(tick-t)*.6+height+np.linalg.norm(original-pos)*.07
                    if options and min(options)[0]<=cost: continue
                    obstruction=blocked(mesh,pos,targets)
                    options.append((cost+obstruction*100,tick/8,side,height,obstruction))
        result.append((hits,min(options)[1:]))
    print(cid,*result,flush=True)

if __name__=='__main__':
    for cid in sys.argv[1:] or [p.stem for p in sorted((work/'rays').glob('*.json'))]:
        review(cid)
