import "@fontsource/manrope/400.css";
import "@fontsource/manrope/600.css";
import "@fontsource/manrope/700.css";
import "@fontsource/manrope/800.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/700.css";
import "./styles.css";
import { askPermissions, call, fileSrc, inApp, kit, onKit, onMobile, permissions, platform, setupChrome, share } from "./native";
import { askIfDue, noteGoodMoment } from "./review";

// ---- Types (mirror the Rust side and the native recorder) ------------------------------

interface Bookmark {
  ms: number;
  label: string;
}
interface Recording {
  id: string;
  name: string;
  category: string;
  created: number;
  durationMs: number;
  size: number;
  sampleRate: number;
  file: string;
  bookmarks: Bookmark[];
  recovered: boolean;
}
interface Settings {
  quality: "high" | "standard" | "voice";
  skipSilence: boolean;
  silenceLevel: number;
  categories: string[];
  counter: number;
}
interface View {
  recordings: Recording[];
  settings: Settings;
  dir: string;
  storage: number;
}
interface RecStatus {
  state: "idle" | "recording" | "paused";
  id?: string;
  name?: string;
  startedAt?: number;
  sampleRate?: number;
  ms: number;
  level: number;
  skipping: boolean;
  bytes: number;
  bookmarks: Bookmark[];
  finished?: string;
  empty?: boolean;
  error?: string;
  background?: boolean;
}
interface LevelEvent {
  ms: number;
  level: number;
  db: number;
  kept: boolean;
  skipping: boolean;
  bytes: number;
  state: RecStatus["state"];
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const debug = import.meta.env.DEV || import.meta.env.TAURI_ENV_DEBUG === "true";
const QUALITY: Record<Settings["quality"], { label: string; short: string; rate: string; perHour: string }> = {
  high: { label: "High · 48 kHz", short: "High", rate: "48 kHz", perHour: "about 56 MB an hour" },
  standard: { label: "Standard · 44.1 kHz", short: "Standard", rate: "44.1 kHz", perHour: "about 42 MB an hour" },
  voice: { label: "Voice · 16 kHz", short: "Voice", rate: "16 kHz", perHour: "about 14 MB an hour" },
};
const SPEEDS = [1, 1.25, 1.5, 1.75, 2, 0.75];
const PREFS_KEY = "earmark.prefs.v1";

let view: View = {
  recordings: [],
  settings: { quality: "high", skipSilence: false, silenceLevel: 12, categories: ["Lectures", "Meetings", "Ideas"], counter: 0 },
  dir: "",
  storage: 0,
};
let prefs = { speed: 1 };
try {
  prefs = { ...prefs, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") };
} catch {
  /* defaults */
}
function savePrefs(): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* fine */
  }
}

// ---- Small helpers ----------------------------------------------------------------------

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}

