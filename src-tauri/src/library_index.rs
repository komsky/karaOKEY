//! One-call library scan (`scan_library`): a parallel walk of the library folder that returns the raw
//! texts of every song (chart, analysis.json, meta.json), so the webview parses them without one IPC
//! round trip per file. A persistent index (`<app cache dir>/library-index.json`) remembers each
//! folder's file list (name + size + mtime): on a warm start only folders whose files changed are
//! read again. See COMMANDS.md.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::commands::decode_text;
use crate::paths::{self, err, Res};

/// Same depth as `list_song_dirs`: the root and 3 levels below it.
const MAX_DEPTH: usize = 3;
/// Bumped when the shape of a cached entry changes (old caches are ignored).
const INDEX_VERSION: u32 = 1;
const AUDIO_EXT: &[&str] = &["mp3", "ogg", "opus", "m4a", "wav", "flac", "aac", "webm", "mp4"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScannedSong {
    /// Absolute song folder.
    pub dir: String,
    /// Chart file name inside `dir` (`song.txt`, or a community name such as `Artist - Title.txt`).
    pub chart: String,
    /// Decoded chart text (same decoding as `read_text`).
    pub song_txt: String,
    /// Newest mtime of the folder's files, ms since epoch.
    pub mtime: u64,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub analysis_json: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub meta_json: Option<String>,
    /// Absolute path of the `#COVER:` file, when it exists.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cover_path: Option<String>,
    /// Audio/video file names in the folder (sorted).
    #[serde(default)]
    pub audio_files: Vec<String>,
}

#[derive(Serialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ScanStats {
    /// Folders visited.
    pub dirs: usize,
    /// Songs found.
    pub songs: usize,
    /// Song folders whose files were read (new or changed since the index was written).
    pub read: usize,
    /// Song folders served from the index without reading a file.
    pub cached: usize,
    /// Wall time of the scan, ms (excluding the index write).
    pub ms: f64,
    pub threads: usize,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub songs: Vec<ScannedSong>,
    pub stats: ScanStats,
}

#[derive(Clone, Debug)]
struct IndexEntry {
    /// Hash of the folder's file list (name, size, mtime).
    sig: u64,
    /// `None` = not a song folder (its subfolders are walked).
    song: Option<ScannedSong>,
}

/// Persistent index: folder path -> entry. Stored as a small length-prefixed binary file (no JSON
/// escaping of the chart/analysis texts), so loading it costs about one file read.
#[derive(Default, Debug, Clone)]
pub struct LibraryIndex {
    version: u32,
    entries: HashMap<String, IndexEntry>,
}

const MAGIC: &[u8; 4] = b"KKIX";

struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        if self.0.len() < n {
            return None;
        }
        let (a, b) = self.0.split_at(n);
        self.0 = b;
        Some(a)
    }
    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }
    fn u64(&mut self) -> Option<u64> {
        Some(u64::from_le_bytes(self.take(8)?.try_into().ok()?))
    }
    fn str(&mut self) -> Option<String> {
        let n = self.u32()? as usize;
        String::from_utf8(self.take(n)?.to_vec()).ok()
    }
    fn opt(&mut self) -> Option<Option<String>> {
        match self.take(1)?[0] {
            0 => Some(None),
            _ => Some(Some(self.str()?)),
        }
    }
}

fn put_str(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}
fn put_opt(out: &mut Vec<u8>, s: &Option<String>) {
    match s {
        None => out.push(0),
        Some(s) => {
            out.push(1);
            put_str(out, s);
        }
    }
}

impl LibraryIndex {
    pub fn load(path: &Path) -> Self {
        std::fs::read(path).ok().and_then(|b| Self::decode(&b)).unwrap_or_default()
    }

