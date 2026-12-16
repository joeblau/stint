"""Performance notes, percussion alignment and instrument assignments for the F1 score."""

import librosa
import numpy as np
from scipy import signal
from score_instruments import (
    bass_zones,
    lead_zones,
    low_strings_zones,
    pedal_bass_zones,
    pulse_zones,
    upper_strings_zones,
)

BPM = 110
BEAT = 60 / BPM
EIGHTH = BEAT / 2
SIXTEENTH = BEAT / 4
PICKUP_SECONDS = 0.9825
PHRASE_BEATS = 80
# The edits in the extended recording are a few milliseconds short of 20 bars.
PHRASE_SECONDS = 43.632

# Bass pedal, lower octave when present, and upper-string entries at the
# indicated eighths. The independent sustained lead continues over the rests.
EIGHTHS = (2, 3, 5, 6, 7)
BARS = (
    ("D2", "D1", "C5  D5  -   C5  B4"),
    ("D2", "D1", "C5  D5  C5  B4  G4"),
    ("A1", None, "B4  C5  -   C5  B4"),
    ("A1", None, "B4  C5  C5  B4  G4"),
    ("C2", "C1", "B4  C5  -   C5  B4"),
    ("C2", "C1", "B4  C5  C5  B4  G4"),
    ("G1", None, "C5  D5  -   C5  B4"),
    ("G1", None, "C5  D5  C5  B4  G4"),
    ("Bb1", None, "C#5 D5  -   D5  C#5"),
    ("Bb1", None, "C#5 D5  F5  E5  A4"),
    ("D2", "D1", "E5  F5  -   F5  E5"),
    ("D2", "D1", "E5  F5  E5  C5  A4"),
    ("Bb1", None, "C#5 D5  -   D5  C#5"),
    ("Bb1", None, "C#5 D5  F5  E5  A4"),
    ("D2", "D1", "E5  F5  -   F5  E5"),
    ("D2", "D1", "E5  F5  F5  E5  D5"),
    ("G1", None, "C#5 D5  -   D5  C#5"),
    ("A1", None, "C#5 D5  -   E5  C#5"),
    ("Bb1", None, "C#5 D5  -   D5  C#5"),
    ("C2", None, "-   -   -   -   -"),
)

# Per-bar chord color for the 16th-note bass bounce (+third/9th) and low-string bed.
BAR_HARMONY = (
    (3, ("D3", "A3", "F3")),
    (2, ("D3", "A3", "F3")),
    (3, ("A2", "E3", "C4")),
    (3, ("A2", "E3", "C4")),
    (4, ("C3", "E3", "G3")),
    (4, ("C3", "E3", "G3")),
    (4, ("G2", "D3", "B3")),
    (4, ("G2", "D3", "B3")),
    (4, ("Bb2", "F3", "D4")),
    (4, ("Bb2", "F3", "D4")),
    (3, ("D3", "A3", "F3")),
    (3, ("D3", "A3", "F3")),
    (4, ("Bb2", "F3", "D4")),
    (4, ("Bb2", "F3", "D4")),
    (3, ("D3", "A3", "F3")),
    (2, ("D3", "A3", "F3")),
    (3, ("G2", "D3", "Bb3")),
    (4, ("A2", "E3", "A3")),
    (4, ("Bb2", "F3", "D4")),
    (4, ("C3", "G3", "C4")),
)

# Soaring lead melody over the 20-bar main theme:
# (start_beat, duration_beats, main_note, octave_note, vel_main, vel_oct).
# Velocities >= 87 trigger the stronger horn and string takes.
THEME_LEAD = (
    (0.0, 4.0, "D4", "D5", 98, 74),
    (4.0, 2.0, "A4", "A5", 108, 86),
    (6.0, 2.0, "D4", "D5", 112, 84),
    (8.0, 8.0, "E4", "E5", 110, 86),
    (16.0, 4.0, "C4", "C5", 98, 78),
    (20.0, 2.0, "G4", "G5", 106, 80),
    (22.0, 2.0, "C4", "C5", 112, 84),
    (24.0, 8.0, "D4", "D5", 112, 84),
    (32.0, 6.0, "D4", "D5", 114, 92),
    (38.0, 2.0, "E4", "E5", 112, 90),
    (40.0, 4.0, "D4", "D5", 110, 90),
    (44.0, 2.0, "F4", "F5", 116, 92),
    (46.0, 2.0, "E4", "E5", 108, 88),
    (48.0, 6.0, "D4", "D5", 114, 94),
    (54.0, 2.0, "E4", "E5", 110, 92),
    (56.0, 4.0, "D4", "D5", 112, 94),
    (60.0, 2.0, "A4", "A5", 116, 94),
    (62.0, 2.0, "D4", "D5", 110, 90),
    (64.0, 4.0, "D4", "D5", 116, 96),
    (68.0, 2.0, "D4", "D5", 116, 96),
    (70.0, 2.0, "E4", "E5", 118, 98),
    (72.0, 4.0, "D4", "D5", 118, 98),
    (76.0, 2.0, "F4", "F5", 118, 98),
    (78.0, 2.0, "E4", "E5", 118, 98),
)

