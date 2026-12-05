/**
 * CONTRACT 1: chart model. Owned by W1 (chart). Other streams import, never edit.
 * Times are in SECONDS (float) of song time (0 = start of audio file),
 * derived from UltraStar beats via BPM/GAP at parse time. The writer converts back.
 */

export type NoteKind = "normal" | "golden" | "freestyle" | "rap" | "rapGolden";

export interface Note {
  /** start time, seconds from start of audio */
  start: number;
  /** duration, seconds */
  duration: number;
  /** MIDI pitch (60 = C4). UltraStar pitch 0 == MIDI 60. */
  pitch: number;
  /** syllable text as displayed, including leading/trailing spaces from the .txt ("~" = continuation) */
  text: string;
  kind: NoteKind;
  /** original UltraStar beat position & length (kept for lossless round-trip) */
  beat?: number;
  beats?: number;
  /** 0..1 alignment confidence from the analyzer; undefined = trusted / hand-made */
  confidence?: number;
}

export interface Line {
  notes: Note[];
  /** start of first note (seconds) */
  start: number;
  /** end of last note (seconds) */
  end: number;
  /** optional section tag from Suno lyrics, e.g. "Chorus" */
  section?: string;
}

/** A singer track. Solo songs have one track; duets have two (P1, P2). */
export interface Track {
  name: string; // "P1" | "P2" or singer name
  lines: Line[];
}

export interface SongHeader {
  title: string;
  artist: string;
  /** UltraStar #VERSION (we write 1.2.0) */
  version?: string;
  language?: string;
  genre?: string;
  year?: string;
  creator?: string;
  /** UltraStar BPM as written in file (beats are quarter of this per minute: real beat = 60/(bpm*4) s) */
  bpm: number;
  /** ms offset of beat 0 */
  gap: number;
  /** relative file names in the song folder */
  audio?: string; // #AUDIO / #MP3
  vocals?: string; // #VOCALS
  instrumental?: string; // #INSTRUMENTAL
  cover?: string; // #COVER
  background?: string; // #BACKGROUND
  video?: string;
  previewStart?: number; // seconds
  start?: number; // #START seconds
  end?: number; // #END ms
  /** any unknown #TAGS preserved verbatim for round trip */
  extra?: Record<string, string>;
}

export interface Song {
  header: SongHeader;
  tracks: Track[];
}

/** Library entry = a song folder on disk (or in browser storage). */
export interface SongEntry {
  id: string; // stable id (folder name or hash)
  folder: string; // absolute path (Tauri) or virtual path (web)
  song: Song;
  /** analyzer sidecar file (analysis.json) if present */
  analysis?: Analysis;
  status: "ready" | "needs-review" | "importing" | "failed";
  coverUrl?: string;
  meta?: SongMeta;
}

export interface SongMeta {
  source?: "suno" | "file" | "usdb";
  sunoId?: string;
  styleTags?: string;
  importedAt?: string;
  edited?: boolean;
}

/** CONTRACT 2b: analysis.json written by the analyzer next to song.txt */
export interface Analysis {
  version: 1;
  audioHash: string;
  durationSec: number;
  /** word-level timing, after alignment */
  words: AlignedWord[];
  /** section markers derived from [Verse]/[Chorus] tags */
  sections: { name: string; start: number }[];
  /** reference vocal f0 curve sampled every hopSec; 0 = unvoiced */
  f0: { hopSec: number; hz: number[] };
  key?: string;
  /** where the word timing came from */
  alignmentSource: "suno" | "ctc" | "whisperx" | "manual";
  /** separation model used, or "suno-stem" */
  separation?: string;
}

export interface AlignedWord {
  word: string;
  start: number;
  end: number;
  confidence: number; // 0..1
  line: number; // index of lyric line
}
