"""Per-circuit override loader for the Stint venue builder (circuits/<cid>.json).

Every circuit-specific value the builder needs lives in one data file,
``unreal/Tools/circuit_builder/circuits/<cid>.json``, validated against
``circuits/schema.json``. This module is the only reader of those files. It has
no third-party dependencies at import time (numpy is imported lazily and only
by the array helpers), so ``uv run python`` without packages can import it.

FILES AND LOOKUP
    circuits_dir()      Directory searched first: $STINT_CIRCUITS_DIR when set,
                        else the package's circuits/ directory. The env var works
                        as an OVERLAY: a file missing there (including
                        schema.json) falls back to the canonical directory, so a
                        temp dir holding only one edited <cid>.json is enough.
    circuit_path(cid)   Resolved path of <cid>.json (FileNotFoundError if none).
    ref_path(cid)       Resolved path of <cid>.ref.geojson (None if absent).
    file_sha256(cid)    sha256 hex of the raw <cid>.json bytes (manifest overrideSHA256).
    inputs_sha256(cid)  sha256 over <cid>.json + <cid>.ref.geojson + venues/<cid>.py
                        (whichever exist): use it to detect stale bakes.
    CIRCUIT_IDS         The 23 circuit ids of the 2026 season in round order
                        (the order of coords.CIRCUIT_PROFILES).

LOADING
    load(cid, defaults=True) -> dict
        Reads and validates <cid>.json. Unknown keys, wrong types, bad enum values,
        keys mentioning stations/fractions (except bridges.fake_fractions),
        numeric ranges inside [0, 1] (probable lap fractions), [lon, lat] points
        outside the circuit bbox (tracks.csv bbox +/- 0.1 deg; catches lat/lon
        swaps) and circuit != file stem raise ValueError naming the file and the
        JSON path, e.g. "monaco.json: $.tunnels.spans[0].from: ...".
        With defaults=True every schema 'default' is filled, plus derived
        defaults from profile.street/night:
            widths.default_half_m      5.4 street / 6.8
            barriers.offset_left_m/right_m   3.6 street / 7.0
            barriers.catch_fence       'street' street / 'corners'
            aprons.left_m/right_m      4.2 street / 7.5
            lamps.enabled              night or street
            lamps.type                 'floodlight' night / 'lamp'
            lamps.spacing_m            36 night / 56
            lamps.setback_m            8.8
        Keys whose ABSENCE has meaning are never defaulted: start_line,
        bridges.fake_fractions, bridges.crossover, grandstands_legacy,
        pit.side/entry/exit/polyline_ll, sun.pitch_deg/yaw_deg/race_start_utc,
        elevation.dtm/max_grade_pct/smoothing_sigma/suppress_above_m,
        water.datum_m, acoustics.covers, film.expect_reverse, profile look keys.
        'auto' enum values mean the legacy/automatic generator behaviour.
        The result is a fresh deep copy (safe to mutate). Results are cached per
        file mtime.
    validate(doc, name='<doc>', cid=None)  Validate an in-memory document (cid enables
                                           the bbox and file-stem checks).
    schema() / schema_path()               Parsed schema.json (copy) / its resolved path.
    get(doc, 'a.b.c', default)             Dotted lookup helper.

PROFILE (look)
    profile(cid) -> dict   (coords.CIRCUIT_PROFILES[cid] is exactly this)
        Legacy keys, same shapes as before:
            biome, lighting, sun_pitch, sun_yaw, street, night,
            kerb_a, kerb_b, apron (LINEAR float 3-tuples), water
        New keys:
            lighting_class ('day'|'overcast'|'dusk'|'night'),
            facade_palette (dict or None), cinema_sun_scale (default 0.76),
            exposure_min_ev / exposure_max_ev (defaults by class: day 10/14,
            overcast 9/13, dusk 6/11, night 3/8), fog_density, fog_height_falloff,
            fog_max_opacity, fog_color (linear 3-tuple), color_temperature_k,
            sun_source ('explicit'|'ephemeris'|'default'), sun_elevation_deg,
            sun_azimuth_deg (None unless computed), race_start_utc (or None).
        Sun: explicit sun.pitch_deg/yaw_deg win (each independently); otherwise,
        when sun.race_start_utc is set, sun_angles(lat, lon, race_start_utc,
        offset_min=sun.offset_min) at the circuit lat/lon from tracks.csv;
        otherwise pitch -42, yaw -48.

COLOURS (IEC 61966-2-1 sRGB transfer function)
    srgb_hex_to_linear('#RRGGBB') -> (r, g, b) linear floats ('#RRGGBBAA' -> 4-tuple)
    srgb_to_linear(x)          float or tuple of sRGB floats -> linear
    linear_to_srgb(x)          inverse
    srgb_to_hex(rgb)           sRGB floats in [0, 1] -> '#RRGGBB'
    linear_to_hex(rgb)         linear floats -> '#RRGGBB'

SUN (NOAA solar position algorithm, refraction-corrected elevation)
    solar_position(lat, lon, utc) -> (elevation_deg, azimuth_deg)
        Exact instant. utc is an ISO-8601 string ('Z' or offset) or an aware/naive
        (naive = UTC) datetime. Azimuth clockwise from north.
    sun_angles(lat, lon, utc_iso, offset_min=None) -> (pitch_deg, yaw_deg)
        utc_iso is the RACE START; the representative race sun is evaluated
        offset_min later (default RACE_SUN_OFFSET_MIN = 30, about the first third
        of a race; pass offset_min=0 for the exact instant).
        pitch = -elevation; yaw = degrees(atan2(cos(az), -sin(az))): the
        direction the light travels in UE world space (+X east, +Y south), i.e.
        exactly StintLook's FRotator(SunPitch, SunYaw, 0).

POSITIONS ALONG THE LAP (Anchor / Range)
    An Anchor is a number (metres from the control line in race direction;
    values outside [0, lap] wrap, values up to lap + 1 m clamp to lap),
    {'ll': [lon, lat], 'hint_s': m} or {'local': [x, z], 'hint_s': m}. Points
    are projected onto the CLOSED centerline polyline (segment i -> i+1, last ->
    first); hint_s chooses, among the separate near-candidate branches within
    hint_tol_m of the best distance, the one closest along the lap to hint_s.
    Projections further than max_dist_m (default 60 m) raise ValueError.
    A Range {'from': A, 'to': A} resolves to (s0, s1) in [0, lap]; s0 > s1 means
    it wraps across the control line. Masks are inclusive at both ends.

    resolve_s(anchor, frame, center_xz, station_s, lap_length_m=None,
              max_dist_m=60.0, hint_tol_m=25.0) -> float metres
        frame: anything with lonlat_to_xz(lon, lat) -> (x, z) (coords.LocalFrame,
        ManifestFrame); only needed for 'll' anchors. center_xz: (N, 2) local x, z
        of the stations (numpy array or list of pairs); station_s: (N,)
        cumulative distance of each station (station_s[0] == 0). lap_length_m
        defaults to the closed polyline length when center_xz is given.
    resolve_range(rng, frame, center_xz, station_s, lap_length_m=None, **kw)
        -> (s0, s1)
    mask_from_ranges(ranges, station_s, frame=None, center_xz=None,
                     lap_length_m=None, tol_m=MASK_TOL_M (0.05), **kw) -> bool array
        (numpy if available, else list). ranges may mix Range dicts and resolved
        (s0, s1) pairs; each is widened by tol_m at both ends (an 'll' anchor
        copied from a station position then includes that station).
    in_range(s, s0, s1) / range_length(s0, s1, lap) / station_at(s, station_s)
    point_at_s(s, center_xz, station_s, lap_length_m=None) -> (x, z)
    ll_at_s(s, frame, center_xz, station_s, lap_length_m=None) -> [lon, lat]
    Resolver(frame, center_xz, station_s, lap_length_m=None): bundles the context;
        .s(anchor) .range(rng) .mask(ranges) .station(anchor) .ll(s)

CURRENT BUILD HELPERS (read unreal/Assets/<cid>/, numpy needed for Road.bin)
    frame_from_manifest(cid) -> ManifestFrame (lonlat_to_xz / xz_to_lonlat using
        the manifest origin; identical to coords.LocalFrame for that circuit).
    road_centerline(cid, match_manifest=True) -> (center_xz (N, 2), station_s (N,),
        lap_length_m) from <Stem>Road.bin, centre = (left + right) / 2 of the
        5-float records. The builder's own station_s runs along its centerline,
        which differs from the Road.bin edge midline where hw_l != hw_r (up to
        ~0.5 % of the lap); with match_manifest the arc length is rescaled so
        the lap equals the manifest lapLengthMeters, which keeps numeric metre
        anchors (written in the builder's s) on the same stations. Inside the
        builder always pass track.py's own center_xz / station_s instead.
    track_row(cid) -> tracks.csv row dict (or None);  circuit_latlon(cid);
    circuit_bbox(cid) -> (w, s, e, n) or None
    resolve_path(p) -> absolute Path (relative paths resolve against the repo root).

QA
    QA_DEFAULTS: known qa.thresholds keys and their default values.

Run ``python unreal/Tools/circuit_builder/overrides.py`` for the self-test
(validates every circuit file, exercises the validator, the STINT_CIRCUITS_DIR
overlay, colour conversion, the NOAA sun and Anchor/Range resolution).
"""
from __future__ import annotations