    fn decode(b: &[u8]) -> Option<Self> {
        let mut r = Reader(b);
        if r.take(4)? != MAGIC || r.u32()? != INDEX_VERSION {
            return None;
        }
        let n = r.u32()? as usize;
        let mut entries = HashMap::with_capacity(n);
        for _ in 0..n {
            let key = r.str()?;
            let sig = r.u64()?;
            let song = match r.take(1)?[0] {
                0 => None,
                _ => {
                    let dir = r.str()?;
                    let chart = r.str()?;
                    let song_txt = r.str()?;
                    let mtime = r.u64()?;
                    let analysis_json = r.opt()?;
                    let meta_json = r.opt()?;
                    let cover_path = r.opt()?;
                    let na = r.u32()? as usize;
                    let audio_files = (0..na).map(|_| r.str()).collect::<Option<Vec<_>>>()?;
                    Some(ScannedSong { dir, chart, song_txt, mtime, analysis_json, meta_json, cover_path, audio_files })
                }
            };
            entries.insert(key, IndexEntry { sig, song });
        }
        Some(LibraryIndex { version: INDEX_VERSION, entries })
    }

    fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(1 << 20);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&INDEX_VERSION.to_le_bytes());
        out.extend_from_slice(&(self.entries.len() as u32).to_le_bytes());
        for (k, e) in &self.entries {
            put_str(&mut out, k);
            out.extend_from_slice(&e.sig.to_le_bytes());
            match &e.song {
                None => out.push(0),
                Some(s) => {
                    out.push(1);
                    put_str(&mut out, &s.dir);
                    put_str(&mut out, &s.chart);
                    put_str(&mut out, &s.song_txt);
                    out.extend_from_slice(&s.mtime.to_le_bytes());
                    put_opt(&mut out, &s.analysis_json);
                    put_opt(&mut out, &s.meta_json);
                    put_opt(&mut out, &s.cover_path);
                    out.extend_from_slice(&(s.audio_files.len() as u32).to_le_bytes());
                    for f in &s.audio_files {
                        put_str(&mut out, f);
                    }
                }
            }
        }
        out
    }

    pub fn save(&self, path: &Path) -> Res<()> {
        paths::atomic_write(path, &self.encode())
    }

}

/// FNV-1a: stable across Rust versions (DefaultHasher is not), so the index survives app updates.
struct Fnv(u64);
impl Fnv {
    fn new() -> Self {
        Fnv(0xcbf2_9ce4_8422_2325)
    }
    fn bytes(&mut self, b: &[u8]) {
        for x in b {
            self.0 ^= *x as u64;
            self.0 = self.0.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    fn u64(&mut self, v: u64) {
        self.bytes(&v.to_le_bytes());
    }
}

struct FileInfo {
    name: String,
    size: u64,
    mtime: u64,
}

struct DirListing {
    files: Vec<FileInfo>,
    subdirs: Vec<PathBuf>,
    sig: u64,
}

fn list(dir: &Path) -> Option<DirListing> {
    let rd = std::fs::read_dir(dir).ok()?;
    let mut files = Vec::new();
    let mut subdirs = Vec::new();
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        let p = entry.path();
        if ft.is_dir() || (ft.is_symlink() && p.is_dir()) {
            if !name.starts_with('.') && name != "__MACOSX" {
                subdirs.push(p);
            }
            continue;
        }
        // DirEntry::metadata is free on Windows (FindNextFile fills it); a stat elsewhere.
        let md = if ft.is_symlink() { std::fs::metadata(&p).ok() } else { entry.metadata().ok() };
        let Some(md) = md else { continue };
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        files.push(FileInfo { name, size: md.len(), mtime });
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));
    subdirs.sort();
    let mut h = Fnv::new();
    for f in &files {
        h.bytes(f.name.as_bytes());
        h.bytes(&[0]);
        h.u64(f.size);
        h.u64(f.mtime);
    }
    Some(DirListing { files, subdirs, sig: h.0 })
}

fn has_ext(name: &str, exts: &[&str]) -> bool {
    match name.rsplit_once('.') {
        Some((_, e)) => exts.iter().any(|x| e.eq_ignore_ascii_case(x)),
        None => false,
    }
}

fn chart_has_title(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(16 * 1024)];
    String::from_utf8_lossy(head).to_ascii_uppercase().contains("#TITLE")
}

fn is_aux_txt(name: &str) -> bool {
    let l = name.to_ascii_lowercase();
    ["readme", "license", "licence", "note", "notes"]
        .iter()
        .any(|p| l.strip_prefix(p).map(|rest| !rest.starts_with(|c: char| c.is_alphanumeric() || c == '_')).unwrap_or(false))
}

