//! The list of recordings and what is known about each one.

use serde::{Deserialize, Serialize};

/// The categories a new library starts with; people can add their own.
pub const CATEGORIES: [&str; 3] = ["Lectures", "Meetings", "Ideas"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    pub ms: u64,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recording {
    pub id: String,
    pub name: String,
    /// "" when it has no category.
    #[serde(default)]
    pub category: String,
    /// Milliseconds since 1970 when recording started.
    pub created: u64,
    pub duration_ms: u64,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub sample_rate: u32,
    /// The audio file's name in the recordings folder (`<id>.m4a`, or `<id>.aac` for one
    /// rescued after the app was stopped mid-recording).
    pub file: String,
    #[serde(default)]
    pub bookmarks: Vec<Bookmark>,
    /// Set on recordings rescued from an interrupted session.
    #[serde(default)]
    pub recovered: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// "high" (48 kHz), "standard" (44.1 kHz) or "voice" (16 kHz).
    pub quality: String,
    pub skip_silence: bool,
    /// How loud (0–100) sound must be to count as not silent.
    pub silence_level: u8,
    pub categories: Vec<String>,
    /// How many recordings have been made, for "Recording 12" names.
    pub counter: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            quality: "high".into(),
            skip_silence: false,
            silence_level: 12,
            categories: CATEGORIES.iter().map(|s| s.to_string()).collect(),
            counter: 0,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Library {
    pub recordings: Vec<Recording>,
    pub settings: Settings,
}

impl Library {
    pub fn get(&self, id: &str) -> Option<&Recording> {
        self.recordings.iter().find(|r| r.id == id)
    }

    pub fn get_mut(&mut self, id: &str) -> Option<&mut Recording> {
        self.recordings.iter_mut().find(|r| r.id == id)
    }

    /// Adds a recording (newest first). Replaces one with the same id.
    pub fn add(&mut self, mut rec: Recording) {
        rec.bookmarks.sort_by_key(|b| b.ms);
        self.recordings.retain(|r| r.id != rec.id);
        self.recordings.push(rec);
        self.recordings.sort_by(|a, b| b.created.cmp(&a.created).then(b.id.cmp(&a.id)));
    }

    pub fn remove(&mut self, id: &str) -> Option<Recording> {
        let i = self.recordings.iter().position(|r| r.id == id)?;
        Some(self.recordings.remove(i))
    }

    /// The next "Recording N" name, counting on from the highest number in use.
    pub fn next_name(&mut self) -> String {
        let used = self
            .recordings
            .iter()
            .filter_map(|r| r.name.strip_prefix("Recording ")?.trim().parse::<u32>().ok())
            .max()
            .unwrap_or(0);
        self.settings.counter = self.settings.counter.max(used) + 1;
        format!("Recording {}", self.settings.counter)
    }

    pub fn set_bookmarks(&mut self, id: &str, mut marks: Vec<Bookmark>) -> bool {
        let Some(r) = self.get_mut(id) else { return false };
        marks.retain(|b| b.ms <= r.duration_ms);
        marks.sort_by_key(|b| b.ms);
        marks.dedup_by(|a, b| a.ms == b.ms && a.label == b.label);
        r.bookmarks = marks;
        true
    }

    /// Ids of recordings matching every word of the query, in a name, category or
    /// bookmark label, newest first, with the first bookmark that matched (if the
    /// name alone didn't).
    pub fn search(&self, query: &str) -> Vec<(String, Option<Bookmark>)> {
        let words: Vec<String> = query.split_whitespace().map(fold).collect();
        if words.is_empty() {
            return self.recordings.iter().map(|r| (r.id.clone(), None)).collect();
        }
        let mut out = vec![];
        for r in &self.recordings {
            let head = fold(&format!("{} {}", r.name, r.category));
            let all = format!("{} {}", head, r.bookmarks.iter().map(|b| fold(&b.label)).collect::<Vec<_>>().join(" "));
            if !words.iter().all(|w| all.contains(w.as_str())) {
                continue;
            }
            let hit = if words.iter().all(|w| head.contains(w.as_str())) {
                None
            } else {
                r.bookmarks.iter().find(|b| words.iter().any(|w| fold(&b.label).contains(w.as_str()))).cloned()
            };
            out.push((r.id.clone(), hit));
        }
        out
    }

    /// Adds a category (ignoring case duplicates). Returns false if it was already there.
    pub fn add_category(&mut self, name: &str) -> bool {
        let name = name.trim();
        if name.is_empty() || self.settings.categories.iter().any(|c| c.eq_ignore_ascii_case(name)) {
            return false;
        }
        self.settings.categories.push(name.to_string());
        true
    }

    /// Removes a category; its recordings become uncategorised.
    pub fn remove_category(&mut self, name: &str) {
        self.settings.categories.retain(|c| c != name);
        for r in &mut self.recordings {
            if r.category == name {
                r.category.clear();
            }
        }
    }

    /// A trimmed copy's record: bookmarks inside the kept part, shifted to its start.
    pub fn trimmed(&self, src: &str, id: &str, file: &str, start_ms: u64, end_ms: u64, created: u64) -> Option<Recording> {
        let r = self.get(src)?;
        let end = end_ms.min(r.duration_ms);
        if start_ms >= end {
            return None;
        }
        Some(Recording {
            id: id.to_string(),
            name: format!("{} (trimmed)", r.name),
            category: r.category.clone(),
            created,
            duration_ms: end - start_ms,
            size: 0,
            sample_rate: r.sample_rate,
            file: file.to_string(),
            bookmarks: r
                .bookmarks
                .iter()
                .filter(|b| b.ms >= start_ms && b.ms <= end)
                .map(|b| Bookmark { ms: b.ms - start_ms, label: b.label.clone() })
                .collect(),
            recovered: false,
        })
    }
}

/// Lower case, for matching.
fn fold(s: &str) -> String {
    s.to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(id: &str, name: &str, created: u64) -> Recording {
        Recording {
            id: id.into(),
            name: name.into(),
            category: String::new(),
            created,
            duration_ms: 60_000,
            size: 1000,
            sample_rate: 48_000,
            file: format!("{id}.m4a"),
            bookmarks: vec![],
            recovered: false,
        }
    }

    #[test]
    fn newest_first_and_replace() {
        let mut lib = Library::default();
        lib.add(rec("a", "One", 10));
        lib.add(rec("b", "Two", 30));
        lib.add(rec("c", "Three", 20));
        assert_eq!(lib.recordings.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["b", "c", "a"]);
        lib.add(rec("c", "Three again", 20));
        assert_eq!(lib.recordings.len(), 3);
        assert_eq!(lib.get("c").unwrap().name, "Three again");
        assert!(lib.remove("b").is_some());
        assert!(lib.remove("b").is_none());
    }

    #[test]
    fn names_count_on() {
        let mut lib = Library::default();
        assert_eq!(lib.next_name(), "Recording 1");
        lib.add(rec("a", "Recording 1", 1));
        assert_eq!(lib.next_name(), "Recording 2");
        lib.add(rec("b", "Recording 9", 2));
        assert_eq!(lib.next_name(), "Recording 10");
        // Deleting doesn't reuse numbers.
        lib.recordings.clear();
        assert_eq!(lib.next_name(), "Recording 11");
    }

    #[test]
    fn bookmarks_sorted_and_clamped() {
        let mut lib = Library::default();
        lib.add(rec("a", "Talk", 1));
        let marks = vec![
            Bookmark { ms: 30_000, label: "b".into() },
            Bookmark { ms: 5_000, label: "a".into() },
            Bookmark { ms: 90_000, label: "past the end".into() },
            Bookmark { ms: 5_000, label: "a".into() },
        ];
        assert!(lib.set_bookmarks("a", marks));
        let got: Vec<u64> = lib.get("a").unwrap().bookmarks.iter().map(|b| b.ms).collect();
        assert_eq!(got, [5_000, 30_000]);
        assert!(!lib.set_bookmarks("zz", vec![]));
    }

    #[test]
    fn search_names_and_bookmarks() {
        let mut lib = Library::default();
        let mut a = rec("a", "Biology lecture", 3);
        a.category = "Lectures".into();
        a.bookmarks = vec![Bookmark { ms: 1000, label: "Exam topic".into() }, Bookmark { ms: 2000, label: "Key definition".into() }];
        lib.add(a);
        lib.add(rec("b", "Team stand-up", 2));
        lib.add(rec("c", "Song idea", 1));

        let ids = |q: &str| lib.search(q).into_iter().map(|(id, _)| id).collect::<Vec<_>>();
        assert_eq!(ids(""), ["a", "b", "c"]);
        assert_eq!(ids("BIOLOGY"), ["a"]);
        assert_eq!(ids("lectures"), ["a"]);
        assert_eq!(ids("exam"), ["a"]);
        assert_eq!(ids("biology exam"), ["a"]);
        assert!(ids("biology song").is_empty());
        let hits = lib.search("definition");
        assert_eq!(hits[0].1.as_ref().unwrap().ms, 2000);
        assert!(lib.search("biology")[0].1.is_none());
    }

    #[test]
    fn categories() {
        let mut lib = Library::default();
        assert!(lib.add_category("Music"));
        assert!(!lib.add_category("music"));
        assert!(!lib.add_category("  "));
        let mut a = rec("a", "x", 1);
        a.category = "Music".into();
        lib.add(a);
        lib.remove_category("Music");
        assert_eq!(lib.get("a").unwrap().category, "");
        assert_eq!(lib.settings.categories, ["Lectures", "Meetings", "Ideas"]);
    }

    #[test]
    fn trimmed_copy() {
        let mut lib = Library::default();
        let mut a = rec("a", "Talk", 1);
        a.bookmarks = vec![Bookmark { ms: 1000, label: "early".into() }, Bookmark { ms: 20_000, label: "kept".into() }];
        lib.add(a);
        let t = lib.trimmed("a", "t", "t.m4a", 10_000, 50_000, 5).unwrap();
        assert_eq!(t.duration_ms, 40_000);
        assert_eq!(t.name, "Talk (trimmed)");
        assert_eq!(t.bookmarks, vec![Bookmark { ms: 10_000, label: "kept".into() }]);
        assert!(lib.trimmed("a", "t", "t.m4a", 70_000, 80_000, 5).is_none());
    }

    #[test]
    fn old_files_still_load() {
        let lib: Library = serde_json::from_str(r#"{"recordings":[{"id":"a","name":"n","created":1,"durationMs":5,"file":"a.m4a"}]}"#).unwrap();
        assert_eq!(lib.recordings[0].bookmarks.len(), 0);
        assert_eq!(lib.settings.quality, "high");
    }
}