import bisect
import copy
import csv
import datetime as _dt
import hashlib
import json
import math
import os
import re
import sys
from pathlib import Path
from typing import Any, Iterable, Sequence

__all__ = [
    "CIRCUIT_IDS",
    "QA_DEFAULTS",
    "RACE_SUN_OFFSET_MIN",
    "SCHEMA_VERSION",
    "ManifestFrame",
    "Resolver",
    "circuit_bbox",
    "circuit_latlon",
    "circuit_path",
    "circuits_dir",
    "file_sha256",
    "frame_from_manifest",
    "get",
    "in_range",
    "inputs_sha256",
    "linear_to_hex",
    "linear_to_srgb",
    "ll_at_s",
    "load",
    "mask_from_ranges",
    "point_at_s",
    "profile",
    "range_length",
    "ref_path",
    "resolve_path",
    "resolve_range",
    "resolve_s",
    "road_centerline",
    "schema",
    "solar_position",
    "srgb_hex_to_linear",
    "srgb_to_hex",
    "srgb_to_linear",
    "station_at",
    "sun_angles",
    "track_row",
    "validate",
]

PACKAGE_DIR = Path(__file__).resolve().parent
ROOT = PACKAGE_DIR.parents[2]
DEFAULT_CIRCUITS_DIR = PACKAGE_DIR / "circuits"
TRACKS_CSV = ROOT / "telemetry/reports/season-2026/tracks.csv"
ASSETS_DIR = ROOT / "unreal/Assets"
VENUES_DIR = PACKAGE_DIR / "venues"
SCHEMA_VERSION = 1
RACE_SUN_OFFSET_MIN = 30.0
BBOX_MARGIN_DEG = 0.1

CIRCUIT_IDS: tuple[str, ...] = (
    "melbourne", "shanghai", "suzuka", "miami", "montreal", "monaco", "barcelona",
    "spielberg", "silverstone", "spafrancorchamps", "budapest", "zandvoort", "monza",
    "madrid", "baku", "sepang", "singapore", "austin", "mexicocity", "interlagos",
    "lasvegas", "lusail", "yasmarina",
)

# Known qa.thresholds keys (validator.py / qa_geometry.py read these through the override file).
QA_DEFAULTS: dict[str, Any] = {
    "terrain_holes_50m_max": 0,
    "corridor_intrusion_tris_max": 0,
    "pit_intrusion_tris_max": 0,
    "barrier_coverage_min": 0.90,
    "grid_slots": 22,
    "lap_delta_pct_max": 0.5,
    "max_grade_pct": None,             # None = elevation.max_grade_pct when set
    "overpass_clearance_min_m": None,  # None = each declared clearance_m
    "centerline_dev_mean_max_m": None,
    "centerline_dev_p95_max_m": None,
    "centerline_dev_max_max_m": None,
    "start_line_dev_max_m": None,
    "tunnel_length_m": None,           # [min, max]
    "instance_dy_p99_max_m": 0.3,
    "shoulder_gap_p95_max_m": 0.10,
    "shoulder_gap_max_m": 0.30,
    "water_levels_per_body_max": 1,
    "openf1_dz_mean_max_m": 1.0,
    "openf1_dz_max_max_m": 2.5,
    "deck_underside_min_m": 4.5,       # crossover / track_on_bridge deck underside above the lower road
    "tunnel_shell_outside_declared_max_m": 10.0,
    "tunnel_shell_coverage_min": 0.8,
}
# barrier_coverage_min: when a circuit does not set it, qa_geometry.thresholds() uses 0.95 for
# profile.street circuits (wave-2 GENERIC acceptance) and 0.90 otherwise.

_LIGHTING_CLASS = {
    "day": "day", "miami_sun": "day", "riviera": "day", "golden": "day",
    "overcast_day": "overcast", "dusk_night": "dusk", "night": "night", "desert_night": "night",
}
_EXPOSURE_EV = {"day": (10.0, 14.0), "overcast": (9.0, 13.0), "dusk": (6.0, 11.0), "night": (3.0, 8.0)}
_FOG_DENSITY = {"day": 0.015, "overcast": 0.015, "dusk": 0.018, "night": 0.022}
_FOG_COLOR = {"day": "#A1BCD8", "overcast": "#A1BCD8", "dusk": "#A1BCD8", "night": "#22324A"}
_COLOR_TEMPERATURE_K = {"day": 5120.0, "overcast": 6000.0, "dusk": 4300.0, "night": 7200.0}
_DEFAULT_SUN = (-42, -48)


# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

def circuits_dir() -> Path:
    """Directory searched first for circuit files ($STINT_CIRCUITS_DIR overlay, else canonical)."""
    env = os.environ.get("STINT_CIRCUITS_DIR", "").strip()
    return Path(env).expanduser().resolve() if env else DEFAULT_CIRCUITS_DIR


def _lookup(name: str) -> Path | None:
    for d in (circuits_dir(), DEFAULT_CIRCUITS_DIR):
        p = d / name
        if p.is_file():
            return p
    return None


def circuit_path(cid: str) -> Path:
    p = _lookup(f"{cid}.json")
    if p is None:
        raise FileNotFoundError(f"No override file {cid}.json in {circuits_dir()} or {DEFAULT_CIRCUITS_DIR}")
    return p


def ref_path(cid: str) -> Path | None:
    return _lookup(f"{cid}.ref.geojson")


def schema_path() -> Path:
    p = _lookup("schema.json")
    if p is None:
        raise FileNotFoundError(f"schema.json not found in {circuits_dir()} or {DEFAULT_CIRCUITS_DIR}")
    return p


def resolve_path(p: str | os.PathLike) -> Path:
    """Absolute path; relative paths resolve against the repo root."""
    q = Path(p).expanduser()
    return q if q.is_absolute() else (ROOT / q)


def file_sha256(cid: str) -> str:
    return hashlib.sha256(circuit_path(cid).read_bytes()).hexdigest()


def inputs_sha256(cid: str) -> str:
    h = hashlib.sha256()
    for label, path in (("json", circuit_path(cid)), ("ref", ref_path(cid)), ("venue", VENUES_DIR / f"{cid}.py")):
        if path is not None and Path(path).is_file():
            h.update(label.encode())
            h.update(hashlib.sha256(Path(path).read_bytes()).digest())
    return h.hexdigest()


# ---------------------------------------------------------------------------
# tracks.csv
# ---------------------------------------------------------------------------

_TRACKS_CACHE: dict[str, Any] = {}


def _tracks() -> dict[str, dict[str, str]]:
    try:
        st = TRACKS_CSV.stat()
    except OSError:
        return {}
    key = (st.st_mtime_ns, st.st_size)
    if _TRACKS_CACHE.get("key") != key:
        rows: dict[str, dict[str, str]] = {}
        with TRACKS_CSV.open("r", encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f):
                rows[row["id"].strip()] = row
        _TRACKS_CACHE.update(key=key, rows=rows)
    return _TRACKS_CACHE["rows"]


def track_row(cid: str) -> dict[str, str] | None:
    return _tracks().get(cid)


def circuit_latlon(cid: str) -> tuple[float, float]:
    row = track_row(cid)
    if row is None:
        raise ValueError(f"{cid}: no row in {TRACKS_CSV} (needed for the sun ephemeris)")
    return float(row["latitude"]), float(row["longitude"])


def circuit_bbox(cid: str) -> tuple[float, float, float, float] | None:
    row = track_row(cid)
    if not row or not row.get("bbox_wsen"):
        return None
    try:
        w, s, e, n = (float(v) for v in json.loads(row["bbox_wsen"]))
    except (ValueError, TypeError):
        return None
    return w, s, e, n


# ---------------------------------------------------------------------------
# Schema validator (subset of JSON Schema 2020-12 used by circuits/schema.json)
# ---------------------------------------------------------------------------

_SCHEMA_KEYWORDS = {
    "$schema", "$id", "$ref", "$defs", "$comment", "title", "description", "default", "examples",
    "type", "enum", "const", "properties", "required", "additionalProperties", "propertyNames",
    "items", "minItems", "maxItems", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
    "pattern", "minLength", "maxLength", "anyOf", "oneOf", "allOf", "not",
}


