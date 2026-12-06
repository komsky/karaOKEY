"""Realistic synthetic test songs with ground truth, for benchmarking the timing/pitch pipeline offline.

The "singer" is a glottal pulse train (harmonics with spectral tilt, jitter/shimmer, vibrato, portamento) shaped
by vowel formant resonators; syllables start with consonant-like onsets (noise bursts for fricatives/plosives,
low-formant voiced murmur for nasals/liquids), lines are separated by breaths, line-final syllables are held,
ad-libs written in (parentheses) are sung but are not part of the ground truth, choruses repeat with the same
melody, and the stem gets a room reverb. The backing track has kick/snare/hats, a bass line and chord pads
(pads overlap the vocal range on purpose). Ground truth: word and syllable start/end (syllable start = start of
its consonant onset) and the sung MIDI pitch per syllable.
"""
from __future__ import annotations

import hashlib
from dataclasses import dataclass, field

import numpy as np
from scipy import signal

from .lyrics import parse_lyrics
from .syllables import split_word

SR = 44100

LYRICS_EN = """[Intro]

[Verse 1]
City lights are fading slowly
I can hear the night is calling (oh)
Every step I take without you
Feels like walking on the water

[Chorus]
Hold me close tonight
Never let me go (never let me go)
We are burning brighter
Like a fire in the snow

[Verse 2]
Morning comes and I remember
All the words we never said
Running through the empty station
With your picture in my head

[Chorus]
Hold me close tonight
Never let me go (never let me go)
We are burning brighter
Like a fire in the snow

[Bridge]
Oh the river keeps on flowing
And I'm waiting by the shore (yeah)

[Chorus]
Hold me close tonight
Never let me go (never let me go)
We are burning brighter
Like a fire in the snow
"""

LYRICS_PL = """[Verse 1]
Światło miasta gaśnie powoli
Słyszę jak noc woła mnie (oh)
Każdy krok bez ciebie boli
Idę dalej sama we mgle

[Chorus]
Trzymaj mnie tej nocy
Nigdy nie puszczaj mnie (nie puszczaj)
Płoniemy coraz jaśniej
Jak ogień na śniegu

[Verse 2]
Rano wraca każde słowo
Którego nie powiedzieliśmy
Biegnę przez pusty peron
Z twoim zdjęciem w sercu

[Chorus]
Trzymaj mnie tej nocy
Nigdy nie puszczaj mnie (nie puszczaj)
Płoniemy coraz jaśniej
Jak ogień na śniegu
"""

# (F1, F2, F3) in Hz, male-ish; female voices are scaled up
_FORMANTS = {"a": (750, 1250, 2550), "e": (520, 1850, 2550), "i": (320, 2250, 3000), "o": (520, 900, 2450),
             "u": (350, 850, 2300), "y": (420, 1650, 2500), "ą": (600, 1000, 2450), "ę": (500, 1750, 2500),
             "ó": (350, 850, 2300)}
_FRICATIVES = set("sfzhxśźżcv") | {"sh", "ch", "th", "sz", "cz", "rz", "ść", "ć"}
_PLOSIVES = set("ptkbdgq")
_SONORANTS = set("mnlrwjył ń")
_VOWEL_LETTERS = "aeiouyąęóéáíúàèìòùäöü"


@dataclass
class Variant:
    name: str
    lang: str = "en"
    bpm: float = 96.0
    low: int = 60  # vocal range (MIDI)
    high: int = 74
    tonic: int = 0  # key, pitch class
    female: bool = True
    seed: int = 1
    vocal_db: float = 0.0  # vocal RMS relative to backing RMS (while singing)
    sections: int = 99  # how many lyric sections to render (fewer = shorter test song)
    reverb: float = 0.18
    intro_sec: float = 0.0  # extra instrumental intro (with a lead-synth melody in the vocal range)
    outro_sec: float = 0.0  # extra instrumental outro (same)
    sung: str | None = None  # lyrics actually sung (default: the built-in song for `lang`, cut to `sections`)
    written: str | None = None  # lyrics given to the analyzer (default = sung); may skip/condense/add lines


VARIANTS = {
    "en-female-96": Variant("en-female-96"),
    "en-male-128": Variant("en-male-128", bpm=128, low=48, high=62, tonic=7, female=False, seed=2, vocal_db=-1.5),
    "pl-female-110": Variant("pl-female-110", lang="pl", bpm=110, low=58, high=72, tonic=9, seed=3, vocal_db=-0.5),
}


