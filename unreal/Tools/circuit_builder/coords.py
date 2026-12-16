"""Coordinate reference system (CRS) normalization, vertical datums, and provenance tracking."""
from __future__ import annotations

import csv
import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
from pyproj import Transformer

ROOT = Path(__file__).resolve().parents[3]
SEASON_DIR = ROOT / "telemetry/reports/season-2026"
DATA_DIR = SEASON_DIR / "data"
RESOURCES_DIR = ROOT / "apple/Stint/Resources"
ASSETS_DIR = ROOT / "unreal/Assets"
CACHE_DIR = ROOT / "build/geospatial"

# Exact US survey foot to SI meter conversion (NIST / NAVD88 / FL State Plane East EPSG:6438)
US_SURVEY_FOOT_TO_METERS = 1200.0 / 3937.0

# Preserve exact proven origins for Monaco and Miami so existing Swift replay coordinates
# and Unreal maps align to the millimetre.
PINNED_ORIGINS: dict[str, tuple[float, float]] = {
    "monaco": (43.73488, 7.4213),
    "miami": (25.959092, -80.237371),
}

# Regional architectural biome, race lighting, sun direction, kerb/apron colours and look settings per
# 2026 circuit. The values live in circuits/<cid>.json (validated by circuits/schema.json) and are
# merged by overrides.profile(cid): legacy keys keep their shapes (biome, lighting, sun_pitch, sun_yaw,
# street, night, kerb_a, kerb_b, apron, water) with colours now LINEAR float tuples converted from the
# sRGB '#RRGGBB' file values, plus the new look keys documented in overrides.py.
#
# A circuit whose override file fails to load does not break the import for the other circuits:
# its entry raises the original error on first use. Set STINT_OVERRIDES_STRICT=1 to fail at import.
try:
    from . import overrides as _overrides
except ImportError:  # imported outside the circuit_builder package
    import importlib.util as _ilu

    _spec = _ilu.spec_from_file_location("circuit_builder_overrides", Path(__file__).with_name("overrides.py"))
    _overrides = _ilu.module_from_spec(_spec)
    _spec.loader.exec_module(_overrides)


class _BrokenProfile(dict):
    """Placeholder for a circuit whose override file is invalid; any access raises the load error."""

    def __init__(self, cid: str, error: Exception):
        super().__init__()
        self._cid, self._error = cid, error

    def _fail(self, *_args: Any, **_kwargs: Any) -> Any:
        raise ValueError(f"circuit override for '{self._cid}' failed to load: {self._error}") from self._error

    __getitem__ = __iter__ = __contains__ = get = keys = values = items = copy = _fail


def _load_profiles() -> dict[str, dict[str, Any]]:
    import os
    import sys

    strict = os.environ.get("STINT_OVERRIDES_STRICT", "").strip() not in ("", "0", "false", "False")
    profiles: dict[str, dict[str, Any]] = {}
    for cid in _overrides.CIRCUIT_IDS:
        try:
            profiles[cid] = _overrides.profile(cid)
        except (OSError, ValueError) as e:
            if strict:
                raise
            print(f"[coords] WARNING: circuits/{cid}.json unusable ({e}); CIRCUIT_PROFILES['{cid}'] raises on access", file=sys.stderr)
            profiles[cid] = _BrokenProfile(cid, e)
    return profiles


CIRCUIT_PROFILES: dict[str, dict[str, Any]] = _load_profiles()


