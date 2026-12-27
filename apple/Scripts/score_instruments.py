"""Build Stint's melodic SoundFont presets from VSCO 2 Community Edition (CC0).

Layer the recordings into stereo samples offline. The app loads one stereo
pair per note regardless of how many sections play in unison.
"""

import itertools
from fractions import Fraction
from io import BytesIO
from pathlib import Path
from urllib.parse import quote
from urllib.request import urlopen

import librosa
import numpy as np
import soundfile as sf
from scipy import ndimage, signal

REVISION = "440300901dfe9275fd84e0b7763af1f8443ae62e"
CACHE = Path(__file__).resolve().parents[2] / "build/score" / f"vsco-{REVISION}"
HORN = "Brass/F Horn/sus/MOHorn_sus_{}_v{}_1.wav"
VIOLA = "Strings/Viola Section/susvib/ViolaEns_susvib_{}_v{}_1.wav"
VIOLIN = "Strings/Violin Section/susVib/VlnEns_susVib_{}_v{}.wav"
VIOLIN_SHORT = "Strings/Violin Section/Spic/VlnEns_Spic_{}_v{}_rr{}.wav"
CELLO = "Strings/Cello Section/susvib/susvib_{}_v{}_1.wav"
CELLO_SHORT = "Strings/Cello Section/spic/spic_{}_v{}_RR{}.wav"
CELLO_PLUCK = "Strings/Cello Section/pizzT/pizzT_{}_v{}_RR{}.wav"
BASS = "Strings/Solo Contrabass/SusNV/BKCtbss_SusNV_{}_v{}_rr1.wav"
PLUCK = "Strings/Solo Contrabass/Pizz/BKCtbss_Pizz_{}_v{}_rr{}.wav"
BOW = "Strings/Solo Contrabass/Spic/BKCtbss_Spic_{}_v{}_rr{}.wav"
BASS_NOTES = ("G0", "A#0", "C1", "D1", "E1", "F#1", "A1")


def _read(path):
    cached = CACHE / path
    if cached.exists():
        return sf.read(cached)
    url = (
        f"https://raw.githubusercontent.com/sgossner/VSCO-2-CE/{REVISION}/{quote(path)}"
    )
    with urlopen(url, timeout=40) as response:
        data = response.read()
    recording = sf.read(BytesIO(data))
    cached.parent.mkdir(parents=True, exist_ok=True)
    cached.write_bytes(data)
    return recording


def _key(note):
    # VSCO calls middle C "C3".
    return int(librosa.note_to_midi(note)) + 12