_V1 = """[Verse 1]
City lights are fading slowly
I can hear the night is calling (oh)
Every step I take without you
Feels like walking on the water
"""
_V2 = """[Verse 2]
Morning comes and I remember
All the words we never said
Running through the empty station
With your picture in my head
"""
_CH = """[Chorus]
Hold me close tonight
Never let me go
Never let me go
We are burning brighter
Like a fire in the snow
"""

# robustness cases (bench --variant ...; tests/test_bench.py)
ROBUST = {
    # 30 s instrumental intro and 20 s outro with a lead synth melody in the vocal range
    "long-intro": Variant("long-intro", bpm=104, seed=21, sections=2, intro_sec=30.0, outro_sec=20.0),
    # the lyrics have two lines the singer skipped
    "unsung-line": Variant("unsung-line", bpm=100, seed=22, sung=_V1 + "\n" + _CH + "\n" + _V2,
                           written=_V1.replace("Every step", "Shadows dancing on the ceiling\nEvery step") + "\n" + _CH
                           + "\n" + _V2.replace("Running through", "Counting every falling star tonight\nRunning through")),
    # chorus written once with "(x2)" on a line, later only as an empty "[Chorus x2]" tag
    "repeat-chorus": Variant("repeat-chorus", bpm=112, seed=23, sung=_V1 + "\n" + _CH + "\n" + _V2 + "\n" + _CH + "\n" + _CH,
                             written=_V1 + "\n" + _CH.replace("Never let me go\nNever let me go", "Never let me go (x2)")
                             + "\n" + _V2 + "\n[Chorus x2]\n"),
}


@dataclass
class TruthSyllable:
    text: str
    start: float
    end: float
    midi: int
    word: int
    line: int
    vowel_start: float = 0.0


@dataclass
class TruthWord:
    word: str
    start: float
    end: float
    line: int


@dataclass
class SynthSong:
    variant: Variant
    lyrics: str
    mix: np.ndarray
    vocals: np.ndarray
    sr: int
    words: list[TruthWord]
    syllables: list[TruthSyllable]
    adlibs: list[tuple[float, float]] = field(default_factory=list)
    sung_lyrics: str = ""

    @property
    def duration(self) -> float:
        return len(self.mix) / self.sr

    def truth_for_written(self) -> list[TruthWord | None]:
        """One entry per word of parse_lyrics(self.lyrics) (what the analyzer is given): its ground truth, or
        None for words of lines that are written but not sung."""
        import difflib

        from .lyrics import norm_word

        wl = parse_lyrics(self.lyrics).lines
        sl = parse_lyrics(self.sung_lyrics or self.lyrics).lines
        key = lambda ln: " ".join(norm_word(w) for w in ln.words)  # noqa: E731
        by_line: dict[int, list[TruthWord]] = {}
        for tw in self.words:
            by_line.setdefault(tw.line, []).append(tw)
        line_map: dict[int, int] = {}
        sm = difflib.SequenceMatcher(None, [key(x) for x in wl], [key(x) for x in sl], autojunk=False)
        for tag, i1, i2, j1, j2 in sm.get_opcodes():
            if tag == "equal":
                for k in range(i2 - i1):
                    line_map[i1 + k] = j1 + k
        out: list[TruthWord | None] = []
        for i, ln in enumerate(wl):
            tws = by_line.get(line_map[i], []) if i in line_map else []
            out.extend(tws if len(tws) == len(ln.words) else [None] * len(ln.words))
        return out


def _seed(*parts) -> int:
    return int(hashlib.sha1("|".join(map(str, parts)).encode()).hexdigest()[:8], 16)


def _first_vowel(s: str) -> str:
    for ch in s.lower():
        if ch in _VOWEL_LETTERS:
            return {"é": "e", "á": "a", "í": "i", "ú": "u", "ä": "a", "ö": "o", "ü": "u"}.get(ch, ch)
    return "a"