def _json_type(v: Any) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, int):
        return "integer"
    if isinstance(v, float):
        return "number"
    if isinstance(v, str):
        return "string"
    if isinstance(v, list):
        return "array"
    if isinstance(v, dict):
        return "object"
    return type(v).__name__


def _type_ok(v: Any, t: str) -> bool:
    jt = _json_type(v)
    if t == "number":
        return jt in ("integer", "number") and math.isfinite(float(v))
    if t == "integer":
        return jt == "integer"
    return jt == t


def _same(a: Any, b: Any) -> bool:
    ta, tb = _json_type(a), _json_type(b)
    if ta in ("integer", "number") and tb in ("integer", "number"):
        return float(a) == float(b)
    return ta == tb and a == b


class _Validator:
    def __init__(self, root: dict[str, Any]):
        self.root = root
        self._check_schema(root, "#")

    # -- schema sanity -----------------------------------------------------
    def _check_schema(self, s: Any, where: str) -> None:
        if not isinstance(s, dict):
            raise ValueError(f"schema.json: {where}: schema must be an object")
        bad = set(s) - _SCHEMA_KEYWORDS
        if bad:
            raise ValueError(f"schema.json: {where}: unsupported schema keyword(s) {sorted(bad)}")
        for k, sub in (s.get("properties") or {}).items():
            self._check_schema(sub, f"{where}/properties/{k}")
        for k, sub in (s.get("$defs") or {}).items():
            self._check_schema(sub, f"{where}/$defs/{k}")
        for kw in ("items", "propertyNames", "not"):
            if kw in s:
                self._check_schema(s[kw], f"{where}/{kw}")
        if isinstance(s.get("additionalProperties"), dict):
            self._check_schema(s["additionalProperties"], f"{where}/additionalProperties")
        for kw in ("anyOf", "oneOf", "allOf"):
            for i, sub in enumerate(s.get(kw, [])):
                self._check_schema(sub, f"{where}/{kw}/{i}")
        if "$ref" in s:
            self._deref(s["$ref"])

    def _deref(self, ref: str) -> dict[str, Any]:
        if not ref.startswith("#/"):
            raise ValueError(f"schema.json: only local $ref supported, got {ref!r}")
        node: Any = self.root
        for part in ref[2:].split("/"):
            if not isinstance(node, dict) or part not in node:
                raise ValueError(f"schema.json: unresolved $ref {ref!r}")
            node = node[part]
        return node

    def resolve(self, s: dict[str, Any]) -> dict[str, Any]:
        seen = 0
        while "$ref" in s:
            target = self._deref(s["$ref"])
            s = {**target, **{k: v for k, v in s.items() if k != "$ref"}}
            seen += 1
            if seen > 32:
                raise ValueError("schema.json: $ref cycle")
        return s

    # -- instance validation ----------------------------------------------
    def errors(self, inst: Any, schema: dict[str, Any], path: str) -> list[tuple[str, str]]:
        s = self.resolve(schema)
        out: list[tuple[str, str]] = []
        if "type" in s:
            types = s["type"] if isinstance(s["type"], list) else [s["type"]]
            if not any(_type_ok(inst, t) for t in types):
                return [(path, f"expected {' or '.join(types)}, got {_json_type(inst)} {json.dumps(inst)[:60]}")]
        if "const" in s and not _same(inst, s["const"]):
            return [(path, f"must be {json.dumps(s['const'])}, got {json.dumps(inst)[:60]}")]
        if "enum" in s and not any(_same(inst, e) for e in s["enum"]):
            return [(path, f"{json.dumps(inst)[:60]} is not one of {s['enum']}")]
        if _json_type(inst) in ("integer", "number"):
            x = float(inst)
            if "minimum" in s and x < s["minimum"]:
                out.append((path, f"{inst} < minimum {s['minimum']}"))
            if "maximum" in s and x > s["maximum"]:
                out.append((path, f"{inst} > maximum {s['maximum']}"))
            if "exclusiveMinimum" in s and x <= s["exclusiveMinimum"]:
                out.append((path, f"{inst} <= exclusiveMinimum {s['exclusiveMinimum']}"))
            if "exclusiveMaximum" in s and x >= s["exclusiveMaximum"]:
                out.append((path, f"{inst} >= exclusiveMaximum {s['exclusiveMaximum']}"))
        if isinstance(inst, str):
            if "pattern" in s and not re.search(s["pattern"], inst):
                out.append((path, f"{inst!r} does not match pattern {s['pattern']}"))
            if "minLength" in s and len(inst) < s["minLength"]:
                out.append((path, f"shorter than {s['minLength']}"))
            if "maxLength" in s and len(inst) > s["maxLength"]:
                out.append((path, f"longer than {s['maxLength']}"))
        if isinstance(inst, list):
            if "minItems" in s and len(inst) < s["minItems"]:
                out.append((path, f"needs at least {s['minItems']} items, has {len(inst)}"))
            if "maxItems" in s and len(inst) > s["maxItems"]:
                out.append((path, f"allows at most {s['maxItems']} items, has {len(inst)}"))
            if "items" in s:
                for i, v in enumerate(inst):
                    out += self.errors(v, s["items"], f"{path}[{i}]")
        if isinstance(inst, dict):
            props = s.get("properties", {})
            for k in s.get("required", []):
                if k not in inst:
                    out.append((path, f"missing required key '{k}'"))
            ap = s.get("additionalProperties", True)
            for k, v in inst.items():
                kp = f"{path}.{k}"
                if "propertyNames" in s:
                    for _, msg in self.errors(k, s["propertyNames"], kp):
                        out.append((kp, f"invalid key name: {msg}"))
                if k in props:
                    out += self.errors(v, props[k], kp)
                elif ap is False:
                    out.append((kp, "unknown key"))
                elif isinstance(ap, dict):
                    out += self.errors(v, ap, kp)
        for sub in s.get("allOf", []):
            out += self.errors(inst, sub, path)
        if "anyOf" in s:
            branch = [self.errors(inst, sub, path) for sub in s["anyOf"]]
            if all(branch):
                out += self._best(branch, path, "anyOf")
        if "oneOf" in s:
            branch = [self.errors(inst, sub, path) for sub in s["oneOf"]]
            ok = sum(1 for b in branch if not b)
            if ok == 0:
                out += self._best(branch, path, "oneOf")
            elif ok > 1:
                out.append((path, "matches more than one alternative (oneOf); give exactly one of them"))
        if "not" in s and not self.errors(inst, s["not"], path):
            out.append((path, "matches a forbidden form"))
        return out

    @staticmethod
    def _best(branches: list[list[tuple[str, str]]], path: str, kw: str) -> list[tuple[str, str]]:
        # Report the alternative that got furthest (deepest error path, then fewest errors).
        def score(errs: list[tuple[str, str]]) -> tuple[int, int]:
            depth = max(len(re.findall(r"[.\[]", p)) for p, _ in errs)
            unknown = sum(1 for _, m in errs if m in ("unknown key",) or m.startswith("missing required"))
            return (depth - unknown, -len(errs))

        best = max(branches, key=score)
        if score(best)[0] <= len(re.findall(r"[.\[]", path)):
            alts = "; ".join(f"[{i}] {e[0][1]}" for i, e in enumerate(branches))
            return [(path, f"matches none of the allowed forms ({kw}): {alts}")]
        return best

    # -- defaults -----------------------------------------------------------
    def fill_defaults(self, inst: Any, schema: dict[str, Any]) -> None:
        s = self.resolve(schema)
        if isinstance(inst, dict):
            for k, sub in s.get("properties", {}).items():
                if k not in inst:
                    d = sub["default"] if "default" in sub else self.resolve(sub).get("default", _MISSING)
                    if d is not _MISSING:
                        inst[k] = copy.deepcopy(d)
                if k in inst:
                    self.fill_defaults(inst[k], sub)
            ap = s.get("additionalProperties")
            if isinstance(ap, dict):
                for k, v in inst.items():
                    if k not in s.get("properties", {}):
                        self.fill_defaults(v, ap)
        elif isinstance(inst, list) and "items" in s:
            for v in inst:
                self.fill_defaults(v, s["items"])
        for sub in s.get("allOf", []):
            self.fill_defaults(inst, sub)
        for kw in ("anyOf", "oneOf"):
            for sub in s.get(kw, []):
                if not self.errors(inst, sub, "$"):
                    self.fill_defaults(inst, sub)
                    break


_MISSING = object()
_SCHEMA_CACHE: dict[str, Any] = {}
_LOAD_CACHE: dict[tuple[str, int, int, str, int, bool], dict[str, Any]] = {}