def _ranges(notes, low, high):
    """Assign each MIDI key to the closest recorded pitch."""
    keys = [_key(note) for note in notes]
    splits = (
        [low] + [(a + b) // 2 + 1 for a, b in itertools.pairwise(keys)] + [high + 1]
    )
    for note, key, start, stop in zip(
        notes, keys, splits[:-1], splits[1:], strict=True
    ):
        yield note, key, (start, stop - 1)


def _take(instrument, note, dynamic, key, rate, seconds, take=1):
    source_key = _key(note)
    path = instrument.format(note, dynamic, take)
    wave, sr = _read(path)
    if wave.ndim != 2 or wave.shape[1] != 2:
        raise ValueError(f"Expected a stereo take at {path}")
    speed = 2 ** ((key - source_key) / 12)
    ratio = Fraction(rate / (sr * speed)).limit_denominator(1000)
    wave = wave[: round((seconds * speed + 2) * sr)]
    highpass = signal.butter(
        2, librosa.midi_to_hz(source_key) * 0.65, btype="highpass", fs=sr, output="sos"
    )
    wave = signal.sosfilt(highpass, wave, axis=0)

    # Trim room tone and long lead-ins without moving the MIDI attacks.
    block = round(sr * 0.005)
    frames = wave[: len(wave) // block * block].reshape(-1, block, 2)
    level = np.sqrt(np.mean(frames**2, axis=(1, 2)))
    onset = np.argmax(level > np.percentile(level, 95) * 0.24)
    start = max(0, onset - 1) * block
    wave = signal.resample_poly(
        wave[start:], ratio.numerator, ratio.denominator, axis=0
    )
    n = round(rate * seconds)
    wave = wave[:n]
    if len(wave) < n or np.any(np.std(wave, axis=0) < 1e-7):
        raise ValueError(f"Short or silent take at {path}")
    if seconds > 1:
        # Keep the motion within a bow stroke while taming long crescendos.
        power = ndimage.uniform_filter1d(np.mean(wave**2, axis=1), round(rate * 0.24))
        wave /= np.maximum(power, power.mean() * 0.08)[:, None] ** 0.32
    return wave / np.std(wave, axis=0)


def _loop(wave, rate):
    """Match both microphones at one splice, leaving the original attack intact."""
    start = round(rate * 0.85)
    fade = round(rate * 0.34)
    search = round(rate * 0.05)
    head = wave[start - fade : start]
    tail = wave[-fade - search :]
    corr = sum(signal.correlate(t, h, mode="valid") for t, h in zip(tail.T, head.T))
    end = len(wave) - search + int(np.argmax(corr))
    old = wave[end - fade : end]
    # Equal-power for independent players, constant gain for coherent bass.
    similarity = np.sum(old * head) / np.sqrt(np.sum(old**2) * np.sum(head**2))
    t = np.linspace(0, np.pi / 2, fade)[:, None]
    blend = old * np.cos(t) + head * np.sin(t)
    wave[end - fade : end] = blend / np.sqrt(1 + similarity * np.sin(2 * t))
    return np.vstack((wave[:end], wave[start : start + 64])), (start, end)


def _zone(
    wave, key, bounds, rate, level, pan, width, release, velocity=(0, 127), *, held=True
):
    # Bring out bow texture and the room captured by the stereo microphones.
    treble = signal.butter(2, 3500, btype="highpass", fs=rate, output="sos")
    wave += 1.45 * signal.sosfiltfilt(treble, wave, axis=0)
    mid = wave.mean(axis=1, keepdims=True)
    side = wave - mid
    wave = mid + side * min(1.85, 0.88 * np.std(mid) / max(np.std(side), 1e-9))
    zone = {
        "key": key,
        "range": bounds,
        "rate": rate,
        "velocity": velocity,
        "pan": pan,
        "width": width,
        "attack": 0.004 if held else 0.001,
        "release": release,
    }
    if held:
        wave, zone["loop"] = _loop(wave, rate)
    else:
        fade = round(rate * 0.04)
        wave[-fade:] *= np.cos(np.linspace(0, np.pi / 2, fade))[:, None] ** 2
    attack = round(rate * (0.016 if held else 0.002))
    wave[:attack] *= np.sin(np.linspace(0, np.pi / 2, attack))[:, None] ** 2
    zone["wave"] = wave * min(level / np.std(wave), 0.89 / np.max(np.abs(wave)))
    return zone


def low_strings_zones(rate):
    zones = []
    notes = ["G1", "B1", "D2", "F2", "A2", "C3", "E3", "G3"]
    for note, key, bounds in _ranges(notes, 36, 71):
        wave = _take(CELLO, note, 3, key, rate, 3.15)
        zones.append(_zone(wave, key, bounds, rate, 0.106, 40, 450, 0.42))
    return zones


def lead_zones(rate):
    zones = []
    # Horn doubles the lower violas. Violins take over in the upper octave.
    horns = {"B2": "C3", "D3": "C3", "F3": "C3", "A3": "D4"}
    for note, key, bounds in _ranges([*horns, "C4", "E4", "G4"], 52, 86):
        for vel, dynamic in [((0, 86), 1), ((87, 127), 2)]:
            wave = _take(VIOLA, note, dynamic, key, rate, 3.55)
            if note in horns:
                partner = horns[note]
                horn = 1 if partner == "D4" else dynamic * 2
                wave += 0.67 * _take(HORN, partner, horn, key, rate, 3.55)
                level = 0.125 if dynamic == 1 else 0.153
            else:
                wave += 1.25 * _take(VIOLIN, note, dynamic, key, rate, 3.55)
                level = 0.094 if dynamic == 1 else 0.110
            zones.append(_zone(wave, key, bounds, rate, level, -25, 470, 0.48, vel))
    return zones


def upper_strings_zones(rate):
    zones = []
    # Front-load a separate spiccato stroke. The bow underneath can carry
    # held notes past the end of the short sample.
    notes = ["F#3", "A3", "C4", "E4", "G4", "B4", "D5"]
    for note, key, bounds in _ranges(notes, 64, 96):
        wave = _take(VIOLIN, note, 2, key, rate, 1.65)
        stroke = _take(VIOLIN_SHORT, note, 2, key, rate, 0.38)
        stroke *= np.cos(np.linspace(0, np.pi / 2, len(stroke)))[:, None] ** 2
        wave[: len(stroke)] += 1.3 * stroke
        zones.append(_zone(wave, key, bounds, rate, 0.134, -80, 420, 0.23))
    return zones


def pulse_zones(rate):
    zones = []
    # Use different recorded strokes for the weak, passing and accented
    # sixteenths. Their velocity pattern already lives in the MIDI file.
    for note, key, bounds in _ranges(["B1", "D2", "F2", "A2"], 45, 60):
        for vel, dynamic, take in [
            ((0, 59), 1, 1),
            ((60, 71), 1, 2),
            ((72, 127), 2, 2),
        ]:
            wave = _take(CELLO_SHORT, note, dynamic, key, rate, 0.21, take)
            wave += 0.6 * _take(CELLO_PLUCK, note, dynamic, key, rate, 0.21, take)
            wave *= np.exp(-np.arange(len(wave)) / (0.073 * rate))[:, None]
            zones.append(
                _zone(wave, key, bounds, rate, 0.134, 80, 390, 0.06, vel, held=False)
            )
    return zones


def _with_sub(wave, key, rate, amount):
    # Keep a centered fundamental under the recorded attacks, including
    # the low C and D below the double bass's open E.
    hz = librosa.midi_to_hz(key)
    highpass = signal.butter(2, hz * 1.45, btype="highpass", fs=rate, output="sos")
    body = signal.sosfiltfilt(highpass, wave, axis=0)
    sub = np.sin(2 * np.pi * hz * np.arange(len(wave)) / rate)
    return body / np.std(body) + amount * sub[:, None]


def bass_zones(rate):
    zones = []
    for note, key, bounds in _ranges(BASS_NOTES, 24, 48):
        for vel, take in [((0, 79), 1), ((80, 103), 2), ((104, 127), 1)]:
            loud = vel[0] >= 104
            # Only the lower pitches have forte takes in this library.
            dynamic = 3 if loud and note in ("G0", "A#0", "C1", "E1") else 1
            wave = _take(PLUCK, note, dynamic, key, rate, 0.225, take)
            bow = _take(
                BOW, note, 3 if loud and key <= 40 else 1, key, rate, 0.225, take
            )
            wave = _with_sub(wave + 0.62 * bow, key, rate, 1.22)
            wave *= np.exp(-np.arange(len(wave)) / (0.106 * rate))[:, None]
            zones.append(
                _zone(
                    wave,
                    key,
                    bounds,
                    rate,
                    0.096 if loud else 0.106,
                    0,
                    285,
                    0.04,
                    vel,
                    held=False,
                )
            )
    return zones


def pedal_bass_zones(rate):
    zones = []
    for note, key, bounds in _ranges(("E0", *BASS_NOTES), 20, 48):
        wave = _take(BASS, note, 1, key, rate, 3.25)
        wave = _with_sub(wave, key, rate, 2.6)
        zones.append(_zone(wave, key, bounds, rate, 0.147, 0, 220, 0.26))
    return zones
