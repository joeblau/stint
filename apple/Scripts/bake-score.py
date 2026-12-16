# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = [
#   "basic-pitch[onnx]==0.4.0", "demucs>=4.0,<5", "torch==2.6.0", "torchaudio==2.6.0",
#   "numpy<2", "setuptools<81", "scipy", "mido", "librosa>=0.11", "soundfile",
# ]
# ///
"""Convert the first music stream to a multitrack score and a matched SoundFont.
Run uv run apple/Scripts/bake-score.py path/to/hz.mp4 --f1-theme
before xcodegen generate.
The source and the intermediate stems stay outside the app.
"""

import argparse
import os
import random
import subprocess
import tempfile
from pathlib import Path

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

import librosa
import mido
import numpy as np
import soundfile as sf
import torch
from basic_pitch import ICASSP_2022_MODEL_PATH
from basic_pitch.inference import Model, predict
from demucs.apply import apply_model
from demucs.pretrained import get_model
from scipy import signal
from score_articulation import held_zone, recover_holds
from score_bank import bank
from score_theme import (
    BPM,
    PHRASE_SECONDS,
    build_f1_theme_parts,
    build_pump_expression,
    fft_crossover,
)

SR = 44100
ANALYSIS_SR = 22050
PPQ = 960
DEST = Path(__file__).resolve().parents[1] / "Stint/Resources/Audio"


def decode(source, rate, channels, start=0, stop=None):
    raw = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-ss",
            str(start),
            "-i",
            str(source),
            *(["-t", str(stop - start)] if stop is not None else []),
            "-map",
            "0:a:0",
            "-vn",
            "-ar",
            str(rate),
            "-ac",
            str(channels),
            "-f",
            "f32le",
            "pipe:1",
        ],
        stdout=subprocess.PIPE,
        check=True,
    )
    return np.frombuffer(raw.stdout, dtype="<f4").reshape(-1, channels)