# Sweeping orchestral outro chords relative to the end of the final pass (seconds).
OUTRO_CHORDS = (
    (11.5, 14.8, ("D1", "D2"), ("D3", "F3", "A3"), 66),
    (14.8, 15.8, ("E1", "E2"), ("D3", "A3"), 72),
    (15.8, 20.2, ("F1", "F2"), ("D3", "A3"), 74),
    (20.2, 23.4, ("G1", "G2"), ("D3", "B3"), 70),
    (23.4, 24.6, ("A1",), ("D3", "A3"), 74),
    (24.6, 29.0, ("Bb1", "Bb2"), ("D3", "F3", "A3"), 76),
    (29.0, 32.2, ("D1", "D2"), ("D3", "F3", "A3"), 78),
    (32.2, 33.2, ("E1", "E2"), ("E3", "G3", "D4"), 80),
    (33.2, 37.6, ("F1", "F2"), ("D3", "A3", "D4"), 84),
    (37.6, 41.0, ("G1", "G2"), ("D3", "B3", "G4"), 82),
    (41.0, 42.0, ("A1",), ("D3", "A3", "C4"), 80),
    (42.0, 47.4, ("Bb1", "Bb2"), ("D3", "F3", "A3"), 84),
    (47.4, 60.5, ("D1", "D2"), ("D3", "A3", "D4"), 62),
)

# Outro melody stays cleanly in the velvety orchestral horn/strings velocity layer (<= 85).
OUTRO_MELODY = (
    (11.5, 13.0, "C4", None, 60, 0),
    (13.0, 13.8, "D4", None, 66, 0),
    (13.8, 14.5, "F4", None, 72, 0),
    (14.5, 18.2, "D4", None, 72, 0),
    (18.2, 19.0, "A4", None, 75, 0),
    (19.0, 20.2, "D4", None, 70, 0),
    (20.2, 22.4, "C4", None, 64, 0),
    (22.4, 23.4, "B3", None, 64, 0),
    (23.4, 27.2, "D4", None, 72, 0),
    (27.2, 27.9, "E4", None, 74, 0),
    (27.9, 28.6, "D4", None, 70, 0),
    (28.6, 29.0, "C4", None, 64, 0),
    (29.0, 30.0, "C4", None, 66, 0),
    (30.0, 31.0, "D4", "D5", 76, 56),
    (31.0, 32.0, "F4", "F5", 82, 62),
    (32.0, 35.3, "D4", "D5", 78, 60),
    (35.3, 36.3, "A4", "A5", 84, 66),
    (36.3, 37.6, "D4", "D5", 78, 60),
    (37.6, 38.4, "C4", None, 68, 0),
    (38.4, 39.8, "D4", "D5", 76, 58),
    (39.8, 40.5, "B4", None, 80, 0),
    (40.5, 41.0, "C5", None, 76, 0),
    (41.0, 44.2, "D4", "D5", 80, 62),
    (44.2, 45.0, "F4", "F5", 84, 66),
    (45.0, 45.5, "E4", "E5", 80, 62),
    (45.5, 46.0, "D4", "D5", 78, 60),
    (46.0, 46.5, "C4", "C5", 72, 54),
    (46.5, 47.4, "D4", "D5", 70, 52),
    (47.4, 56.0, "D4", "D5", 56, 44),
)

# Preserve the gain of the original percussion stem.
MASTER_HEADROOM = 0.76


def _note(name):
    return int(librosa.note_to_midi(name))


