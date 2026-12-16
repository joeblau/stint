"""Import the shared high-detail onboard fairing without rebuilding the circuit."""
import unreal
from import_miami import resolve_assets_dir, _import_glb_via_interchange, _configure_nanite_on_static_meshes

folder = '/Game/Stint/Effects/Halo'
if not _import_glb_via_interchange(resolve_assets_dir() / 'MiamiCockpit.glb', folder):
    raise RuntimeError('Could not import MiamiCockpit.glb')
meshes = _configure_nanite_on_static_meshes(folder)
if len(meshes) != 1 or len(meshes[0].get_editor_property('static_materials')) < 6:
    raise RuntimeError('Expected one cockpit fairing with six surfaces')
unreal.log('[Stint] Imported cockpit: ' + meshes[0].get_path_name())
