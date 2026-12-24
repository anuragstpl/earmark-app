//! Earmark: the app's commands. The phone's own recorder (the native plugin: a foreground
//! service on Android, AVAudioEngine on iOS) writes the audio into `recordings/`; this side
//! keeps the list of recordings, their names, categories and bookmarks, and rescues the
//! audio of a recording the phone cut short.
//!
//! Files in `recordings/`, for a recording `<id>`:
//! - `<id>.m4a`: the finished audio (AAC)
//! - `<id>.wave`: one loudness byte per 50 ms, for drawing waveforms
//! - `<id>.aac`: the same sound as raw AAC frames, written while recording; removed when the
//!   recording is finished properly, kept (and listed) if it was not
//! - `<id>.meta.json` / `<id>.marks.json`: name and bookmarks while recording
//! - `<id>.done.json`: left by the recorder when it finishes, picked up here

use earmark_core::{aac_duration_ms, bars, slice, Bookmark, Library, Recording, Settings};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{Manager, State};

struct App {
    data: PathBuf,
    lib: Mutex<Library>,
}

type Res<T> = Result<T, String>;

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn new_id() -> String {
    static N: AtomicU64 = AtomicU64::new(0);
    format!("r{:x}{:x}", now_ms(), N.fetch_add(1, Ordering::Relaxed))
}

fn safe_id(id: &str) -> Res<&str> {
    if !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        Ok(id)
    } else {
        Err("bad id".into())
    }
}