def theme_bars(starts):
    for offset in starts[:3]:
        for i, (root, lower, phrase) in enumerate(BARS):
            downbeat = offset + PICKUP_SECONDS + i * 4 * BEAT
            yield downbeat, root, lower, phrase.split()


def string_note(samples, rate, start, key, eighths):
    """Use the fundamental in the recording to determine attack and release."""
    fundamental = librosa.midi_to_hz(key)
    levels = []
    for step in range(2 * eighths):
        pos = start + step * BEAT / 4
        cut = samples[round(pos * rate) : round((pos + BEAT / 4) * rate)]
        if len(cut) < 2:
            return None
        phase = 2 * np.pi * fundamental * np.arange(len(cut)) / rate
        amplitude = abs(np.dot(cut * np.hanning(len(cut)), np.exp(-1j * phase)))
        levels.append(amplitude * 2 / len(cut))
    strength = max(levels[:2])
    if strength < 0.0075:
        return None
    length = 2
    while length < len(levels) and levels[length] > strength * 0.34:
        length += 1
    stop = start + length * BEAT / 4 - 0.018
    velocity = round(np.clip(80 * (strength / 0.022) ** 0.40, 50, 102))
    if key == 73:  # Keep passing C#5 crisp and subtle against Bb harmonies.
        velocity = min(velocity, 74)
        stop = min(stop, start + EIGHTH * 0.85)
    return start, stop, key, velocity


def theme_strings(samples, rate, events, starts):
    line = []
    for downbeat, _, _, phrase in theme_bars(starts):
        entries = [
            (step, _note(name))
            for step, name in zip(EIGHTHS, phrase, strict=True)
            if name != "-"
        ]
        for i, (step, key) in enumerate(entries):
            next_step = entries[i + 1][0] if i + 1 < len(entries) else 8
            note = string_note(
                samples, rate, downbeat + step * EIGHTH, key, next_step - step
            )
            if note is not None:
                line.append(note)

    def replaced(event):
        a, b, key, _ = event
        return b - a < 0.32 and any(
            k == key and a < stop and b > start - 0.03 for start, stop, k, _ in line
        )

    return [e for e in events if not replaced(e)], line


def theme_bass(events, starts):
    """Separate the low pedal from the faster bass attacks above it."""
    pedals = []
    for start, root, lower, _ in theme_bars(starts):
        end = start + 4 * BEAT - 0.02
        pedals.append((start, end, _note(root), 76))
        if lower:
            pedals.append((start, end, _note(lower), 82))
    rhythm = []
    for a, b, key, velocity in events:
        if any(
            k == key and start - 0.045 <= a < end + 0.02 for start, end, k, _ in pedals
        ):
            if key < 30:
                continue
            velocity = round(velocity * (0.82 if key in (31, 38) else 0.91))
        rhythm.append((a, b, key, velocity))
    return rhythm, pedals


def fft_crossover(stereo, cutoff_hz, rate):
    """Linear-phase complementary low/high split so low + high reconstructs stereo."""
    n = len(stereo)
    freqs = np.fft.rfftfreq(n, 1.0 / rate)
    bw = max(25.0, cutoff_hz * 0.18)
    hi_mask = 1.0 / (1.0 + np.exp(-(freqs - cutoff_hz) / bw))
    lo_mask = 1.0 - hi_mask
    spec = np.fft.rfft(stereo, axis=0)
    if stereo.ndim == 2:
        lo_mask, hi_mask = lo_mask[:, None], hi_mask[:, None]
    return (
        np.fft.irfft(spec * lo_mask, n=n, axis=0),
        np.fft.irfft(spec * hi_mask, n=n, axis=0),
    )