def _validator() -> _Validator:
    p = schema_path()
    st = p.stat()
    key = (str(p), st.st_mtime_ns, st.st_size)
    if _SCHEMA_CACHE.get("key") != key:
        root = json.loads(p.read_text(encoding="utf-8"))
        _SCHEMA_CACHE.update(key=key, validator=_Validator(root))
    return _SCHEMA_CACHE["validator"]


def schema() -> dict[str, Any]:
    """The parsed schema.json (deep copy)."""
    return copy.deepcopy(_validator().root)


def _raise(name: str, errs: list[tuple[str, str]]) -> None:
    lines = [f"{p}: {m}" for p, m in errs[:25]]
    more = f"\n  ... {len(errs) - 25} more" if len(errs) > 25 else ""
    raise ValueError(f"{name}: {lines[0]}" + ("\n  " + "\n  ".join(lines[1:]) if len(lines) > 1 else "") + more)


def _semantic_errors(doc: dict[str, Any], cid: str | None) -> list[tuple[str, str]]:
    errs: list[tuple[str, str]] = []
    bbox = circuit_bbox(cid) if cid else None

    def is_num(v: Any) -> bool:
        return isinstance(v, (int, float)) and not isinstance(v, bool)

    def check_points(v: Any, path: str) -> None:
        if isinstance(v, list) and len(v) == 2 and all(is_num(c) for c in v):
            lon, lat = float(v[0]), float(v[1])
            if not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
                errs.append((path, f"[lon, lat] out of range: {v}"))
            elif bbox is not None:
                w, s, e, n = bbox
                m = BBOX_MARGIN_DEG
                if not (w - m <= lon <= e + m and s - m <= lat <= n + m):
                    errs.append((path, f"[lon, lat] {v} is outside the circuit bbox {list(bbox)} +/- {m} deg (lat/lon swapped?)"))
        elif isinstance(v, list):
            for i, item in enumerate(v):
                check_points(item, f"{path}[{i}]")

    def walk(v: Any, path: str) -> None:
        if isinstance(v, dict):
            for k, item in v.items():
                kp = f"{path}.{k}"
                low = k.lower()
                if ("station" in low or "frac" in low) and kp != "$.bridges.fake_fractions":
                    errs.append((kp, "station indices and lap fractions are forbidden; use metres or {'ll': [lon, lat]} anchors"))
                if low in ("ll", "over") or low.endswith("_ll"):
                    check_points(item, kp)
                walk(item, kp)
            if "from" in v and "to" in v and is_num(v["from"]) and is_num(v["to"]):
                a, b = float(v["from"]), float(v["to"])
                if 0.0 <= a <= 1.0 and 0.0 <= b <= 1.0 and a != b:
                    errs.append((path, f"range {a}..{b} looks like a lap fraction; numeric anchors are METRES from the control line"))
        elif isinstance(v, list):
            for i, item in enumerate(v):
                walk(item, f"{path}[{i}]")

    walk(doc, "$")
    if cid is not None and doc.get("circuit") != cid:
        errs.append(("$.circuit", f"{doc.get('circuit')!r} does not match the file name {cid!r}"))
    return errs


def validate(doc: Any, name: str = "<doc>", cid: str | None = None) -> None:
    """Validate an in-memory override document; raise ValueError naming the path."""
    v = _validator()
    errs = v.errors(doc, v.root, "$")
    if not errs and isinstance(doc, dict):
        errs = _semantic_errors(doc, cid)
    if errs:
        _raise(name, errs)


def _derived_defaults(doc: dict[str, Any]) -> None:
    prof = doc.get("profile", {})
    street = bool(prof.get("street", False))
    night = bool(prof.get("night", False))
    w = doc.setdefault("widths", {})
    w.setdefault("default_half_m", 5.4 if street else 6.8)
    b = doc.setdefault("barriers", {})
    b.setdefault("offset_left_m", 3.6 if street else 7.0)
    b.setdefault("offset_right_m", 3.6 if street else 7.0)
    b.setdefault("catch_fence", "street" if street else "corners")
    a = doc.setdefault("aprons", {})
    a.setdefault("left_m", 4.2 if street else 7.5)
    a.setdefault("right_m", 4.2 if street else 7.5)
    lamps = doc.setdefault("lamps", {})
    lamps.setdefault("enabled", night or street)
    lamps.setdefault("type", "floodlight" if night else "lamp")
    lamps.setdefault("spacing_m", 36.0 if night else 56.0)
    lamps.setdefault("setback_m", 8.8)


def load(cid: str, defaults: bool = True) -> dict[str, Any]:
    """Read, validate and (by default) default-fill circuits/<cid>.json. Returns a deep copy."""
    path = circuit_path(cid)
    st = path.stat()
    sp = schema_path()
    sst = sp.stat()
    key = (str(path), st.st_mtime_ns, st.st_size, str(sp), sst.st_mtime_ns, defaults)
    cached = _LOAD_CACHE.get(key)
    if cached is None:
        name = path.name
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as e:
            raise ValueError(f"{name}: invalid JSON at line {e.lineno} column {e.colno}: {e.msg}") from None
        validate(doc, name, cid)
        if defaults:
            _validator().fill_defaults(doc, _validator().root)
            _derived_defaults(doc)
        for k in [k for k in _LOAD_CACHE if k[0] == str(path) and k[5] == defaults]:
            del _LOAD_CACHE[k]
        _LOAD_CACHE[key] = doc
        cached = doc
    return copy.deepcopy(cached)


def get(doc: dict[str, Any], dotted: str, default: Any = None) -> Any:
    node: Any = doc
    for part in dotted.split("."):
        if not isinstance(node, dict) or part not in node:
            return default
        node = node[part]
    return node


# ---------------------------------------------------------------------------
# Colour
# ---------------------------------------------------------------------------

def _s2l(c: float) -> float:
    c = float(c)
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _l2s(c: float) -> float:
    c = float(c)
    return c * 12.92 if c <= 0.0031308 else 1.055 * (c ** (1.0 / 2.4)) - 0.055


def srgb_to_linear(x: Any) -> Any:
    """sRGB-encoded float (or tuple of floats) in [0, 1] -> linear (IEC 61966-2-1)."""
    if isinstance(x, (list, tuple)):
        return tuple(_s2l(c) for c in x)
    return _s2l(x)


def linear_to_srgb(x: Any) -> Any:
    if isinstance(x, (list, tuple)):
        return tuple(_l2s(c) for c in x)
    return _l2s(x)


_HEX_RE = re.compile(r"^#?([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$")


def srgb_hex_to_linear(hex_color: str) -> tuple[float, ...]:
    """'#RRGGBB' sRGB -> (r, g, b) linear floats; '#RRGGBBAA' -> 4-tuple with alpha unchanged."""
    m = _HEX_RE.match(hex_color.strip())
    if not m:
        raise ValueError(f"not an sRGB hex colour: {hex_color!r}")
    h = m.group(1)
    vals = [int(h[i:i + 2], 16) / 255.0 for i in range(0, len(h), 2)]
    rgb = tuple(_s2l(c) for c in vals[:3])
    return rgb + (vals[3],) if len(vals) == 4 else rgb


def srgb_to_hex(rgb: Sequence[float]) -> str:
    return "#" + "".join(f"{max(0, min(255, int(round(float(c) * 255.0)))):02X}" for c in rgb[:3])


def linear_to_hex(rgb: Sequence[float]) -> str:
    return srgb_to_hex([_l2s(max(0.0, min(1.0, float(c)))) for c in rgb[:3]])


# ---------------------------------------------------------------------------
# Sun (NOAA solar position algorithm)
# ---------------------------------------------------------------------------

def _parse_utc(when: Any) -> _dt.datetime:
    if isinstance(when, _dt.datetime):
        t = when
    else:
        s = str(when).strip()
        if s.endswith(("Z", "z")):
            s = s[:-1] + "+00:00"
        t = _dt.datetime.fromisoformat(s)
    if t.tzinfo is None:
        t = t.replace(tzinfo=_dt.timezone.utc)
    return t.astimezone(_dt.timezone.utc)