def _onset_kind(s: str) -> tuple[str, float]:
    """Consonant onset class and duration (s) of a syllable's leading consonants."""
    low = s.lower()
    lead = ""
    for ch in low:
        if ch in _VOWEL_LETTERS:
            break
        if ch.isalpha():
            lead += ch
    if not lead:
        return "none", 0.0
    if lead[:2] in _FRICATIVES or lead[0] in _FRICATIVES:
        return "fric", 0.07 + 0.012 * (len(lead) - 1)
    if lead[0] in _PLOSIVES:
        return "plos", 0.035 + 0.01 * (len(lead) - 1)
    return "son", 0.05 + 0.01 * (len(lead) - 1)


def _resonators(x: np.ndarray, formants, sr: int, bws=(80, 100, 140)) -> np.ndarray:
    y = np.zeros_like(x)
    for (f, bw, g) in zip(formants, bws, (1.0, 0.6, 0.3)):
        r = np.exp(-np.pi * bw / sr)
        th = 2 * np.pi * f / sr
        b = [1 - r]
        a = [1, -2 * r * np.cos(th), r * r]
        y += g * signal.lfilter(b, a, x)
    return y


def _glottal(f0: np.ndarray, sr: int, rng) -> np.ndarray:
    """Band-limited glottal-like source: harmonics with ~-10 dB/oct tilt, jitter + shimmer."""
    jitter = 1 + 0.004 * signal.lfilter([1], [1, -0.995], rng.normal(0, 0.1, len(f0)))
    f = f0 * jitter
    ph = 2 * np.pi * np.cumsum(f) / sr
    out = np.zeros(len(f0))
    fmax = float(np.max(f0)) if len(f0) else 200.0
    K = int(min(40, 7000 / max(fmax, 50)))
    for k in range(1, K + 1):
        out += (k ** -1.6) * np.sin(k * ph + 0.3 * k)
    shimmer = 1 + 0.05 * signal.lfilter([1], [1, -0.99], rng.normal(0, 0.05, len(f0)))
    return out * shimmer


def _bandnoise(n: int, lo: float, hi: float, sr: int, rng) -> np.ndarray:
    if n <= 8:
        return np.zeros(n)
    sos = signal.butter(4, [lo / (sr / 2), min(hi, sr / 2 - 100) / (sr / 2)], btype="band", output="sos")
    return signal.sosfilt(sos, rng.normal(0, 1, n))


def _render_syllable(text: str, midi: float, prev_midi: float | None, dur: float, female: bool, rng, sr: int,
                     level: float = 1.0) -> tuple[np.ndarray, float]:
    """Render one sung syllable (consonant onset + vowel + optional coda). Returns (audio, vowel_offset_s)."""
    kind, cdur = _onset_kind(text)
    cdur = min(cdur, 0.35 * dur)
    n = int(round(dur * sr))
    nc = int(round(cdur * sr))
    nv = n - nc
    out = np.zeros(n)
    if kind == "fric":
        hi = 9000 if text.lower()[:1] in "sśzcż" else 6000
        burst = _bandnoise(nc, 2500 if hi > 6000 else 1200, hi, sr, rng)
        env = np.sin(np.linspace(0, np.pi, nc)) ** 0.7
        out[:nc] += 0.22 * burst * env
    elif kind == "plos":
        k = min(nc, int(0.018 * sr))
        burst = _bandnoise(k, 800, 6000, sr, rng) * np.exp(-np.arange(k) / (0.004 * sr))
        out[nc - k:nc] += 0.35 * burst
    # pitch contour: portamento from the previous note, vibrato fading in on long notes
    t = np.arange(n) / sr
    target = midi + 0.03 * rng.normal()
    m = np.full(n, target)
    if prev_midi is not None and abs(prev_midi - midi) < 7:
        g = min(0.07, 0.3 * dur)
        gl = t < g
        m[gl] = prev_midi + (target - prev_midi) * (0.5 - 0.5 * np.cos(np.pi * t[gl] / g))
    depth = 0.35 * np.clip((t - 0.25) / 0.3, 0, 1)  # semitones
    rate = 5.3 + 0.4 * rng.random()
    m = m + depth * np.sin(2 * np.pi * rate * t + rng.random() * 6.28)
    f0 = 440.0 * 2 ** ((m - 69) / 12)
    src = _glottal(f0, sr, rng)
    vow = _first_vowel(text)
    fm = np.array(_FORMANTS.get(vow, _FORMANTS["a"]), float) * (1.17 if female else 1.0)
    voiced = _resonators(src, fm, sr)
    # sonorant onsets: voiced murmur with low formants and less energy
    venv = np.ones(n)
    if kind == "son" and nc > 0:
        mur = _resonators(src[:nc], (280, 1300, 2500), sr)
        venv[:nc] = 0.0
        out[:nc] += 0.35 * mur * np.linspace(0.4, 1.0, nc)
    elif nc > 0:
        venv[:nc] = 0.0
    att = int(0.025 * sr)
    rel = int(min(0.06, 0.25 * dur) * sr)
    if nv > att:
        venv[nc:nc + att] *= np.linspace(0, 1, att)
    venv[n - rel:] *= np.linspace(1, 0, rel) ** 1.5
    # coda consonant (word-final 't', 's', ...) takes the last bit of the syllable
    coda = text.lower().rstrip("',.!?")[-1:] if text else ""
    if coda and coda not in _VOWEL_LETTERS and nv > int(0.15 * sr):
        k = int(0.05 * sr)
        venv[n - k:] *= np.linspace(1, 0.05, k)
        if coda in "stzfxśćż":
            out[n - k:] += 0.12 * _bandnoise(k, 3000, 9000, sr, rng) * np.sin(np.linspace(0, np.pi, k))
    # loudness: slight swell on long notes
    swell = 1 + 0.15 * np.sin(np.pi * np.clip(t / max(dur, 1e-3), 0, 1))
    out += voiced * venv * swell
    peak_norm = 0.25 * level / (np.sqrt(np.mean(voiced[nc:] ** 2)) + 1e-9) if nv > 0 else 1.0
    out[nc:] *= peak_norm
    if nc:
        out[:nc] *= 0.25 * level / (np.sqrt(np.mean(voiced[nc:] ** 2)) + 1e-9) if kind == "son" else 1.0
    return out, cdur