def _extract_stereo_hit(drums_stereo, rate, center_sec, dur_sec, pre_ms=2.0):
    dm = drums_stereo.mean(axis=1) if drums_stereo.ndim == 2 else drums_stereo
    search_lo = max(0, int((center_sec - 0.035) * rate))
    search_hi = min(len(dm), int((center_sec + 0.035) * rate))
    seg = np.abs(dm[search_lo:search_hi])
    pk_i = int(np.argmax(seg))
    on_i = int(np.argmax(seg > 0.18 * seg[pk_i]))
    start = max(0, search_lo + on_i - int(pre_ms * 0.001 * rate))
    end = min(len(drums_stereo), start + int(dur_sec * rate))
    hit = drums_stereo[start:end].copy()
    if hit.ndim == 1:
        hit = np.column_stack((hit, hit))
    fi = min(int(0.001 * rate), len(hit) // 8)
    if fi > 0:
        hit[:fi] *= np.linspace(0, 1, fi)[:, None]
    fo = len(hit) // 3
    if fo > 0:
        hit[-fo:] *= (np.cos(np.linspace(0, np.pi / 2, fo)) ** 2)[:, None]
    return hit


def build_f1_percussion(drums_stereo, rate, starts):
    """Extract clean stereo drum hits and lock percussion strictly to the 110 BPM grid."""
    if drums_stereo.ndim == 1:
        drums_stereo = np.column_stack((drums_stereo, drums_stereo))

    kick_cands = [
        _extract_stereo_hit(drums_stereo, rate, PICKUP_SECONDS + (bar * 4 + 2) * BEAT, 0.34)
        for bar in range(1, 8)
    ]
    kick_36 = sorted(kick_cands, key=lambda h: np.std(h))[len(kick_cands) // 2]
    kick_36 *= (0.96 * MASTER_HEADROOM) / max(1e-6, np.max(np.abs(kick_36)))

    sn_cands = [
        _extract_stereo_hit(drums_stereo, rate, PICKUP_SECONDS + (bar * 4 + 1) * BEAT, 0.36)
        for bar in range(1, 8)
    ]
    beat2_hit = sorted(sn_cands, key=lambda h: np.std(h))[len(sn_cands) // 2]
    kick_35, snare_38 = fft_crossover(beat2_hit, 190.0, rate)
    scale_24 = (0.94 * MASTER_HEADROOM) / max(1e-6, np.max(np.abs(beat2_hit)))
    kick_35 *= scale_24
    snare_38 = np.clip(snare_38 * scale_24 * 1.24, -0.96, 0.96)

    hh_cands = []
    for bar in range(13, 18):
        for b in (0, 2):
            t0 = PICKUP_SECONDS + (bar * 4 + b + 0.5) * BEAT
            raw = drums_stereo[int((t0 - 0.004) * rate) : int((t0 + 0.15) * rate)].copy()
            if len(raw) < 64:
                continue
            _, hi = fft_crossover(raw, 4000.0, rate)
            fi = int(0.002 * rate)
            hi[:fi] *= np.linspace(0, 1, fi)[:, None]
            fo = len(hi) // 2
            hi[-fo:] *= (np.cos(np.linspace(0, np.pi / 2, fo)) ** 2)[:, None]
            hh_cands.append(hi)
    hihat_42 = sorted(hh_cands, key=lambda h: np.std(h))[len(hh_cands) // 2]
    hihat_42 *= (0.34 * MASTER_HEADROOM) / max(1e-6, np.max(np.abs(hihat_42)))

    tick_44 = hihat_42[: int(0.065 * rate)].copy()
    _, tick_44 = fft_crossover(tick_44, 6500.0, rate)
    fo = len(tick_44) // 2
    tick_44[-fo:] *= (np.cos(np.linspace(0, np.pi / 2, fo)) ** 2)[:, None]
    tick_44 *= (0.14 * MASTER_HEADROOM) / max(1e-6, np.max(np.abs(tick_44)))

    crash_raw = drums_stereo[
        int((PICKUP_SECONDS - 0.004) * rate) : int((PICKUP_SECONDS + 1.5) * rate)
    ].copy()
    _, crash_49 = fft_crossover(crash_raw, 1800.0, rate)
    fi = int(0.003 * rate)
    crash_49[:fi] *= np.linspace(0, 1, fi)[:, None]
    fo = int(0.55 * rate)
    crash_49[-fo:] *= (np.cos(np.linspace(0, np.pi / 2, fo)) ** 2)[:, None]
    crash_49 *= (0.42 * MASTER_HEADROOM) / max(1e-6, np.max(np.abs(crash_49)))

    # Compact stems put the final pass starting at starts[2] (or starts[-1] if < 3 passes).
    compact_final = starts[2] if len(starts) > 2 else starts[0]
    outro_compact = compact_final + PICKUP_SECONDS + PHRASE_BEATS * BEAT
    boom_41 = drums_stereo[
        int((outro_compact - 0.005) * rate) : int((outro_compact + 2.8) * rate)
    ].copy()
    if len(boom_41) < 64:
        boom_41 = kick_36.copy()
    else:
        fi = int(0.003 * rate)
        boom_41[:fi] *= np.linspace(0, 1, fi)[:, None]
        fo = int(0.9 * rate)
        boom_41[-fo:] *= (np.cos(np.linspace(0, np.pi / 2, fo)) ** 2)[:, None]
        boom_41 *= (0.94 * MASTER_HEADROOM) / max(1e-6, np.max(np.abs(boom_41)))

    zones = [
        {"key": 35, "rate": rate, "wave": kick_35, "pan": 0, "width": 70, "attack": 0.001, "release": 0.08},
        {"key": 36, "rate": rate, "wave": kick_36, "pan": 0, "width": 70, "attack": 0.001, "release": 0.08},
        {"key": 38, "rate": rate, "wave": snare_38, "pan": 0, "width": 380, "attack": 0.001, "release": 0.12},
        {"key": 41, "rate": rate, "wave": boom_41, "pan": 0, "width": 400, "attack": 0.002, "release": 0.55},
        {"key": 42, "rate": rate, "wave": hihat_42, "pan": 90, "width": 280, "attack": 0.001, "release": 0.06},
        {"key": 44, "rate": rate, "wave": tick_44, "pan": -75, "width": 220, "attack": 0.001, "release": 0.04},
        {"key": 49, "rate": rate, "wave": crash_49, "pan": 0, "width": 450, "attack": 0.002, "release": 0.50},
    ]

    dm = drums_stereo.mean(axis=1)
    lo_sig = signal.sosfilt(
        signal.butter(4, [35, 160], btype="bandpass", fs=rate, output="sos"), dm
    )
    hi_sig = signal.sosfilt(
        signal.butter(4, [4200, min(16000, rate * 0.45)], btype="bandpass", fs=rate, output="sos"),
        dm,
    )

    def rms_at(sig, t0, dur=0.06):
        i0 = max(0, int(t0 * rate))
        i1 = min(len(sig), int((t0 + dur) * rate))
        return float(np.sqrt(np.mean(sig[i0:i1] ** 2))) if i1 > i0 else 0.0

    k_ref = (
        np.median([rms_at(lo_sig, PICKUP_SECONDS + b * BEAT) for b in range(0, 80, 2)])
        + 1e-8
    )
    h_ref = (
        np.percentile(
            [rms_at(hi_sig, PICKUP_SECONDS + (b + 0.5) * BEAT, 0.05) for b in range(80)],
            80,
        )
        + 1e-8
    )

    phrase_events = []
    for bar in range(20):
        for b in range(4):
            bt = (bar * 4 + b) * BEAT
            t_meas = PICKUP_SECONDS + bt
            k_vel = int(
                np.clip(round(116 * (rms_at(lo_sig, t_meas) / k_ref) ** 0.35), 102, 124)
            )
            if b in (0, 2):
                phrase_events.append((bt, bt + 0.33, 36, k_vel))
            else:
                phrase_events.append((bt, bt + 0.35, 35, min(124, k_vel + 4)))
                phrase_events.append((bt, bt + 0.35, 38, min(126, k_vel + 6)))
            h_ratio = rms_at(hi_sig, t_meas + EIGHTH, 0.05) / h_ref
            h_vel = int(np.clip(round(86 * (h_ratio**0.45)), 64, 114))
            phrase_events.append((bt + EIGHTH, bt + EIGHTH + 0.14, 42, h_vel))
            phrase_events.append((bt + SIXTEENTH, bt + SIXTEENTH + 0.06, 44, 58))
            phrase_events.append((bt + 3 * SIXTEENTH, bt + 3 * SIXTEENTH + 0.06, 44, 64))
        if bar in (0, 8, 12):
            bt = bar * 4 * BEAT
            phrase_events.append((bt, bt + 1.45, 49, 112 if bar == 0 else 100))

    events = []
    # Opening pickup beat 4 before Bar 1.
    p_t = PICKUP_SECONDS - BEAT
    events.append((p_t, p_t + 0.35, 35, 116))
    events.append((p_t, p_t + 0.35, 38, 118))
    events.append((p_t + EIGHTH, p_t + EIGHTH + 0.14, 42, 78))

    for s_off in starts:
        base = s_off + PICKUP_SECONDS
        for on, off, k, v in phrase_events:
            events.append((base + on, base + off, k, v))

    outro_full = starts[-1] + PICKUP_SECONDS + PHRASE_BEATS * BEAT
    events.append((outro_full, outro_full + 2.75, 41, 126))
    return events, zones


def build_f1_theme_parts(stems, rate, starts):
    """Build all 7 clean F1 theme tracks (pickup, 82 passes, outro) and stereo SF2 zones."""
    drums = stems["drums"]
    other = stems["other"] + stems["vocals"]
    other_mono = other.mean(axis=1) if other.ndim == 2 else other

    bass_p, low_p, lead_p, pulse_p, upper_p, pedal_p = [], [], [], [], [], []
    sc_vel = (68, 88, 114, 110, 72, 90, 116, 108, 68, 90, 114, 110, 70, 90, 120, 110)

    for bar, ((root_name, lower_name, upper_str), (third_iv, voicing)) in enumerate(
        zip(BARS, BAR_HARMONY, strict=True)
    ):
        bt = bar * 4 * BEAT
        bar_end = bt + 4 * BEAT - 0.025
        root = _note(root_name)

        pedal_p.append((bt, bar_end, root, 86))
        if lower_name:
            pedal_p.append((bt, bar_end, _note(lower_name), 94))

        for s in range(16):
            t0 = bt + s * SIXTEENTH
            t1 = t0 + SIXTEENTH * 0.84
            pitch = root
            if s in (2, 10):
                pitch = root + third_iv
            elif s in (6, 14) and root <= 34:
                pitch = root + 12
            vel = min(124, sc_vel[s] + (5 if bar >= 8 else 0))
            bass_p.append((t0, t1, pitch, vel))

        low_vel = 80 if bar < 8 else 92
        for idx, vn in enumerate(voicing):
            v_key = _note(vn)
            v_vel = low_vel if idx < 2 else low_vel - 8
            if bar in (17, 19):
                low_p.append((bt, bt + 2 * BEAT - 0.02, v_key, v_vel))
                low_p.append((bt + 2 * BEAT, bar_end, v_key, v_vel + 6))
            else:
                low_p.append((bt, bar_end, v_key, v_vel))

        p_root = root + 12 if root >= 36 else root + 24
        p_vel_pat = (46, 58, 72, 64, 48, 58, 74, 66, 46, 58, 72, 64, 48, 60, 78, 68)
        for s in range(16):
            t0 = bt + s * SIXTEENTH
            t1 = t0 + SIXTEENTH * 0.72
            pulse_p.append((t0, t1, p_root, p_vel_pat[s] + (10 if bar >= 8 else 0)))

        tokens = upper_str.split()
        entries = [
            (step, _note(tok))
            for step, tok in zip(EIGHTHS, tokens, strict=True)
            if tok != "-"
        ]
        for i, (step, key) in enumerate(entries):
            next_step = entries[i + 1][0] if i + 1 < len(entries) else 8
            t0 = bt + step * EIGHTH
            measured = string_note(
                other_mono, rate, PICKUP_SECONDS + t0, key, next_step - step
            )
            if measured is None:
                continue
            _, stop_abs, _, u_vel = measured
            dur = stop_abs - (PICKUP_SECONDS + t0)
            upper_p.append((t0, t0 + dur, key, u_vel))
            if 8 <= bar <= 18 and key != 73 and key <= 77 and u_vel >= 78:
                upper_p.append((t0, t0 + dur, key + 12, max(44, u_vel - 34)))

    for b_start, b_dur, n_main, n_oct, v_main, v_oct in THEME_LEAD:
        t0 = b_start * BEAT
        t1 = (b_start + b_dur) * BEAT - 0.020
        lead_p.append((t0, t1, _note(n_main), v_main))
        if n_oct:
            lead_p.append((t0, t1, _note(n_oct), v_oct))

    bass_all, low_all, lead_all, pulse_all, upper_all, pedal_all = (
        [],
        [],
        [],
        [],
        [],
        [],
    )

    # Opening pickup swell & bass lead-in before Bar 1 beat 1.
    low_all.append((0.20, PICKUP_SECONDS - 0.01, _note("D3"), 76))
    low_all.append((0.20, PICKUP_SECONDS - 0.01, _note("A3"), 66))
    lead_all.append((0.25, PICKUP_SECONDS - 0.01, _note("D4"), 82))
    for k in range(4):
        t0 = PICKUP_SECONDS - (4 - k) * SIXTEENTH
        bass_all.append((t0, t0 + SIXTEENTH * 0.82, _note("D2"), 82 + k * 10))

    for pass_idx, s_off in enumerate(starts):
        base = s_off + PICKUP_SECONDS
        next_base = (
            starts[pass_idx + 1] + PICKUP_SECONDS - 0.018
            if pass_idx + 1 < len(starts)
            else base + PHRASE_BEATS * BEAT
        )
        for src, dst in [
            (bass_p, bass_all),
            (low_p, low_all),
            (lead_p, lead_all),
            (pulse_p, pulse_all),
            (upper_p, upper_all),
            (pedal_p, pedal_all),
        ]:
            for on, off, k, v in src:
                a = base + on
                b = min(base + off, next_base)
                if b > a + 0.015:
                    dst.append((a, b, k, v))

    # Cinematic Outro starting right after the final pass.
    outro_t0 = starts[-1] + PICKUP_SECONDS + PHRASE_BEATS * BEAT
    pedal_all.append((outro_t0, outro_t0 + 11.4, _note("D1"), 78))
    pedal_all.append((outro_t0, outro_t0 + 11.4, _note("D2"), 72))
    for vn, vv in [("D3", 62), ("A3", 52), ("D4", 54)]:
        low_all.append((outro_t0, outro_t0 + 11.3, _note(vn), vv))
    lead_all.append((outro_t0, outro_t0 + 8.5, _note("D5"), 48))

    n_outro_16 = int(13.5 / SIXTEENTH)
    for s in range(n_outro_16):
        t0 = outro_t0 + s * SIXTEENTH
        frac = s / max(1, n_outro_16 - 1)
        vel = round(76 * (1.0 - 0.56 * frac))
        if s % 4 == 0:
            vel = min(74, vel + 4)
        bass_all.append((t0, t0 + SIXTEENTH * 0.78, _note("D2"), vel))

    for ts, te, b_notes, c_notes, c_vel in OUTRO_CHORDS:
        for bn in b_notes:
            pedal_all.append(
                (outro_t0 + ts, outro_t0 + te - 0.03, _note(bn), min(92, c_vel + 10))
            )
        for idx, cn in enumerate(c_notes):
            low_all.append(
                (outro_t0 + ts, outro_t0 + te - 0.03, _note(cn), c_vel - idx * 4)
            )

    for ts, te, nm, no, vm, vo in OUTRO_MELODY:
        lead_all.append((outro_t0 + ts, outro_t0 + te - 0.02, _note(nm), vm))
        if no:
            lead_all.append((outro_t0 + ts, outro_t0 + te - 0.02, _note(no), vo))

    perc_ev, perc_zones = build_f1_percussion(drums, rate, starts)

    # Track order preserves Lead at index 2 (3rd track) for SoundtrackTests.
    return [
        ("Bass", 38, bass_all, bass_zones(rate)),
        ("Low strings", 48, low_all, low_strings_zones(rate)),
        ("Lead", 61, lead_all, lead_zones(rate)),
        ("Pulse", 45, pulse_all, pulse_zones(rate)),
        ("Percussion", 0, perc_ev, perc_zones),
        ("Upper strings", 48, upper_all, upper_strings_zones(rate)),
        ("Pedal bass", 39, pedal_all, pedal_bass_zones(rate)),
    ]


def build_pump_expression(base_expression, starts, depth=104):
    """Add subtle quarter-note kick-pocket breathing on sustained tracks during the main theme."""
    outro_t0 = starts[-1] + PICKUP_SECONDS + PHRASE_BEATS * BEAT
    pts = [(0.0, 127)]
    for s_off in starts:
        base = s_off + PICKUP_SECONDS
        for b in range(PHRASE_BEATS):
            bt = base + b * BEAT
            if bt >= outro_t0 - 0.05:
                break
            pts.append((bt, depth))
            pts.append((bt + SIXTEENTH * 0.75, (depth * 2 + 127) // 3))
            pts.append((bt + SIXTEENTH * 1.5, (depth + 127 * 2) // 3))
            pts.append((bt + EIGHTH, 127))
    pts.append((outro_t0, 127))
    for t, v in base_expression:
        if t > outro_t0:
            pts.append((t, v))
    return pts
