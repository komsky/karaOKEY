from karaokey_analyzer.lyrics import ascii_fold, detect_language, norm_word, parse_lyrics
from karaokey_analyzer.syllables import split_word, syllable_count
from karaokey_analyzer.util import sanitize_filename


def test_parse_lyrics_tags_and_adlibs():
    ly = parse_lyrics("[Intro]\n\n[Verse 1]\nHello (ooh) my [whisper] friend\n(yeah yeah)\n[Chorus: big]\n*Shine* on\n")
    assert [ln.text for ln in ly.lines] == ["Hello my friend", "Shine on"]
    assert ly.lines[0].section == "Verse 1"
    assert ly.lines[1].section == "Chorus"
    assert ly.flat_words() == [("Hello", 0), ("my", 0), ("friend", 0), ("Shine", 1), ("on", 1)]
    assert parse_lyrics("").lines == [] and parse_lyrics(None).lines == []


def test_language_detection():
    assert detect_language("Kocham cię, nie wiem już co mam robić, gdy ty jesteś obok mnie") == "pl"
    assert detect_language("I love you and you love me, all night long") == "en"
    assert detect_language("") == "en"


def test_norm_and_fold():
    assert norm_word("Don't!") == "dont"
    assert norm_word("Żółć,") == "żółć"
    assert ascii_fold("zażółć gęślą jaźń Łódź") == "zazolc gesla jazn Lodz"


def test_syllables():
    assert split_word("beautiful", "en") == ["beau", "ti", "ful"]
    assert "".join(split_word("together,", "en")) == "together,"
    assert syllable_count("time", "en") == 1
    assert syllable_count("singing", "en") == 2
    assert split_word("zakochany", "pl") == ["za", "ko", "cha", "ny"]
    assert syllable_count("rhythm", "en") >= 1


def test_sanitize():
    assert sanitize_filename('AC/DC - What? "Now": <x>|*') == "ACDC - What Now x"
    assert sanitize_filename("CON") == "_CON"
    assert sanitize_filename("  dots...  ") == "dots"
    assert sanitize_filename("") == "Untitled"
    assert len(sanitize_filename("x" * 500)) <= 120
