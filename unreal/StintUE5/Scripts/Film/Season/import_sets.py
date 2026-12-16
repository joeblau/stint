"""Import calibrated season sets, and check every mesh before allowing cook.

Every StaticMesh of Film<Stem> and Trim<Stem> gets 32-bit UVs (LOD0 build setting
use_full_precision_u_vs): ribbon U reaches ~1300-1750 along a lap, which 16-bit UVs
collapse into solid fence slabs and banded walls/asphalt. The flag is asserted again
after save and reload; FILM_UV32 lines log the counts. Trim<Stem> exists only when the
bake dressed declared footbridges/ad arches (filmRoad.bridges > 0); a stale Trim set from
an older bake is deleted so StintLook does not load it.
"""
from pathlib import Path
import json
import os
import unreal as ue
from stint_nanite import preserve_surface_lod, publish_layers, scene_description, set_race_mesh_precision, verify_surfaces

project=Path(ue.Paths.convert_relative_path_to_full(ue.Paths.project_dir()))
work=project.parents[1]/'build/season-film'
dest='/Game/Stint/Effects'
library=ue.EditorAssetLibrary
editor=ue.get_editor_subsystem(ue.StaticMeshEditorSubsystem)
UV32=next((n for n in dir(ue.MeshBuildSettings()) if n.startswith('use_full_precision')),'use_full_precision_u_vs')

def full_precision_uvs(mesh):
    """Turn on 32-bit UVs for LOD0 (same call pattern as build_surfaces.preserve_track_detail)."""
    settings=editor.get_lod_build_settings(mesh,0)
    if not settings.get_editor_property(UV32):
        settings.set_editor_property(UV32,True)
        editor.set_lod_build_settings(mesh,0,settings)

def has_full_precision_uvs(path):
    mesh=library.load_asset(path)
    assert isinstance(mesh,ue.StaticMesh),path
    return bool(editor.get_lod_build_settings(mesh,0).get_editor_property(UV32))

report={}
uv32={}
selected={cid.strip() for cid in os.getenv('STINT_CIRCUITS','').split(',') if cid.strip()}
for filename in sorted((project/'Content/FilmRoads').glob('*-track-manifest.json')):
    data=json.loads(filename.read_text())
    stem=data['circuitID'].capitalize()
    info=data['filmRoad']
    total=0
    families=[('Film'+stem,info['meshes'])]
    if info.get('bridges',1):
        families.append(('Trim'+stem,['Trim'+stem]))
    elif library.does_directory_exist(dest+'/Trim'+stem):
        library.delete_directory(dest+'/Trim'+stem)
        ue.log('FILM_TRIM %s removed (no declared footbridge or ad arch)'%stem)
    paths=[]
    for family,names in families:
        asset=work/'sets'/(family+'.glb')
        assert asset.exists(),asset
        actual={entry['name'] for entry in scene_description(asset)['meshes']}
        if actual!=set(names):
            raise RuntimeError(f"{asset} differs from its manifest: {actual.symmetric_difference(names)}")
        # A partial bake leaves the other GLBs unchanged. Reuse complete families,
        # but still refresh shared material bindings and check UVs on every mesh.
        reuse=selected and 'all' not in selected and data['circuitID'] not in selected
        if not reuse or not all(library.does_asset_exist(dest+'/'+family+'/StaticMeshes/'+k) for k in names):
            job=ue.AssetImportTask()
            job.filename=str(asset)
            job.destination_path=dest
            job.automated=True
            job.replace_existing=True
            job.save=True
            ue.AssetToolsHelpers.get_asset_tools().import_asset_tasks([job])
        for key in names:
            path=dest+'/'+family+'/StaticMeshes/'+key
            mesh=library.load_asset(path)
            assert isinstance(mesh,ue.StaticMesh),path
            if set_race_mesh_precision(mesh):
                ue.log("STINT_NANITE "+path)
            preserve_surface_lod(mesh,editor)
            full_precision_uvs(mesh)
            if key.startswith('Detail_'):
                orig=library.load_asset(dest+'/VenueDetail/StaticMeshes/'+key)
                assert orig.get_num_sections(0)==mesh.get_num_sections(0),path
                for i in range(orig.get_num_sections(0)):
                    mesh.set_material(i,orig.get_material(i))
            assert library.save_loaded_asset(mesh,False)
            paths.append(path)
            total+=1
        if family=='Film'+stem:
            verify_surfaces(editor,library,dest+'/'+family+'/StaticMeshes',asset,ue.log)
    ue.SystemLibrary.collect_garbage()
    flagged=sum(has_full_precision_uvs(path) for path in paths)
    ue.log('FILM_UV32 %s %d/%d %s=True'%(stem,flagged,len(paths),UV32))
    assert flagged==len(paths),(stem,flagged,len(paths))
    publish_layers(filename.parent, stem, info['meshes'], library)
    report[stem]=total
    uv32[stem]=flagged
    ue.log('FILM_READY %s %d'%(stem,total))
    ue.SystemLibrary.collect_garbage()
assert len(report)==22,report
ue.log('FILM_UV32 total %d meshes in %d sets'%(sum(uv32.values()),len(uv32)))
(work/'sets-imported.json').write_text(json.dumps(report,indent=2))
(work/'sets-uv32.json').write_text(json.dumps(uv32,indent=2))