def _breath(n: int, sr: int, rng) -> np.ndarray:
    x = _bandnoise(n, 500, 5000, sr, rng)
    return 0.025 * x * np.sin(np.linspace(0, np.pi, n)) ** 2


def _reverb(x: np.ndarray, sr: int, wet: float, rng) -> np.ndarray:
    if wet <= 0:
        return x
    n = int(1.2 * sr)
    t = np.arange(n) / sr
    ir = rng.normal(0, 1, n) * np.exp(-t * 6.9 / 1.1)
    ir[: int(0.02 * sr)] = 0
    sos = signal.butter(2, 5000 / (sr / 2), output="sos")
    ir = signal.sosfilt(sos, ir)
    ir /= np.sqrt(np.sum(ir ** 2))
    tail = signal.fftconvolve(x, ir)[: len(x)]
    return x + wet * tail


# ----------------------------------------------------------------------------------- melody + timing

def _scale(tonic: int, low: int, high: int) -> list[int]:
    major = {0, 2, 4, 5, 7, 9, 11}
    return [m for m in range(low, high + 1) if (m - tonic) % 12 in major]


def _plan(v: Variant):
    """Lay out lines: syllables with 8th-note durations, line-final holds, rests, ad-libs, intro/outro bars."""
    text = v.sung or (LYRICS_EN if v.lang == "en" else LYRICS_PL)
    # keep only the first `sections` sections (by [Tag] lines)
    out_lines, sec = [], 0
    for raw in text.strip().splitlines():
        if raw.strip().startswith("[") and v.sung is None:
            sec += 1
            if sec > v.sections + (1 if v.lang == "en" else 0):  # [Intro] has no lines
                break
        out_lines.append(raw)
    lyrics_text = "\n".join(out_lines) + "\n"
    eighth = 60.0 / v.bpm / 2
    scale = _scale(v.tonic, v.low, v.high)
    rng = np.random.default_rng(v.seed)
    events = []  # (kind, ...) in eighths
    pos = 16 * 2 + round(v.intro_sec / eighth)  # 4 bars intro (16 beats = 32 eighths) + any extra intro
    for raw in out_lines:
        s = raw.strip()
        if not s or s.startswith("["):
            if s.startswith("[") and events:
                pos += 4  # a little extra room between sections
            continue
        main = s.split("(")[0]
        adlib = s[s.index("(") + 1: s.index(")")] if "(" in s and ")" in s else ""
        words = [w for w in main.split() if any(c.isalnum() for c in w)]
        lr = np.random.default_rng(_seed(v.name, v.seed, main))  # same line -> same melody & rhythm (repeated chorus)
        sylls = [(wi, p) for wi, w in enumerate(words) for p in split_word(w, v.lang)]
        n = len(sylls)
        durs = lr.choice([1, 1, 1, 2, 2], n).astype(float)
        if n >= 6:
            durs[lr.integers(1, n - 1)] = 3  # a mid-line long syllable
        durs[-1] = float(lr.choice([3, 4, 6]))  # held note at the end of the line
        idx = int(lr.integers(1, max(2, len(scale) - 3)))
        pitches = []
        for k in range(n):
            idx = int(np.clip(idx + lr.choice([-2, -1, -1, 0, 1, 1, 2]), 0, len(scale) - 1))
            pitches.append(scale[idx])
        line = {"words": words, "sylls": sylls, "durs": durs, "pitches": pitches, "start": pos, "adlib": adlib}
        events.append(line)
        pos += durs.sum()
        if adlib:
            line["adlib_start"] = pos + 1
            pos += 1 + 2 * len(adlib.split()) + 1
        pos += float(rng.choice([1, 2, 2, 3, 4]))  # rest between lines (sometimes only an eighth)
    total = (pos + 16 + round(v.outro_sec / eighth)) * eighth
    return lyrics_text, events, eighth, total


