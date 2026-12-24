# Earmark

A voice recorder for Android and iOS that marks the moments that matter. Tap the bookmark
while you record (or on the notification, with the phone locked) and jump straight back to
it later. It records with the screen off, can skip long silences, plays back at up to 2×,
trims without re-encoding, and keeps recordings in categories you can search, bookmark
names included. Free, with one banner ad, no recording limit and no account.

Built with [Tauri 2](https://tauri.app): a Rust core shared by Android and iOS (the list of
recordings, bookmarks, search, waveforms, rescuing interrupted recordings) and an
HTML/TypeScript interface; the recording itself is native (an Android foreground service
with the phone's AAC encoder, AVAudioEngine on iOS).

## What it fixes

The 1- and 2-star reviews of popular paid recorder apps keep coming back to the same
things, so:

- **"It stopped recording when the screen turned off"**: a foreground service (Android) and
  the audio background mode (iOS) keep it recording, locked or not.
- **"I lost a two-hour lecture when the app crashed"**: while recording, the sound is also
  written as a raw AAC stream that stays playable if the phone stops the app; Earmark
  rescues it the next time it opens.
- **"Can't find the part I need"**: bookmarks while recording, with names, searchable.
- **"Recording limit unless you pay" / "Trim is a paid feature"**: no limits, trimming free.

## Layout

| Path | What |
| --- | --- |
| `crates/earmark-core` | Recordings, bookmarks, categories, search, waveforms, AAC stream length (with tests) |
| `src-tauri` | App commands, and picking up finished or interrupted recordings |
| `plugins/mobilekit` | Native bits: the recorder and its notification, trimming, microphone permission, AdMob banner, share sheet, rating prompt (Kotlin + Swift) |
| `src` | Screens: recorder, recordings with search and categories, player with trim |
| `branding` | Icon and store graphics |

## Build

```
npm ci
npm run tauri android build -- --aab
```

Tests: `cargo test --manifest-path crates/earmark-core/Cargo.toml` and
`cargo test --manifest-path src-tauri/Cargo.toml --lib`.

Privacy policy: [PRIVACY.md](PRIVACY.md).
