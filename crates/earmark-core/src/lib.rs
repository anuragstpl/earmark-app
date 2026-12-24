//! Earmark's engine: the list of recordings (names, categories, bookmarks), searching it,
//! and waveforms. The native side records the audio (AAC in an .m4a file) and writes a
//! `.wave` file next to it: one byte of loudness (0–255) for every 50 ms of sound.

pub mod library;
pub mod wave;

pub use library::{Bookmark, Library, Recording, Settings, CATEGORIES};
pub use wave::{bars, slice, WAVE_MS};

pub mod adts;
pub use adts::aac_duration_ms;