def solar_position(lat: float, lon: float, utc: Any, refraction: bool = True) -> tuple[float, float]:
    """NOAA solar position: (elevation_deg, azimuth_deg clockwise from north) at an exact instant."""
    t = _parse_utc(utc)
    rad, deg = math.radians, math.degrees
    jd = t.timestamp() / 86400.0 + 2440587.5
    jc = (jd - 2451545.0) / 36525.0
    l0 = (280.46646 + jc * (36000.76983 + jc * 0.0003032)) % 360.0
    m = 357.52911 + jc * (35999.05029 - 0.0001537 * jc)
    e = 0.016708634 - jc * (0.000042037 + 0.0000001267 * jc)
    c = (math.sin(rad(m)) * (1.914602 - jc * (0.004817 + 0.000014 * jc))
         + math.sin(rad(2 * m)) * (0.019993 - 0.000101 * jc)
         + math.sin(rad(3 * m)) * 0.000289)
    omega = 125.04 - 1934.136 * jc
    app_long = l0 + c - 0.00569 - 0.00478 * math.sin(rad(omega))
    eps0 = 23.0 + (26.0 + (21.448 - jc * (46.815 + jc * (0.00059 - jc * 0.001813))) / 60.0) / 60.0
    eps = eps0 + 0.00256 * math.cos(rad(omega))
    decl = deg(math.asin(math.sin(rad(eps)) * math.sin(rad(app_long))))
    y = math.tan(rad(eps / 2.0)) ** 2
    eot = 4.0 * deg(y * math.sin(2 * rad(l0)) - 2 * e * math.sin(rad(m))
                    + 4 * e * y * math.sin(rad(m)) * math.cos(2 * rad(l0))
                    - 0.5 * y * y * math.sin(4 * rad(l0)) - 1.25 * e * e * math.sin(2 * rad(m)))
    minutes = t.hour * 60.0 + t.minute + (t.second + t.microsecond / 1e6) / 60.0
    tst = (minutes + eot + 4.0 * lon) % 1440.0
    ha = tst / 4.0 - 180.0
    cos_zen = (math.sin(rad(lat)) * math.sin(rad(decl))
               + math.cos(rad(lat)) * math.cos(rad(decl)) * math.cos(rad(ha)))
    zen = deg(math.acos(max(-1.0, min(1.0, cos_zen))))
    elev = 90.0 - zen
    if refraction:
        te = math.tan(rad(elev)) if abs(elev) < 89.99 else float("inf")
        if elev > 85.0:
            corr = 0.0
        elif elev > 5.0:
            corr = 58.1 / te - 0.07 / te ** 3 + 0.000086 / te ** 5
        elif elev > -0.575:
            corr = 1735.0 + elev * (-518.2 + elev * (103.4 + elev * (-12.79 + elev * 0.711)))
        else:
            corr = -20.772 / te
        elev += corr / 3600.0
    denom = math.cos(rad(lat)) * math.sin(rad(zen))
    if abs(denom) < 1e-12:
        az = 180.0 if lat > decl else 0.0
    else:
        x = (math.sin(rad(lat)) * math.cos(rad(zen)) - math.sin(rad(decl))) / denom
        a = deg(math.acos(max(-1.0, min(1.0, x))))
        az = (a + 180.0) % 360.0 if ha > 0 else (540.0 - a) % 360.0
    return elev, az


def sun_angles(lat: float, lon: float, utc_iso: Any, offset_min: float | None = None) -> tuple[float, float]:
    """UE sun rotation for a race starting at utc_iso: (pitch_deg, yaw_deg) = FRotator(pitch, yaw, 0).

    The sun is evaluated offset_min minutes after utc_iso (default RACE_SUN_OFFSET_MIN; 0 = exact instant).
    pitch = -elevation; yaw = degrees(atan2(cos(az), -sin(az))) (light travel direction, +X east, +Y south).
    """
    t = _parse_utc(utc_iso) + _dt.timedelta(minutes=RACE_SUN_OFFSET_MIN if offset_min is None else float(offset_min))
    elev, az = solar_position(lat, lon, t)
    yaw = math.degrees(math.atan2(math.cos(math.radians(az)), -math.sin(math.radians(az))))
    return -elev, yaw


# ---------------------------------------------------------------------------
# Profile
# ---------------------------------------------------------------------------

def profile(cid: str) -> dict[str, Any]:
    """Look profile for coords.CIRCUIT_PROFILES (legacy keys + new look keys, colours linear)."""
    doc = load(cid)
    p = doc["profile"]
    sun = doc["sun"]
    lighting = p["lighting"]
    klass = _LIGHTING_CLASS.get(lighting, "day")

    pitch = sun.get("pitch_deg")
    yaw = sun.get("yaw_deg")
    elev_deg = az_deg = None
    source = "explicit"
    if pitch is None or yaw is None:
        if sun.get("race_start_utc"):
            lat, lon = circuit_latlon(cid)
            t = _parse_utc(sun["race_start_utc"]) + _dt.timedelta(minutes=float(sun.get("offset_min", RACE_SUN_OFFSET_MIN)))
            elev_deg, az_deg = solar_position(lat, lon, t)
            e_pitch, e_yaw = sun_angles(lat, lon, t, offset_min=0)
            pitch = round(e_pitch, 2) if pitch is None else pitch
            yaw = round(e_yaw, 2) if yaw is None else yaw
            source = "ephemeris"
        else:
            pitch = _DEFAULT_SUN[0] if pitch is None else pitch
            yaw = _DEFAULT_SUN[1] if yaw is None else yaw
            source = "default" if (sun.get("pitch_deg") is None and sun.get("yaw_deg") is None) else "explicit"

    fog = p.get("fog", {})
    ev_lo, ev_hi = _EXPOSURE_EV[klass]
    out: dict[str, Any] = {
        "biome": p["biome"],
        "lighting": lighting,
        "sun_pitch": pitch,
        "sun_yaw": yaw,
        "street": p["street"],
        "night": p["night"],
        "kerb_a": srgb_hex_to_linear(p["kerb_a"]),
        "kerb_b": srgb_hex_to_linear(p["kerb_b"]),
        "apron": srgb_hex_to_linear(p["apron"]),
        "water": p["water"],
        # New look keys
        "lighting_class": klass,
        "facade_palette": copy.deepcopy(p.get("facade_palette")),
        "cinema_sun_scale": float(p.get("cinema_sun_scale", 0.76)),
        "exposure_min_ev": float(p.get("exposure_min_ev", ev_lo)),
        "exposure_max_ev": float(p.get("exposure_max_ev", ev_hi)),
        "fog_density": float(fog.get("density", _FOG_DENSITY[klass])),
        "fog_height_falloff": float(fog.get("height_falloff", 0.20)),
        "fog_max_opacity": float(fog.get("max_opacity", 0.76)),
        "fog_color": srgb_hex_to_linear(fog.get("color", _FOG_COLOR[klass])),
        "color_temperature_k": float(p.get("color_temperature_k", _COLOR_TEMPERATURE_K[klass])),
        "sun_source": source,
        "sun_elevation_deg": None if elev_deg is None else round(elev_deg, 3),
        "sun_azimuth_deg": None if az_deg is None else round(az_deg, 3),
        "race_start_utc": sun.get("race_start_utc"),
    }
    if out["exposure_min_ev"] > out["exposure_max_ev"]:
        raise ValueError(f"{cid}.json: $.profile: exposure_min_ev > exposure_max_ev")
    return out


# ---------------------------------------------------------------------------
# Anchors and ranges
# ---------------------------------------------------------------------------

def _np():
    try:
        import numpy as np  # noqa: PLC0415
        return np
    except ImportError:  # pragma: no cover - exercised only without numpy
        return None


def _as_pairs(center_xz: Any) -> list[tuple[float, float]]:
    """(N, 2) local x, z pairs; (N, 3) glTF XYZ rows are accepted and read as columns 0 and 2."""
    if hasattr(center_xz, "tolist"):
        center_xz = center_xz.tolist()
    return [(float(p[0]), float(p[2] if len(p) >= 3 else p[1])) for p in center_xz]


def _xz_array(center_xz: Any) -> Any:
    np = _np()
    c = np.asarray(center_xz, dtype=np.float64)
    return c[:, [0, 2]] if c.ndim == 2 and c.shape[1] >= 3 else c[:, :2]


def _as_list(a: Any) -> list[float]:
    if hasattr(a, "tolist"):
        a = a.tolist()
    return [float(v) for v in a]


def _closed_length(pairs: list[tuple[float, float]]) -> float:
    n = len(pairs)
    return sum(math.hypot(pairs[(i + 1) % n][0] - pairs[i][0], pairs[(i + 1) % n][1] - pairs[i][1]) for i in range(n))


def _lap(station_s: Any, center_xz: Any = None, lap_length_m: float | None = None) -> float:
    if lap_length_m is not None:
        return float(lap_length_m)
    if center_xz is not None:
        np = _np()
        if np is not None and hasattr(center_xz, "shape"):
            c = _xz_array(center_xz)
            d = np.roll(c, -1, axis=0) - c
            return float(np.hypot(d[:, 0], d[:, 1]).sum())
        return _closed_length(_as_pairs(center_xz))
    s = _as_list(station_s)
    if len(s) < 2:
        raise ValueError("station_s needs at least 2 stations")
    return s[-1] + (s[-1] - s[-2])


