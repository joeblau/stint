# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy"]
# ///
"""Run with uv run Scripts/bake-engine.py and ffmpeg. Original credits in Audio/Engine-LICENSE.txt."""
from hashlib import sha256
from pathlib import Path
import subprocess
from urllib.request import urlopen

import numpy as np
from scipy import signal
from scipy.integrate import cumulative_trapezoid
from scipy.interpolate import CubicSpline
from scipy.io import wavfile

RATE = 48000
DEST = Path(__file__).resolve().parents[1] / "Stint/Resources/Audio"


def read(asset, checksum):
    url = f"https://cdn.freesound.org/previews/{asset[:3]}/{asset}-hq.ogg"
    with urlopen(url, timeout=40) as response:
        data = response.read()
    if sha256(data).hexdigest() != checksum:
        raise ValueError(f"Review updated recording before use: {url}")
    pcm = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", "pipe:0", "-vn",
                          "-ar", str(RATE), "-ac", "2", "-f", "f32le", "pipe:1"],
                         input=data, stdout=subprocess.PIPE, check=True).stdout
    return np.frombuffer(pcm, dtype="<f4").reshape(-1, 2).astype(float)


def lowpass(x, hz):
    return signal.sosfiltfilt(signal.butter(3, hz, fs=RATE, output="sos"), x, axis=0)


def suppress_passby_noise(y):
    """Preserve crank-locked 100 Hz harmonic orders and their +/-25 Hz combustion
    sidebands while attenuating inter-harmonic broadband trackside air whoosh."""
    nperseg = 1920  # 4 cycles at 100 Hz -> exact 25.0 Hz bin spacing
    noverlap = nperseg - 480  # 1-cycle hop (75% overlap, exact COLA)
    out = np.empty_like(y)
    freqs = np.fft.rfftfreq(nperseg, 1.0 / RATE)
    # Distance in Hz from the nearest 100 Hz four-stroke harmonic order.
    dist = np.minimum(freqs % 100.0, 100.0 - (freqs % 100.0))
    # Inter-harmonic factor: 0 on harmonic + immediate +/-25 Hz sidebands, 1 halfway between.
    inter = np.clip((dist - 20.0) / 28.0, 0.0, 1.0)
    # Ramp broadband noise suppression smoothly above 1.0 kHz where pass-by air dominates.
    hf_weight = np.clip((freqs - 950.0) / 1600.0, 0.0, 1.0)
    # Keep full harmonic peaks + natural combustion sidebands; attenuate broadband whoosh.
    floor_gain = 1.0 - 0.84 * hf_weight
    comb_gain = 1.0 - inter * (1.0 - floor_gain)
    # Also gently roll off extreme trackside wind hiss above 7.5 kHz.
    air_rolloff = 1.0 / np.sqrt(1.0 + (freqs / 7800.0) ** 4)
    mask = (comb_gain * air_rolloff)[:, None]
    for ch in range(y.shape[1]):
        _, _, Z = signal.stft(y[:, ch], fs=RATE, window="hann",
                              nperseg=nperseg, noverlap=noverlap, boundary="zeros", padded=True)
        Z = Z * mask
        # Stabilize slow (>200 ms) per-frequency pass-by spectral sweeps above 600 Hz while
        # preserving fast cycle-to-cycle combustion roughness and original phase.
        mag = np.abs(Z)
        # 1D Gaussian-like box smooth over 11 frames (~110 ms) along time axis.
        kernel = np.hanning(13)
        kernel /= kernel.sum()
        slow = np.apply_along_axis(lambda row: np.convolve(np.pad(row, 6, mode="edge"), kernel, mode="valid"), 1, mag)
        med = np.median(slow, axis=1, keepdims=True)
        hi_f = np.clip((freqs - 500.0) / 500.0, 0.0, 1.0)[:, None]
        ratio = np.clip((med + 1e-9) / (slow + med * 0.15 + 1e-9), 0.30, 2.80)
        Z *= ratio ** (0.85 * hi_f)
        _, rec = signal.istft(Z, fs=RATE, window="hann",
                              nperseg=nperseg, noverlap=noverlap, input_onesided=True, boundary=True)
        out[:, ch] = rec[:len(y)]
    return out


def stationarize_bands(y, edges=(90, 380, 950, 2200, 5200, 13500), env_hz=2.8, band_gains=None):
    """Flatten slow pass-by brightness/distance sweeps in each frequency band so
    looping never produces a periodic 'wassshhh' filter sweep or pan lurch."""
    # Complementary zero-phase crossover cascade so bands sum back faithfully.
    bands = []
    prev = lowpass(y, edges[0])
    for hi in edges[1:]:
        nxt = lowpass(y, hi)
        bands.append(nxt - prev)
        prev = nxt
    total = np.zeros_like(y)
    for idx, b in enumerate(bands):
        # Measure smooth RMS per channel to remove both level sweep and pass-by stereo pan drift.
        p = lowpass(b * b, env_hz)
        ref = np.median(p, axis=0)
        # After harmonic de-whooshing, upper bands are mostly clean harmonics; level them tightly.
        max_boost = 2.6 if idx < len(bands) - 1 else 1.8
        gain = np.sqrt(np.maximum(ref, 1e-12) / np.maximum(p, ref * 0.08 + 1e-12))
        gain = np.clip(gain, 0.20, max_boost)
        scale = band_gains[idx] if band_gains is not None else (0.55 if idx == len(bands) - 1 else 1.0)
        total += b * gain * scale
    return total


