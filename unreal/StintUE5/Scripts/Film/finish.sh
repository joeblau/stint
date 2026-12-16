#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../../.."
work="$PWD/build/raidillon"
film="$PWD/unreal/StintUE5/Scripts/Film"
mkdir -p "$work/review"
swiftc -parse-as-library -O "$film/Print.swift" -o "$work/print-film"
uv run "$film/mix.py"
resources="$PWD/apple/Stint/Resources"
{
    echo "Eau Rouge / Raidillon — Stint offline replay, 2026 Spa pack, lap 1, 14–44 s."
    echo "Surface profile adapted from Service public de Wallonie (SPW), MNT LiDAR 2021–2022."
    echo "https://geodata.wallonie.be/id/a004e570-99d6-4fe5-b83d-49b774409278"
    echo "Road heights were sampled along the Stint centreline and smoothed."
    echo "Architecture, woodland, camera positions and lighting are artistic approximations."
    echo "Spa is part of a multi-circuit project. Shared credits follow."
    for item in Car/Car-LICENSE.txt Audio/Engine-LICENSE.txt Venue-Attribution.txt Circuit-LICENSE.txt; do
        echo
        cat "$resources/$item"
    done
} > "$work/review/Credits.txt"
cd "$work"
# Keep an intra every half second for easy seeking at low or zero speed.
python3 - <<'PY' | ./print-film "$film/print.metal" 2560 1080 0 | \
ffmpeg -hide_banner -loglevel warning -y -f rawvideo -pix_fmt bgra -video_size 2560x1080 -framerate 60 -i pipe:0 \
  -i Spa.wav -map 0:v -map 1:a -filter:v 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709' \
  -c:v libx264 -profile:v high -level:v 5.1 -threads 10 -preset veryfast -crf 14 -g 30 -bf 2 \
  -x264-params colorprim=bt709:transfer=bt709:colormatrix=bt709 -colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv \
  -filter:a volume=-1.6dB -c:a aac -ar 48000 -b:a 320k -movflags +faststart+write_colr \
  -metadata title='Eau Rouge / Raidillon  •  Spa-Francorchamps' -metadata artist='Stint' \
  -metadata comment="$(cat review/Credits.txt)" \
  review/draft.mp4
import hashlib
from pathlib import Path
import sys
last = None
for i in range(1800):
    raw = Path(f'negative/{i:04}.bgra').read_bytes()
    assert len(raw)==2560*1080*4, i
    current = hashlib.blake2b(raw[::257],digest_size=16).digest()
    assert current!=last, f'Duplicate exposure {i}'
    last = current
    sys.stdout.buffer.write(raw)
    if i%120==0: print('printed',i,file=sys.stderr,flush=True)
PY
mv review/draft.mp4 review/Raidillon.mp4
ffmpeg -v error -y -ss 7.333333 -i review/Raidillon.mp4 -frames:v 1 -q:v 1 review/Spa.jpg
python3 "$film/viewer.py"