/** 3:07, 12:48, 1:02:03 */
function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${two(m)}:${two(s % 60)}`;
}

function fmtSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

function fmtWhen(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return "Yesterday";
  if (diff > 1 && diff < 7) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], d.getFullYear() === now.getFullYear() ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

let toastTimer = 0;
function toast(msg: string, ms = 2400): void {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), ms);
}

function tileFor(cat: string): { tile: string; ic: string } {
  const fixed: Record<string, { tile: string; ic: string }> = {
    Lectures: { tile: "#3a1c18", ic: "#ff6a5c" },
    Meetings: { tile: "#1b2a3a", ic: "#6ab8ff" },
    Ideas: { tile: "#2a1f3a", ic: "#b98cff" },
  };
  if (!cat) return { tile: "#26262b", ic: "#c9c5bf" };
  if (fixed[cat]) return fixed[cat];
  const more = [
    { tile: "#1d3324", ic: "#3ddc84" },
    { tile: "#3a2e14", ic: "#ffb23f" },
    { tile: "#14323a", ic: "#3fd8ff" },
    { tile: "#3a1830", ic: "#ff7ad9" },
  ];
  let h = 0;
  for (const c of cat) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return more[h % more.length];
}

function fileOf(r: Recording): string {
  return `${view.dir}/${r.file}`;
}

function mimeOf(r: Recording): string {
  return r.file.endsWith(".aac") ? "audio/aac" : "audio/mp4";
}

// ---- Back button: screens and sheets push a history entry -----------------------------

const backStack: (() => void)[] = [];
function pushBack(close: () => void): void {
  backStack.push(close);
  history.pushState({ n: backStack.length }, "");
}
function goBack(): void {
  if (backStack.length) history.back();
}
window.addEventListener("popstate", () => {
  const close = backStack.pop();
  if (close) close();
});

// ---- Browser preview: pretend data, so the screens can be designed without a phone ----

const fake = !inApp;
function fakeView(): View {
  const now = Date.now();
  const mk = (id: string, name: string, cat: string, ago: number, dur: number, marks: string[]): Recording => ({
    id,
    name,
    category: cat,
    created: now - ago,
    durationMs: dur,
    size: Math.round(dur * 16),
    sampleRate: 48000,
    file: `${id}.m4a`,
    bookmarks: marks.map((label, i) => ({ ms: Math.round(((i + 1) * dur) / (marks.length + 1)), label })),
    recovered: false,
  });
  return {
    recordings: [
      mk("r1", "Biology lecture", "Lectures", 3600e3, 2916e3, ["Key definition", "Exam topic", "", "Homework"]),
      mk("r2", "Team stand-up", "Meetings", 26 * 3600e3, 842e3, ["Action items"]),
      mk("r3", "Song idea — verse 2", "Ideas", 3 * 86400e3, 198e3, []),
      mk("r4", "Interview with the landlord", "Meetings", 9 * 86400e3, 2270e3, ["Rent", "Deposit", "Repairs", "Notice", "Keys", "Parking", "Bins"]),
    ],
    settings: view.settings,
    dir: "/fake",
    storage: 123456789,
  };
}

// ---- Recording state --------------------------------------------------------------------

const rec = {
  state: "idle" as RecStatus["state"],
  id: "",
  name: "",
  ms: 0,
  at: 0, // when `ms` was last reported (performance.now)
  bytes: 0,
  level: 0,
  db: -90,
  skipping: false,
  marks: [] as Bookmark[],
  levels: [] as number[], // one loudness value per 100 ms of kept sound
  sampleRate: 48000,
  busy: false,
  stopping: false,
};

function applyStatus(s: RecStatus): void {
  rec.state = s.state;
  if (s.id) rec.id = s.id;
  if (s.name) rec.name = s.name;
  rec.ms = s.ms;
  rec.at = performance.now();
  rec.bytes = s.bytes;
  rec.skipping = s.skipping;
  rec.marks = s.bookmarks || [];
  if (s.sampleRate) rec.sampleRate = s.sampleRate;
}

function onLevel(e: LevelEvent): void {
  if (rec.state === "idle") return;
  if (e.kept) rec.levels.push(e.level);
  rec.ms = e.ms;
  rec.at = performance.now();
  rec.bytes = e.bytes;
  rec.level = e.level;
  rec.db = e.db;
  rec.skipping = e.skipping;
  renderMeter();
  renderSub();
  drawLive();
}

async function startRecording(): Promise<void> {
  if (rec.busy || rec.state !== "idle") return;
  rec.busy = true;
  $("btn-rec").classList.add("busy");
  try {
    if (onMobile) {
      let p = await permissions();
      if (p.microphone !== "granted") {
        p = await askPermissions(platform === "android" ? ["microphone", "notifications"] : ["microphone"]);
        if (p.microphone !== "granted") {
          micSheet();
          return;
        }
      } else if (platform === "android" && p.notifications && p.notifications !== "granted" && p.notifications !== "denied") {
        // So the "Recording" notification (with its Bookmark and Stop buttons) can show.
        await askPermissions(["notifications"]).catch(() => {});
      }
    }
    const prep = fake
      ? { id: `r${Date.now()}`, name: `Recording ${view.recordings.length + 1}`, dir: "/fake", startedAt: Date.now() }
      : await call<{ id: string; name: string; dir: string; startedAt: number }>("prepare");
    const s = view.settings;
    const args = {
      dir: prep.dir,
      id: prep.id,
      name: prep.name,
      startedAt: prep.startedAt,
      quality: s.quality,
      skipSilence: s.skipSilence,
      silenceLevel: s.silenceLevel,
      testTone: testTone,
      testVoice: testVoice,
    };
    const status = fake ? fakeStart(prep.id, prep.name) : await kit<RecStatus>("rec_start", args);
    rec.levels = [];
    applyStatus(status);
    if (status.background === false) toast("Keep Earmark open: this phone won't let it record in the background");
  } catch (e) {
    const msg = String(e);
    if (msg.includes("permission")) micSheet();
    else toast(msg.replace(/^Error: /, ""));
  } finally {
    rec.busy = false;
    $("btn-rec").classList.remove("busy");
    renderRecorder();
  }
}

async function stopRecording(): Promise<void> {
  if (rec.state === "idle" || rec.stopping) return;
  rec.stopping = true;
  $("btn-rec").classList.add("busy");
  try {
    const result = fake ? fakeStop() : await kit<{ id: string; durationMs: number; empty: boolean; error?: string }>("rec_stop");
    await finished(result.id, result.empty, result.error);
  } catch (e) {
    toast(String(e));
  } finally {
    rec.stopping = false;
    $("btn-rec").classList.remove("busy");
  }
}

/** A recording has ended (from here, or from the notification's Stop button). */
async function finished(id: string, empty?: boolean, error?: string): Promise<void> {
  rec.state = "idle";
  rec.marks = [];
  rec.levels = [];
  rec.ms = 0;
  rec.skipping = false;
  renderRecorder();
  drawLive();
  if (empty) {
    toast(view.settings.skipSilence ? "Nothing was recorded: it was all silence" : "Nothing was recorded");
    return;
  }
  await reload();
  const r = view.recordings.find((x) => x.id === id);
  if (error) toast(`Recording stopped: ${error}`, 3500);
  if (!r) return;
  if (r.durationMs >= 30000) noteGoodMoment();
  savedSheet(r);
}

async function pauseResume(): Promise<void> {
  if (rec.state === "idle") return;
  const cmd = rec.state === "paused" ? "rec_resume" : "rec_pause";
  try {
    applyStatus(fake ? fakePause(cmd === "rec_pause") : await kit<RecStatus>(cmd));
  } catch (e) {
    toast(String(e));
  }
  renderRecorder();
}

async function addBookmark(): Promise<void> {
  if (rec.state === "idle") return;
  try {
    applyStatus(fake ? fakeMark() : await kit<RecStatus>("rec_bookmark"));
    navigator.vibrate?.(25);
    renderMarks(true);
    drawLive();
  } catch (e) {
    toast(String(e));
  }
}

// ---- Recorder screen --------------------------------------------------------------------

function renderRecorder(): void {
  const st = rec.state;
  const recording = st !== "idle";
  const stateEl = $("rec-state");
  const skipping = st === "recording" && rec.skipping;
  stateEl.className = `rec-state ${skipping ? "skipping" : st}`;
  $("rec-state-text").textContent = st === "idle" ? "READY" : st === "paused" ? "PAUSED" : skipping ? "SKIPPING SILENCE" : "RECORDING";
  const big = $("btn-rec");
  big.classList.toggle("on", recording);
  big.setAttribute("aria-label", recording ? "Stop and save" : "Start recording");
  ($("btn-mark") as HTMLButtonElement).disabled = !recording;
  const pause = $("btn-pause") as HTMLButtonElement;
  pause.disabled = !recording;
  pause.classList.toggle("paused", st === "paused");
  pause.setAttribute("aria-label", st === "paused" ? "Resume" : "Pause");
  for (const id of ["chip-skip", "chip-quality"]) ($(id) as HTMLButtonElement).disabled = recording;
  $("chip-skip").setAttribute("aria-pressed", String(view.settings.skipSilence));
  $("chip-quality").textContent = QUALITY[view.settings.quality].label;
  $("lib-record").classList.toggle("live", recording);
  $("lib-record").lastChild!.textContent = recording ? "Recording" : "Record";
  renderSub();
  renderTimer();
  renderMarks(false);
  renderMeter();
  const n = view.recordings.length;
  $("lib-count").hidden = n === 0;
  $("lib-count").textContent = String(n);
}

function renderSub(): void {
  const q = QUALITY[view.settings.quality];
  $("rec-sub").textContent =
    rec.state === "idle"
      ? `${q.short} quality · ${q.perHour}`
      : `${rec.name} · ${fmtSize(rec.bytes)} · M4A`;
}

function shownMs(): number {
  if (rec.state !== "recording" || rec.skipping) return rec.ms;
  return rec.ms + Math.min(150, performance.now() - rec.at);
}

let lastTimerText = "";
function renderTimer(): void {
  const ms = shownMs();
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const main = h > 0 ? `${h}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${two(Math.floor(s / 60))}:${two(s % 60)}`;
  const text = `${main}|${Math.floor((ms % 1000) / 100)}`;
  if (text === lastTimerText) return;
  lastTimerText = text;
  const t = $("timer");
  t.classList.toggle("long", h > 0);
  t.innerHTML = `${main}<span class="tenths">.${Math.floor((ms % 1000) / 100)}</span>`;
}

function renderMeter(): void {
  const on = rec.state !== "idle";
  const pct = on ? Math.round((rec.level / 255) * 100) : 0;
  $("meter-fill").style.width = `${pct}%`;
  $("meter-db").textContent = on && rec.db > -90 ? `${rec.db} dB` : "— dB";
}

function renderMarks(fresh: boolean): void {
  const box = $("rec-marks");
  const marks = rec.marks;
  $("rec-hint").hidden = marks.length > 0;
  $("marks-count").textContent = marks.length ? String(marks.length) : "";
  box.innerHTML = marks
    .map(
      (m, i) =>
        `<button class="mark-row${fresh && i === marks.length - 1 ? " fresh" : ""}" data-mark="${i}"><span class="t">${fmtDur(m.ms)}</span><span class="l${m.label ? "" : " empty"}">${m.label ? esc(m.label) : `Bookmark ${i + 1} · tap to name`}</span></button>`,
    )
    .reverse()
    .join("");
}

function sizeCanvas(c: HTMLCanvasElement): CanvasRenderingContext2D | null {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(c.clientWidth * dpr);
  const h = Math.round(c.clientHeight * dpr);
  if (!w || !h) return null;
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  const g = c.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return g;
}

function roundBar(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  const r = Math.min(w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.fill();
}

/** Peak-binned bars: `n` values from any number of samples. */
function bin(values: number[], n: number): number[] {
  if (values.length <= n) return values.slice();
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * values.length) / n);
    const b = Math.max(a + 1, Math.floor(((i + 1) * values.length) / n));
    let m = 0;
    for (let j = a; j < b; j++) m = Math.max(m, values[j]);
    out.push(m);
  }
  return out;
}

function barHeight(level: number, room: number): number {
  return 4 + Math.pow(level / 255, 1.6) * room;
}

/** The recording so far, squeezed to fit, with its bookmarks. */
function drawLive(): void {
  const c = $("live-wave") as HTMLCanvasElement;
  const g = sizeCanvas(c);
  if (!g) return;
  const w = c.clientWidth;
  const h = c.clientHeight;
  g.clearRect(0, 0, w, h);
  const pad = 12;
  const step = 5;
  const n = Math.floor((w - pad * 2) / step);
  const total = Math.max(n, rec.levels.length);
  const bars = bin(rec.levels, n);
  const mid = h / 2;
  const room = h - 30;
  for (let i = 0; i < n; i++) {
    const x = pad + i * step;
    if (i < bars.length) {
      const bh = barHeight(bars[i], room);
      g.fillStyle = rec.state === "paused" ? "#6f4a45" : i >= bars.length - 3 ? "#ff6a5c" : "#ff4d3d";
      roundBar(g, x, mid - bh / 2, 3, bh);
    } else {
      g.fillStyle = "#2a2a30";
      roundBar(g, x, mid - 1.5, 3, 3);
    }
  }
  for (const m of rec.marks) {
    const x = pad + Math.min(1, m.ms / 100 / total) * n * step;
    g.fillStyle = "#ffd23f";
    g.fillRect(x, 10, 2, h - 20);
    g.beginPath();
    g.moveTo(x - 7, 6);
    g.lineTo(x + 9, 6);
    g.lineTo(x + 9, 22);
    g.lineTo(x + 1, 17);
    g.lineTo(x - 7, 22);
    g.closePath();
    g.fill();
  }
}

function tick(): void {
  if (rec.state !== "idle") renderTimer();
  if (playing) drawPlayer();
  requestAnimationFrame(tick);
}

// ---- Recordings list --------------------------------------------------------------------

let filterCat = "";
let query = "";
let hits: Map<string, Bookmark | null> | null = null;
let selectedId = "";

async function reload(): Promise<void> {
  if (fake && !fakeRecs.length) fakeRecs = fakeView().recordings;
  view = fake ? { ...fakeView(), recordings: [...fakeRecs] } : await call<View>("library", { active: rec.state !== "idle" ? rec.id : null });
  renderRecorder();
  renderLibrary();
}
let fakeRecs: Recording[] = [];

function visible(): Recording[] {
  return view.recordings.filter((r) => (!filterCat || r.category === filterCat) && (!hits || hits.has(r.id)));
}

function renderLibrary(): void {
  const cats = view.settings.categories.filter((c) => c);
  if (filterCat && !cats.includes(filterCat)) filterCat = "";
  $("cats").innerHTML =
    `<button class="cat${filterCat ? "" : " on"}" data-cat="">All · ${view.recordings.length}</button>` +
    cats.map((c) => `<button class="cat${filterCat === c ? " on" : ""}" data-cat="${esc(c)}">${esc(c)}</button>`).join("");
  const list = visible();
  $("list").innerHTML = list
    .map((r) => {
      const t = tileFor(r.category);
      const hit = hits?.get(r.id);
      const meta = hit
        ? `<span class="hit">${fmtDur(hit.ms)} · ${esc(hit.label)}</span>`
        : [fmtWhen(r.created), r.category, fmtSize(r.size)].filter(Boolean).map(esc).join(" · ");
      return `<button class="row${r.id === selectedId ? " on" : ""}" data-id="${r.id}">
        <div class="tile" style="background:${t.tile};color:${t.ic}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 12h2M8 8v8M12 5v14M16 8v8M20 12h0"/></svg></div>
        <div class="mid"><div class="name">${esc(r.name)}${r.recovered ? '<span class="tag">RESCUED</span>' : ""}</div><div class="meta">${meta}</div></div>
        <div class="end"><div class="dur">${fmtDur(r.durationMs)}</div><div class="nmarks">${r.bookmarks.length ? plural(r.bookmarks.length, "bookmark") : ""}</div></div>
      </button>`;
    })
    .join("");
  const none = list.length === 0;
  $("empty").hidden = !none;
  $("list").hidden = none;
  $("empty-text").textContent = view.recordings.length === 0 ? "No recordings yet. Tap Record to make your first." : query ? `Nothing matches “${query}”.` : "Nothing in this category yet.";
}

let searchTimer = 0;
function onSearch(): void {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(async () => {
    query = ($("search") as HTMLInputElement).value.trim();
    if (!query) hits = null;
    else if (fake) {
      const q = query.toLowerCase();
      hits = new Map();
      for (const r of view.recordings) {
        if (`${r.name} ${r.category}`.toLowerCase().includes(q)) hits.set(r.id, null);
        else {
          const b = r.bookmarks.find((b) => b.label.toLowerCase().includes(q));
          if (b) hits.set(r.id, b);
        }
      }
    } else {
      const found = await call<[string, Bookmark | null][]>("search", { query });
      hits = new Map(found);
    }
    renderLibrary();
  }, 120);
}

function openLibrary(): void {
  if (!$("s-lib").hidden) return;
  $("s-lib").hidden = false;
  $("s-rec").hidden = true;
  renderLibrary();
  pushBack(() => {
    closePlayer(false);
    $("s-lib").hidden = true;
    $("s-rec").hidden = false;
    drawLive();
  });
  askIfDue(4);
}

// ---- Player -----------------------------------------------------------------------------

const audio = $("audio") as HTMLAudioElement;
let current: Recording | null = null;
let wave: number[] = [];
let playing = false;
let trimStart = 0;
let trimEnd = 0;
let playerBack = false;

function dur(): number {
  return current ? current.durationMs : 0;
}

function pos(): number {
  return Math.round(audio.currentTime * 1000);
}

function trimming(): boolean {
  return !!current && (trimStart > 50 || trimEnd < dur() - 50);
}

async function openPlayer(r: Recording): Promise<void> {
  const same = current?.id === r.id;
  current = r;
  selectedId = r.id;
  $("player").hidden = false;
  if (!playerBack) {
    playerBack = true;
    pushBack(() => {
      playerBack = false;
      closePlayer(false);
    });
  }
  if (!same) {
    audio.pause();
    trimStart = 0;
    trimEnd = r.durationMs;
    if (!fake) {
      audio.src = fileSrc(fileOf(r));
      audio.load();
    }
    audio.playbackRate = prefs.speed;
    wave = [];
  }
  renderPlayer();
  renderLibrary();
  // Keep the chosen row in view above the player.
  document.querySelector(`.row[data-id="${r.id}"]`)?.scrollIntoView({ block: "nearest" });
  if (!same) {
    const c = $("p-wave") as HTMLCanvasElement;
    const n = Math.max(20, Math.floor((c.clientWidth - 16) / 3));
    wave = fake ? Array.from({ length: n }, (_, i) => Math.round(80 + Math.abs(Math.sin(i * 0.5)) * 120 + Math.abs(Math.cos(i * 1.3)) * 50)) : await call<number[]>("waveform", { id: r.id, count: n });
    drawPlayer();
  }
}

function closePlayer(viaBack = true): void {
  audio.pause();
  if (viaBack && playerBack) {
    goBack();
    return;
  }
  current = null;
  selectedId = "";
  $("player").hidden = true;
  renderLibrary();
}

function renderPlayer(): void {
  if (!current) return;
  const r = current;
  $("p-name").textContent = r.name;
  const meta = $("p-meta");
  if (trimming()) {
    meta.textContent = `Trimming · keeps ${fmtDur(trimStart)} – ${fmtDur(trimEnd)}`;
    meta.classList.add("trimming");
  } else {
    meta.textContent = [fmtWhen(r.created), r.category, r.bookmarks.length ? plural(r.bookmarks.length, "bookmark") : ""].filter(Boolean).join(" · ");
    meta.classList.remove("trimming");
  }
  $("p-speed").textContent = `${prefs.speed}×`;
  $("p-trim").hidden = !trimming();
  $("p-next").hidden = trimming();
  $("p-play").classList.toggle("on", playing);
  $("p-play").setAttribute("aria-label", playing ? "Pause" : "Play");
  $("p-marks").innerHTML =
    r.bookmarks
      .map((b, i) => `<button class="p-mark" data-bm="${i}"><span class="t">${fmtDur(b.ms)}</span><span class="l">${b.label ? esc(b.label) : `Bookmark ${i + 1}`}</span></button>`)
      .join("") + `<button class="p-mark add" id="p-add">+ Bookmark</button>`;
  renderTimes();
  drawPlayer();
}

function renderTimes(): void {
  const p = pos();
  $("p-pos").textContent = fmtDur(p);
  $("p-left").textContent = `-${fmtDur(Math.max(0, (trimming() ? trimEnd : dur()) - p))}`;
}

const W_PAD = 8;
function xOf(ms: number, w: number): number {
  return W_PAD + (dur() ? ms / dur() : 0) * (w - W_PAD * 2);
}
function msOf(x: number, w: number): number {
  return Math.round(Math.min(1, Math.max(0, (x - W_PAD) / (w - W_PAD * 2))) * dur());
}

function drawPlayer(): void {
  const c = $("p-wave") as HTMLCanvasElement;
  if (!current || $("player").hidden) return;
  const g = sizeCanvas(c);
  if (!g) return;
  const w = c.clientWidth;
  const h = c.clientHeight;
  g.clearRect(0, 0, w, h);
  const p = pos();
  const n = wave.length;
  const step = n ? (w - W_PAD * 2) / n : 3;
  for (let i = 0; i < n; i++) {
    const ms = ((i + 0.5) / n) * dur();
    const x = W_PAD + i * step;
    const bh = barHeight(wave[i], h - 18);
    const inside = ms >= trimStart && ms <= trimEnd;
    g.fillStyle = !inside ? "#3a3a40" : ms <= p ? "#ff6a5c" : "#6f4a45";
    roundBar(g, x, h / 2 - bh / 2, Math.max(1.5, step - 1), bh);
  }
  for (const b of current.bookmarks) {
    const x = xOf(b.ms, w);
    g.fillStyle = "#ffd23f";
    g.beginPath();
    g.moveTo(x - 4, 0);
    g.lineTo(x + 4, 0);
    g.lineTo(x, 6);
    g.closePath();
    g.fill();
  }
  // Trim handles.
  for (const [ms, side] of [
    [trimStart, -1],
    [trimEnd, 1],
  ] as const) {
    const x = xOf(ms, w);
    const hw = drag === (side < 0 ? "start" : "end") ? 12 : 8;
    g.fillStyle = "#ffd23f";
    roundBar(g, side < 0 ? x - hw : x, 0, hw, h);
    g.fillStyle = "#121214";
    g.fillRect(side < 0 ? x - hw / 2 - 1 : x + hw / 2 - 1, h / 2 - 8, 2, 16);
  }
  const px = xOf(p, w);
  g.fillStyle = "#ffffff";
  g.fillRect(px - 1, 0, 2, h);
  renderTimes();
}

let drag: "" | "start" | "end" | "seek" = "";
function onWaveDown(e: PointerEvent): void {
  if (!current) return;
  const c = e.currentTarget as HTMLCanvasElement;
  const rect = c.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const w = rect.width;
  const ds = Math.abs(x - (xOf(trimStart, w) - 4));
  const de = Math.abs(x - (xOf(trimEnd, w) + 4));
  if (Math.min(ds, de) < 22) drag = ds <= de ? "start" : "end";
  else drag = "seek";
  c.setPointerCapture(e.pointerId);
  onWaveMove(e);
}
function onWaveMove(e: PointerEvent): void {
  if (!drag || !current) return;
  const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
  const ms = msOf(e.clientX - rect.left, rect.width);
  const minGap = Math.min(1000, dur() / 4);
  if (drag === "start") {
    trimStart = Math.min(ms, trimEnd - minGap);
    trimStart = Math.max(0, trimStart);
    seek(trimStart);
  } else if (drag === "end") {
    trimEnd = Math.max(ms, trimStart + minGap);
    trimEnd = Math.min(dur(), trimEnd);
    seek(Math.max(trimStart, trimEnd - 3000));
  } else seek(ms);
  renderPlayer();
}
function onWaveUp(): void {
  drag = "";
  drawPlayer();
}

function seek(ms: number): void {
  const limit = isFinite(audio.duration) && audio.duration > 0 ? audio.duration * 1000 : dur();
  audio.currentTime = Math.max(0, Math.min(ms, limit)) / 1000;
  drawPlayer();
}

async function togglePlay(): Promise<void> {
  if (!current) return;
  if (!audio.paused) {
    audio.pause();
    return;
  }
  if (rec.state !== "idle") {
    toast("Stop the recording to play this back");
    return;
  }
  if (trimming() && (pos() < trimStart || pos() >= trimEnd - 100)) seek(trimStart);
  else if (pos() >= dur() - 100) seek(0);
  audio.playbackRate = prefs.speed;
  try {
    await audio.play();
  } catch (e) {
    if (!fake) toast("This recording can't be played");
    console.warn("play", e);
  }
}

audio.addEventListener("play", () => {
  playing = true;
  renderPlayer();
});
audio.addEventListener("pause", () => {
  playing = false;
  renderPlayer();
});
audio.addEventListener("ended", () => {
  playing = false;
  renderPlayer();
});
audio.addEventListener("timeupdate", () => {
  if (trimming() && playing && pos() >= trimEnd) {
    audio.pause();
    seek(trimEnd);
  }
  if (!playing) drawPlayer();
});
audio.addEventListener("error", () => {
  if (current && !fake) console.warn("audio error", audio.error?.code, audio.error?.message);
});

function jumpMark(dir: -1 | 1): void {
  if (!current) return;
  const p = pos();
  const marks = current.bookmarks;
  const target = dir < 0 ? [...marks].reverse().find((b) => b.ms < p - 1500) : marks.find((b) => b.ms > p + 300);
  if (target) seek(target.ms);
  else if (dir < 0) seek(0);
  else toast("No more bookmarks after this point");
}

async function saveMarks(r: Recording, marks: Bookmark[]): Promise<void> {
  if (fake) {
    r.bookmarks = [...marks].sort((a, b) => a.ms - b.ms);
  } else {
    view = await call<View>("set_bookmarks", { id: r.id, bookmarks: marks });
    current = view.recordings.find((x) => x.id === r.id) ?? null;
  }
  renderPlayer();
  renderLibrary();
}

async function saveTrim(): Promise<void> {
  if (!current || !trimming()) return;
  const btn = $("p-trim") as HTMLButtonElement;
  btn.disabled = true;
  btn.textContent = "Saving…";
  try {
    audio.pause();
    const src = current;
    if (fake) {
      toast("A trimmed copy would be saved");
      return;
    }
    const t = await call<{ id: string; src: string; dest: string }>("trim_target", { src: src.id });
    const out = await kit<{ durationMs: number }>("trim", { src: t.src, dest: t.dest, startMs: trimStart, endMs: trimEnd });
    view = await call<View>("add_trimmed", { src: src.id, id: t.id, startMs: trimStart, endMs: trimEnd, durationMs: out.durationMs });
    const made = view.recordings.find((r) => r.id === t.id);
    toast("Saved a trimmed copy. The original is kept.");
    if (made) await openPlayer(made);
  } catch (e) {
    toast(String(e).replace(/^Error: /, ""));
  } finally {
    btn.disabled = false;
    btn.textContent = "Save trim";
  }
}

async function shareRec(r: Recording): Promise<void> {
  if (fake) return toast("Would open the share sheet");
  try {
    await share([fileOf(r)], mimeOf(r), r.name);
  } catch (e) {
    toast(String(e));
  }
}

// ---- Sheets -----------------------------------------------------------------------------

let sheetOpen = false;
function openSheet(html: string, onClose?: () => void): HTMLElement {
  const body = $("sheet-body");
  body.innerHTML = html;
  $("sheet").hidden = false;
  $("scrim").hidden = false;
  if (!sheetOpen) {
    sheetOpen = true;
    pushBack(() => {
      sheetOpen = false;
      $("sheet").hidden = true;
      $("scrim").hidden = true;
      onClose?.();
    });
  }
  return body;
}
function closeSheet(): void {
  if (sheetOpen) goBack();
}

function catChips(selected: string): string {
  return view.settings.categories.map((c) => `<button class="cat${c === selected ? " on" : ""}" data-pick="${esc(c)}">${esc(c)}</button>`).join("");
}

function wireCatPicker(body: HTMLElement, initial: string): () => string {
  let cat = initial;
  body.querySelectorAll<HTMLButtonElement>("[data-pick]").forEach((b) =>
    b.addEventListener("click", () => {
      cat = cat === b.dataset.pick ? "" : b.dataset.pick!;
      body.querySelectorAll<HTMLButtonElement>("[data-pick]").forEach((x) => x.classList.toggle("on", x.dataset.pick === cat));
    }),
  );
  return () => cat;
}

async function updateRec(id: string, name: string, category: string): Promise<void> {
  if (fake) {
    const r = view.recordings.find((x) => x.id === id);
    if (r) {
      r.name = name || r.name;
      r.category = category;
    }
  } else {
    view = await call<View>("update_recording", { update: { id, name, category } });
  }
  if (current?.id === id) current = view.recordings.find((x) => x.id === id) ?? null;
  renderLibrary();
  renderPlayer();
}

function savedSheet(r: Recording): void {
  const body = openSheet(`
    <h2>Saved</h2>
    <p>${fmtDur(r.durationMs)} · ${fmtSize(r.size)}${r.bookmarks.length ? ` · ${plural(r.bookmarks.length, "bookmark")}` : ""}</p>
    <input id="sv-name" class="field" value="${esc(r.name)}" maxlength="120" aria-label="Name" />
    <div class="cats">${catChips(r.category)}</div>
    <div class="btn-row"><button id="sv-open" class="btn">Play it</button><button id="sv-done" class="btn primary">Done</button></div>`);
  const pick = wireCatPicker(body, r.category);
  const save = async () => {
    const name = ($("sv-name") as HTMLInputElement).value.trim();
    await updateRec(r.id, name, pick());
  };
  $("sv-done").addEventListener("click", async () => {
    await save();
    closeSheet();
  });
  $("sv-open").addEventListener("click", async () => {
    await save();
    closeSheet();
    window.setTimeout(() => {
      openLibrary();
      const fresh = view.recordings.find((x) => x.id === r.id);
      if (fresh) void openPlayer(fresh);
    }, 60);
  });
}

function renameSheet(r: Recording): void {
  const body = openSheet(`
    <h2>Name and category</h2>
    <input id="rn-name" class="field" value="${esc(r.name)}" maxlength="120" aria-label="Name" />
    <div class="cats">${catChips(r.category)}</div>
    <div class="btn-row"><button id="rn-cancel" class="btn">Cancel</button><button id="rn-save" class="btn primary">Save</button></div>`);
  const pick = wireCatPicker(body, r.category);
  const input = $("rn-name") as HTMLInputElement;
  input.focus();
  input.select();
  $("rn-cancel").addEventListener("click", closeSheet);
  $("rn-save").addEventListener("click", async () => {
    await updateRec(r.id, input.value.trim(), pick());
    closeSheet();
  });
}

function rowMenu(r: Recording): void {
  openSheet(`
    <h2>${esc(r.name)}</h2>
    <p>${fmtWhen(r.created)} · ${fmtDur(r.durationMs)} · ${fmtSize(r.size)}</p>
    <button class="menu-item" id="m-play">Play</button>
    <button class="menu-item" id="m-rename">Name and category</button>
    <button class="menu-item" id="m-share">Share</button>
    <button class="menu-item danger" id="m-delete">Delete</button>`);
  $("m-play").addEventListener("click", () => {
    closeSheet();
    window.setTimeout(() => void openPlayer(r).then(togglePlay), 60);
  });
  $("m-rename").addEventListener("click", () => {
    closeSheet();
    window.setTimeout(() => renameSheet(r), 80);
  });
  $("m-share").addEventListener("click", () => {
    closeSheet();
    void shareRec(r);
  });
  $("m-delete").addEventListener("click", () => {
    closeSheet();
    window.setTimeout(() => confirmDelete(r), 80);
  });
}

function confirmDelete(r: Recording): void {
  openSheet(`
    <h2>Delete “${esc(r.name)}”?</h2>
    <p>The recording and its bookmarks are removed from this phone. Copies you've shared stay where they are.</p>
    <div class="btn-row"><button id="d-no" class="btn">Keep it</button><button id="d-yes" class="btn danger">Delete</button></div>`);
  $("d-no").addEventListener("click", closeSheet);
  $("d-yes").addEventListener("click", async () => {
    if (current?.id === r.id) closePlayer(false);
    if (fake) fakeRecs = fakeRecs.filter((x) => x.id !== r.id);
    else view = await call<View>("delete_recording", { id: r.id });
    if (fake) view.recordings = fakeRecs;
    closeSheet();
    renderLibrary();
    renderRecorder();
    toast("Deleted");
  });
}

function markSheet(label: string, title: string, onSave: (label: string) => void, onDelete?: () => void): void {
  openSheet(`
    <h2>${esc(title)}</h2>
    <input id="bm-label" class="field" value="${esc(label)}" maxlength="80" placeholder="What happens here?" aria-label="Bookmark name" />
    <div class="btn-row">${onDelete ? '<button id="bm-del" class="btn danger">Delete</button>' : '<button id="bm-cancel" class="btn">Cancel</button>'}<button id="bm-save" class="btn primary">Save</button></div>`);
  const input = $("bm-label") as HTMLInputElement;
  input.focus();
  const save = () => {
    onSave(input.value.trim());
    closeSheet();
  };
  input.addEventListener("keydown", (e) => e.key === "Enter" && save());
  $("bm-save").addEventListener("click", save);
  $("bm-cancel")?.addEventListener("click", closeSheet);
  $("bm-del")?.addEventListener("click", () => {
    onDelete!();
    closeSheet();
  });
}

function micSheet(): void {
  openSheet(`
    <h2>Earmark needs the microphone</h2>
    <p>To record, allow Earmark to use the microphone. Recordings stay on this phone; nothing is uploaded.</p>
    <div class="btn-row"><button id="mic-no" class="btn">Not now</button><button id="mic-set" class="btn primary">Open settings</button></div>`);
  $("mic-no").addEventListener("click", closeSheet);
  $("mic-set").addEventListener("click", () => {
    closeSheet();
    kit("open_settings").catch(() => {});
  });
}

async function setSettings(s: Settings): Promise<void> {
  if (fake) view.settings = s;
  else view = await call<View>("set_settings", { settings: s });
  renderRecorder();
  renderLibrary();
}

function settingsSheet(): void {
  const s = view.settings;
  const recording = rec.state !== "idle";
  const body = openSheet(`
    <h2>Settings</h2>
    <div class="label" style="margin-top:12px">QUALITY</div>
    <div class="seg">${(Object.keys(QUALITY) as Settings["quality"][])
      .map((k) => `<button data-q="${k}" class="${s.quality === k ? "on" : ""}" ${recording ? "disabled" : ""}>${QUALITY[k].short}<small>${QUALITY[k].rate}</small><small>${QUALITY[k].perHour.replace("about ", "")}</small></button>`)
      .join("")}</div>
    <div class="set-row">
      <div><div class="t">Skip silence</div><div class="s">Quiet stretches longer than 1.5 seconds aren't recorded</div></div>
      <button id="set-skip" class="switch" role="switch" aria-checked="${s.skipSilence}" aria-label="Skip silence" ${recording ? "disabled" : ""}></button>
    </div>
    <div id="set-level-box" ${s.skipSilence ? "" : "hidden"}>
      <div class="set-row" style="border:0;padding-bottom:0"><div><div class="t">What counts as silence</div><div class="s" id="set-level-text"></div></div></div>
      <input id="set-level" type="range" min="2" max="40" value="${s.silenceLevel}" ${recording ? "disabled" : ""} aria-label="Silence level" />
    </div>
    <div class="label" style="margin-top:14px">CATEGORIES</div>
    <div class="cats" id="set-cats" style="margin-top:8px"></div>
    <div class="set-row"><div><div class="t">Stored on this phone</div><div class="s">${plural(view.recordings.length, "recording")} · ${fmtSize(view.storage)}. Nothing is uploaded.</div></div></div>
    <div class="btn-row" style="margin-top:14px"><button id="set-done" class="btn primary">Done</button></div>`);
  const levelText = () => {
    const v = Number(($("set-level") as HTMLInputElement).value);
    $("set-level-text").textContent = v < 8 ? "Only near-silence is skipped" : v < 18 ? "Background hum is skipped, speech is kept" : "Only clear, close speech is kept";
  };
  levelText();
  body.querySelectorAll<HTMLButtonElement>("[data-q]").forEach((b) =>
    b.addEventListener("click", async () => {
      await setSettings({ ...view.settings, quality: b.dataset.q as Settings["quality"] });
      body.querySelectorAll<HTMLButtonElement>("[data-q]").forEach((x) => x.classList.toggle("on", x === b));
    }),
  );
  $("set-skip").addEventListener("click", async () => {
    const on = !view.settings.skipSilence;
    await setSettings({ ...view.settings, skipSilence: on });
    $("set-skip").setAttribute("aria-checked", String(on));
    $("set-level-box").hidden = !on;
  });
  const lvl = $("set-level") as HTMLInputElement;
  lvl.addEventListener("input", levelText);
  lvl.addEventListener("change", () => void setSettings({ ...view.settings, silenceLevel: Number(lvl.value) }));
  const renderCats = () => {
    $("set-cats").innerHTML =
      view.settings.categories.map((c) => `<button class="cat cat-edit" data-rm="${esc(c)}">${esc(c)} <span class="x">×</span></button>`).join("") +
      `<button class="cat" id="cat-add">+ Add</button>`;
    $("set-cats")
      .querySelectorAll<HTMLButtonElement>("[data-rm]")
      .forEach((b) =>
        b.addEventListener("click", async () => {
          const name = b.dataset.rm!;
          if (fake) view.settings.categories = view.settings.categories.filter((c) => c !== name);
          else view = await call<View>("remove_category", { name });
          renderCats();
          renderLibrary();
        }),
      );
    $("cat-add").addEventListener("click", () => {
      const box = $("set-cats");
      if (box.querySelector("input")) return;
      const input = document.createElement("input");
      input.className = "field";
      input.placeholder = "New category, e.g. Interviews";
      input.maxLength = 30;
      box.after(input);
      input.focus();
      const add = async () => {
        const name = input.value.trim();
        input.remove();
        if (!name) return;
        if (fake) view.settings.categories.push(name);
        else view = await call<View>("add_category", { name });
        renderCats();
        renderLibrary();
      };
      input.addEventListener("keydown", (e) => e.key === "Enter" && void add());
      input.addEventListener("blur", () => void add());
    });
  };
  renderCats();
  $("set-done").addEventListener("click", closeSheet);
}

function backgroundSheet(): void {
  openSheet(`
    <h2>Records with the screen off</h2>
    <p>Lock your phone or switch apps: Earmark keeps recording. ${
      platform === "android"
        ? "A notification shows while it records, with buttons to bookmark a moment, pause or stop without opening the app."
        : "A red indicator shows at the top of the screen while it records."
    }</p>
    <p>If your phone ever stops a recording (a crash, or the battery running out), the sound up to that point is rescued the next time you open Earmark.</p>
    <div class="btn-row"><button id="bg-ok" class="btn primary">Got it</button></div>`);
  $("bg-ok").addEventListener("click", closeSheet);
}

// ---- Wiring -----------------------------------------------------------------------------

$("btn-rec").addEventListener("click", () => (rec.state === "idle" ? void startRecording() : void stopRecording()));
$("btn-pause").addEventListener("click", () => void pauseResume());
$("btn-mark").addEventListener("click", () => void addBookmark());
$("go-lib").addEventListener("click", openLibrary);
$("go-settings").addEventListener("click", settingsSheet);
$("lib-back").addEventListener("click", goBack);
$("lib-record").addEventListener("click", () => {
  goBack();
  if (rec.state === "idle") window.setTimeout(() => void startRecording(), 120);
});
$("chip-skip").addEventListener("click", () => {
  const on = !view.settings.skipSilence;
  void setSettings({ ...view.settings, skipSilence: on });
  toast(on ? "Skip silence on: long quiet stretches won't be recorded" : "Skip silence off");
});
$("chip-quality").addEventListener("click", () => {
  const order: Settings["quality"][] = ["high", "standard", "voice"];
  const next = order[(order.indexOf(view.settings.quality) + 1) % order.length];
  void setSettings({ ...view.settings, quality: next });
  toast(`${QUALITY[next].short} quality: ${QUALITY[next].perHour}`);
});
$("chip-bg").addEventListener("click", backgroundSheet);
$("rec-marks").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-mark]");
  if (!b) return;
  const i = Number(b.dataset.mark);
  const m = rec.marks[i];
  if (!m) return;
  markSheet(m.label, `Bookmark at ${fmtDur(m.ms)}`, async (label) => {
    m.label = label;
    renderMarks(false);
    if (!fake) await kit("rec_label", { index: i, label }).catch(() => {});
  });
});

$("search").addEventListener("input", onSearch);
$("cats").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-cat]");
  if (!b) return;
  filterCat = b.dataset.cat || "";
  renderLibrary();
});

// Rows: tap opens the player, a long press opens the menu.
let pressTimer = 0;
let pressed = false;
$("list").addEventListener("pointerdown", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-id]");
  if (!row) return;
  pressed = false;
  clearTimeout(pressTimer);
  pressTimer = window.setTimeout(() => {
    pressed = true;
    const r = view.recordings.find((x) => x.id === row.dataset.id);
    if (r) {
      navigator.vibrate?.(20);
      rowMenu(r);
    }
  }, 520);
});
for (const ev of ["pointerup", "pointercancel", "pointerleave"]) $("list").addEventListener(ev, () => clearTimeout(pressTimer));
$("list").addEventListener("scroll", () => clearTimeout(pressTimer), { passive: true });
$("list").addEventListener("click", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-id]");
  if (!row || pressed) return;
  const r = view.recordings.find((x) => x.id === row.dataset.id);
  if (r) void openPlayer(r);
});
$("list").addEventListener("contextmenu", (e) => e.preventDefault());

$("p-play").addEventListener("click", () => void togglePlay());
$("p-back").addEventListener("click", () => seek(Math.max(trimming() ? trimStart : 0, pos() - 10000)));
$("p-prev").addEventListener("click", () => jumpMark(-1));
$("p-next").addEventListener("click", () => jumpMark(1));
$("p-trim").addEventListener("click", () => void saveTrim());
$("p-share").addEventListener("click", () => current && void shareRec(current));
$("p-close").addEventListener("click", () => closePlayer());
$("p-name-btn").addEventListener("click", () => current && renameSheet(current));
$("p-speed").addEventListener("click", () => {
  prefs.speed = SPEEDS[(SPEEDS.indexOf(prefs.speed) + 1) % SPEEDS.length] ?? 1;
  audio.playbackRate = prefs.speed;
  savePrefs();
  renderPlayer();
});
const pw = $("p-wave") as HTMLCanvasElement;
pw.addEventListener("pointerdown", onWaveDown);
pw.addEventListener("pointermove", onWaveMove);
pw.addEventListener("pointerup", onWaveUp);
pw.addEventListener("pointercancel", onWaveUp);

let markPress = 0;
let markLong = false;
$("p-marks").addEventListener("pointerdown", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-bm]");
  if (!b || !current) return;
  markLong = false;
  clearTimeout(markPress);
  markPress = window.setTimeout(() => {
    markLong = true;
    const r = current!;
    const i = Number(b.dataset.bm);
    const m = r.bookmarks[i];
    markSheet(
      m.label,
      `Bookmark at ${fmtDur(m.ms)}`,
      (label) => void saveMarks(r, r.bookmarks.map((x, j) => (j === i ? { ...x, label } : x))),
      () => void saveMarks(r, r.bookmarks.filter((_, j) => j !== i)),
    );
  }, 520);
});
for (const ev of ["pointerup", "pointercancel", "pointerleave"]) $("p-marks").addEventListener(ev, () => clearTimeout(markPress));
$("p-marks").addEventListener("click", (e) => {
  if (!current) return;
  const t = e.target as HTMLElement;
  if (t.closest("#p-add")) {
    const r = current;
    const ms = pos();
    markSheet("", `New bookmark at ${fmtDur(ms)}`, (label) => void saveMarks(r, [...r.bookmarks, { ms, label }]));
    return;
  }
  const b = t.closest<HTMLButtonElement>("[data-bm]");
  if (!b || markLong) return;
  const m = current.bookmarks[Number(b.dataset.bm)];
  if (m) {
    seek(m.ms);
    if (audio.paused) void togglePlay();
  }
});

$("scrim").addEventListener("click", closeSheet);
window.addEventListener("resize", () => {
  drawLive();
  drawPlayer();
});

// ---- Recorder events --------------------------------------------------------------------

onKit<LevelEvent>("rec", onLevel);
onKit<RecStatus>("recstate", (s) => {
  if (s.state === "idle") {
    if (s.finished && !rec.stopping && rec.state !== "idle") void finished(s.finished, s.empty, s.error);
    return;
  }
  const was = rec.state;
  applyStatus(s);
  if (was !== s.state || s.bookmarks.length !== rec.marks.length) renderRecorder();
  renderMarks(false);
  drawLive();
});

/** Picks up a recording that was already going (the screen was rebuilt while it recorded). */
async function attach(): Promise<void> {
  if (!onMobile) return;
  try {
    const s = await kit<RecStatus>("rec_status");
    if (s.state === "idle" || !s.id) return;
    applyStatus(s);
    const n = Math.max(1, Math.round(s.ms / 100));
    rec.levels = await call<number[]>("waveform", { id: s.id, count: n }).catch(() => []);
    renderRecorder();
    drawLive();
  } catch {
    /* not available */
  }
}

// ---- Browser preview recorder -----------------------------------------------------------

let fakeTimer = 0;
let fakePaused = false;
function fakeStatus(): RecStatus {
  return { state: rec.state, id: rec.id, name: rec.name, ms: rec.ms, level: rec.level, skipping: false, bytes: rec.bytes, bookmarks: rec.marks };
}
function fakeStart(id: string, name: string): RecStatus {
  fakePaused = false;
  let t = 0;
  fakeTimer = window.setInterval(() => {
    t++;
    const level = Math.round(60 + Math.abs(Math.sin(t * 0.37)) * 150 + Math.random() * 40);
    if (!fakePaused) rec.ms += 100;
    rec.bytes += fakePaused ? 0 : 1600;
    onLevel({ ms: rec.ms, level, db: Math.round((level / 255) * 60 - 60), kept: !fakePaused, skipping: false, bytes: rec.bytes, state: rec.state });
  }, 100);
  return { state: "recording", id, name, ms: 0, level: 0, skipping: false, bytes: 0, bookmarks: [] };
}
function fakePause(pause: boolean): RecStatus {
  fakePaused = pause;
  rec.state = pause ? "paused" : "recording";
  return fakeStatus();
}
function fakeMark(): RecStatus {
  rec.marks = [...rec.marks, { ms: rec.ms, label: "" }];
  return fakeStatus();
}
function fakeStop(): { id: string; durationMs: number; empty: boolean; error?: string } {
  clearInterval(fakeTimer);
  const r: Recording = {
    id: rec.id,
    name: rec.name,
    category: "",
    created: Date.now(),
    durationMs: rec.ms,
    size: rec.bytes,
    sampleRate: 48000,
    file: `${rec.id}.m4a`,
    bookmarks: rec.marks,
    recovered: false,
  };
  fakeRecs = [r, ...fakeRecs];
  return { id: rec.id, durationMs: rec.ms, empty: rec.ms === 0 };
}

// ---- Test hooks (debug builds only) -----------------------------------------------------

let testTone = false;
let testVoice = false;
if (debug) {
  (window as unknown as Record<string, unknown>).__em = {
    /** Record with a test tone that comes and goes (1 s on, 4 s off). */
    record: async (opts: { tone?: boolean; voice?: boolean; skip?: boolean; quality?: Settings["quality"] } = {}) => {
      testTone = !!opts.tone;
      testVoice = !!opts.voice;
      if (opts.skip !== undefined || opts.quality) {
        await setSettings({ ...view.settings, skipSilence: opts.skip ?? view.settings.skipSilence, quality: opts.quality ?? view.settings.quality });
      }
      await startRecording();
      return JSON.stringify({ state: rec.state, id: rec.id, name: rec.name });
    },
    stop: async () => {
      await stopRecording();
      return JSON.stringify(view.recordings[0] ?? null);
    },
    pause: pauseResume,
    mark: addBookmark,
    rec: () => JSON.stringify({ state: rec.state, ms: rec.ms, bytes: rec.bytes, level: rec.level, skipping: rec.skipping, marks: rec.marks.length, levels: rec.levels.length }),
    view: () => JSON.stringify(view),
    reload,
    openLibrary,
    open: async (i = 0) => {
      openLibrary();
      await openPlayer(visible()[i]);
      return JSON.stringify({ id: current?.id, src: audio.currentSrc, wave: wave.length });
    },
    play: async () => {
      await togglePlay();
      await new Promise((r) => setTimeout(r, 1500));
      return JSON.stringify({ paused: audio.paused, t: audio.currentTime, duration: audio.duration, ready: audio.readyState, error: audio.error?.code ?? null });
    },
    seek: async (ms: number) => {
      seek(ms);
      await new Promise((r) => setTimeout(r, 600));
      return JSON.stringify({ t: audio.currentTime, ready: audio.readyState });
    },
    pauseAudio: () => audio.pause(),
    trim: async (a: number, b: number) => {
      trimStart = a;
      trimEnd = b;
      renderPlayer();
      await saveTrim();
      return JSON.stringify({ current: current?.name, dur: current?.durationMs, marks: current?.bookmarks.length, size: current?.size });
    },
    setTrim: (a: number, b: number) => {
      trimStart = a;
      trimEnd = b;
      renderPlayer();
    },
    jump: (d: -1 | 1) => {
      jumpMark(d);
      return pos();
    },
    search: async (q: string) => {
      ($("search") as HTMLInputElement).value = q;
      onSearch();
      await new Promise((r) => setTimeout(r, 400));
      return $("list").innerText.replace(/\n+/g, " | ");
    },
    rename: (id: string, name: string, category: string) => updateRec(id, name, category),
    del: async (id: string) => {
      view = await call<View>("delete_recording", { id });
      renderLibrary();
      return view.recordings.length;
    },
    back: goBack,
    /** Names the bookmarks made in the recording in progress. */
    label: async (labels: string[]) => {
      for (let i = 0; i < labels.length && i < rec.marks.length; i++) {
        rec.marks[i].label = labels[i];
        await kit("rec_label", { index: i, label: labels[i] }).catch(() => {});
      }
      renderMarks(false);
      return rec.marks.length;
    },
    settings: settingsSheet,
  };
}

// ---- Start ------------------------------------------------------------------------------

async function main(): Promise<void> {
  requestAnimationFrame(tick);
  void setupChrome("#1b1b1f", true);
  await attach();
  await reload().catch((e) => toast(String(e)));
  renderRecorder();
  drawLive();
  const rescued = view.recordings.filter((r) => r.recovered && Date.now() - r.created < 7 * 86400e3);
  if (rescued.length && !sessionStorage.getItem("rescued-told")) {
    sessionStorage.setItem("rescued-told", "1");
    const seen = JSON.parse(localStorage.getItem("earmark.rescued") || "[]") as string[];
    const fresh = rescued.filter((r) => !seen.includes(r.id));
    if (fresh.length) {
      localStorage.setItem("earmark.rescued", JSON.stringify([...seen, ...fresh.map((r) => r.id)].slice(-50)));
      toast(`Rescued “${fresh[0].name}”: it was cut short, and the sound up to that point is saved`, 4500);
    }
  }
}

void main();