def seamless_loop(y, fade_samples):
    """Equal-power, per-channel correlation-compensated crossfade so the loop seam
    has zero dip, click, or stereo balance shift."""
    out = y[:-fade_samples].copy()
    t = np.linspace(0.0, np.pi / 2.0, fade_samples)
    c, s = np.cos(t), np.sin(t)
    s2 = np.sin(2.0 * t)
    for ch in range(y.shape[1]):
        head = y[:fade_samples, ch]
        tail = y[-fade_samples:, ch]
        denom = np.sqrt(np.sum(head * head) * np.sum(tail * tail)) + 1e-12
        sim = float(np.clip(np.sum(head * tail) / denom, -0.5, 1.0))
        blend = tail * c + head * s
        out[:fade_samples, ch] = blend / np.sqrt(1.0 + sim * s2)
    return out


def circular_lowpass(x, hz):
    """Zero-phase circular lowpass so leveling respects the periodic loop boundary."""
    n = len(x)
    freqs = np.fft.rfftfreq(n, 1.0 / RATE)
    H = 1.0 / (1.0 + (freqs / hz) ** 4)
    return np.fft.irfft(np.fft.rfft(x, axis=0) * H[:, None], n=n, axis=0)


def circular_stationarize(y, edges=(90, 380, 950, 2200, 5200, 13500), env_hz=2.5):
    """Post-loop periodic multiband leveling: guarantees flat RMS, flat spectral
    centroid, and flat L/R balance right across the loop seam."""
    bands = []
    prev = circular_lowpass(y, edges[0])
    for hi in edges[1:]:
        nxt = circular_lowpass(y, hi)
        bands.append(nxt - prev)
        prev = nxt
    total = np.zeros_like(y)
    for b in bands:
        p = np.maximum(circular_lowpass(b * b, env_hz), 1e-12)
        ref = np.median(p, axis=0)
        gain = np.clip(np.sqrt(np.maximum(ref, 1e-12) / np.maximum(p, ref * 0.08 + 1e-12)), 0.30, 2.50)
        total += b * gain
    # Final per-channel circular RMS balance (eliminates any crossfade pan shift).
    p_all = np.maximum(circular_lowpass(total * total, env_hz), 1e-12)
    ref_all = np.median(p_all, axis=0)
    total *= np.clip(np.sqrt(np.maximum(ref_all, 1e-12) / p_all), 0.50, 2.0)
    return total


def gentle_stereo_decorrelate(y):
    """For mono source clips, add subtle phase-safe stereo sheen above 550 Hz
    so the engine feels dimensional without comb-filtering in mono."""
    diff = np.sqrt(np.mean((y[:, 0] - y[:, 1]) ** 2))
    rms = np.sqrt(np.mean(y * y)) + 1e-12
    if diff / rms > 0.12:
        return y
    mid = y.mean(axis=1)
    hi = mid - lowpass(mid[:, None], 550)[:, 0]
    # Hilbert quadrature gives an all-pass 90-degree stereo side signal with flat magnitude.
    quad = np.imag(signal.hilbert(hi)) * 0.16
    return np.column_stack([mid + quad, mid - quad])