def make_song(variant: Variant | str = "en-female-96", sr: int = SR) -> SynthSong:
    v = VARIANTS[variant] if isinstance(variant, str) else variant
    lyrics_text, lines, eighth, total = _plan(v)
    rng = np.random.default_rng(v.seed + 100)
    n_total = int(total * sr)
    voc = np.zeros(n_total)
    words: list[TruthWord] = []
    sylls: list[TruthSyllable] = []
    adlibs = []
    prev = None
    word_base = 0
    for li, ln in enumerate(lines):
        t = ln["start"] * eighth
        # breath just before the line (when there is room)
        b = int(0.28 * sr)
        b0 = int((t - 0.36) * sr)
        if b0 > 0 and (not sylls or sylls[-1].end < t - 0.4):
            voc[b0:b0 + b] += _breath(b, sr, rng)
        wstart: dict[int, float] = {}
        wend: dict[int, float] = {}
        for k, ((wi, piece), d, p) in enumerate(zip(ln["sylls"], ln["durs"], ln["pitches"])):
            dur = d * eighth
            # human timing: small random early/late placement
            jit = float(rng.normal(0, 0.012))
            st = max(0.0, t + jit)
            sound_dur = dur - (0.04 if k + 1 < len(ln["sylls"]) and ln["sylls"][k + 1][0] != wi else 0.0)
            x, cdur = _render_syllable(piece, p, prev, sound_dur, v.female, rng, sr)
            i0 = int(st * sr)
            voc[i0:i0 + len(x)] += x[: max(0, n_total - i0)]
            sylls.append(TruthSyllable(piece, st, st + sound_dur, int(p), word_base + wi, li, st + cdur))
            wstart.setdefault(wi, st)
            wend[wi] = st + sound_dur
            prev = p
            t += dur
        for wi, w in enumerate(ln["words"]):
            words.append(TruthWord(w, wstart[wi], wend[wi], li))
        word_base += len(ln["words"])
        if ln["adlib"]:
            ta = ln["adlib_start"] * eighth
            a0 = ta
            for aw in ln["adlib"].split():
                for piece in split_word(aw, v.lang):
                    p = int(np.clip(ln["pitches"][-1] + rng.choice([-3, 0, 2]), v.low - 2, v.high + 2))
                    x, _ = _render_syllable(piece, p, prev, eighth * 0.95, v.female, rng, sr, level=0.55)
                    i0 = int(ta * sr)
                    voc[i0:i0 + len(x)] += x[: max(0, n_total - i0)]
                    ta += eighth
                    prev = p
            adlibs.append((a0, ta))
        prev = None
    voc = _reverb(voc, sr, v.reverb, rng)
    back = _backing(v, lines, eighth, n_total, sr, rng)
    # level: vocal RMS while singing vs backing RMS
    act = np.zeros(n_total, bool)
    for s in sylls:
        act[int(s.start * sr):int(s.end * sr)] = True
    vr = np.sqrt(np.mean(voc[act] ** 2)) if act.any() else 1.0
    br = np.sqrt(np.mean(back ** 2)) + 1e-9
    back *= vr / br * 10 ** (-v.vocal_db / 20)
    mix = voc + back
    peak = np.max(np.abs(mix)) + 1e-9
    g = 0.89 / peak
    return SynthSong(v, v.written or lyrics_text, (mix * g).astype(np.float32), (voc * g).astype(np.float32), sr, words,
                     sylls, adlibs, sung_lyrics=lyrics_text)


