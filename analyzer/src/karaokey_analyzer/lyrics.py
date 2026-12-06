"""Lyrics parsing: Suno-style [Section] tags (with singers, spoken/rap parts, repeats), (ad-lib) removal,
word/line structure, language guess."""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field, replace
from typing import Optional

_TAG_LINE = re.compile(r"^\s*\[([^\]]*)\]\s*$")
_LEAD_TAG = re.compile(r"^\s*\[([^\]]*)\]\s*(\S.*)$")
_INLINE_TAG = re.compile(r"\[[^\]]*\]")
_PARENS = re.compile(r"\([^)]*\)")
_PL_CHARS = set("ąćęłńóśźżĄĆĘŁŃÓŚŹŻ")
_PL_WORDS = {"się", "nie", "jest", "że", "na", "to", "jak", "mnie", "ty", "ja", "co", "tak", "już", "mi", "by", "czy", "gdy", "bo", "ale", "tylko", "tu", "dla", "był", "jestem"}
_EN_WORDS = {"the", "you", "and", "i", "me", "my", "is", "it", "in", "of", "to", "we", "your", "love", "on", "be", "all", "oh", "don't", "i'm", "can", "with", "this", "that"}

BOTH = "*"  # singer of lines everybody sings ([Both], [Duet], [Chorus - all])

# section vocabulary (English + Polish)
_SECTION_WORDS = {
    "intro", "verse", "pre-chorus", "prechorus", "pre", "chorus", "post-chorus", "postchorus", "hook", "refrain",
    "bridge", "outro", "interlude", "break", "breakdown", "drop", "build", "build-up", "buildup", "solo",
    "instrumental", "coda", "tag", "ending", "end", "fade", "final", "last", "spoken", "rap", "zwrotka", "refren",
    "wstęp", "most", "zakończenie", "przejście", "repeat", "reprise", "vamp", "skit", "ad-lib", "adlib", "ad-libs",
}
_REPEATABLE = {"chorus", "pre-chorus", "prechorus", "post-chorus", "postchorus", "hook", "refrain", "refren"}
_INSTRUMENTS = {
    "guitar", "guitars", "piano", "ukulele", "uke", "drums", "drum", "bass", "synth", "synths", "band", "strings",
    "violin", "viola", "cello", "sax", "saxophone", "trumpet", "horns", "horn", "brass", "orchestra", "orchestral",
    "beat", "beats", "keys", "organ", "flute", "harmonica", "banjo", "mandolin", "accordion", "808", "bells",
    "percussion", "riff", "fiddle", "harp", "pads", "music", "melody", "groove", "whistle", "whistling", "glockenspiel",
}
_GROUP = {"both", "all", "duet", "together", "everyone", "everybody", "group", "choir", "unison", "tutti", "crowd",
          "gang", "ensemble", "chorus-all"}
_MALE = {"male", "man", "men", "boy", "boys", "guy", "him", "he", "baritone", "tenor", "bass-voice"}
_FEMALE = {"female", "woman", "women", "girl", "girls", "lady", "her", "she", "soprano", "alto"}
_RAP_RE = re.compile(r"\b(spoken|speak\w*|rap|raps|rapped|rapping|whisper\w*|narrat\w*|talk\w*|recit\w*|monologue|"
                     r"dialogue|chant\w*|shout\w*|mówione|szept\w*)\b", re.I)
# modifiers next to a singer's name ("Main Kitten solo", "Male vocals", "lead: Anna")
_SINGER_MODS = {"solo", "vocals", "vocal", "voice", "voices", "lead", "sings", "singing", "sung", "only", "part",
                "line", "lines", "singer", "vox"}