/// Header value of `#TAG:` (case-insensitive) from the top of a chart.
fn header_value(txt: &str, tag: &str) -> Option<String> {
    for line in txt.lines() {
        let l = line.trim_start_matches('\u{feff}').trim();
        if l.is_empty() {
            continue;
        }
        if !l.starts_with('#') {
            break; // notes start: header is over
        }
        if let Some((k, v)) = l[1..].split_once(':') {
            if k.trim().eq_ignore_ascii_case(tag) {
                let v = v.trim();
                return (!v.is_empty()).then(|| v.to_string());
            }
        }
    }
    None
}

/// Read a song folder. `None` when no `.txt` in it has a `#TITLE` tag.
fn read_song(dir: &Path, ls: &DirListing) -> Option<ScannedSong> {
    let mut txts: Vec<&FileInfo> = ls.files.iter().filter(|f| has_ext(&f.name, &["txt"])).collect();
    if txts.is_empty() {
        return None;
    }
    // song.txt first, then charts that are not readme/license/notes, then the rest (same as pickChartFile)
    txts.sort_by_key(|f| (!f.name.eq_ignore_ascii_case("song.txt"), is_aux_txt(&f.name), f.name.to_lowercase()));
    let (chart, bytes) = txts.iter().find_map(|f| {
        let b = std::fs::read(dir.join(&f.name)).ok()?;
        chart_has_title(&b).then_some((f.name.clone(), b))
    })?;
    let song_txt = decode_text(&bytes);
    let read_opt = |name: &str| -> Option<String> {
        let f = ls.files.iter().find(|f| f.name.eq_ignore_ascii_case(name))?;
        std::fs::read(dir.join(&f.name)).ok().map(|b| decode_text(&b))
    };
    let cover_path = header_value(&song_txt, "COVER")
        .map(|c| dir.join(c))
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned());
    Some(ScannedSong {
        dir: dir.to_string_lossy().into_owned(),
        chart,
        mtime: ls.files.iter().map(|f| f.mtime).max().unwrap_or(0),
        analysis_json: read_opt("analysis.json"),
        meta_json: read_opt("meta.json"),
        cover_path,
        audio_files: ls.files.iter().filter(|f| has_ext(&f.name, AUDIO_EXT)).map(|f| f.name.clone()).collect(),
        song_txt,
    })
}

fn threads() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 8)
}

/// Run `f` over `items` on up to `threads()` scoped threads; results keep the input order.
fn par_map<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let n = threads().min(items.len().max(1));
    if n <= 1 || items.len() < 4 {
        return items.iter().map(&f).collect();
    }
    let next = std::sync::atomic::AtomicUsize::new(0);
    let out: Mutex<Vec<Option<R>>> = Mutex::new((0..items.len()).map(|_| None).collect());
    std::thread::scope(|s| {
        for _ in 0..n {
            s.spawn(|| loop {
                let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if i >= items.len() {
                    break;
                }
                let r = f(&items[i]);
                out.lock().unwrap()[i] = Some(r);
            });
        }
    });
    out.into_inner().unwrap().into_iter().map(|r| r.expect("par_map slot")).collect()
}

/// Walk `root` (and 3 levels below), using and updating `index`. A song folder is not descended
/// into. Index entries for folders that were not seen are dropped. Returns songs sorted by folder
/// (case-insensitive) and whether the index changed.
pub fn scan(root: &Path, index: &mut LibraryIndex, force: bool) -> (ScanResult, bool) {
    let t0 = Instant::now();
    let mut stats = ScanStats { threads: threads(), ..Default::default() };
    let mut songs = Vec::new();
    let mut seen: HashMap<String, IndexEntry> = HashMap::new();
    let mut changed = index.version != INDEX_VERSION;
    let mut level: Vec<PathBuf> = vec![root.to_path_buf()];
    for depth in 0..=MAX_DEPTH {
        if level.is_empty() {
            break;
        }
        let idx: &LibraryIndex = index;
        let results = par_map(&level, |dir| {
            let ls = list(dir)?;
            let key = dir.to_string_lossy().into_owned();
            if !force {
                if let Some(e) = idx.entries.get(&key).filter(|e| e.sig == ls.sig) {
                    return Some((key, e.clone(), ls.subdirs, true));
                }
            }
            let song = read_song(dir, &ls);
            Some((key, IndexEntry { sig: ls.sig, song }, ls.subdirs, false))
        });
        let mut next = Vec::new();
        for (key, entry, subdirs, hit) in results.into_iter().flatten() {
            stats.dirs += 1;
            if !hit {
                changed = true;
            }
            match &entry.song {
                Some(s) => {
                    if hit {
                        stats.cached += 1;
                    } else {
                        stats.read += 1;
                    }
                    songs.push(s.clone());
                }
                None if depth < MAX_DEPTH => next.extend(subdirs),
                None => {}
            }
            seen.insert(key, entry);
        }
        level = next;
    }
    if seen.len() != index.entries.len() || index.entries.keys().any(|k| !seen.contains_key(k)) {
        changed = true;
    }
    index.version = INDEX_VERSION;
    index.entries = seen;
    songs.sort_by_cached_key(|s| s.dir.to_lowercase());
    stats.songs = songs.len();
    stats.ms = t0.elapsed().as_secs_f64() * 1000.0;
    (ScanResult { songs, stats }, changed)
}

