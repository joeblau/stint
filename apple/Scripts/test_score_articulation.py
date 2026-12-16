"""Run with uv run --with librosa python Scripts/test_score_articulation.py."""

import itertools
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import score_instruments as instruments
from score_articulation import recover_holds
from score_bank import bank
from score_theme import (
    BEAT,
    PHRASE_SECONDS,
    PICKUP_SECONDS,
    build_f1_percussion,
    fft_crossover,
    theme_bass,
    theme_strings,
)


class ArticulationTests(unittest.TestCase):
    rate = 22050
    time = np.arange(3 * rate) / rate
    tone = np.sin(2 * np.pi * 440 * time)
    fragments = tuple((0.25 + i / 8, 0.375 + i / 8, 69, 90) for i in range(20))

    def test_continuous_tone_with_accents(self):
        swell = 1 + 0.5 * np.cos(8 * np.pi * self.time)
        rhythm, held = recover_holds(self.tone * swell, self.rate, self.fragments)
        self.assertEqual(len(held), 1)
        start, end, key, _ = held[0]
        self.assertEqual(key, 69)
        self.assertGreater(end - start, 2.4)
        self.assertTrue(rhythm)
        self.assertTrue(all(v < 90 for _, _, _, v in rhythm))

    def test_rest_separates_two_holds(self):
        audible = (self.time < 1.4) | (self.time > 1.6)
        _, held = recover_holds(self.tone * audible, self.rate, self.fragments)
        self.assertEqual(len(held), 2)
        self.assertAlmostEqual(held[0][1], 1.4, delta=0.04)
        self.assertAlmostEqual(held[1][0], 1.6, delta=0.04)

    def test_staccato_repetitions_stay_separate(self):
        short = self.tone * (self.time % 0.125 < 0.065)
        rhythm, held = recover_holds(short, self.rate, self.fragments)
        self.assertFalse(held)
        self.assertEqual(tuple(rhythm), self.fragments)