_DESCRIPTORS = {
    "soft", "softly", "building", "build", "quiet", "quietly", "loud", "gentle", "gently", "powerful", "emotional",
    "energetic", "slow", "fast", "upbeat", "acoustic", "tiny", "small", "big", "full", "high", "low", "falsetto",
    "belting", "belted", "raspy", "breathy", "harmonies", "harmony", "harmonized", "echo", "echoes", "reverb",
    "fading", "rising", "distorted", "autotune", "auto-tune", "layered", "stacked", "intense", "sad", "happy",
    "angry", "sweet", "dreamy", "calm", "playful", "dramatic", "epic", "melodic", "haunting", "ethereal", "heavy",
    "light", "crescendo", "double", "doubled", "octave", "deep", "warm", "airy", "smooth", "gritty", "rough",
    "anthemic", "catchy", "spoken", "whisper", "whispered", "rap", "tempo", "half-time", "double-time", "key",
    "change", "modulation", "silence", "pause", "beat", "drop", "with", "and", "the", "a", "in", "of", "to", "on",
    "more", "less", "very", "style", "feel", "vibe", "mood", "end", "start", "big", "huge", "massive", "sparse",
    "minimal", "stripped", "back", "down", "up", "outro", "intro", "instrumental", "x2", "x3", "x4", "repeat",
    "female", "male", "kids", "children", "duet", "fx", "sfx", "effect", "effects", "noise", "applause", "laugh",
    "laughs", "laughing", "giggle", "giggles", "meow", "meows", "sigh", "sighs", "breath", "breathing",
}
_DESC_SUFFIX = re.compile(r"(ic|al|ly|ing|ed|ful|ous|ive|less|ish|y)$")
_REPEAT_RE = re.compile(r"(?:^|[\s(\[])(?:[x×]\s*(\d+)|(\d+)\s*[x×])(?=$|[\s)\]])", re.I)
_LINE_REPEAT = re.compile(r"[\s,]*[\(\[]?\s*(?:[x×]\s*(\d+)|(\d+)\s*[x×]|repeat(?:\s*[x×]\s*(\d+))?)\s*[\)\]]?\s*$", re.I)
_STAGE_LINE = re.compile(r"^\s*(\*[^*]*\*|\([^)]*\)|\[[^\]]*\]|\{[^}]*\})\s*$")
_PREFIX = re.compile(r"^\s*[\(\[]?\s*([A-Za-zÀ-ž][\w'À-ž .&+-]{0,30}?)\s*:\s*[\)\]]?\s+(?=\S)")


@dataclass
class LyricLine:
    words: list[str]
    section: Optional[str] = None
    singer: Optional[str] = None  # None = whoever sings by default; BOTH = everybody; else a name ("Male", "Main Kitten")
    rap: bool = False  # spoken / rap / whisper part: UltraStar R notes
    repeat: bool = False  # expanded from "(x3)" / an empty repeated [Chorus] tag (not written out in the lyrics)

    @property
    def text(self) -> str:
        return " ".join(self.words)


@dataclass
class Lyrics:
    lines: list[LyricLine] = field(default_factory=list)

    def flat_words(self) -> list[tuple[str, int]]:
        """[(display word, line index)]"""
        return [(w, i) for i, ln in enumerate(self.lines) for w in ln.words]

    @property
    def text(self) -> str:
        return "\n".join(ln.text for ln in self.lines)

    def singers(self) -> list[str]:
        """Distinct named singers in order of appearance (BOTH and unassigned lines excluded)."""
        out: list[str] = []
        for ln in self.lines:
            if ln.singer and ln.singer != BOTH and ln.singer not in out:
                out.append(ln.singer)
        return out

    @property
    def is_duet(self) -> bool:
        return len(self.singers()) >= 2

    def line_tracks(self) -> list[tuple[int, ...]]:
        """UltraStar track(s) per line: (0,) for solo songs; in a duet the 1st/3rd.. singer -> P1, 2nd/4th.. -> P2,
        BOTH and unassigned lines -> (0, 1)."""
        names = self.singers()
        if len(names) < 2:
            return [(0,)] * len(self.lines)
        idx = {n: i % 2 for i, n in enumerate(names)}
        return [(idx[ln.singer],) if ln.singer in idx else (0, 1) for ln in self.lines]

    def track_names(self) -> list[str]:
        names = self.singers()
        if len(names) < 2:
            return []
        return [" & ".join(n for i, n in enumerate(names) if i % 2 == t) for t in (0, 1)]