def _wrap(v: float, lap: float) -> float:
    if -1e-9 <= v <= lap:
        return max(0.0, v)
    if lap < v <= lap + 1.0:
        return lap
    return v % lap


def _project(px: float, pz: float, center_xz: Any, station_s: Any, lap: float,
             hint_s: float | None, max_dist_m: float, hint_tol_m: float) -> float:
    np = _np()
    if np is not None:
        c = _xz_array(center_xz)
        s = np.asarray(station_s, dtype=np.float64)
        b = np.roll(c, -1, axis=0)
        d = b - c
        seg2 = np.maximum(1e-12, (d * d).sum(axis=1))
        t = np.clip(((px - c[:, 0]) * d[:, 0] + (pz - c[:, 1]) * d[:, 1]) / seg2, 0.0, 1.0)
        qx = c[:, 0] + t * d[:, 0]
        qz = c[:, 1] + t * d[:, 1]
        dist = np.hypot(px - qx, pz - qz)
        seg_len = np.sqrt(seg2)
        cand_s = s + t * seg_len
        dist_l = dist.tolist()
        cand_l = cand_s.tolist()
    else:
        pairs = _as_pairs(center_xz)
        s_l = _as_list(station_s)
        n = len(pairs)
        dist_l, cand_l = [], []
        for i in range(n):
            ax, az = pairs[i]
            bx, bz = pairs[(i + 1) % n]
            dx, dz = bx - ax, bz - az
            seg2 = max(1e-12, dx * dx + dz * dz)
            t = min(1.0, max(0.0, ((px - ax) * dx + (pz - az) * dz) / seg2))
            qx, qz = ax + t * dx, az + t * dz
            dist_l.append(math.hypot(px - qx, pz - qz))
            cand_l.append(s_l[i] + t * math.sqrt(seg2))
    n = len(dist_l)
    best = min(range(n), key=dist_l.__getitem__)
    dmin = dist_l[best]
    if dmin > max_dist_m:
        raise ValueError(f"anchor ({px:.1f}, {pz:.1f}) is {dmin:.1f} m from the centerline (> {max_dist_m} m)")
    if hint_s is None:
        return cand_l[best] % lap
    # Group near-candidate segments into contiguous runs (cyclic), keep the best of each run.
    near = [dist_l[i] <= dmin + hint_tol_m for i in range(n)]
    runs: list[list[int]] = []
    if all(near):
        runs = [list(range(n))]
    else:
        start = next(i for i in range(n) if not near[i])
        cur: list[int] = []
        for k in range(1, n + 1):
            i = (start + k) % n
            if near[i]:
                cur.append(i)
            elif cur:
                runs.append(cur)
                cur = []
        if cur:
            runs.append(cur)
    h = float(hint_s) % lap

    def circ(a: float) -> float:
        d = abs(a - h) % lap
        return min(d, lap - d)

    reps = [min(run, key=dist_l.__getitem__) for run in runs]
    pick = min(reps, key=lambda i: (circ(cand_l[i] % lap), dist_l[i]))
    return cand_l[pick] % lap


def resolve_s(anchor: Any, frame: Any = None, center_xz: Any = None, station_s: Any = None,
              lap_length_m: float | None = None, max_dist_m: float = 60.0, hint_tol_m: float = 25.0) -> float:
    """Anchor -> metres along the lap in [0, lap]."""
    if isinstance(anchor, bool):
        raise ValueError(f"invalid anchor {anchor!r}")
    if isinstance(anchor, (int, float)):
        if station_s is None and center_xz is None and lap_length_m is None:
            return float(anchor)
        return _wrap(float(anchor), _lap(station_s, center_xz, lap_length_m))
    if not isinstance(anchor, dict):
        raise ValueError(f"invalid anchor {anchor!r}")
    if center_xz is None or station_s is None:
        raise ValueError(f"anchor {anchor!r} needs center_xz and station_s")
    lap = _lap(station_s, center_xz, lap_length_m)
    hint = anchor.get("hint_s")
    if "ll" in anchor:
        if frame is None:
            raise ValueError(f"anchor {anchor!r} needs a frame with lonlat_to_xz")
        lon, lat = anchor["ll"]
        x, z = frame.lonlat_to_xz(float(lon), float(lat))
        return _project(float(x), float(z), center_xz, station_s, lap, hint, max_dist_m, hint_tol_m)
    if "local" in anchor:
        x, z = anchor["local"]
        return _project(float(x), float(z), center_xz, station_s, lap, hint, max_dist_m, hint_tol_m)
    raise ValueError(f"invalid anchor {anchor!r}: expected a number, {{'ll': ...}} or {{'local': ...}}")


def resolve_range(rng: Any, frame: Any = None, center_xz: Any = None, station_s: Any = None,
                  lap_length_m: float | None = None, **kw: Any) -> tuple[float, float]:
    """Range {'from', 'to'} (or an (s0, s1) pair) -> (s0, s1) in [0, lap]; s0 > s1 wraps."""
    if isinstance(rng, dict):
        a, b = rng["from"], rng["to"]
    else:
        a, b = rng
    return (resolve_s(a, frame, center_xz, station_s, lap_length_m, **kw),
            resolve_s(b, frame, center_xz, station_s, lap_length_m, **kw))


def in_range(s: float, s0: float, s1: float) -> bool:
    return (s0 <= s <= s1) if s0 <= s1 else (s >= s0 or s <= s1)


def range_length(s0: float, s1: float, lap: float) -> float:
    return (s1 - s0) if s0 <= s1 else (lap - s0 + s1)


MASK_TOL_M = 0.05


def mask_from_ranges(ranges: Iterable[Any], station_s: Any, frame: Any = None, center_xz: Any = None,
                     lap_length_m: float | None = None, tol_m: float = MASK_TOL_M, **kw: Any) -> Any:
    """Boolean per-station mask of the union of ranges (numpy bool array when numpy is available).

    Each range is widened by tol_m (default 5 cm) at both ends so an 'll' anchor written
    from a station position (7-decimal lon/lat, about 1 cm) still includes that station.
    """
    s_list = _as_list(station_s)
    resolved = [resolve_range(r, frame, center_xz, station_s, lap_length_m, **kw) for r in ranges]
    if tol_m > 0 and resolved:
        lap = _lap(station_s, center_xz, lap_length_m)
        widened = []
        for s0, s1 in resolved:
            if range_length(s0, s1, lap) + 2 * tol_m >= lap:
                widened.append((0.0, lap))
                continue
            a, b = s0 - tol_m, s1 + tol_m
            widened.append((a + lap if a < 0 else a, b - lap if b > lap else b))
        resolved = widened
    np = _np()
    if np is not None:
        s = np.asarray(s_list, dtype=np.float64)
        m = np.zeros(len(s), dtype=bool)
        for s0, s1 in resolved:
            m |= ((s >= s0) & (s <= s1)) if s0 <= s1 else ((s >= s0) | (s <= s1))
        return m
    return [any(in_range(v, s0, s1) for s0, s1 in resolved) for v in s_list]


def station_at(s: float, station_s: Any) -> int:
    """Index of the station nearest to s (no wrap-around beyond the last station)."""
    s_l = _as_list(station_s)
    lo = min(len(s_l) - 1, bisect.bisect_left(s_l, s))
    if lo > 0 and abs(s_l[lo - 1] - s) <= abs(s_l[lo] - s):
        lo -= 1
    return lo


def point_at_s(s: float, center_xz: Any, station_s: Any, lap_length_m: float | None = None) -> tuple[float, float]:
    """Local (x, z) on the closed centerline at metres s."""
    pairs = _as_pairs(center_xz)
    s_l = _as_list(station_s)
    lap = _lap(station_s, center_xz, lap_length_m)
    s = _wrap(float(s), lap) % lap
    n = len(pairs)
    i = min(n - 1, max(0, bisect.bisect_right(s_l, s) - 1))
    j = (i + 1) % n
    seg = (s_l[j] if j else lap) - s_l[i]
    t = 0.0 if seg <= 1e-12 else (s - s_l[i]) / seg
    t = min(1.0, max(0.0, t))
    return (pairs[i][0] + t * (pairs[j][0] - pairs[i][0]), pairs[i][1] + t * (pairs[j][1] - pairs[i][1]))


def ll_at_s(s: float, frame: Any, center_xz: Any, station_s: Any, lap_length_m: float | None = None) -> list[float]:
    x, z = point_at_s(s, center_xz, station_s, lap_length_m)
    lon, lat = frame.xz_to_lonlat(x, z)
    return [float(lon), float(lat)]


