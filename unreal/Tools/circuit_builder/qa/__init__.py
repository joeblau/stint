"""Offline QA for built circuits (no Unreal needed).

qa_geometry  Geometry metrics of unreal/Assets/<cid>/ or of the film-shifted stage outputs
             (corridor intrusions, terrain holes, lap/centerline/start-line deviation, grid, pit,
             barrier coverage, overhead structures, tunnels, instance heights, water levels,
             shoulder gaps, banking, file hashes) plus evaluate() -> issues against the
             per-circuit qa thresholds. validator.py uses both.
qa_render    Software-rasterised previews (top-down overview, oblique and onboard views at anchors).

Both modules run as scripts (uv run unreal/Tools/circuit_builder/qa/qa_geometry.py <cid> ...) and
import as circuit_builder.qa.qa_geometry / circuit_builder.qa.qa_render. This package file
imports nothing heavy.
"""

__all__ = ["qa_geometry", "qa_render"]
