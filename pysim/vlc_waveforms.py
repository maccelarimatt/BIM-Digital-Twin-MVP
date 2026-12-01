"""
Bounded plots and spectral estimates from timestamped photodiode samples.

Ported from LightNet-Sense (sensing/rx_waveforms.py, Nidal Boorany and
Talhah Patelia). Each wall receiver sends 4,000 sample pairs per second;
this keeps the last ten seconds per photodiode and reports:

  - a peak-preserving reduced plot of the requested window
  - mean and AC RMS (standard deviation) over the latest four seconds, the
    inputs to the position fingerprint (vlc_position.py)
  - the dominant modulation frequency, withheld when sample gaps would make
    the estimate meaningless

A window of 0 skips the plot, for callers that only need the statistics.

statistics_since() sums the samples that arrived after a given host time,
however long that takes to fill. The position model uses it so a lossy
Wi-Fi link makes a capture slower rather than impossible.
"""

from __future__ import annotations

import math
import threading
import time
from collections import deque

import numpy as np


class PhotodiodeWaveform:
    def __init__(self, history_seconds: float = 10.0, max_points: int = 512):
        self.history_seconds = history_seconds
        self.max_points = max(16, max_points)
        self._frames: deque[tuple[np.ndarray, np.ndarray]] = deque()
        # (host arrival time, valid samples, sum, sum of squares) per block;
        # about 13 minutes at the standard 10 blocks per second.
        self._sums: deque[tuple[float, int, float, float]] = deque(maxlen=8000)
        self._rate = 0
        self._lock = threading.Lock()

    def statistics_since(self, since: float) -> dict:
        """Count, mean and AC RMS of the samples received at or after
        `since` (time.monotonic())."""
        with self._lock:
            blocks = [b for b in self._sums if b[0] >= since]
        count = sum(b[1] for b in blocks)
        if not count:
            return {"samples": 0, "mean_mv": None, "rms_ac_mv": None}
        mean = sum(b[2] for b in blocks) / count
        variance = max(0.0, sum(b[3] for b in blocks) / count - mean * mean)
        return {"samples": count, "mean_mv": round(mean, 4), "rms_ac_mv": round(math.sqrt(variance), 4)}

    def ingest(self, times_us: np.ndarray, millivolts: np.ndarray, nominal_rate: int) -> None:
        """Sample times in microseconds and voltages in mV (NaN: no reading)."""
        times = np.asarray(times_us, dtype=np.int64)
        values = np.asarray(millivolts, dtype=float)
        if times.size == 0:
            return
        finite = values[np.isfinite(values)]
        with self._lock:
            self._sums.append((time.monotonic(), int(finite.size),
                               float(finite.sum()), float((finite * finite).sum())))
            # A clock restart or rate change makes the old history incomparable.
            if self._frames and (times[0] <= self._frames[-1][0][-1] or nominal_rate != self._rate):
                self._frames.clear()
            self._rate = nominal_rate
            self._frames.append((times, values))
            cutoff = times[-1] - self.history_seconds * 1e6
            while self._frames and self._frames[0][0][-1] < cutoff:
                self._frames.popleft()
            if self._frames and self._frames[0][0][0] < cutoff:
                first_times, first_values = self._frames[0]
                index = int(np.searchsorted(first_times, cutoff))
                self._frames[0] = (first_times[index:], first_values[index:])

    def snapshot(self, window_seconds: float = 0.1) -> dict:
        with self._lock:
            frames, rate = list(self._frames), self._rate
        state = {"points": [], "frequency_hz": None, "sample_rate_hz": None,
                 "mean_mv": None, "rms_ac_mv": None,
                 "analysis_duration_seconds": 0.0, "coverage_fraction": 0.0,
                 "peak_to_peak_mv": None, "retained_samples": 0,
                 "frequency_status": "waiting"}
        if not frames:
            return state
        times_us = np.concatenate([frame[0] for frame in frames])
        values = np.concatenate([frame[1] for frame in frames])
        times = (times_us - times_us[0]) / 1e6
        history_times, history_values = times, values
        recent = times >= times[-1] - 4.0
        times, values = times[recent], values[recent]
        times = times - times[0]
        duration = float(times[-1])
        state.update(retained_samples=len(times_us), analysis_duration_seconds=round(duration, 4))
        finite = np.isfinite(values)
        differences = np.diff(times)
        actual_rate = 1 / float(np.median(differences)) if differences.size else None
        state["sample_rate_hz"] = round(actual_rate, 1) if actual_rate else None
        if np.any(finite):
            state["peak_to_peak_mv"] = int(np.ptp(values[finite]))
            state["mean_mv"] = round(float(np.mean(values[finite])), 4)
            state["rms_ac_mv"] = round(float(np.std(values[finite])), 4)

        if window_seconds > 0:
            state["points"] = self._plot(history_times, history_values, window_seconds, rate)

        state["frequency_status"] = "collecting" if duration < 2 else "no_periodic_signal"
        if duration < 2 or rate < 500 or len(times) < 32:
            return state
        grid = np.arange(0, times[-1], 1 / rate)
        # Failed samples are NaN, so interpolation leaves NaN around them
        # rather than bridging the gap.
        regular = np.interp(grid, times, values)
        valid_grid = np.isfinite(regular)
        # Mask delivery gaps rather than manufacturing a line through missing frames.
        left = np.searchsorted(times, grid, side="right") - 1
        right = np.minimum(left + 1, len(times) - 1)
        in_gap = ((times[right] - times[left] > 3 / rate)
                  & (grid > times[left]) & (grid < times[right]))
        valid_grid[in_gap] = False
        coverage = float(np.mean(valid_grid))
        state["coverage_fraction"] = round(coverage, 4)
        if coverage < 0.85 or (differences.size and np.max(differences) > 0.05):
            state["frequency_status"] = "sample_gaps"
            return state
        if not np.any(valid_grid) or np.ptp(regular[valid_grid]) < 5:
            return state
        centred = np.zeros(grid.size)
        centred[valid_grid] = regular[valid_grid] - np.mean(regular[valid_grid])
        spectrum = np.abs(np.fft.rfft(centred * np.hanning(grid.size)))
        spectrum[0] = 0
        peak = int(np.argmax(spectrum))
        if spectrum[peak] < max(1e-9, float(np.median(spectrum[1:])) * 8):
            return state
        correction = 0.0
        if 0 < peak < spectrum.size - 1:
            a, b, c = np.log(spectrum[peak - 1:peak + 2] + 1e-12)
            denominator = a - 2 * b + c
            if abs(denominator) > 1e-12:
                correction = float(np.clip(0.5 * (a - c) / denominator, -0.5, 0.5))
        frequency = (peak + correction) * rate / grid.size
        # One spectral bin accounts for estimation error at the declared upper limit.
        if frequency < 0.5 or frequency > min(1000, actual_rate * 0.4) + rate / grid.size:
            state["frequency_status"] = "outside_sampling_range"
            return state
        state.update(frequency_hz=round(frequency, 2), frequency_status="detected")
        return state

    def _plot(self, history_times: np.ndarray, history_values: np.ndarray,
              window_seconds: float, rate: int) -> list:
        """[seconds before newest, mV] pairs, with None marking a gap."""
        visible = history_times >= history_times[-1] - window_seconds
        plot_times, plot_values = history_times[visible], history_values[visible]
        breaks = ~np.isfinite(plot_values)
        if len(plot_times) > 1:
            breaks[1:] |= np.diff(plot_times) > 3 / rate
        budget = self.max_points // 2
        if len(plot_times) > budget:
            # Keep each bucket's minimum and maximum so brief excursions survive.
            groups = max(1, (budget - 2) // 2)
            selected = [0, len(plot_times) - 1]
            edges = np.linspace(0, len(plot_times), groups + 1, dtype=int)
            for start, stop in zip(edges[:-1], edges[1:]):
                bucket = plot_values[start:stop]
                valid = np.flatnonzero(np.isfinite(bucket))
                if valid.size:
                    selected.extend((start + int(valid[np.argmin(bucket[valid])]),
                                     start + int(valid[np.argmax(bucket[valid])])))
            selected = np.unique(selected)
        else:
            selected = np.arange(len(plot_times))
        points: list = []
        previous = -1
        for index in selected:
            if np.any(breaks[previous + 1:index + 1]) and points and points[-1] is not None:
                points.append(None)
            if np.isfinite(plot_values[index]):
                points.append([round(float(plot_times[index] - history_times[-1]), 6),
                               int(plot_values[index])])
            previous = index
        return points
