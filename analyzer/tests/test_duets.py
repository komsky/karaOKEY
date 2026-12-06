"""Singer tags in Suno lyrics -> UltraStar duets (P1/P2), spoken/rap parts, instrumental tags, repeats."""
import json
import re
from pathlib import Path

from karaokey_analyzer.lyrics import BOTH, parse_lyrics, parse_tag
from karaokey_analyzer.notes import NoteOut
from karaokey_analyzer.ultrastar import ChartHeader, write_song_txt

KITTENS = """[Intro - solo ukulele]

[Main Kitten - spoken, tiny voice]
Hello everybody, I am the smallest cat

[Verse 1 - Main Kitten solo, full band]
I climbed up on the windowsill
To watch the pigeons fly

[Chorus - all kittens]
Meow meow we are the kittens
Paws up high tonight

[Verse 2 - Big Tom]
I'm the biggest cat in town
Nobody pushes me around

[Chorus]

[Instrumental]
*guitar solo*

[Outro - whisper]
Good night (good night)
"""

MALE_FEMALE = """[Intro]

[Verse 1 - Male]
I walked along the river
Counting every stone

[Verse 2 - Female]
I waited by the shore
Singing all alone

[Chorus - Both]
Hold on, hold on (x2)

[Bridge]
(Male:) Tell me what you know
(Female:) Only what you show

[Duet]
We were never meant to go

[Chorus x2]

[Outro]
"""

SOLO = """[Verse 1 - female vocals, soft]
City lights are fading
[Chorus - Anthemic]
Hold me close tonight
[Guitar Solo]
[Rap Verse]
Step up to the mic and spit it
[Break]
"""


def test_tag_parsing():
    t = parse_tag("Verse 1 - Main Kitten solo, full band")
    assert (t.section, t.singer, t.rap, t.instrumental) == ("Verse 1", "Main Kitten", False, False)
    t = parse_tag("Main Kitten - spoken, tiny voice")
    assert (t.section, t.singer, t.rap) == (None, "Main Kitten", True)
    assert parse_tag("Chorus - all kittens").singer == BOTH
    assert parse_tag("Both").singer == BOTH and parse_tag("Duet").singer == BOTH
    assert parse_tag("Chorus - all").singer == BOTH
    assert parse_tag("Chorus: Male & Female").singer == BOTH
    assert parse_tag("Verse 1 (Male)").singer == "Male"
    assert parse_tag("Main Kitten solo").singer == "Main Kitten"
    t = parse_tag("Intro - solo ukulele")
    assert t.instrumental and t.singer is None
    assert parse_tag("Instrumental").instrumental and parse_tag("Guitar Solo").instrumental
    assert parse_tag("Chorus x2").repeat == 2 and parse_tag("Chorus x2").section == "Chorus"
    assert parse_tag("Repeat Chorus").repeat_ref
    assert parse_tag("Spoken Word").rap and parse_tag("Bridge - whisper").rap and parse_tag("Rap Verse").rap
    assert parse_tag("Chorus: big").singer is None and parse_tag("Chorus: big").section == "Chorus"


def test_kittens_duet():
    ly = parse_lyrics(KITTENS)
    assert ly.singers() == ["Main Kitten", "Big Tom"] and ly.is_duet
    assert ly.track_names() == ["Main Kitten", "Big Tom"]
    texts = [ln.text for ln in ly.lines]
    assert texts == [
        "Hello everybody, I am the smallest cat",
        "I climbed up on the windowsill", "To watch the pigeons fly",
        "Meow meow we are the kittens", "Paws up high tonight",
        "I'm the biggest cat in town", "Nobody pushes me around",
        "Meow meow we are the kittens", "Paws up high tonight",  # empty [Chorus] = the chorus again
        "Good night",  # [Instrumental] *guitar solo* gives nothing
    ]
    tr = ly.line_tracks()
    assert tr[0] == tr[1] == (0,) and tr[5] == (1,) and tr[3] == tr[7] == (0, 1)
    assert ly.lines[0].rap and not ly.lines[1].rap and ly.lines[-1].rap  # spoken intro + whispered outro
    assert ly.lines[7].repeat and ly.lines[7].section == "Chorus"


