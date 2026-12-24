#!/usr/bin/env python3
"""Sample recordings for the store screenshots: for each, a `.done.json` (as the recorder
leaves when it finishes) and a speech-like `.wave` loudness file. The audio file itself is a
copy of a real recording made on the emulator (store.sh copies it in). Writes to OUTDIR and
prints `id category` lines."""
import json, math, os, random, sys, time

OUT = sys.argv[1]
os.makedirs(OUT, exist_ok=True)
now = int(time.time() * 1000)
DAY = 86400000
M = 60000


def wave(ms, seed):
    rnd = random.Random(seed)
    out = bytearray()
    n = ms // 50
    i = 0
    while i < n:
        phrase = rnd.randint(30, 90)  # 1.5–4.5 s
        gain = rnd.uniform(0.7, 1.0)
        for k in range(min(phrase, n - i)):
            syl = 0.5 - 0.5 * math.cos(2 * math.pi * k * 0.05 * 4.2 + rnd.uniform(-0.4, 0.4))
            out.append(int(max(40, min(250, (120 + 120 * syl) * gain + rnd.uniform(-12, 12)))))
        i += phrase
        gap = rnd.randint(4, 22)
        for _ in range(min(gap, max(0, n - i))):
            out.append(rnd.randint(25, 55))
        i += gap
    return bytes(out[:n])


recs = [
    ("rstore1", "Biology lecture", "Lectures", now - 2 * 3600 * 1000, 48 * M + 36000,
     [(3 * M + 12000, "Key definition"), (9 * M + 40000, "Exam topic"), (21 * M + 5000, "Diagram on the board"), (46 * M + 10000, "Homework")]),
    ("rstore2", "Team stand-up", "Meetings", now - DAY - 3 * 3600 * 1000, 14 * M + 2000, [(11 * M + 30000, "Action items")]),
    ("rstore3", "Song idea — verse 2", "Ideas", now - 3 * DAY, 3 * M + 18000, []),
    ("rstore4", "Interview with Maya", "Meetings", now - 9 * DAY, 37 * M + 50000,
     [(2 * M, "Background"), (6 * M + 20000, "First job"), (11 * M, "The move"), (17 * M + 40000, "Big quote"), (24 * M, "Advice"), (31 * M, "Follow-up"), (36 * M, "Thanks")]),
    ("rstore5", "Chemistry revision", "Lectures", now - 12 * DAY, 52 * M + 14000,
     [(5 * M, "Mole ratios"), (18 * M, "Past paper Q4"), (40 * M, "Formula sheet")]),
    ("rstore6", "Grocery list", "", now - 15 * DAY, 42000, []),
]
for i, (rid, name, cat, started, dur, marks) in enumerate(recs):
    with open(f"{OUT}/{rid}.wave", "wb") as f:
        f.write(wave(dur, i))
    done = {"name": name, "startedAt": started, "durationMs": dur, "sampleRate": 48000, "file": f"{rid}.m4a",
            "bookmarks": [{"ms": ms, "label": l} for ms, l in marks]}
    with open(f"{OUT}/{rid}.done.json", "w") as f:
        json.dump(done, f)
    print(rid, cat or "-")
