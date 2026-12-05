"""Lyrics parsing: Suno-style [Section] tags, (ad-lib) removal, word/line structure, language guess."""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from typing import Optional

_TAG_LINE = re.compile(r"^\s*\[([^\]]*)\]\s*$")
_INLINE_TAG = re.compile(r"\[[^\]]*\]")
_PARENS = re.compile(r"\([^)]*\)")
_PL_CHARS = set("ąćęłńóśźżĄĆĘŁŃÓŚŹŻ")
_PL_WORDS = {"się", "nie", "jest", "że", "na", "to", "jak", "mnie", "ty", "ja", "co", "tak", "już", "mi", "by", "czy", "gdy", "bo", "ale", "tylko", "tu", "dla", "był", "jestem"}
_EN_WORDS = {"the", "you", "and", "i", "me", "my", "is", "it", "in", "of", "to", "we", "your", "love", "on", "be", "all", "oh", "don't", "i'm", "can", "with", "this", "that"}


@dataclass
class LyricLine:
    words: list[str]
    section: Optional[str] = None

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


def clean_section_name(raw: str) -> str:
    name = raw.strip().strip(":").strip()
    # "Chorus: male vocals" -> "Chorus"
    name = re.split(r"[:|]", name)[0].strip()
    return name[:40] or "Section"


def parse_lyrics(text: str | None) -> Lyrics:
    out = Lyrics()
    if not text:
        return out
    pending_section: Optional[str] = None
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        m = _TAG_LINE.match(raw)
        if m:
            pending_section = clean_section_name(m.group(1))
            continue
        line = _INLINE_TAG.sub(" ", raw)
        line = _PARENS.sub(" ", line)
        line = line.replace("(", " ").replace(")", " ")
        line = re.sub(r"[*_#{}<>|]", " ", line)
        words = [w for w in line.split() if norm_word(w)]
        if not words:
            continue
        out.lines.append(LyricLine(words=words, section=pending_section))
        pending_section = None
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