@dataclass
class TagInfo:
    section: Optional[str]  # display name ("Verse 1"), None for singer-only tags ("[Female]")
    kind: Optional[str]  # section keyword ("chorus"), for repeats
    singer: Optional[str]
    rap: bool
    instrumental: bool
    repeat: int  # x2 -> 2
    repeat_ref: bool  # "Repeat Chorus" / "Chorus (repeat)"
    weak: bool = False  # singer guessed from a bare capitalised word ("[Chorus - Kitty]")


def _canon_singer(part: str, strong: bool) -> tuple[Optional[str], bool]:
    """(singer, is_strong) for one comma/dash-separated piece of a tag, or (None, False)."""
    toks = re.findall(r"[\w'À-ž+-]+", part)
    low = [t.lower() for t in toks]
    if not toks:
        return None, False
    if any(t in _INSTRUMENTS for t in low):
        return None, False
    if any(t in _GROUP for t in low) or part.strip().lower() in ("all kittens", "chorus - all"):
        return BOTH, True
    has_m = any(t in _MALE for t in low)
    has_f = any(t in _FEMALE for t in low)
    if has_m and has_f:
        return BOTH, True
    if has_m:
        return "Male", True
    if has_f:
        return "Female", True
    mod = any(t in _SINGER_MODS for t in low)
    name = [t for t, l in zip(toks, low) if l not in _SINGER_MODS]
    if not name or len(name) > 3:
        return None, False
    lows = [t.lower() for t in name]
    if any(l in _SECTION_WORDS or l.isdigit() for l in lows) or all(l in _DESCRIPTORS for l in lows):
        return None, False
    if not all(t[:1].isupper() for t in name):
        return None, False
    s = " ".join(name)
    if strong or mod:
        return s, True
    if all(_DESC_SUFFIX.search(l) or l in _DESCRIPTORS for l in lows):
        return None, False
    return s, False


def parse_tag(inner: str) -> TagInfo:
    """'Verse 1 - Male' / 'Main Kitten - spoken, tiny voice' / 'Chorus x2' / 'Intro - solo ukulele' / 'Both'."""
    raw = inner.strip().strip(":").strip()
    rap = bool(_RAP_RE.search(raw))
    rm = _REPEAT_RE.search(raw)
    repeat = int(rm.group(1) or rm.group(2)) if rm else 1
    repeat_ref = bool(re.search(r"\brepeat\b", raw, re.I))
    parts = [p.strip() for p in re.split(r"\s+[-–—]\s+|[:|,;/()]|\s+[-–—]$|^[-–—]\s+", raw) if p and p.strip()]
    section = kind = None
    singer: Optional[str] = None
    weak: Optional[str] = None
    instrumental = False
    for k, p in enumerate(parts):
        low = p.lower()
        toks = re.findall(r"[\w'À-ž-]+", low)
        sec_toks = [t for t in toks if t in _SECTION_WORDS]
        name_like = set(sec_toks) <= {"solo"} and len(toks) > len(sec_toks) and not any(t in _INSTRUMENTS for t in toks)
        if (k == 0 and sec_toks and not name_like
                and not any(t in _GROUP | _MALE | _FEMALE for t in toks if t not in _SECTION_WORDS)):
            # "Verse 1", "Final Chorus", "Repeat Chorus", "Guitar Solo", "Rap Verse"
            section = re.sub(r"\s*\b(?:[x×]\s*\d+|\d+\s*[x×])\b\s*", " ", p).strip() or p
            section = re.sub(r"^\s*repeat\s+", "", section, flags=re.I).strip() or section
            kind = next((t for t in toks if t in _REPEATABLE), None) or next(
                (t for t in toks if t not in ("final", "last", "repeat", "pre")), sec_toks[0])
            if any(t in _INSTRUMENTS for t in toks) or "instrumental" in toks or kind in ("solo", "break", "drop"):
                instrumental = True
            continue
        if any(t in _INSTRUMENTS for t in toks) or "instrumental" in toks:
            instrumental = instrumental or section is None or kind in ("intro", "outro", "interlude", "solo", "break")
            continue
        if re.fullmatch(r"\s*(?:[x×]\s*\d+|\d+\s*[x×]|repeat)\s*", low):
            continue
        s, strong = _canon_singer(p, strong=(k == 0))
        if s and strong and singer is None:
            singer = s
        elif s and weak is None:
            weak = s
    is_weak = False
    if singer is None and weak is not None:
        singer, is_weak = weak, True  # e.g. "[Chorus - Kitty]": a capitalised name with no singing word next to it
    if singer is not None or rap:
        instrumental = False
    if section is None and singer is None and parts:
        # unknown tag ("[Spoken Word]" handled above; "[Kitten noises]"...): treat as a section name
        first = parts[0]
        if not rap:
            section = first[:40]
        elif re.search(r"\bword\b", first, re.I):
            section = first[:40]
    return TagInfo(section[:40] if section else None, kind, singer, rap, instrumental, max(1, min(repeat, 8)), repeat_ref, is_weak)


