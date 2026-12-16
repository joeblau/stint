"""Write a SoundFont 2 bank of pitched samples and percussion for AVAudioUnitSampler."""

from math import log2
from struct import pack

import numpy as np


def chunk(tag, payload):
    return (
        tag.encode()
        + pack("<I", len(payload))
        + payload
        + (b"\0" if len(payload) % 2 else b"")
    )


def group(tag, *entries):
    return chunk("LIST", tag.encode() + b"".join(chunk(*e) for e in entries))


def str20(name):
    return name.encode("ascii")[:19].ljust(20, b"\0")


def _timecents(seconds):
    return int(np.clip(round(1200 * log2(max(seconds, 1e-4))), -12000, 8000))


def _hz_cents(hz):
    return int(np.clip(round(1200 * log2(max(hz, 20.0) / 8.1757989156)), 1500, 13500))


def bank(patches, dest):
    # Preset number = MIDI track index. Stereo waves expand to matched L/R zones.
    phdr, pbag, pgen, inst, ibag, igen, shdr, pcm = (bytearray() for i in range(8))
    for index, (name, zones) in enumerate(patches):
        phdr += str20(name) + pack("<HHHIII", index, 0, index, 0, 0, 0)
        pbag += pack("<HH", index, 0)
        pgen += pack("<HH", 41, index)
        inst += str20(name) + pack("<H", len(ibag) // 4)
        for z in zones:
            key = z["key"]
            wave = np.asarray(z["wave"], dtype=np.float64)
            pan_center = int(z.get("pan", 0))
            width = int(z.get("width", 500))
            if wave.ndim == 2 and wave.shape[1] == 2:
                channels = [
                    (wave[:, 0], int(np.clip(pan_center - width, -500, 500))),
                    (wave[:, 1], int(np.clip(pan_center + width, -500, 500))),
                ]
            else:
                channels = [(wave.ravel(), int(np.clip(pan_center, -500, 500)))]
            for mono, pan_val in channels:
                first = len(pcm) // 2
                data = np.int16(np.clip(mono, -0.999, 0.999) * 32767)
                pcm += data.astype("<i2").tobytes() + bytes(92)
                last = first + len(mono)
                a, b = z.get("loop", (8, len(mono) - 8))
                index_sample = len(shdr) // 46
                # Apple's sampler caches samples by name; keep every name short and unique.
                shdr += str20(f"s{index_sample:03d}-{key}") + pack(
                    "<IIIIIBbHH",
                    first,
                    last,
                    first + a,
                    first + b,
                    z["rate"],
                    key,
                    0,
                    0,
                    1,
                )
                ibag += pack("<HH", len(igen) // 4, 0)
                low, high = z.get("range", (key, key))
                igen += pack("<HBB", 43, low, high)
                if "velocity" in z:
                    igen += pack("<HBB", 44, *z["velocity"])
                gens = [
                    (17, pan_val),
                    (34, _timecents(z.get("attack", 0.002))),
                    (38, _timecents(z.get("release", 0.12))),
                ]
                if "hold" in z:
                    gens.append((35, _timecents(z["hold"])))
                if "decay" in z:
                    gens.append((36, _timecents(z["decay"])))
                if "sustain_db" in z:
                    gens.append((37, int(np.clip(round(z["sustain_db"] * 10), 0, 1000))))
                if "cutoff" in z:
                    gens.append((8, _hz_cents(z["cutoff"])))
                if "resonance_db" in z:
                    gens.append((9, int(np.clip(round(z["resonance_db"] * 10), 0, 240))))
                if "vib_cents" in z:
                    gens.append((6, int(z["vib_cents"])))
                    gens.append((22, _timecents(z.get("vib_delay", 0.25))))
                    gens.append((23, _hz_cents(z.get("vib_hz", 5.2))))
                if "attenuation_db" in z:
                    gens.append(
                        (48, int(np.clip(round(z["attenuation_db"] * 10), 0, 1000)))
                    )
                gens.extend(
                    [
                        (54, 1 if "loop" in z else 0),
                        (58, key),
                        (53, index_sample),
                    ]
                )
                for op, n in gens:
                    igen += pack("<Hh", op, int(n))
    n = len(patches)
    phdr += str20("EOP") + pack("<HHHIII", 0, 0, n, 0, 0, 0)
    pbag += pack("<HH", n, 0)
    pgen += bytes(4)
    inst += str20("EOI") + pack("<H", len(ibag) // 4)
    ibag += pack("<HH", len(igen) // 4, 0)
    igen += bytes(4)
    shdr += str20("EOS") + bytes(26)
    info = group(
        "INFO",
        ("ifil", pack("<HH", 2, 1)),
        ("isng", b"EMU8000\0"),
        ("INAM", b"Stint score\0"),
    )
    samples = group("sdta", ("smpl", pcm))
    metadata = group(
        "pdta",
        ("phdr", phdr),
        ("pbag", pbag),
        ("pmod", bytes(10)),
        ("pgen", pgen),
        ("inst", inst),
        ("ibag", ibag),
        ("imod", bytes(10)),
        ("igen", igen),
        ("shdr", shdr),
    )
    dest.write_bytes(chunk("RIFF", b"sfbk" + info + samples + metadata))