class Resolver:
    """Bundle frame + centerline so callers can write r.s(anchor), r.range(rng), r.mask(ranges)."""

    def __init__(self, frame: Any, center_xz: Any, station_s: Any, lap_length_m: float | None = None,
                 max_dist_m: float = 60.0, hint_tol_m: float = 25.0):
        self.frame = frame
        self.center_xz = center_xz
        self.station_s = station_s
        self.lap = _lap(station_s, center_xz, lap_length_m)
        self.kw = dict(max_dist_m=max_dist_m, hint_tol_m=hint_tol_m)

    def s(self, anchor: Any) -> float:
        return resolve_s(anchor, self.frame, self.center_xz, self.station_s, self.lap, **self.kw)

    def range(self, rng: Any) -> tuple[float, float]:
        return resolve_range(rng, self.frame, self.center_xz, self.station_s, self.lap, **self.kw)

    def mask(self, ranges: Iterable[Any]) -> Any:
        return mask_from_ranges(ranges, self.station_s, self.frame, self.center_xz, self.lap, **self.kw)

    def station(self, anchor: Any) -> int:
        return station_at(self.s(anchor), self.station_s)

    def ll(self, s: float) -> list[float]:
        return ll_at_s(s, self.frame, self.center_xz, self.station_s, self.lap)


# ---------------------------------------------------------------------------
# Current build helpers
# ---------------------------------------------------------------------------

class ManifestFrame:
    """Minimal LocalFrame built from a track manifest origin (+X east, +Z south)."""

    def __init__(self, circuit_id: str, lat0: float, lon0: float, lat_m_per_deg: float, lon_m_per_deg: float):
        self.circuit_id = circuit_id
        self.lat0, self.lon0 = float(lat0), float(lon0)
        self.lat_m_per_deg, self.lon_m_per_deg = float(lat_m_per_deg), float(lon_m_per_deg)

    def lonlat_to_xz(self, lon: Any, lat: Any) -> tuple[Any, Any]:
        np = _np()
        if np is not None and (hasattr(lon, "__len__") or hasattr(lat, "__len__")):
            lon, lat = np.asarray(lon, dtype=np.float64), np.asarray(lat, dtype=np.float64)
        return (lon - self.lon0) * self.lon_m_per_deg, -(lat - self.lat0) * self.lat_m_per_deg

    def xz_to_lonlat(self, x: Any, z: Any) -> tuple[Any, Any]:
        np = _np()
        if np is not None and (hasattr(x, "__len__") or hasattr(z, "__len__")):
            x, z = np.asarray(x, dtype=np.float64), np.asarray(z, dtype=np.float64)
        return self.lon0 + x / self.lon_m_per_deg, self.lat0 - z / self.lat_m_per_deg


def _manifest(cid: str) -> dict[str, Any]:
    return json.loads((ASSETS_DIR / cid / f"{cid}-track-manifest.json").read_text(encoding="utf-8"))


def frame_from_manifest(cid: str) -> ManifestFrame:
    o = _manifest(cid)["origin"]
    return ManifestFrame(cid, o["latitude"], o["longitude"], o["latMetersPerDeg"], o["lonMetersPerDeg"])


def road_centerline(cid: str, match_manifest: bool = True) -> tuple[Any, Any, float]:
    """(center_xz (N, 2), station_s (N,), lap_length_m) from the current <Stem>Road.bin (needs numpy).

    match_manifest rescales the edge-midline arc length so the lap equals the manifest
    lapLengthMeters (the builder's station_s domain); see the module docstring.
    """
    np = _np()
    if np is None:
        raise RuntimeError("road_centerline needs numpy")
    stem = cid[0].upper() + cid[1:]
    raw = np.fromfile(ASSETS_DIR / cid / f"{stem}Road.bin", dtype="<f4")
    if raw.size % 5:
        raise ValueError(f"{stem}Road.bin size is not a multiple of 20 bytes")
    road = raw.reshape(-1, 5).astype(np.float64)
    center = np.column_stack([(road[:, 0] + road[:, 2]) * 0.5, (road[:, 1] + road[:, 3]) * 0.5])
    seg = np.hypot(*(np.roll(center, -1, axis=0) - center).T)
    station_s = np.concatenate([[0.0], np.cumsum(seg[:-1])])
    lap = float(seg.sum())
    if match_manifest:
        mpath = ASSETS_DIR / cid / f"{cid}-track-manifest.json"
        target = json.loads(mpath.read_text(encoding="utf-8")).get("lapLengthMeters") if mpath.is_file() else None
        if target and lap > 0:
            station_s = station_s * (float(target) / lap)
            lap = float(target)
    return center, station_s, lap


# ---------------------------------------------------------------------------
# Self-test
# ---------------------------------------------------------------------------

