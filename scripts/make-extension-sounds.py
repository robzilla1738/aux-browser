#!/usr/bin/env python3
"""Writes Aux's two sounds to assets/extension-sounds/, which the Agent extension plays: a soft two-note rise
when a chat finishes, and one note for a notification.
Each note is a mallet-like tone: a sine with a quieter octave and twelfth, a quick attack and an
exponential decay. 44.1 kHz, 16-bit, mono, 0.45 s, peaking near -7 dBFS.

    python3 scripts/make-extension-sounds.py
"""
import math, struct, wave
from pathlib import Path

RATE, SECONDS, PEAK = 44100, 0.45, 0.45
OUT = Path(__file__).resolve().parent.parent / "assets" / "extension-sounds"


def note(frequency, start, decay):
    """One struck note as a function of time."""
    def at(t):
        t -= start
        if t < 0:
            return 0.0
        attack = min(t / 0.006, 1.0)
        body = math.sin(2 * math.pi * frequency * t) + 0.32 * math.sin(2 * math.pi * 2 * frequency * t) * math.exp(-t * 9) \
            + 0.12 * math.sin(2 * math.pi * 3 * frequency * t) * math.exp(-t * 16)
        return attack * math.exp(-t * decay) * body
    return at


def write(name, notes):
    count = int(RATE * SECONDS)
    samples = [sum(voice(i / RATE) for voice in notes) for i in range(count)]
    # A short fade at the end, so the file never stops on a step.
    for i in range(count - 441, count):
        samples[i] *= (count - i) / 441
    scale = PEAK / max(abs(sample) for sample in samples)
    with wave.open(str(OUT / name), "wb") as out:
        out.setnchannels(1); out.setsampwidth(2); out.setframerate(RATE)
        out.writeframes(b"".join(struct.pack("<h", round(sample * scale * 32767)) for sample in samples))


OUT.mkdir(parents=True, exist_ok=True)
write("success.wav", [note(659.25, 0.0, 11), note(987.77, 0.11, 9)])       # E5, then B5
write("notification.wav", [note(783.99, 0.0, 10), note(1567.98, 0.0, 18)])  # G5 with its octave