/// Index file per library root, so switching libraries keeps both warm.
fn index_path(app: &AppHandle, root: &Path) -> Res<PathBuf> {
    let dir = app.path().app_cache_dir().map_err(err)?;
    let mut h = Fnv::new();
    h.bytes(root.to_string_lossy().as_bytes());
    Ok(dir.join(format!("library-index-{:016x}.bin", h.0)))
}

/// The index of the last scanned root, kept in memory so a refresh after an import or a drop does
/// not parse the index file again. The mutex also serialises scans.
#[derive(Default)]
pub struct ScanState(pub Mutex<Option<(PathBuf, LibraryIndex)>>);

/// Held while the index file is written (in the background, after the scan has answered).
static WRITING: Mutex<()> = Mutex::new(());

/// Every song under `root` (default: the library folder) with its chart, analysis and meta texts,
/// in one call. `force` ignores the index (re-reads every folder).
#[tauri::command]
pub async fn scan_library(app: AppHandle, root: Option<String>, force: Option<bool>) -> Res<ScanResult> {
    let root = match root.filter(|r| !r.trim().is_empty()) {
        Some(r) => PathBuf::from(r),
        None => paths::library_dir(&app)?,
    };
    // A chart .txt path is accepted too: its folder is the song (like list_song_dirs).
    let root = if root.is_file() { root.parent().map(Path::to_path_buf).unwrap_or(root) } else { root };
    if !root.is_dir() {
        return Ok(ScanResult { songs: vec![], stats: ScanStats::default() });
    }
    paths::allow_dir(&app, &root);
    let index_file = index_path(&app, &root)?;
    let app2 = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app2.state::<ScanState>();
        let mut slot = state.0.lock().map_err(err)?;
        let mut index = match slot.take() {
            Some((p, idx)) if p == index_file => idx,
            _ => {
                let _w = WRITING.lock().map_err(err)?;
                LibraryIndex::load(&index_file)
            }
        };
        let (res, changed) = scan(&root, &mut index, force.unwrap_or(false));
        if changed {
            let copy = index.clone();
            let file = index_file.clone();
            std::thread::spawn(move || {
                let _w = WRITING.lock();
                if let Err(e) = copy.save(&file) {
                    eprintln!("[library_index] could not write {}: {e}", file.display());
                }
            });
        }
        *slot = Some((index_file, index));
        Ok(res)
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("karaokey-index-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn chart(title: &str, lines: usize) -> String {
        let mut s = format!(
            "#TITLE:{title}\n#ARTIST:Synthetic Artist\n#LANGUAGE:English\n#MP3:audio.mp3\n#COVER:cover.jpg\n#BPM:300\n#GAP:1200\n"
        );
        let mut beat = 0;
        for l in 0..lines {
            for w in 0..7 {
                s.push_str(&format!(": {beat} 3 {} word{w}{l} \n", 60 + (w * 3 + l) % 12));
                beat += 4;
            }
            s.push_str(&format!("- {beat}\n"));
            beat += 4;
        }
        s.push_str("E\n");
        s
    }

    fn analysis(words: usize) -> String {
        let ws: Vec<String> = (0..words)
            .map(|i| format!("{{\"text\":\"word{i}\",\"start\":{:.3},\"end\":{:.3},\"confidence\":0.93}}", i as f64 * 0.4, i as f64 * 0.4 + 0.35))
            .collect();
        format!("{{\"version\":1,\"bpm\":120,\"words\":[{}],\"pitchMedian\":220.5}}", ws.join(","))
    }

    /// `n` songs, ~6 KB chart + ~20 KB analysis + meta + cover + 3 audio stubs each, spread over
    /// artist folders like a real library (root/Artist/Song and root/Song).
    fn make_library(root: &Path, n: usize) {
        let an = analysis(280);
        for i in 0..n {
            let dir = if i % 3 == 0 { root.join(format!("Artist {:03}", i / 3)).join(format!("Song {i:04}")) } else { root.join(format!("Song {i:04}")) };
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("song.txt"), chart(&format!("Song {i}"), 40)).unwrap();
            std::fs::write(dir.join("analysis.json"), &an).unwrap();
            std::fs::write(dir.join("meta.json"), format!("{{\"source\":\"suno\",\"id\":\"{i}\",\"importedAt\":\"2026-01-01\"}}")).unwrap();
            for f in ["cover.jpg", "audio.mp3", "vocals.mp3", "instrumental.mp3"] {
                std::fs::write(dir.join(f), [0u8; 2048]).unwrap();
            }
        }
        std::fs::write(root.join("README.txt"), "not a chart").unwrap();
    }

    #[test]
    fn finds_songs_reads_texts_and_reuses_index() {
        let root = tmp("basic");
        make_library(&root, 7);
        // community chart name + readme next to it
        let c = root.join("Community");
        std::fs::create_dir_all(c.join("nested")).unwrap();
        std::fs::write(c.join("readme.txt"), "hello").unwrap();
        std::fs::write(c.join("Band - Tune.txt"), "#TITLE:Tune\n#ARTIST:Band\n: 0 1 60 la\nE\n").unwrap();
        let mut idx = LibraryIndex::default();
        let (r, changed) = scan(&root, &mut idx, false);
        assert!(changed);
        assert_eq!(r.songs.len(), 8);
        assert_eq!(r.stats.read, 8);
        let tune = r.songs.iter().find(|s| s.dir.ends_with("Community")).unwrap();
        assert_eq!(tune.chart, "Band - Tune.txt");
        assert!(tune.analysis_json.is_none() && tune.cover_path.is_none());
        let s0 = r.songs.iter().find(|s| s.dir.ends_with("Song 0000")).unwrap();
        assert_eq!(s0.chart, "song.txt");
        assert!(s0.song_txt.starts_with("#TITLE:Song 0"));
        assert!(s0.analysis_json.as_deref().unwrap().contains("\"words\""));
        assert!(s0.meta_json.is_some());
        assert!(s0.cover_path.as_deref().unwrap().ends_with("cover.jpg"));
        assert_eq!(s0.audio_files, vec!["audio.mp3", "instrumental.mp3", "vocals.mp3"]);

        // persisted + warm: nothing read
        let file = std::env::temp_dir().join(format!("karaokey-index-basic-{}.bin", std::process::id()));
        idx.save(&file).unwrap();
        let mut idx = LibraryIndex::load(&file);
        let _ = std::fs::remove_file(&file);
        let (r2, changed) = scan(&root, &mut idx, false);
        assert!(!changed);
        assert_eq!((r2.stats.read, r2.stats.cached), (0, 8));
        assert_eq!(r2.songs, r.songs);

        // edit one song (size changes) + delete one + add one
        let s1 = root.join("Song 0001");
        std::fs::write(s1.join("meta.json"), "{\"edited\":true,\"more\":1}").unwrap();
        std::fs::remove_dir_all(root.join("Song 0002")).unwrap();
        let n = root.join("New");
        std::fs::create_dir_all(&n).unwrap();
        std::fs::write(n.join("song.txt"), "#TITLE:New\nE\n").unwrap();
        let (r3, changed) = scan(&root, &mut idx, false);
        assert!(changed);
        assert_eq!(r3.songs.len(), 8);
        assert_eq!(r3.stats.read, 2);
        assert!(r3.songs.iter().find(|s| s.dir.ends_with("Song 0001")).unwrap().meta_json.as_deref().unwrap().contains("edited"));
        assert!(!idx.entries.keys().any(|k| k.ends_with("Song 0002")));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn aux_txt_names() {
        assert!(is_aux_txt("README.txt"));
        assert!(is_aux_txt("license.txt"));
        assert!(!is_aux_txt("Notorious - Song.txt"));
        assert_eq!(header_value("#TITLE:a\n#cover: c.jpg\n: 0 1 2 x\n#COVER:no", "COVER").as_deref(), Some("c.jpg"));
    }

    /// The old desktop path: `list_song_dirs`, then for each song read_text(song.txt),
    /// read_text(analysis.json), read_text(meta.json) one after another (without the IPC cost).
    fn sequential_baseline(root: &Path) -> usize {
        let mut dirs = Vec::new();
        crate::commands::scan_dirs_for_bench(root, &mut dirs);
        let mut n = 0;
        for d in dirs {
            let d = Path::new(&d);
            for f in ["song.txt", "analysis.json", "meta.json"] {
                if let Ok(b) = std::fs::read(d.join(f)) {
                    std::hint::black_box(decode_text(&b));
                }
            }
            n += 1;
        }
        n
    }

    /// `cargo test --release bench_500 -- --nocapture` (also runs in plain `cargo test`
    /// with a looser bound). Prints cold / warm / one-changed scan times for 500 songs.
    /// `KARAOKEY_BENCH_COLD_DISK=1` (Linux, root): drop the OS page cache before each phase, so
    /// reads hit the disk like the first start after a reboot.
    fn maybe_drop_caches() -> bool {
        if std::env::var("KARAOKEY_BENCH_COLD_DISK").ok().as_deref() != Some("1") {
            return false;
        }
        let _ = std::process::Command::new("sync").status();
        std::fs::write("/proc/sys/vm/drop_caches", "3").is_ok()
    }

    #[test]
    fn bench_500_songs() {
        let root = tmp("bench");
        let lib = root.join("lib");
        make_library(&lib, 500);
        let file = root.join("index.bin");
        let ms = |t: Instant| t.elapsed().as_secs_f64() * 1000.0;

        let cold_disk = maybe_drop_caches();
        let t = Instant::now();
        let n = sequential_baseline(&lib);
        let base = ms(t);
        assert_eq!(n, 500);

        // first launch: no index file
        maybe_drop_caches();
        let t = Instant::now();
        let mut idx = LibraryIndex::load(&file);
        let (cold, _) = scan(&lib, &mut idx, false);
        let cold_ms = ms(t);
        assert_eq!(cold.songs.len(), 500);
        let t = Instant::now();
        idx.save(&file).unwrap();
        let save_ms = ms(t);
        let bytes: usize = cold.songs.iter().map(|s| s.song_txt.len() + s.analysis_json.as_ref().map_or(0, |a| a.len())).sum();

        // next launch: index file on disk, nothing changed
        maybe_drop_caches();
        let t = Instant::now();
        let mut idx = LibraryIndex::load(&file);
        let load_ms = ms(t);
        let (warm, changed) = scan(&lib, &mut idx, false);
        let warm_ms = ms(t);
        assert!(!changed);
        assert_eq!(warm.stats.cached, 500);

        // refresh in the same session (index in memory), one song edited
        std::fs::write(lib.join("Song 0001").join("meta.json"), "{\"edited\":true}").unwrap();
        let t = Instant::now();
        let (one, _) = scan(&lib, &mut idx, false);
        let one_ms = ms(t);
        assert_eq!(one.stats.read, 1);

        let t = Instant::now();
        let json = serde_json::to_vec(&warm).unwrap();
        let ser_ms = ms(t);
        println!(
            "BENCH scan_library 500 songs ({} threads, page cache dropped: {cold_disk}): old sequential walk+reads {base:.1} ms | cold {cold_ms:.1} ms (+ index write {save_ms:.1} ms in background) | warm from index file {warm_ms:.1} ms (of which index load {load_ms:.1} ms) | refresh in session, 1 changed {one_ms:.1} ms | IPC JSON {:.1} MB, serialise {ser_ms:.1} ms | texts {:.1} MB, index {:.1} MB",
            warm.stats.threads,
            json.len() as f64 / 1e6,
            bytes as f64 / 1e6,
            std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0) as f64 / 1e6,
        );
        // generous: debug builds on a loaded CI box
        assert!(warm_ms < 5000.0, "warm scan took {warm_ms} ms");
        let _ = std::fs::remove_dir_all(&root);
    }
}