class InstrumentTests(unittest.TestCase):
    rate = 16000
    time = np.arange(6 * rate) / rate
    take = np.column_stack(
        (np.sin(2 * np.pi * 440 * time), np.cos(2 * np.pi * 440 * time))
    )

    def test_recording_is_trimmed_and_transposed_to_concert_pitch(self):
        # VSCO labels concert A440 as A3. Transpose one octave down.
        source = np.pad(self.take, ((self.rate // 4, 0), (0, 0)))
        with patch.object(instruments, "_read", return_value=(source, self.rate)):
            wave = instruments._take(instruments.HORN, "A3", 1, 57, self.rate, 1)
        self.assertGreater(np.std(wave[: self.rate // 40]), 0.5)
        for channel in wave.T:
            self.assertEqual(np.argmax(abs(np.fft.rfft(channel))), 220)

    def test_loop_retains_attack_and_rejoins_both_channels_without_a_step(self):
        wave, (start, end) = instruments._loop(self.take.copy(), self.rate)
        np.testing.assert_array_equal(wave[:start], self.take[:start])
        np.testing.assert_allclose(wave[end - 1], self.take[start - 1], atol=1e-10)
        np.testing.assert_array_equal(wave[end:], self.take[start : start + 64])

    def test_velocity_layers_cover_each_key_once_and_only_held_parts_loop(self):
        with patch.object(instruments, "_read", return_value=(self.take, self.rate)):
            for build, low, high, held in [
                (instruments.bass_zones, 31, 46, False),
                (instruments.low_strings_zones, 43, 67, True),
                (instruments.lead_zones, 59, 81, True),
                (instruments.pulse_zones, 48, 58, False),
                (instruments.upper_strings_zones, 67, 89, True),
                (instruments.pedal_bass_zones, 24, 46, True),
            ]:
                with self.subTest(instrument=build.__name__):
                    coverage = np.zeros((128, 128), dtype=int)
                    for zone in build(self.rate):
                        a, b = zone["range"]
                        c, d = zone["velocity"]
                        coverage[a : b + 1, c : d + 1] += 1
                        self.assertEqual("loop" in zone, held)
                        self.assertLess(np.max(abs(zone["wave"])), 1)
                    np.testing.assert_array_equal(coverage[low : high + 1], 1)


class ThemeTests(unittest.TestCase):
    def test_pedal_and_attacks_are_independent(self):
        first = PICKUP_SECONDS
        low = (first, first + 0.12, 26, 90)
        attack = (first, first + 0.12, 38, 90)
        outro = (50, 51, 26, 90)
        rhythm, pedals = theme_bass([low, attack, outro], [0])
        self.assertEqual(len(pedals), 28)
        self.assertEqual([e[2] for e in rhythm], [38, 26])
        self.assertEqual(rhythm[-1], outro)
        self.assertEqual([e[2] for e in pedals[:2]], [38, 26])
        for start, stop, _, _ in pedals:
            self.assertAlmostEqual(stop - start, 4 * BEAT - 0.02)

    def test_string_cue_requires_the_pitch_in_the_recording(self):
        rate = 22050
        time = np.arange(4 * rate) / rate
        start = PICKUP_SECONDS + BEAT
        short = (start, start + 0.14, 72, 85)
        held = (start, start + 1, 72, 85)
        events = [short, held]
        silent = np.zeros_like(time)
        self.assertEqual(theme_strings(silent, rate, events, [0]), (events, []))
        c5 = np.sin(2 * np.pi * 523.25 * time) * 0.06
        c5[(time < start) | (time > start + BEAT / 2)] = 0
        rhythm, upper = theme_strings(c5, rate, events, [0])
        self.assertEqual(rhythm, [held])
        self.assertEqual(len(upper), 1)
        self.assertEqual(upper[0][2], 72)
        self.assertAlmostEqual(upper[0][0], start)

    def test_f1_percussion_has_no_double_kicks_across_passes(self):
        rate = 22050
        starts = [0.0, PHRASE_SECONDS, 2 * PHRASE_SECONDS]
        total = int((starts[-1] + 50) * rate)
        rng = np.random.default_rng(7)
        # Synthesize steady kicks at 110 BPM with a loud 95ms resonance lobe that used to double-trigger.
        drums = rng.normal(0, 0.002, size=(total, 2))
        t_k = np.arange(int(0.28 * rate)) / rate
        kick = (
            np.sin(2 * np.pi * 65 * t_k) * np.exp(-t_k / 0.08)
            + 0.65 * np.sin(2 * np.pi * 55 * np.maximum(0, t_k - 0.095))
            * (t_k >= 0.095)
            * np.exp(-np.maximum(0, t_k - 0.095) / 0.05)
        )
        for off in starts:
            for beat in range(80):
                pos = int((off + PICKUP_SECONDS + beat * BEAT) * rate)
                if pos + len(kick) < total:
                    drums[pos : pos + len(kick), 0] += kick
                    drums[pos : pos + len(kick), 1] += kick
        events, zones = build_f1_percussion(drums, rate, starts)
        kicks = sorted(e[0] for e in events if e[2] in (35, 36))
        self.assertGreater(len(kicks), 200)
        min_gap = min(b - a for a, b in itertools.pairwise(kicks))
        self.assertGreater(min_gap, 0.45)
        self.assertEqual({z["key"] for z in zones}, {35, 36, 38, 41, 42, 44, 49})

    def test_fft_crossover_is_complementary_and_stereo_bank_writes_two_zones(self):
        rate = 44100
        t = np.arange(4096) / rate
        stereo = np.column_stack(
            (np.sin(2 * np.pi * 80 * t), np.sin(2 * np.pi * 2400 * t))
        )
        lo, hi = fft_crossover(stereo, 200.0, rate)
        np.testing.assert_allclose(lo + hi, stereo, atol=1e-6)
        with tempfile.TemporaryDirectory() as work:
            sf2 = Path(work) / "test.sf2"
            bank(
                [("Stereo", [{"key": 62, "rate": rate, "wave": stereo, "pan": 0}])],
                sf2,
            )
            data = sf2.read_bytes()
            self.assertTrue(data.startswith(b"RIFF"))
            self.assertIn(b"s000-62", data)
            self.assertIn(b"s001-62", data)


if __name__ == "__main__":
    unittest.main()