def phrase_starts(source, seconds):
    """Locate repeated audio independently to avoid drift from small splice offsets."""
    rate = 8000
    audio = decode(source, rate, 1).ravel()
    period = round(seconds * rate)
    margin = min(rate, period // 12)
    if margin <= 0 or 4 * period > len(audio):
        raise ValueError("Expected at least four copies of the phrase.")
    # Exclude crossfades at both ends of each repetition.
    template = audio[2 * margin : period - 2 * margin]
    norm = np.linalg.norm(template)
    starts = [0.0]
    while True:
        center = round(starts[-1] * rate) + period
        window = audio[center + margin : center + period - margin]
        if len(window) < len(template):
            break
        correlation = signal.correlate(window, template, mode="valid", method="fft")
        peak = np.argmax(correlation)
        scale = norm * np.linalg.norm(window[peak : peak + len(template)])
        if scale == 0 or correlation[peak] / scale < 0.94:
            break
        starts.append((center + peak - margin) / rate)
    if len(starts) < 4:
        raise ValueError("Could not verify the requested phrase length.")
    print(f"Found {len(starts)} passes through the opening phrase.")
    return starts


def expand_notes(notes, starts):
    """Keep the intro and final pass intact, repeating only the middle performance."""
    first, second, third = starts[:3]
    body = [event for event in notes if second <= event[0] < third]
    expanded = [event for event in notes if first <= event[0] < second]
    for offset in starts[1:-1]:
        for on, off, key, velocity in body:
            expanded.append(
                (offset + on - second, offset + off - second, key, velocity)
            )
    shift = starts[-1] - third
    expanded.extend(
        (on + shift, off + shift, key, velocity)
        for on, off, key, velocity in notes
        if on >= third
    )
    return expanded


def isolate(source, starts=None):
    if starts:
        audio = np.concatenate(
            (
                decode(source, SR, 2, stop=starts[2]),
                decode(source, SR, 2, start=starts[-1]),
            )
        )
    else:
        audio = decode(source, SR, 2)
    wav = torch.tensor(audio.T)
    mean, scale = wav.mean(0).mean(), wav.mean(0).std()
    if len(audio) < SR or not scale > 1e-6:
        raise ValueError("Choose a recording with audible music.")
    random.seed(19)
    torch.manual_seed(19)
    model = get_model("htdemucs").eval()
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    with torch.no_grad():
        stems = (
            apply_model(
                model,
                ((wav - mean) / scale)[None],
                device=device,
                shifts=1,
                split=True,
                overlap=0.25,
                progress=True,
            )[0].cpu()
            * scale
            + mean
        )
    # Preserve full 44.1 kHz stereo (N, 2) stems for crisp SoundFont rendering.
    return {name: stem.T for name, stem in zip(model.sources, stems.numpy())}


def _to_mono_analysis(stereo):
    mono = stereo.mean(axis=1) if stereo.ndim == 2 else stereo
    return signal.resample_poly(mono, 1, 2)


def transcribe(model, samples, folder, low, high):
    """Keep real onset and release times, and measure dynamics on the source stem."""
    tmp = folder / "instrument.wav"
    sf.write(tmp, samples, ANALYSIS_SR, subtype="FLOAT")
    _, _, notes = predict(
        tmp,
        model,
        onset_threshold=0.37,
        frame_threshold=0.22,
        minimum_note_length=82,
        minimum_frequency=low,
        maximum_frequency=high,
    )
    notes = sorted(notes, key=lambda note: note[0])
    events = []
    peak = max(np.percentile(np.abs(samples), 99.9), 0.0001)
    for start, stop, key, confidence, _ in notes:
        start = max(0, float(start))
        stop = min(len(samples) / ANALYSIS_SR, float(stop))
        if stop - start < 0.085 or confidence < 0.19:
            continue
        cut = samples[
            int(start * ANALYSIS_SR) : int(min(stop, start + 0.33) * ANALYSIS_SR)
        ]
        strength = min(1, np.sqrt(np.mean(cut**2)) * 3 / peak)
        if strength < 0.026:
            continue
        velocity = round(24 + 87 * np.sqrt(strength * min(1, 1.65 * confidence)))
        events.append((start, stop, int(key), velocity))
    return events


def sample_zones(samples, events, level, pan, release):
    """Use separate soft and accented takes when there are enough of both."""
    zones = []
    for key in sorted({e[2] for e in events}):
        takes = [e for e in events if e[2] == key]
        split = int(np.median([e[3] for e in takes]))
        soft = [e for e in takes if e[3] < split]
        loud = [e for e in takes if e[3] >= split]
        if min(len(soft), len(loud)) < 8:
            zones.append(sustained_zone(samples, key, takes, level, pan, release))
            continue
        for group, bounds in [(soft, (0, split - 1)), (loud, (split, 127))]:
            zone = sustained_zone(
                samples, key, group, level, pan, release, soft=group is soft
            )
            zones.append(dict(zone, velocity=bounds))
    return zones


def sustained_zone(samples, key, events, level, pan, release, soft=False):
    """Use the strongest sustained partials of a pitch to voice its sampler key."""
    f0 = 440 * 2 ** ((key - 69) / 12)
    harmonics = np.arange(1, min(64, int(9400 / f0) + 1))
    ranked = sorted(events, key=lambda e: e[3] * min(0.55, e[1] - e[0]), reverse=True)[
        :7
    ]
    spectra = []
    for start, stop, _, _ in ranked:
        region = samples[
            int(start * ANALYSIS_SR) : int(min(stop, start + 0.55) * ANALYSIS_SR)
        ]
        spectrum = np.abs(np.fft.rfft(region * np.hanning(len(region)), n=16384))
        freq = np.fft.rfftfreq(16384, 1 / ANALYSIS_SR)
        spectra.append(
            [
                np.max(spectrum[np.abs(freq - f) <= max(3, f * 0.008)])
                for f in harmonics * f0
            ]
        )
    weights = np.median(spectra, axis=0)
    weights[0] = max(weights[0], weights.max() * 0.55, 1e-7)
    weights = np.minimum(weights, weights[0] * 2.4 / harmonics**0.65)
    weights *= 1 + 0.55 * np.minimum(1, harmonics * f0 / 3500)
    periods = max(1, round(f0 * 0.9))
    length = round(periods * ANALYSIS_SR / f0)
    phase = np.arange(length) * 2 * np.pi / length
    rng = np.random.default_rng(key)
    wave = np.zeros(length)
    for h, weight in zip(harmonics, weights):
        offset = 0 if key < 46 else max(1, round(h * periods * 0.002))
        fundamental = periods * h * phase + rng.uniform(0, 2 * np.pi)
        wave += weight * (
            np.sin(fundamental)
            + 0.27 * np.sin(fundamental + offset * phase)
            + 0.19 * np.sin(fundamental - offset * phase)
        )
    wave *= min(level / (np.std(wave) + 1e-10), 0.95 / (np.max(abs(wave)) + 1e-10))

    def articulation(event):
        pos = round(event[0] * ANALYSIS_SR)
        window = samples[pos : pos + round(0.125 * ANALYSIS_SR)]
        tone = abs(
            np.dot(window, np.exp(-2j * np.pi * f0 * np.arange(len(window)) / ANALYSIS_SR))
        )
        brightness = max(1e-8, np.std(np.diff(window)))
        return tone * brightness ** (-0.45 if soft else 0.5)

    start = round(max(events, key=articulation)[0] * ANALYSIS_SR)
    attack = samples[start : start + round(0.32 * ANALYSIS_SR)]
    frequencies = np.fft.rfftfreq(len(attack), 1 / ANALYSIS_SR)
    nearest = np.rint(frequencies / f0)
    width = np.minimum(0.36 * f0, 10 + frequencies * 0.012)
    mask = np.exp(-0.5 * ((frequencies - nearest * f0) / width) ** 2)
    mask[nearest < 1] = 0
    mask *= 1 + np.minimum(1, (frequencies / 2600) ** 1.5)
    if key < 46:
        mask *= 1 + np.minimum(1, frequencies / 850)
    if soft:
        mask /= 1 + frequencies / 2000
    attack = np.fft.irfft(np.fft.rfft(attack) * mask, n=len(attack))
    attack *= min(level / (np.std(attack) + 1e-8), 0.94 / (np.max(abs(attack)) + 1e-8))
    fade = np.sin(np.clip(np.linspace(-0.75, np.pi / 2, len(attack)), 0, None)) ** 2
    prefix = len(attack) + 64
    wave = np.pad(wave, (prefix, 64), mode="wrap")
    wave[: len(attack)] = attack * (1 - fade) + wave[: len(attack)] * fade
    return {
        "key": key,
        "rate": ANALYSIS_SR,
        "wave": wave,
        "loop": (prefix, prefix + length),
        "pan": pan,
        "attack": 0.006 if key < 46 else 0.016,
        "release": release,
    }


def percussion(samples, rate=SR):
    """Detect percussion hits without double-triggering kick decays, preserving stereo."""
    stereo = samples if samples.ndim == 2 else np.column_stack((samples, samples))
    mono = stereo.mean(axis=1)
    hop = max(128, round(rate * 0.0058))
    n_fft = 2048 if rate >= 40000 else 1024
    spec = np.abs(librosa.stft(mono, n_fft=n_fft, hop_length=hop))
    frequencies = librosa.fft_frequencies(sr=rate, n_fft=n_fft)
    candidates = []
    # Require >= 220ms between low-end kicks so sub decay lobes never double-trigger.
    bands = [
        (36, 30, 155, 0.22),
        (38, 180, 2300, 0.14),
        (42, 4800, min(16000, rate * 0.45), 0.10),
    ]
    for key, lo, hi, min_gap in bands:
        band = spec[(frequencies >= lo) & (frequencies < hi)]
        if len(band) == 0:
            continue
        flux = np.maximum(0, np.diff(band, axis=1, prepend=0)).mean(axis=0)
        if flux.max() < 1e-4:
            continue
        peaks, _ = signal.find_peaks(
            flux,
            distance=max(1, int(min_gap * rate / hop)),
            prominence=np.percentile(flux, 98) * 0.48,
            height=max(np.percentile(flux, 88), flux.max() * 0.065),
        )
        candidates.extend(
            (max(0, idx * hop - round(0.006 * rate)), key, float(flux[idx]))
            for idx in peaks
        )

    # Merge near-simultaneous band peaks (within 55ms) so flams never split into two hits.
    groups = []
    for start, key, score in sorted(candidates):
        if not groups or start - groups[-1][0] > 0.055 * rate:
            groups.append([start, {}, score])
        prev = groups[-1][1].get(key, 0.0)
        if score > prev:
            groups[-1][1][key] = score
    high = signal.sosfilt(
        signal.butter(3, 1150, fs=rate, btype="highpass", output="sos"), mono
    )
    strikes = []
    for start, key_scores, _ in groups:
        attack = slice(start, start + round(0.105 * rate))
        body = np.std(mono[attack])
        crack = np.std(high[attack])
        strikes.append((start, min(key_scores), body, crack))

    # Suppress any weaker secondary kick within 220ms of a stronger kick.
    cleaned = []
    for strike in strikes:
        start, key, body, crack = strike
        if key == 36 and cleaned:
            prev_kicks = [i for i, s in enumerate(cleaned) if s[1] == 36]
            if prev_kicks:
                last_i = prev_kicks[-1]
                if start - cleaned[last_i][0] < 0.22 * rate:
                    if body > cleaned[last_i][2] * 1.15:
                        cleaned[last_i] = strike
                    continue
        cleaned.append(strike)

    accents = [crack / max(body, 1e-6) for _, key, body, crack in cleaned if key == 36]
    threshold = np.percentile(accents, 25) * 1.65 if accents else np.inf
    hits = {}
    for start, key, body, crack in cleaned:
        if key == 36 and crack > threshold * body:
            hits.setdefault(35, []).append((start, body))
            hits.setdefault(38, []).append((start, crack))
        else:
            hits.setdefault(key, []).append((start, body if key == 36 else crack))

    events, zones = [], []
    for key, notes in sorted(hits.items()):
        tail = 0.38 if key != 42 else 0.16
        scale = max(1e-6, np.percentile([strength for _, strength in notes], 90))
        for start, strength in notes:
            velocity = round(120 * np.sqrt(min(1, strength / scale)))
            if velocity > 15:
                events.append((start / rate, start / rate + tail, key, velocity))
        start, _ = min(notes, key=lambda note: abs(note[1] - scale))
        audio = stereo[start : start + round(rate * tail)].copy()
        if len(audio) < 64:
            events = [e for e in events if e[2] != key]
            continue
        if key == 35:
            audio, _ = fft_crossover(audio, 210.0, rate)
        elif key == 38:
            _, audio = fft_crossover(audio, 210.0, rate)
        elif key == 42:
            _, audio = fft_crossover(audio, 4200.0, rate)
        fade = len(audio) // 3
        audio[-fade:] *= (np.cos(np.linspace(0, np.pi / 2, fade)) ** 2)[:, None]
        level = {35: 0.72, 36: 0.75, 38: 0.76, 42: 0.24}[key]
        audio *= level / max(1e-6, np.max(np.abs(audio)))
        zones.append(
            {
                "key": key,
                "rate": rate,
                "wave": audio,
                "pan": 75 if key == 42 else 0,
                "width": 340 if key in (38, 42) else 90,
                "release": 0.06,
            }
        )
    return events, zones


def final_expression(samples, duration, rate=SR):
    """Follow the recording's fade even when the last notes are held."""
    mono = samples.mean(axis=1) if samples.ndim == 2 else samples
    block = rate // 4
    levels = np.std(mono[: len(mono) // block * block].reshape(-1, block), axis=1)
    reference = max(1e-7, np.percentile(levels, 75) * 0.6)
    envelope = np.maximum.accumulate(levels[::-1])[::-1]
    positions = duration - (len(envelope) - np.arange(len(envelope)) - 0.5) * block / rate
    values = np.sqrt(np.minimum(1, envelope / reference))
    times = np.arange(max(0, duration - 25), duration, 0.05)
    points = np.rint(np.interp(times, positions, values) * 127)
    changes = np.diff(points, prepend=127) != 0
    return [(0, 127)] + [(t, int(v)) for t, v in zip(times[changes], points[changes])]


def write_score(parts, duration, tempo, folder, expression, pump_expression=None):
    midi = mido.MidiFile(type=1, ticks_per_beat=PPQ)

    def ticks(seconds):
        return round(mido.second2tick(seconds, PPQ, tempo))

    end = ticks(duration)
    # A named conductor adds an unwanted sampler track in AVAudioSequencer.
    conductor = midi.add_track()
    conductor.append(mido.MetaMessage("set_tempo", tempo=tempo))
    conductor.append(mido.MetaMessage("time_signature", numerator=4, denominator=4))
    conductor.append(mido.MetaMessage("end_of_track", time=end))
    patches = []
    for name, program, notes, zones in parts:
        if not notes:
            continue
        channel = 9 if name == "Percussion" else len(patches)
        track = midi.add_track(name)
        track.append(mido.Message("program_change", program=program, channel=channel))
        patches.append((name, zones))
        expr = (
            pump_expression
            if pump_expression is not None
            and name in ("Low strings", "Lead", "Pedal bass")
            else expression
        )
        commands = [(ticks(time), -1, 11, value) for time, value in expr]
        advance = {
            "Bass": 0.002,
            "Low strings": 0.022,
            "Lead": 0.016,
            "Pulse": 0.003,
            "Upper strings": 0.008,
            "Pedal bass": 0.012,
        }.get(name, 0.0)
        following = {}
        for start, stop, key, velocity in sorted(notes, reverse=True):
            # Close a retriggered key before its next attack.
            on = ticks(max(0, start - advance))
            off = min(ticks(stop), following.get(key, end))
            if off <= on:
                continue
            commands.extend([(on, 1, key, velocity), (off, 0, key, 0)])
            following[key] = on
        previous = 0
        for tick, on, key, velocity in sorted(commands):
            if on == -1:
                message = mido.Message(
                    "control_change", channel=channel, control=key, value=velocity
                )
            else:
                message = mido.Message(
                    "note_on" if on else "note_off",
                    channel=channel,
                    note=key,
                    velocity=velocity,
                )
            message.time = tick - previous
            track.append(message)
            previous = tick
        track.append(mido.MetaMessage("end_of_track", time=end - previous))
        print(
            f"{name}: {(len(commands) - len(expr)) // 2} notes, {len(zones)} zones"
        )
    if not any(program for _, program, notes, _ in parts if notes):
        raise ValueError("No pitched notes detected")
    midi.save(folder / "StintGrid.mid")
    bank(patches, folder / "StintGrid.sf2")


def held_zones(samples, events, level, pan, release, *, fundamental_only=False):
    return [
        held_zone(
            samples,
            ANALYSIS_SR,
            key,
            [e for e in events if e[2] == key],
            level,
            pan,
            release,
            fundamental_only=fundamental_only,
        )
        for key in sorted({e[2] for e in events})
    ]


def arrange(stems, folder, starts=None, f1_theme=False):
    pitched_st = stems["other"] + stems["vocals"]
    drums_st = stems["drums"]
    bass_st = stems["bass"]
    duration = len(pitched_st) / SR
    pitched_mono = _to_mono_analysis(pitched_st)
    drums_mono = _to_mono_analysis(drums_st)
    bass_mono = _to_mono_analysis(bass_st)

    rhythm = (
        drums_mono if np.std(drums_mono) > 0.03 * np.std(pitched_mono) else pitched_mono
    )
    _tempo, beats = librosa.beat.beat_track(
        y=rhythm, sr=ANALYSIS_SR, hop_length=256, units="time"
    )
    bpm = (
        round(60 * (len(beats) - 1) / (beats[-1] - beats[0]), 2)
        if len(beats) > 3
        else 120
    )
    if f1_theme:
        if not starts or abs(bpm - BPM) > 1:
            raise ValueError(
                "The F1 arrangement requires the extended 110 BPM recording."
            )
        bpm = BPM
        full_duration = duration + (starts[-1] - starts[2])
        print(f"{duration:.2f}s compact -> {full_duration:.2f}s, {bpm:.2f} bpm")
        parts = build_f1_theme_parts(stems, SR, starts)
        expression = final_expression(
            pitched_st + bass_st + drums_st, full_duration, rate=SR
        )
        pump = build_pump_expression(expression, starts)
        write_score(parts, full_duration, mido.bpm2tempo(bpm), folder, expression, pump)
        return

    print(f"{duration:.2f}s, {bpm:.2f} bpm")
    model = Model(ICASSP_2022_MODEL_PATH.with_name("nmp.onnx"))
    notes = transcribe(model, pitched_mono, folder, 45, 2050)
    lows = (
        transcribe(model, bass_mono, folder, 29, 170)
        if np.std(bass_mono) > 0.025 * np.std(pitched_mono)
        else []
    )
    notes, held = recover_holds(pitched_mono, ANALYSIS_SR, notes)
    parts = []
    for name, program, events, samples, level, pan, release in [
        ("Bass", 38, lows, bass_mono, 0.195, 0, 0.075),
        ("Low strings", 48, [e for e in notes if e[2] < 58], pitched_mono, 0.116, -70, 0.24),
        (
            "Lead",
            61,
            held + [e for e in notes if e[2] >= 58 and e[1] - e[0] >= 0.32],
            pitched_mono,
            0.132,
            55,
            0.28,
        ),
        (
            "Pulse",
            45,
            [e for e in notes if e[2] >= 58 and e[1] - e[0] < 0.32],
            pitched_mono,
            0.11,
            85,
            0.08,
        ),
    ]:
        build_zones = held_zones if name == "Lead" else sample_zones
        zones = build_zones(samples, events, level, pan, release)
        parts.append((name, program, events, zones))
    if np.std(drums_mono) > 0.018 * np.std(pitched_mono):
        parts.append(("Percussion", 0, *percussion(drums_st, rate=SR)))
    if starts:
        duration += starts[-1] - starts[2]
        parts = [
            (name, program, expand_notes(notes, starts), zones)
            for name, program, notes, zones in parts
        ]
    expression = final_expression(pitched_st + bass_st + drums_st, duration, rate=SR)
    write_score(parts, duration, mido.bpm2tempo(bpm), folder, expression)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("source", type=Path)
    cli.add_argument("--output", type=Path, default=DEST)
    arrangement = cli.add_mutually_exclusive_group()
    arrangement.add_argument(
        "--phrase-seconds",
        type=float,
        help="Verify and transcribe repeated opening passages once.",
    )
    arrangement.add_argument(
        "--f1-theme",
        action="store_true",
        help="Use the 110 BPM string and bass parts for the extended F1 recording.",
    )
    args = cli.parse_args()
    if args.f1_theme:
        args.phrase_seconds = PHRASE_SECONDS
    with tempfile.TemporaryDirectory() as work:
        directory = Path(work)
        starts = (
            phrase_starts(args.source, args.phrase_seconds)
            if args.phrase_seconds
            else None
        )
        arrange(isolate(args.source, starts), directory, starts, args.f1_theme)
        args.output.mkdir(parents=True, exist_ok=True)
        for ext in ("mid", "sf2"):
            file = directory / f"StintGrid.{ext}"
            (args.output / file.name).write_bytes(file.read_bytes())