def test_male_female_prefixes_and_repeats():
    ly = parse_lyrics(MALE_FEMALE)
    assert ly.track_names() == ["Male", "Female"]
    rows = [(ln.text, ln.singer) for ln in ly.lines]
    assert rows[:4] == [("I walked along the river", "Male"), ("Counting every stone", "Male"),
                        ("I waited by the shore", "Female"), ("Singing all alone", "Female")]
    assert rows[4] == rows[5] == ("Hold on, hold on", BOTH)  # "(x2)" on the line
    assert rows[6] == ("Tell me what you know", "Male") and rows[7] == ("Only what you show", "Female")
    assert rows[8] == ("We were never meant to go", BOTH)
    assert [r[0] for r in rows[9:]] == ["Hold on, hold on"] * 4  # [Chorus x2] with no text = chorus twice
    assert len(rows) == 13


def test_solo_song_not_a_duet():
    ly = parse_lyrics(SOLO)
    assert not ly.is_duet and ly.line_tracks() == [(0,)] * 3
    assert [ln.text for ln in ly.lines] == ["City lights are fading", "Hold me close tonight", "Step up to the mic and spit it"]
    assert [ln.rap for ln in ly.lines] == [False, False, True]


def test_duet_writer():
    ly = parse_lyrics(MALE_FEMALE)
    notes = []
    t = 1.0
    for li, ln in enumerate(ly.lines):
        for w in ln.words:
            notes.append(NoteOut(t, t + 0.3, 60.0, w, li, word_end=True))
            t += 0.35
        t += 0.5
    txt, gap = write_song_txt(ChartHeader("Song", "Suno"), notes, tracks=ly.line_tracks(), track_names=ly.track_names())
    assert "#P1:Male" in txt and "#P2:Female" in txt and gap == 1000
    body = txt.split("#GAP:1000\n", 1)[1].splitlines()
    assert body[0] == "P1" and "P2" in body and body[-1] == "E"
    p1 = body[1:body.index("P2")]
    p2 = body[body.index("P2") + 1:-1]
    words = lambda rows: "".join(r.split(" ", 4)[4] for r in rows if r[:1] in ":*")  # noqa: E731
    assert "walked" in words(p1) and "walked" not in words(p2)
    assert "waited" in words(p2) and "waited" not in words(p1)
    assert words(p1).count("Hold") == words(p2).count("Hold") == 6  # both sing the chorus
    # the app's parser contract: line breaks inside each block, beats increase
    for blk in (p1, p2):
        beats = [int(r.split()[1]) for r in blk if r[:1] in ":*"]
        assert beats == sorted(beats)
    solo, _ = write_song_txt(ChartHeader("Song", "Suno"), notes)
    assert "P1" not in solo.split("#GAP")[1] and "#P1" not in solo


def test_import_writes_duet_and_rap(synth_song, tmp_path, monkeypatch):
    from karaokey_analyzer.pipeline import import_song

    monkeypatch.setenv("KARAOKEY_ALIGN", "fallback")
    d, _ = synth_song
    lyrics = ("[Verse 1 - Male]\nHello my friend tonight\n[Female - spoken]\nWe sing (ooh yeah) together\n\n"
              "[Chorus - Both]\nShining light forever\nNever let it go\n")
    res = import_song({"libraryDir": str(tmp_path), "audioPath": str(d / "song.wav"), "vocalsPath": str(d / "vocals.wav"),
                       "lyrics": lyrics, "title": "Duet", "artist": "Synth"})
    song_dir = Path(res["songDir"])
    txt = (song_dir / "song.txt").read_text(encoding="utf-8")
    assert "#P1:Male" in txt and "#P2:Female" in txt
    body = txt.split("\nP2\n")
    assert len(body) == 2 and "\nP1\n" in body[0]
    assert re.search(r"^R \d+ \d+ -?\d+ We", body[1], re.M)  # the spoken line is rap notes, on P2 only
    assert "We" not in "".join(r.split(" ", 4)[-1] for r in body[0].splitlines() if r[:1] in ":*RG")
    assert body[0].count("Shin") == body[1].count("Shin") == 1
    a = json.loads((song_dir / "analysis.json").read_text(encoding="utf-8"))
    assert a["duet"]["P1"] == "Male" and a["duet"]["lineTracks"][2] == [0, 1]