def _backing(v: Variant, lines, eighth: float, n: int, sr: int, rng) -> np.ndarray:
    out = np.zeros(n)
    beat = 2 * eighth
    nbeats = int(n / sr / beat)
    # drums
    kl = int(0.25 * sr)
    tk = np.arange(kl) / sr
    kick = np.sin(2 * np.pi * np.cumsum(50 + 90 * np.exp(-tk * 30)) / sr) * np.exp(-tk * 14)
    sl = int(0.2 * sr)
    snare = (_bandnoise(sl, 1500, 8000, sr, rng) * 0.6 + np.sin(2 * np.pi * 190 * np.arange(sl) / sr)) * np.exp(-np.arange(sl) / sr * 22)
    hl = int(0.05 * sr)
    hat = _bandnoise(hl, 7000, 15000, sr, rng) * np.exp(-np.arange(hl) / sr * 70)

    def put(x, t, g):
        i = int(t * sr)
        if i >= n:
            return
        m = min(len(x), n - i)
        out[i:i + m] += g * x[:m]

    first = lines[0]["start"] * eighth if lines else 0
    for b in range(nbeats):
        t = b * beat
        drums_on = t >= min(first - 8 * beat, 8 * beat)  # drums come in a bar before the vocals (or after 2 bars)
        if drums_on:
            if b % 4 in (0, 2):
                put(kick, t, 1.0)
            if b % 4 == 3 and rng.random() < 0.4:
                put(kick, t + eighth, 0.7)
            if b % 4 in (1, 3):
                put(snare, t, 0.55)
        put(hat, t, 0.18)
        put(hat, t + eighth, 0.12)
    # chords: I V vi IV in the song key, one per bar
    prog = [0, 7, 9, 5]
    bar = 4 * beat
    nbar = int(np.ceil(n / sr / bar))
    for k in range(nbar):
        root = v.tonic + prog[k % 4]
        minor = prog[k % 4] == 9
        third = 3 if minor else 4
        t0, t1 = k * bar, min(n / sr, (k + 1) * bar)
        i0, i1 = int(t0 * sr), int(t1 * sr)
        tt = np.arange(i1 - i0) / sr
        # pad: three chord tones around MIDI 60-67, detuned saws, slow attack
        pad = np.zeros(i1 - i0)
        for iv in (0, third, 7):
            m = 60 + (root + iv - 60) % 12
            f = 440 * 2 ** ((m - 69) / 12)
            for det in (-0.004, 0.004):
                pad += signal.sawtooth(2 * np.pi * f * (1 + det) * tt + rng.random() * 6)
        pad *= np.minimum(1, tt / 0.3) * np.minimum(1, (t1 - t0 - tt) / 0.1)
        out[i0:i1] += 0.05 * pad
        # bass: root in octave 2, eighth notes
        fb = 440 * 2 ** ((36 + root % 12 - 69) / 12)
        bass = signal.sawtooth(2 * np.pi * fb * tt) * (0.6 + 0.4 * (np.mod(tt, eighth) < eighth * 0.8))
        out[i0:i1] += 0.18 * bass * np.exp(-np.mod(tt, eighth) * 4)
    if v.intro_sec > 0 or v.outro_sec > 0:
        # lead synth (square-ish, in the vocal range) playing a melody in the long intro / outro
        last = max((ln["start"] + ln["durs"].sum()) * eighth for ln in lines) if lines else 0.0
        spans = [(8 * beat, first - 2 * beat)] if v.intro_sec > 0 else []
        if v.outro_sec > 0:
            spans.append((last + 2 * beat, n / sr - 2 * beat))
        scale = _scale(v.tonic, v.low, v.high)
        for a, b in spans:
            t = a
            k = len(scale) // 2
            while t + 2 * eighth <= b:
                d = eighth * float(rng.choice([2, 2, 4]))
                k = int(np.clip(k + rng.choice([-2, -1, 1, 2]), 0, len(scale) - 1))
                i0, i1 = int(t * sr), min(n, int((t + 0.9 * d) * sr))
                tt = np.arange(i1 - i0) / sr
                f = 440 * 2 ** ((scale[k] - 69) / 12)
                note = np.sign(np.sin(2 * np.pi * f * tt)) * 0.5 + 0.5 * np.sin(2 * np.pi * 2 * f * tt)
                out[i0:i1] += 0.06 * note * np.minimum(1, tt / 0.01) * np.exp(-tt * 2.0)
                t += d
    sos_pad = signal.butter(2, 2500 / (sr / 2), output="sos")
    return signal.sosfilt(sos_pad, out)


