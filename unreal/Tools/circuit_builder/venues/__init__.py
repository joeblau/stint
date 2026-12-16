"""Bespoke per-circuit venue modules: ``venues/<cid>.py``.

environment.build_venue_glb_and_instances() imports ``venues.<cid>`` through importlib when the
file exists. Everything else about a circuit is data in ``circuits/<cid>.json``; a venue module only
holds procedural structures that the generic generators (buildings, grandstands, overhead
structures, landmarks.py kinds) cannot express.

MODULE CONTRACT (all hooks except build are optional)
    join_centerline(center_xz) -> None
        Smooth local discontinuities at a reference line splice in place, before
        computing road cross-sections. Called only on circuits with snap ranges.
    build(ctx: VenueContext) -> None
        Required. Called once after the buildings and before the pit complex, grandstands and
        overhead structures. Emit meshes with ``ctx.emit(name, buf, material)`` (new names only,
        e.g. Permanent_<Cid>_<Thing> / Temporary_<Cid>_<Thing>) or append geometry to the shared
        buffers in ``ctx.bufs`` (keys are the final mesh names, e.g.
        'Temporary_Track_Barriers_Armco'); those are emitted later with the rest of the venue.
    claim_building(ctx, poly, row) -> bool
        Called for every Overture footprint (local XZ shapely Polygon, parquet row) that survived
        the distance cut. Return True to take it out of the generic building generator (store it
        in ctx.state for build()).
    extra_instances(ctx, add, rng) -> None
        Called while instances are placed. ``add(kind, x, z, yaw, scale)`` applies the generic
        filters (track clearance, building/pit polygons, water, Y from terrain). ``rng`` is the
        shared instance generator (draw order matters for determinism).
    MATERIAL_OVERRIDES: dict[str, dict]
        Keyword overrides for environment's material table before registration, e.g.
        {'Water': {'color': (0.04, 0.56, 0.68)}}.

The context gives read access to the track (TrackData), elevation model, LiDAR, ortho, the GLB
being written, the loaded override document, the profile and helpers (terrain_y, emit, B, add_stand, occupy).
"""
from __future__ import annotations

import importlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

VENUES_DIR = Path(__file__).resolve().parent

__all__ = ["VENUES_DIR", "VenueContext", "has_venue", "load"]


@dataclass
class VenueContext:
    cid: str
    track: Any                      # circuit_builder.track.TrackData
    elev: Any                       # circuit_builder.raster.ElevationModel
    lidar: Any                      # circuit_builder.lidar.LidarProduct | None
    ortho: Any                      # circuit_builder.raster.OrthoProduct
    glb: Any                        # miami_glb.GLB being assembled
    layers: list                    # manifest layer records (emit() appends)
    provenance: Any                 # coords.ProvenanceLog
    overrides: dict                 # overrides.load(cid) (defaults filled)
    profile: dict                   # coords.CIRCUIT_PROFILES[cid]
    textures: dict                  # textures.ensure_textures() lookup
    bufs: dict = field(default_factory=dict)   # shared MeshBufs keyed by final mesh name
    state: dict = field(default_factory=dict)  # free scratch space for the venue module
    terrain_y: Callable[[Any, Any], Any] | None = None  # (x, z) -> emitted terrain height
    builder: Any = None             # environment._VenueBuilder (set by environment; None in standalone tests)

    @property
    def frame(self) -> Any:
        return self.track.frame

    def emit(self, name: str, buf: Any, material: str) -> dict[str, Any] | None:
        info = buf.emit(self.glb, name, material)
        if info:
            self.layers.append(info)
        return info

    def B(self, name: str, material: str) -> Any:
        """Shared buffer ``name`` registered with ``material`` (a name in environment's material table, e.g.
        'Concrete', 'Steel', 'GlassDark'). Emitted with the rest of the venue, after the standard layers, so
        the material table (and MATERIAL_OVERRIDES) apply. Returns the existing buffer when already present."""
        if self.builder is not None:
            return self.builder.B(name, material)
        from ..environment import MeshBuf  # standalone fallback
        return self.bufs.setdefault(name, MeshBuf())

    def add_stand(self, front_xz: Any, away_xz: Any, length_m: float, tiers: int, ground_y: float | None = None,
                  roof: bool = True) -> Any:
        """Generic raked stand into Temporary_Grandstands / Temporary_Spectators (bake-cinema seats it and it
        counts in the grandstand stats). front_xz: front-row centre, away_xz: unit direction away from the
        track. ground_y defaults to the terrain under the front row. Returns the footprint polygon (already
        registered as occupied)."""
        import numpy as np
        b = self.builder
        if b is None:
            raise RuntimeError("add_stand needs the environment builder")
        F = np.asarray(front_xz, dtype=np.float64)
        w = np.asarray(away_xz, dtype=np.float64)
        w = w / max(1e-9, float(np.hypot(*w)))
        gy = float(b.ground(F[0], F[1])[0]) if ground_y is None else float(ground_y)
        fp = b._stand(F, w, float(length_m), int(tiers), gy, bool(roof))
        b.stats.setdefault("grandstands", {}).setdefault("venue_stands", 0)
        b.stats["grandstands"]["venue_stands"] += 1
        return fp

    def occupy(self, poly: Any) -> None:
        """Register a local-XZ shapely polygon as occupied (instances, lamps and cranes avoid it)."""
        if self.builder is not None:
            self.builder.occupied.append(poly)


def has_venue(cid: str) -> bool:
    return (VENUES_DIR / f"{cid}.py").is_file()


def load(cid: str) -> Any | None:
    """Import venues/<cid>.py (None when the circuit has no bespoke module)."""
    if not has_venue(cid):
        return None
    return importlib.import_module(f"{__name__}.{cid}")