@dataclass
class LocalFrame:
    """Right-handed glTF Y-up metric tangent frame (+X East, +Y Up, +Z South)."""
    circuit_id: str
    lat0: float
    lon0: float
    lat_m_per_deg: float
    lon_m_per_deg: float
    utm_epsg: int

    @classmethod
    def for_circuit(cls, circuit_id: str, track_row: dict[str, Any]) -> "LocalFrame":
        if circuit_id in PINNED_ORIGINS:
            lat0, lon0 = PINNED_ORIGINS[circuit_id]
        else:
            lat0 = float(track_row["latitude"])
            lon0 = float(track_row["longitude"])
        # WGS-84 meridional and prime-vertical degree lengths matching existing manifests
        phi = math.radians(lat0)
        lat_m = 111132.92 - 559.82 * math.cos(2 * phi) + 1.175 * math.cos(4 * phi)
        lon_m = 111412.84 * math.cos(phi) - 93.5 * math.cos(3 * phi)
        if circuit_id == "monaco":
            lat_m, lon_m = 111107.06680663498, 80562.47983382887
        elif circuit_id == "miami":
            lat_m, lon_m = 110787.36618176091, 100152.36452963925
        return cls(
            circuit_id=circuit_id,
            lat0=lat0,
            lon0=lon0,
            lat_m_per_deg=lat_m,
            lon_m_per_deg=lon_m,
            utm_epsg=int(track_row["utm"]),
        )

    def lonlat_to_xz(self, lon: np.ndarray | float, lat: np.ndarray | float) -> tuple[np.ndarray, np.ndarray]:
        x = (np.asarray(lon, dtype=np.float64) - self.lon0) * self.lon_m_per_deg
        z = -(np.asarray(lat, dtype=np.float64) - self.lat0) * self.lat_m_per_deg
        return x, z

    def xz_to_lonlat(self, x: np.ndarray | float, z: np.ndarray | float) -> tuple[np.ndarray, np.ndarray]:
        lon = self.lon0 + np.asarray(x, dtype=np.float64) / self.lon_m_per_deg
        lat = self.lat0 - np.asarray(z, dtype=np.float64) / self.lat_m_per_deg
        return lon, lat

    def transformer_from(self, crs: Any) -> Transformer:
        return Transformer.from_crs(crs, "EPSG:4326", always_xy=True)

    def transformer_to(self, crs: Any) -> Transformer:
        return Transformer.from_crs("EPSG:4326", crs, always_xy=True)

    def crs_to_xz(self, crs: Any, xs: np.ndarray, ys: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        t = self.transformer_from(crs)
        lons, lats = t.transform(xs, ys)
        return self.lonlat_to_xz(lons, lats)

    def origin_dict(self) -> dict[str, Any]:
        return {
            "latitude": self.lat0,
            "longitude": self.lon0,
            "altitudeMeters": 0,
            "latMetersPerDeg": self.lat_m_per_deg,
            "lonMetersPerDeg": self.lon_m_per_deg,
        }


@dataclass
class ProvenanceEntry:
    layer: str
    category: str  # "permanent" | "temporary"
    source: str
    capture_date: str
    crs: str
    resolution: str
    license: str
    confidence: float
    notes: str = ""


@dataclass
class ProvenanceLog:
    circuit_id: str
    entries: list[ProvenanceEntry] = field(default_factory=list)

    def add(self, **kwargs: Any) -> None:
        self.entries.append(ProvenanceEntry(**kwargs))

    def to_dict(self) -> dict[str, Any]:
        return {
            "circuitID": self.circuit_id,
            "schema": "stint-provenance-v1",
            "sources": [
                {
                    "layer": e.layer,
                    "category": e.category,
                    "source": e.source,
                    "captureDate": e.capture_date,
                    "crs": e.crs,
                    "resolution": e.resolution,
                    "license": e.license,
                    "confidence": round(e.confidence, 3),
                    "notes": e.notes,
                }
                for e in self.entries
            ],
        }


def load_season_tracks() -> dict[str, dict[str, Any]]:
    rows: dict[str, dict[str, Any]] = {}
    with (SEASON_DIR / "tracks.csv").open("r", encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            rows[row["id"].strip()] = row
    return rows


def load_lidar_registry() -> dict[str, dict[str, Any]]:
    path = SEASON_DIR / "sources/lidar.json"
    if not path.is_file():
        return {}
    raw = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(raw, list):
        return {entry["id"]: entry for entry in raw if "id" in entry}
    return raw if isinstance(raw, dict) else {}