def suno_like_words(song: SynthSong, seed: int = 7, offset: float = 0.0, bad_frac: float = 0.12) -> list:
    """Fake Suno aligned_words for a synthetic song: small jitter, a global offset, and some words with
    success=false / low p_align and wrong times (collapsed or displaced), like the real endpoint produces."""
    from .suno import SunoWord

    rng = np.random.default_rng(seed)
    ly = parse_lyrics(song.lyrics)
    out = []
    flat = ly.flat_words()
    for (w, li), tw in zip(flat, song.truth_for_written()):
        if tw is None:  # written but not sung: the aligner squeezes it somewhere and doubts it
            t = out[-1].end if out else 0.0
            sw = SunoWord(w, t, t + 0.05, float(rng.uniform(0.05, 0.3)), newline_before=not out or out[-1]._line != li)
            sw._line = li  # type: ignore[attr-defined]
            out.append(sw)
            continue
        s = tw.start + offset + rng.normal(0, 0.04)
        e = tw.end + offset + rng.normal(0, 0.05)
        conf = float(np.clip(rng.normal(0.85, 0.08), 0.5, 1.0))
        if rng.random() < bad_frac:
            conf = float(rng.uniform(0.05, 0.4))
            mode = rng.integers(0, 3)
            if mode == 0:  # collapsed onto the previous word end
                s = e = out[-1].end if out else s
            elif mode == 1:  # displaced by a second or more
                d = rng.choice([-1, 1]) * rng.uniform(0.8, 2.5)
                s, e = s + d, e + d
            else:  # stretched over the following pause
                e = e + rng.uniform(1.0, 3.0)
        newline = not out or out[-1]._line != li
        sw = SunoWord(w, max(0.0, float(s)), max(0.0, float(e)), conf, newline_before=newline)
        sw._line = li  # type: ignore[attr-defined]
        out.append(sw)
    return out


def ctc_like_words(song: SynthSong, seed: int = 11, offset: float = 0.12, collapsed_frac: float = 0.08,
                   late_frac: float = 0.06) -> list:
    """Simulated MMS CTC forced-aligner output (what `align.align_ctc` returns) for a synthetic song: words in
    the right order, jittered boundaries, a global bias (`offset`), peaky starts that land late on some words,
    a few words collapsed to (near) zero length onto their neighbour, ends extended to the next word."""
    from .align import AlignedWord, extend_ends, fix_monotonic

    rng = np.random.default_rng(seed)
    ly = parse_lyrics(song.lyrics)
    out: list[AlignedWord] = []
    for (w, li), tw in zip(ly.flat_words(), song.truth_for_written()):
        if tw is None:  # written but not sung
            t = out[-1].end if out else 0.0
            out.append(AlignedWord(w, t, t, float(rng.uniform(0.05, 0.3)), li))
            continue
        s = tw.start + offset + rng.normal(0, 0.05)
        e = tw.end + offset + rng.normal(0, 0.06)
        conf = float(rng.uniform(0.35, 0.9))
        r = rng.random()
        if r < collapsed_frac and out:
            s = e = out[-1].end  # collapsed onto the previous word
            conf = float(rng.uniform(0.05, 0.3))
        elif r < collapsed_frac + late_frac:
            s = min(e - 0.05, s + rng.uniform(0.15, 0.35))  # spike on a late letter
        out.append(AlignedWord(w, max(0.0, float(s)), max(0.0, float(e)), conf, li))
    fix_monotonic(out)
    extend_ends(out, song.duration)
    fix_monotonic(out)
    return out