def _selftest() -> int:  # noqa: C901 - linear checklist
    import shutil
    import tempfile

    failures: list[str] = []
    passed = 0

    def check(cond: bool, label: str, detail: str = "") -> None:
        nonlocal passed
        if cond:
            passed += 1
            print(f"  ok   {label}" + (f"  ({detail})" if detail else ""))
        else:
            failures.append(label)
            print(f"  FAIL {label}" + (f"  ({detail})" if detail else ""))

    def raises(fn: Any, needle: str, label: str) -> None:
        try:
            fn()
        except ValueError as e:
            check(needle in str(e), label, str(e).splitlines()[0][:140])
        else:
            check(False, label, "no ValueError raised")

    print("[overrides] schema + circuit files")
    present = [c for c in CIRCUIT_IDS if _lookup(f"{c}.json")]
    for cid in present:
        try:
            load(cid)
            load(cid, defaults=False)
        except Exception as e:  # noqa: BLE001
            check(False, f"load({cid})", str(e))
    check(len(present) == len(CIRCUIT_IDS), "all 23 circuit files present", f"{len(present)}/23")
    check(all(load(c)["circuit"] == c for c in present), "all present circuit files validate")

    print("[overrides] validator rejects bad input")
    base = json.loads(circuit_path(present[0]).read_text()) if present else {"circuit": "melbourne", "schemaVersion": 1}
    cid0 = base["circuit"]

    def bad(mut: Any) -> Any:
        d = copy.deepcopy(base)
        mut(d)
        return lambda: validate(d, f"{cid0}.json", cid0)

    raises(bad(lambda d: d.__setitem__("bogus", 1)), "$.bogus: unknown key", "unknown top-level key")
    raises(bad(lambda d: d.setdefault("barriers", {}).__setitem__("colour", "red")), "$.barriers.colour: unknown key", "unknown nested key")
    raises(bad(lambda d: d.setdefault("profile", {}).__setitem__("street", "yes")), "$.profile.street: expected boolean", "wrong type")
    raises(bad(lambda d: d.__setitem__("tunnels", {"mode": "sometimes"})), "$.tunnels.mode", "bad enum")
    raises(bad(lambda d: d.__setitem__("resurfaced_2026", [{"from": 0.3, "to": 0.5}])), "lap fraction", "lap-fraction range rejected")
    raises(bad(lambda d: d.__setitem__("banking", [{"from": 10, "to": 90, "deg": 4, "station": 3}])), "$.banking[0].station", "station key rejected")
    raises(bad(lambda d: d.__setitem__("landmarks", [{"kind": "tower", "ll": base.get("pit", {}).get("entry", {}).get("ll", [0, 0]),
                                                      "params": {"at_frac": 0.5}}])), "$.landmarks[0].params.at_frac", "fraction key in free-form params rejected")
    raises(bad(lambda d: d.__setitem__("bridges", {"over_track": [{"kind": "footbridge", "at": 100.0, "ll": [0, 0]}]})), "$.bridges.over_track[0]", "oneOf at/ll exclusive")
    raises(bad(lambda d: d.__setitem__("tunnels", {"mode": "explicit", "spans": [{"from": {"ll": [1.0]}, "to": 5}]})), "$.tunnels.spans[0].from", "bad anchor path named")
    raises(bad(lambda d: d.__setitem__("schemaVersion", 2)), "$.schemaVersion", "schemaVersion const")
    raises(bad(lambda d: d.__setitem__("circuit", "monza" if cid0 != "monza" else "monaco")), "$.circuit", "circuit must match file stem")
    raises(bad(lambda d: d.setdefault("profile", {}).__setitem__("kerb_a", "red")), "$.profile.kerb_a", "colour pattern")
    raises(bad(lambda d: d.__setitem__("escape_openings", [{"name": "x"}])), "$.escape_openings[0]", "oneOf polygon_ll/local_box")
    if circuit_bbox(cid0):
        w, s, e, n = circuit_bbox(cid0)
        raises(bad(lambda d: d.__setitem__("start_line", {"ll": [(s + n) / 2, (w + e) / 2]})), "$.start_line.ll", "lat/lon swap rejected")

    print("[overrides] STINT_CIRCUITS_DIR overlay")
    tmp = Path(tempfile.mkdtemp(prefix="stint-circuits-"))
    old_env = os.environ.get("STINT_CIRCUITS_DIR")
    try:
        cid = "monaco" if "monaco" in present else cid0
        orig = load(cid)
        orig_sha = file_sha256(cid)
        d = json.loads(circuit_path(cid).read_text())
        d.setdefault("profile", {})["kerb_a"] = "#FF0000"
        (tmp / f"{cid}.json").write_text(json.dumps(d, indent=2))
        os.environ["STINT_CIRCUITS_DIR"] = str(tmp)
        check(circuits_dir() == tmp.resolve(), "circuits_dir() honours STINT_CIRCUITS_DIR")
        check(circuit_path(cid) == (tmp / f"{cid}.json").resolve(), "temp copy is the resolved file")
        check(load(cid)["profile"]["kerb_a"] == "#FF0000", "temp copy is read", "kerb_a #FF0000")
        check(abs(profile(cid)["kerb_a"][0] - 1.0) < 1e-12, "profile() reads the temp copy")
        check(file_sha256(cid) != orig_sha, "file_sha256 follows the temp copy")
        other = next((c for c in present if c != cid), None)
        if other:
            check(circuit_path(other).parent == DEFAULT_CIRCUITS_DIR, "missing files fall back to canonical dir (overlay)")
        (tmp / "broken.json").write_text("{")
        raises(lambda: load("broken"), "invalid JSON", "malformed JSON reported")
    finally:
        if old_env is None:
            os.environ.pop("STINT_CIRCUITS_DIR", None)
        else:
            os.environ["STINT_CIRCUITS_DIR"] = old_env
        shutil.rmtree(tmp, ignore_errors=True)
    check(load(cid) == orig, "canonical file restored after unsetting env")

    print("[overrides] colours")
    check(srgb_hex_to_linear("#FFFFFF") == (1.0, 1.0, 1.0) and srgb_hex_to_linear("#000000") == (0.0, 0.0, 0.0), "black/white")
    g = srgb_hex_to_linear("#808080")[0]
    check(abs(g - 0.2158605) < 1e-6, "#808080 -> 0.2158605", f"{g:.7f}")
    check(srgb_to_hex(linear_to_srgb(srgb_hex_to_linear("#D12424"))) == "#D12424", "hex round trip")

    print("[overrides] sun (NOAA)")
    mel = sun_angles(-37.846, 144.970, "2026-03-08T04:00Z")
    check(30 <= mel[1] <= 60 and -50 <= mel[0] <= -38, "Melbourne race sun yaw in [30,60], pitch in [-50,-38]", f"pitch {mel[0]:.2f} yaw {mel[1]:.2f}")
    mex = sun_angles(19.404, -99.091, "2026-11-01T20:00Z")
    check(abs(mex[1] - (-44.0)) <= 8.0, "Mexico City race sun yaw within 8 deg of -44", f"pitch {mex[0]:.2f} yaw {mex[1]:.2f}")
    lv_el, _ = solar_position(36.1159, -115.1667, "2026-11-22T06:00Z")
    lv = sun_angles(36.1159, -115.1667, "2026-11-22T06:00Z")
    check(lv_el < -10 and -lv[0] < -10, "Las Vegas night: elevation < -10", f"start {lv_el:.1f}, race sun {-lv[0]:.1f}")
    el0, az0 = solar_position(-37.846, 144.970, "2026-03-08T04:00Z")
    y0 = sun_angles(-37.846, 144.970, "2026-03-08T04:00Z", offset_min=0)
    check(abs(y0[0] + el0) < 1e-9, "offset_min=0 gives the exact instant", f"elev {el0:.2f} az {az0:.2f}")
    el_n, az_n = solar_position(0.0, 0.0, "2026-03-20T12:07:00Z", refraction=False)
    check(el_n > 88.0, "equinox noon on the equator is near zenith", f"{el_n:.2f}")

    print("[overrides] anchors / ranges")

    class _Frame:
        def lonlat_to_xz(self, lon: float, lat: float) -> tuple[float, float]:
            return lon * 1000.0, -lat * 1000.0

        def xz_to_lonlat(self, x: float, z: float) -> tuple[float, float]:
            return x / 1000.0, -z / 1000.0

    for use_np in ((True, False) if _np() is not None else (False,)):
        saved = globals()["_np"]
        if not use_np:
            globals()["_np"] = lambda: None
        try:
            r, n = 100.0, 400
            ring = [(r * math.cos(2 * math.pi * i / n), r * math.sin(2 * math.pi * i / n)) for i in range(n)]
            seg = [math.hypot(ring[(i + 1) % n][0] - ring[i][0], ring[(i + 1) % n][1] - ring[i][1]) for i in range(n)]
            st = [0.0]
            for v in seg[:-1]:
                st.append(st[-1] + v)
            lap = sum(seg)
            tag = "numpy" if use_np else "pure"
            check(abs(resolve_s(10.0, None, ring, st) - 10.0) < 1e-9, f"[{tag}] number anchor")
            check(abs(resolve_s(-10.0, None, ring, st) - (lap - 10.0)) < 1e-6, f"[{tag}] negative number wraps")
            check(abs(resolve_s(lap, None, ring, st) - lap) < 1e-9, f"[{tag}] number == lap kept")
            q = ring[100]
            sl = resolve_s({"local": [q[0] * 1.03, q[1] * 1.03]}, None, ring, st)
            check(abs(sl - st[100]) < 1e-6, f"[{tag}] local anchor projects", f"{sl:.3f} vs {st[100]:.3f}")
            sll = resolve_s({"ll": [q[0] / 1000.0, -q[1] / 1000.0]}, _Frame(), ring, st)
            check(abs(sll - st[100]) < 1e-6, f"[{tag}] ll anchor projects")
            raises(lambda: resolve_s({"local": [500.0, 0.0]}, None, ring, st), "from the centerline", f"[{tag}] far anchor raises")
            s0, s1 = resolve_range({"from": lap - 20.0, "to": 30.0}, None, ring, st)
            m = mask_from_ranges([{"from": lap - 20.0, "to": 30.0}], st, None, ring)
            cnt = sum(bool(v) for v in m)
            check(s0 > s1 and abs(range_length(s0, s1, lap) - 50.0) < 1e-6 and bool(m[0]) and 20 <= cnt <= 40,
                  f"[{tag}] wrapping range + mask", f"{cnt} stations")
            # Two parallel branches 10 m apart (hairpin): hint_s picks the branch.
            hp = [(float(x), 0.0) for x in range(0, 200, 2)] + [(float(x), 10.0) for x in range(200, 0, -2)]
            hs = [0.0]
            for i in range(1, len(hp)):
                hs.append(hs[-1] + math.hypot(hp[i][0] - hp[i - 1][0], hp[i][1] - hp[i - 1][1]))
            a = resolve_s({"local": [50.0, 4.0]}, None, hp, hs)
            b = resolve_s({"local": [50.0, 4.0], "hint_s": 340.0}, None, hp, hs)
            check(abs(a - 50.0) < 1e-6 and abs(b - (hs[100] + 150.0)) < 1.0, f"[{tag}] hint_s picks the other branch", f"{a:.1f} / {b:.1f}")
            px, pz = point_at_s(st[37] + 0.25 * seg[37], ring, st)
            check(math.hypot(px - (ring[37][0] + 0.25 * (ring[38][0] - ring[37][0])), pz - (ring[37][1] + 0.25 * (ring[38][1] - ring[37][1]))) < 1e-9,
                  f"[{tag}] point_at_s interpolates")
        finally:
            globals()["_np"] = saved

    if _np() is not None and "monaco" in present and (ASSETS_DIR / "monaco/MonacoRoad.bin").is_file():
        print("[overrides] Monaco tunnel on the current MonacoRoad.bin")
        np = _np()
        center, st, lap = road_centerline("monaco")
        fr = frame_from_manifest("monaco")
        spans = load("monaco")["tunnels"]["spans"]
        m = mask_from_ranges(spans, st, fr, center, lap)
        runs = int(np.sum(m & ~np.roll(m, 1)))
        s0, s1 = resolve_range(spans[0], fr, center, st, lap)
        length = range_length(s0, s1, lap)
        check(load("monaco")["tunnels"]["mode"] == "explicit" and runs == 1 and 330.0 <= length <= 370.0,
              "one explicit span of 330-370 m", f"{length:.1f} m, {int(m.sum())} stations, s {s0:.1f}..{s1:.1f}")

    print(f"[overrides] {passed} passed, {len(failures)} failed")
    for f in failures:
        print(f"  - {f}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(_selftest())