impl App {
    fn dir(&self) -> PathBuf {
        self.data.join("recordings")
    }
    fn file(&self, name: &str) -> PathBuf {
        self.dir().join(name)
    }
    fn save(&self, lib: &Library) -> Res<()> {
        let tmp = self.data.join("library.json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(lib).map_err(|e| e.to_string())?).map_err(|e| format!("Could not save: {e}"))?;
        std::fs::rename(&tmp, self.data.join("library.json")).map_err(|e| format!("Could not save: {e}"))
    }
    fn change<T>(&self, f: impl FnOnce(&mut Library) -> Res<T>) -> Res<T> {
        let mut lib = self.lib.lock().unwrap();
        let out = f(&mut lib)?;
        self.save(&lib)?;
        Ok(out)
    }
}

fn load_library(data: &Path) -> Library {
    std::fs::read(data.join("library.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn size_of(p: &Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Done {
    name: String,
    started_at: u64,
    duration_ms: u64,
    sample_rate: u32,
    file: String,
    bookmarks: Vec<Bookmark>,
}

fn read_json<T: for<'a> Deserialize<'a> + Default>(p: &Path) -> T {
    std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Picks up recordings the recorder finished, and rescues ones it never got to finish
/// (the phone stopped the app, or it ran out of battery). `active` is the recording in
/// progress right now, which is left alone.
fn adopt(app: &App, lib: &mut Library, active: Option<&str>) -> bool {
    let Ok(entries) = std::fs::read_dir(app.dir()) else { return false };
    let mut names: Vec<String> = entries.flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
    names.sort();
    let mut changed = false;
    for name in &names {
        if let Some(id) = name.strip_suffix(".done.json") {
            if safe_id(id).is_err() || Some(id) == active {
                continue;
            }
            let done: Done = read_json(&app.file(name));
            let file = if done.file.is_empty() { format!("{id}.m4a") } else { done.file.clone() };
            let audio = app.file(&file);
            if audio.exists() {
                let prior = lib.get(id).cloned();
                let rec_name = if !done.name.is_empty() {
                    done.name
                } else if let Some(p) = &prior {
                    p.name.clone()
                } else {
                    lib.next_name()
                };
                lib.add(Recording {
                    id: id.to_string(),
                    name: rec_name,
                    category: prior.map(|p| p.category).unwrap_or_default(),
                    created: if done.started_at > 0 { done.started_at } else { now_ms() },
                    duration_ms: done.duration_ms,
                    size: size_of(&audio),
                    sample_rate: done.sample_rate,
                    file,
                    bookmarks: done.bookmarks,
                    recovered: false,
                });
                changed = true;
            }
            for extra in ["done.json", "meta.json", "marks.json", "aac"] {
                let _ = std::fs::remove_file(app.file(&format!("{id}.{extra}")));
            }
        }
    }
    for name in &names {
        let Some(id) = name.strip_suffix(".aac") else { continue };
        if safe_id(id).is_err() || Some(id) == active || !app.file(name).exists() {
            continue;
        }
        if lib.get(id).map(|r| r.file == *name).unwrap_or(false) {
            continue; // already rescued
        }
        let Ok(data) = std::fs::read(app.file(name)) else { continue };
        let (ms, rate, whole) = aac_duration_ms(&data);
        if ms < 500 {
            for extra in ["aac", "meta.json", "marks.json", "wave", "m4a"] {
                let _ = std::fs::remove_file(app.file(&format!("{id}.{extra}")));
            }
            continue;
        }
        if whole < data.len() {
            let _ = std::fs::write(app.file(name), &data[..whole]);
        }
        #[derive(Deserialize, Default)]
        #[serde(rename_all = "camelCase", default)]
        struct Meta {
            name: String,
            started_at: u64,
        }
        let meta: Meta = read_json(&app.file(&format!("{id}.meta.json")));
        let marks: Vec<Bookmark> = read_json(&app.file(&format!("{id}.marks.json")));
        // The .m4a of an unfinished recording can't be played; the raw frames can.
        let _ = std::fs::remove_file(app.file(&format!("{id}.m4a")));
        let name_ = if meta.name.is_empty() { lib.next_name() } else { meta.name };
        lib.add(Recording {
            id: id.to_string(),
            name: name_,
            category: String::new(),
            created: if meta.started_at > 0 { meta.started_at } else { now_ms() },
            duration_ms: ms,
            size: whole as u64,
            sample_rate: rate,
            file: name.clone(),
            bookmarks: marks.into_iter().filter(|b| b.ms <= ms).collect(),
            recovered: true,
        });
        for extra in ["meta.json", "marks.json"] {
            let _ = std::fs::remove_file(app.file(&format!("{id}.{extra}")));
        }
        changed = true;
    }
    changed
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct View {
    recordings: Vec<Recording>,
    settings: Settings,
    /// The recordings folder (absolute), for playing and sharing files.
    dir: String,
    storage: u64,
}

fn view(app: &App, lib: &Library) -> View {
    View {
        recordings: lib.recordings.clone(),
        settings: lib.settings.clone(),
        dir: app.dir().to_string_lossy().into_owned(),
        storage: lib.recordings.iter().map(|r| r.size).sum(),
    }
}

#[tauri::command]
fn library(app: State<App>, active: Option<String>) -> Res<View> {
    let mut lib = app.lib.lock().unwrap();
    if adopt(&app, &mut lib, active.as_deref()) {
        app.save(&lib)?;
    }
    Ok(view(&app, &lib))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Prepared {
    id: String,
    name: String,
    dir: String,
    started_at: u64,
}

/// A fresh id and name for a recording that is about to start.
#[tauri::command]
fn prepare(app: State<App>) -> Res<Prepared> {
    std::fs::create_dir_all(app.dir()).map_err(|e| e.to_string())?;
    let name = app.change(|lib| Ok(lib.next_name()))?;
    Ok(Prepared { id: new_id(), name, dir: app.dir().to_string_lossy().into_owned(), started_at: now_ms() })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Update {
    id: String,
    name: Option<String>,
    category: Option<String>,
}

#[tauri::command]
fn update_recording(app: State<App>, update: Update) -> Res<View> {
    app.change(|lib| {
        let r = lib.get_mut(&update.id).ok_or("That recording is gone")?;
        if let Some(n) = update.name {
            let n = n.trim();
            if !n.is_empty() {
                r.name = n.chars().take(120).collect();
            }
        }
        if let Some(c) = update.category {
            r.category = c;
        }
        Ok(())
    })?;
    Ok(view(&app, &app.lib.lock().unwrap()))
}

#[tauri::command]
fn set_bookmarks(app: State<App>, id: String, bookmarks: Vec<Bookmark>) -> Res<View> {
    app.change(|lib| if lib.set_bookmarks(&id, bookmarks) { Ok(()) } else { Err("That recording is gone".into()) })?;
    Ok(view(&app, &app.lib.lock().unwrap()))
}

#[tauri::command]
fn delete_recording(app: State<App>, id: String) -> Res<View> {
    let id = safe_id(&id)?.to_string();
    app.change(|lib| {
        if let Some(r) = lib.remove(&id) {
            let _ = std::fs::remove_file(app.file(&r.file));
        }
        Ok(())
    })?;
    for extra in ["m4a", "aac", "wave", "meta.json", "marks.json", "done.json"] {
        let _ = std::fs::remove_file(app.file(&format!("{id}.{extra}")));
    }
    Ok(view(&app, &app.lib.lock().unwrap()))
}

/// The waveform of a recording squeezed into `count` bars (0–255).
#[tauri::command]
fn waveform(app: State<App>, id: String, count: usize) -> Res<Vec<u8>> {
    let w = std::fs::read(app.file(&format!("{}.wave", safe_id(&id)?))).unwrap_or_default();
    Ok(bars(&w, count.clamp(1, 2000)))
}

#[tauri::command]
fn search(app: State<App>, query: String) -> Vec<(String, Option<Bookmark>)> {
    app.lib.lock().unwrap().search(&query)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TrimTarget {
    id: String,
    src: String,
    dest: String,
}

/// Where a trimmed copy of a recording should be written (the recorder does the cutting).
#[tauri::command]
fn trim_target(app: State<App>, src: String) -> Res<TrimTarget> {
    let lib = app.lib.lock().unwrap();
    let r = lib.get(&src).ok_or("That recording is gone")?;
    let id = new_id();
    Ok(TrimTarget {
        src: app.file(&r.file).to_string_lossy().into_owned(),
        dest: app.file(&format!("{id}.m4a")).to_string_lossy().into_owned(),
        id,
    })
}

#[tauri::command]
fn add_trimmed(app: State<App>, src: String, id: String, start_ms: u64, end_ms: u64, duration_ms: u64) -> Res<View> {
    let id = safe_id(&id)?.to_string();
    let file = format!("{id}.m4a");
    if !app.file(&file).exists() {
        return Err("The trimmed copy wasn't saved".into());
    }
    let wave = std::fs::read(app.file(&format!("{}.wave", safe_id(&src)?))).unwrap_or_default();
    let _ = std::fs::write(app.file(&format!("{id}.wave")), slice(&wave, start_ms, end_ms));
    app.change(|lib| {
        let mut r = lib.trimmed(&src, &id, &file, start_ms, end_ms, now_ms()).ok_or("Nothing is left after trimming")?;
        if duration_ms > 0 {
            r.duration_ms = duration_ms;
        }
        r.size = size_of(&app.file(&file));
        lib.add(r);
        Ok(())
    })?;
    Ok(view(&app, &app.lib.lock().unwrap()))
}

#[tauri::command]
fn set_settings(app: State<App>, settings: Settings) -> Res<View> {
    app.change(|lib| {
        let counter = lib.settings.counter;
        lib.settings = settings;
        lib.settings.counter = lib.settings.counter.max(counter);
        lib.settings.silence_level = lib.settings.silence_level.clamp(1, 60);
        Ok(())
    })?;
    Ok(view(&app, &app.lib.lock().unwrap()))
}

#[tauri::command]
fn add_category(app: State<App>, name: String) -> Res<View> {
    app.change(|lib| {
        lib.add_category(&name);
        Ok(())
    })?;
    Ok(view(&app, &app.lib.lock().unwrap()))
}

#[tauri::command]
fn remove_category(app: State<App>, name: String) -> Res<View> {
    app.change(|lib| {
        lib.remove_category(&name);
        Ok(())
    })?;
    Ok(view(&app, &app.lib.lock().unwrap()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_mobilekit::init())
        .setup(|app| {
            let p = app.path();
            let data = p.app_data_dir().unwrap_or_else(|_| std::env::temp_dir().join("earmark"));
            let _ = std::fs::create_dir_all(data.join("recordings"));
            let lib = load_library(&data);
            app.manage(App { data, lib: Mutex::new(lib) });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            library,
            prepare,
            update_recording,
            set_bookmarks,
            delete_recording,
            waveform,
            search,
            trim_target,
            add_trimmed,
            set_settings,
            add_category,
            remove_category,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Earmark");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app() -> (App, PathBuf) {
        let d = std::env::temp_dir().join(format!("earmark-test-{}", new_id()));
        std::fs::create_dir_all(d.join("recordings")).unwrap();
        (App { data: d.clone(), lib: Mutex::new(Library::default()) }, d)
    }

    fn adts(frames: usize) -> Vec<u8> {
        let mut out = vec![];
        for _ in 0..frames {
            let len = 107usize;
            out.extend([0xFF, 0xF1, (1 << 6) | (3 << 2), (1 << 6) | ((len >> 11) as u8 & 3), ((len >> 3) & 0xFF) as u8, (((len & 7) << 5) as u8) | 0x1F, 0xFC]);
            out.extend(std::iter::repeat(0x21).take(100));
        }
        out
    }

    #[test]
    fn adopts_finished_and_rescues_cut_short() {
        let (app, d) = app();
        let r = d.join("recordings");
        // Finished properly.
        std::fs::write(r.join("ra.m4a"), b"m4a").unwrap();
        std::fs::write(r.join("ra.done.json"), r#"{"name":"Recording 1","startedAt":100,"durationMs":5000,"sampleRate":48000,"file":"ra.m4a","bookmarks":[{"ms":1000,"label":"x"}]}"#).unwrap();
        // Cut short: raw frames with a torn tail, a broken m4a, name and marks.
        let mut raw = adts(470);
        raw.extend([0xFF, 0xF1, 0x4C]);
        std::fs::write(r.join("rb.aac"), &raw).unwrap();
        std::fs::write(r.join("rb.m4a"), b"no moov").unwrap();
        std::fs::write(r.join("rb.meta.json"), r#"{"name":"Lecture","startedAt":200}"#).unwrap();
        std::fs::write(r.join("rb.marks.json"), r#"[{"ms":2000,"label":"key"},{"ms":99999,"label":"late"}]"#).unwrap();
        // Being recorded right now.
        std::fs::write(r.join("rc.aac"), adts(100)).unwrap();
        // Too short to keep.
        std::fs::write(r.join("rd.aac"), adts(3)).unwrap();

        let mut lib = Library::default();
        assert!(adopt(&app, &mut lib, Some("rc")));
        let ids: Vec<&str> = lib.recordings.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["rb", "ra"]);
        let a = lib.get("ra").unwrap();
        assert_eq!((a.duration_ms, a.bookmarks.len(), a.size), (5000, 1, 3));
        assert!(!r.join("ra.done.json").exists());
        let b = lib.get("rb").unwrap();
        assert!(b.recovered);
        assert_eq!(b.name, "Lecture");
        assert_eq!(b.file, "rb.aac");
        assert_eq!(b.duration_ms, 470 * 1024 * 1000 / 48000);
        assert_eq!(b.bookmarks.len(), 1);
        assert!(!r.join("rb.m4a").exists());
        assert_eq!(std::fs::read(r.join("rb.aac")).unwrap().len(), 470 * 107);
        assert!(r.join("rc.aac").exists());
        assert!(!r.join("rd.aac").exists());
        // Nothing new the second time.
        assert!(!adopt(&app, &mut lib, Some("rc")));
        let _ = std::fs::remove_dir_all(d);
    }
}