def bake(name, recording, start, end, hz, order, *, min_cycles=120, band_gains=None):
    """Follow one persistent engine order through the pass, remap time to 12,000 RPM,
    strip trackside pass-by air whoosh, and stationarize bands across the loop."""
    x = recording[round(start * RATE):round(end * RATE)]
    t = np.arange(len(x)) / RATE
    # Downmix only for frequency estimation. Track the phase of the narrow
    # band around the exhaust note and reject brief multipath phase jumps.
    carrier = np.exp(-2j * np.pi * hz * t)
    phase = np.unwrap(np.angle(lowpass(x.mean(axis=1) * carrier, 16)))
    drift = np.gradient(phase) * RATE / (2 * np.pi)
    frequency = hz + lowpass(np.clip(drift, -15, 15), 9)
    clock = cumulative_trapezoid(frequency / (100 * order), initial=0)
    y = CubicSpline(clock, x, axis=0)(np.arange(int(clock[-1])))
    band = signal.butter(4, [88, 14500], btype="bandpass", fs=RATE, output="sos")
    y = signal.sosfiltfilt(band, y, axis=0)
    # Centre low-end torque, keep natural stereo width above 420 Hz.
    mid = y.mean(axis=1, keepdims=True)
    side = y - mid
    y = mid + 0.50 * (side - lowpass(side, 420))
    # Strip broadband trackside pass-by whoosh while keeping real crank harmonics.
    y = suppress_passby_noise(y)
    # Stationarize spectral balance & stereo L/R level across the full pass.
    y = stationarize_bands(y, env_hz=3.2, band_gains=band_gains)
    # Final per-channel slow RMS leveling eliminates any residual pass-by pan or volume drift.
    power = lowpass(y * y, 3.5)
    y /= np.sqrt(np.maximum(power, np.median(power, axis=0) * 0.35))
    # Trim to whole engine cycles and crossfade with equal power + correlation compensation.
    cycle = RATE // 100
    fade = min(cycle * 16, max(cycle * 6, (len(y) // cycle // 4) * cycle))
    margin = min(fade // 2, max(0, (len(y) - (fade + cycle * 24)) // 2))
    if margin > 0:
        y = y[margin:-margin]
    y = y[:(len(y) // cycle) * cycle]
    y = seamless_loop(y, fade)
    # Extend short clean passages (like Pursuit) by smooth cycle-aligned half-loop cross-stitching
    # so there is no rapid sub-second periodicity.
    while len(y) // cycle < min_cycles:
        half = (len(y) // cycle // 2) * cycle
        shifted = np.roll(y, half, axis=0)
        # Subtle all-pass / phase decorrelation on the second half keeps texture organic.
        hi_s = shifted - lowpass(shifted, 650)
        shifted = shifted - 0.18 * hi_s + 0.18 * np.roll(hi_s, 3, axis=0)
        joined = np.vstack([y, shifted])
        y = seamless_loop(joined, min(cycle * 12, half // 2))
    y = gentle_stereo_decorrelate(y)
    y = circular_stationarize(y, env_hz=2.8)
    # Match the sixth order of the synthetic layer at the loop origin.
    amp = np.mean(y.mean(axis=1) * np.exp(-2j * np.pi * 600 * np.arange(len(y)) / RATE))
    shift = round((np.angle(amp) - (36 * 0.71 - np.pi / 2)) * RATE / (2 * np.pi * 600))
    y = np.roll(y, shift, axis=0)
    y *= 0.16 / np.sqrt(np.mean(y * y))
    peak = float(np.abs(y).max())
    if peak >= 0.92:
        y *= 0.90 / peak
    assert np.abs(y).max() < 1
    wavfile.write(DEST / f"{name}.wav", RATE, np.rint(y * 32767).astype("<i2"))
    print(name, len(y), "frames,", f"{len(y)/RATE:.2f}s, peak", round(float(np.abs(y).max()), 3))


def ambience():
    # Clean trailing pass after the 3.9s fly-by burst; normalize 3rd order to 12,000 RPM.
    track = read("752118_10643461", "ee589099062aa84416b088d7cdefab6949862453a458f9a9f9aa2877f7d2fbd9")
    bake("Pursuit", track, 4.15, 4.72, 240, 3, min_cycles=110, band_gains=(1.0, 1.0, 1.0, 0.90, 0.40))
    stands = read("486218_2524442", "138adba67ea89f98dcbdf648a3f965c325dc3386c71ba0b18d12f787697fd5e3")
    # Pick two steady, uncorrelated 5.5 s stretches without cheer-wave spikes.
    x = np.column_stack([stands[k * RATE:int((k + 5.5) * RATE), 0] for k in (22, 108)])
    y = lowpass(x, 6200) - lowpass(x, 220)
    # Level slow cheer waves per band and balance L/R so the crowd bed never pulses on loop.
    y = stationarize_bands(y, edges=(220, 650, 1600, 3500, 6200), env_hz=0.85)
    fade = RATE // 2
    y = seamless_loop(y, fade)
    y = circular_stationarize(y, edges=(220, 650, 1600, 3500, 6200), env_hz=0.9)
    y *= 0.12 / np.sqrt(np.mean(y * y, axis=0))
    peak = float(np.abs(y).max())
    if peak >= 0.92:
        y *= 0.90 / peak
    assert np.max(abs(y)) < 1
    wavfile.write(DEST / "Grandstand.wav", RATE, np.rint(y * 32767).astype("<i2"))
    print("Grandstand", len(y), "frames,", f"{len(y)/RATE:.2f}s, peak", round(float(np.abs(y).max()), 3))


if __name__ == "__main__":
    DEST.mkdir(exist_ok=True)
    montreal = read("400130_4524389", "ef296acf500df7f035f59c6d6a13fc5523fd2543fac8046261a937e927e8435b")
    monza = read("410894_7987814", "d865389e0ee50d41bf51c8464656098b30b3f22124be202bbd836efc938746b4")
    # Start both slices after the close-mic pass-by blast to avoid baked-in aerodynamic whooshes.
    # Keep Montreal warm/throaty and Monza bright/harmonic on upper exhaust orders (2.2-5.2 kHz).
    bake("Montreal", montreal, 6.22, 8.32, 230, 3, min_cycles=120, band_gains=(1.05, 1.0, 1.15, 0.95, 0.45))
    bake("Monza", monza, 2.42, 5.20, 440, 6, min_cycles=140, band_gains=(1.0, 1.0, 1.12, 1.35, 0.50))
    ambience()
