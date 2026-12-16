"""Recover continuous string and lead notes from a polyphonic transcription."""

from collections import defaultdict

import librosa
import numpy as np
from scipy import ndimage


def recover_holds(samples, rate, notes):
    """Find a sustained pitched voice underneath shorter, rhythmic attacks.

    A new attack elsewhere in the ensemble can split a held pitch in the note
    detector. Require both multiple detections of that pitch and continuous
    energy at its fundamental before joining them.
    """
    hop = round(rate * 0.01)
    size, window = 4096, 3072
    spectrum = np.abs(
        librosa.stft(samples, n_fft=size, win_length=window, hop_length=hop)
    )
    freq = librosa.fft_frequencies(sr=rate, n_fft=size)
    # Compare the Hann-windowed sinusoid amplitude to a short RMS window.
    # A sixteenth-note rest can be shorter than the pitch analysis window.
    spectrum *= 4 / window
    rms = librosa.feature.rms(y=samples, frame_length=2 * hop, hop_length=hop)[0]
    by_key = defaultdict(list)
    rhythm, held = [], []
    for event in notes:
        # F3 through G5 cover the melodic and inner string voices. Leave
        # the lower ostinato and the high, short embellishments independent.
        if 53 <= event[2] <= 79:
            by_key[event[2]].append(event)
        else:
            rhythm.append(event)
    reference = max(
        1e-8, np.percentile(spectrum[(freq >= 170) & (freq <= 800)].max(axis=0), 90)
    )
    for key, events in by_key.items():
        fundamental = librosa.midi_to_hz(key)
        band = abs(freq - fundamental) <= max(freq[1], fundamental * 0.018)
        amplitude = spectrum[band].max(axis=0)
        energy = np.sqrt(ndimage.gaussian_filter1d(amplitude**2, 4))
        threshold = max(reference * 0.13, np.percentile(energy, 99.5) * 0.18)
        # Allow short troughs within a bow stroke. Check the unsmoothed
        # spectrum too so a real rest between two attacks stays silent.
        present = ndimage.binary_closing(energy > threshold, np.ones(15))
        present &= ndimage.maximum_filter1d(amplitude, 5) > threshold * 0.12
        present &= rms > threshold * 0.12
        edges = np.flatnonzero(np.diff(np.r_[False, present, False]))
        centers = np.array([(a + b) / 2 for a, b, _, _ in events])
        used = np.zeros(len(events), dtype=bool)
        for left, right in edges.reshape(-1, 2):
            start, stop = left * hop / rate, right * hop / rate
            if stop - start < 0.40:
                continue
            group = np.flatnonzero((centers >= start) & (centers < stop))
            if len(group) < 2:
                continue
            coverage = sum(events[i][1] - events[i][0] for i in group)
            if coverage < 0.32 * (stop - start):
                continue
            onset = max(start, events[group[0]][0] - 0.025)
            end = min(stop, events[group[-1]][1] + 0.070)
            if end - onset < 0.38:
                continue
            strength = min(1.1, np.percentile(energy[left:right], 65) / reference)
            held.append((onset, end, key, round(100 * strength**0.4)))
            used[group] = True
            # A real accent can coexist with a held note. Put it on a
            # separate instrument so it cannot cut off the sustained voice.
            for i in group:
                a, b, _, velocity = events[i]
                pos = int(a * rate / hop)
                before = energy[max(0, pos - 6) : pos + 1].min()
                after = energy[pos : pos + 10].max()
                if after > 1.3 * before and b - a < 0.32:
                    rhythm.append((a, b, key, round(velocity * 0.74)))
        rhythm.extend(event for event, tied in zip(events, used) if not tied)
    return sorted(rhythm), sorted(held)


def held_zone(samples, rate, key, events, level, pan, release, fundamental_only=False):
    """Isolate one sustained pitch and crossfade a loop inside its sample."""
    start, stop, _, _ = max(events, key=lambda e: min(2.2, e[1] - e[0]) * e[3])
    take = samples[round(start * rate) : round(min(stop, start + 2.2) * rate)]
    hz = np.fft.rfftfreq(len(take), 1 / rate)
    pitch = librosa.midi_to_hz(key)
    nearest = np.rint(hz / pitch)
    width = np.minimum(pitch * 0.18, 4 + hz * 0.009)
    mask = np.exp(-0.5 * ((hz - pitch * nearest) / width) ** 2)
    mask[nearest == 0] = 0
    if fundamental_only:
        mask[nearest > 1] = 0
    wave = np.fft.irfft(np.fft.rfft(take) * mask, n=len(take))
    # Even out the loop level while retaining the player's articulation.
    rms = np.sqrt(ndimage.uniform_filter1d(wave**2, round(0.1 * rate)).clip(0))
    wave /= np.maximum(rms, np.std(wave) * 0.45 + 1e-8) ** 0.65
    # Use whole periods and blend the tail into the beginning. Leave 64
    # samples of waveform on each side for the sampler's interpolation.
    periods = round(len(wave) * 0.72 * pitch / rate)
    length = round(periods * rate / pitch)
    fade = len(wave) - length - 128
    fade_out = np.cos(np.linspace(0, np.pi / 2, fade)) ** 2
    wave[length + 64 : -64] = wave[length + 64 : -64] * fade_out + wave[
        64 : 64 + fade
    ] * (1 - fade_out)
    wave[-64:] = wave[64 + fade : 128 + fade]
    wave *= min(level / (np.std(wave) + 1e-8), 0.97 / (np.max(abs(wave)) + 1e-8))
    return {
        "key": key,
        "rate": rate,
        "wave": wave,
        "loop": (64 + fade, len(wave) - 64),
        "pan": pan,
        "attack": 0.021,
        "release": release,
    }