def clean_section_name(raw: str) -> str:
    t = parse_tag(raw)
    if t.section:
        return t.section
    name = raw.strip().strip(":").strip()
    name = re.split(r"[:|]", name)[0].strip()
    return name[:40] or "Section"


@dataclass
class _Block:
    tag: Optional[TagInfo]
    lines: list[LyricLine] = field(default_factory=list)
    repeat: int = 1


def _line_repeat(s: str) -> tuple[str, int]:
    """'Na na na (x3)' -> ('Na na na', 3)."""
    m = _LINE_REPEAT.search(s)
    if not m or not s[:m.start()].strip():
        return s, 1
    n = m.group(1) or m.group(2) or m.group(3) or "2"
    return s[:m.start()], max(1, min(int(n), 8))


def _words(line: str) -> list[str]:
    line = _INLINE_TAG.sub(" ", line)
    line = _PARENS.sub(" ", line)
    line = line.replace("(", " ").replace(")", " ")
    line = re.sub(r"[*_#{}<>|]", " ", line)
    return [w for w in line.split() if norm_word(w)]


def _prefix_singer(raw: str, known: set[str], counts: dict[str, int]) -> tuple[Optional[str], str]:
    """'(Male:) text' / 'Female: text' / 'Kitten: text' / '[Both] text' -> (singer, rest)."""
    m = _LEAD_TAG.match(raw)
    if m:
        t = parse_tag(m.group(1))
        if t.singer:
            return t.singer, m.group(2)
        return None, raw
    m = _PREFIX.match(raw)
    if not m:
        return None, raw
    s, strong = _canon_singer(m.group(1), strong=False)
    if s and (strong and s in (BOTH, "Male", "Female") or s in known or counts.get(m.group(1).strip(), 0) >= 2):
        return s, raw[m.end():]
    return None, raw


def parse_lyrics(text: str | None) -> Lyrics:
    out = Lyrics()
    if not text:
        return out
    rows = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    # pass 1: names used as "Name:" prefixes (accepted when they repeat or also appear in tags)
    counts: dict[str, int] = {}
    known: set[str] = set()
    weak_n: dict[str, int] = {}
    for raw in rows:
        m = _TAG_LINE.match(raw)
        if m:
            t = parse_tag(m.group(1))
            if t.singer and t.weak:
                weak_n[t.singer] = weak_n.get(t.singer, 0) + 1
            elif t.singer:
                known.add(t.singer)
            continue
        m = _PREFIX.match(raw)
        if m:
            counts[m.group(1).strip()] = counts.get(m.group(1).strip(), 0) + 1
    # pass 2: blocks (one per tag)
    blocks: list[_Block] = [_Block(None)]
    singer: Optional[str] = None
    sec_rap = rap = False
    instrumental = False
    for raw in rows:
        m = _TAG_LINE.match(raw)
        if m:
            t = parse_tag(m.group(1))
            if t.singer and t.weak and not (known - {BOTH}) and weak_n.get(t.singer, 0) < 2:
                t = replace(t, singer=None)  # a lone capitalised word is more likely a mood than a singer
            if t.section is not None or (t.singer is None and not t.rap):
                blocks.append(_Block(t, repeat=t.repeat))
                singer, sec_rap, rap, instrumental = t.singer, t.rap, t.rap, t.instrumental
            else:  # singer-only tag ("[Female]", "[Main Kitten - spoken]"): same section, new voice
                blocks.append(_Block(t, repeat=t.repeat))
                singer = t.singer or singer
                rap = t.rap or sec_rap
                instrumental = False
            continue
        if not raw.strip():
            continue
        if _STAGE_LINE.match(raw):
            # "(x2)" / "(repeat)" alone on a line repeats the block so far; other bracketed lines are directions
            if _LINE_REPEAT.fullmatch(raw.strip()) or re.fullmatch(r"\s*\(?\s*repeat\s*\)?\s*", raw, re.I):
                rr = _LINE_REPEAT.search(" " + raw.strip())
                n = int((rr.group(1) or rr.group(2) or rr.group(3) or 2) if rr else 2)
                blocks[-1].repeat = max(blocks[-1].repeat, min(n, 8))
            continue
        if instrumental:
            continue
        s, rest = _prefix_singer(raw, known, counts)
        if s:
            singer = s
        rest, n = _line_repeat(rest)
        words = _words(rest)
        if not words:
            continue
        for k in range(n):
            blocks[-1].lines.append(LyricLine(words=list(words), singer=singer, rap=rap, repeat=k > 0))
    # expand repeats: "[Chorus]" with no text = the last chorus again; [Chorus x2] / (x2) = the block n times
    last_by_kind: dict[str, list[LyricLine]] = {}
    for b in blocks:
        t = b.tag
        lines = b.lines
        if not lines and t is not None and t.kind and (t.kind in _REPEATABLE or t.repeat_ref or t.repeat > 1):
            src = last_by_kind.get(t.kind)
            if src:
                lines = [replace(ln, words=list(ln.words), repeat=True, section=None,
                                 singer=t.singer or ln.singer, rap=ln.rap or t.rap) for ln in src]
        elif lines and t is not None and t.kind:
            last_by_kind[t.kind] = lines
        rep = [replace(ln, words=list(ln.words), repeat=True, section=None) for _ in range(b.repeat - 1) for ln in lines]
        lines = lines + rep
        if lines and t is not None and t.section:
            lines[0] = replace(lines[0], section=t.section)
        out.lines.extend(lines)
    return out


def norm_word(w: str) -> str:
    """Lowercase letters/digits only (diacritics kept), for matching words across sources."""
    w = unicodedata.normalize("NFKC", w).lower()
    return "".join(ch for ch in w if ch.isalnum())


def ascii_fold(s: str) -> str:
    """Strip diacritics (Polish ł -> l etc.) for character-level CTC vocabularies."""
    s = s.replace("ł", "l").replace("Ł", "L")
    s = unicodedata.normalize("NFKD", s)
    return "".join(ch for ch in s if not unicodedata.combining(ch))


def detect_language(text: str) -> str:
    """'pl' or 'en' (the only two we care about); heuristics on diacritics + stop words."""
    if not text:
        return "en"
    pl_chars = sum(1 for ch in text if ch in _PL_CHARS)
    toks = [norm_word(t) for t in text.split()]
    toks = [t for t in toks if t]
    if not toks:
        return "en"
    pl = sum(1 for t in toks if t in _PL_WORDS)
    en = sum(1 for t in toks if t in _EN_WORDS)
    score = pl + pl_chars * 0.5
    if score > en and (pl_chars >= 2 or pl >= 3):
        return "pl"
    return "en"


LANGUAGE_NAMES = {"en": "English", "pl": "Polish"}
