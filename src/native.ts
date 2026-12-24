// Thin wrappers around the Rust commands and the mobilekit plugin, so the
// screens also run in a plain browser (npm run dev) for design work.
import { addPluginListener, convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { BANNER_AD_UNIT } from "./ads";

export const inApp = isTauri();
const ua = navigator.userAgent;
export const platform: "android" | "ios" | "desktop" = /Android/i.test(ua)
  ? "android"
  : /iPhone|iPad|iPod/i.test(ua)
    ? "ios"
    : "desktop";
export const onMobile = inApp && platform !== "desktop";

export interface Layout {
  top: number;
  bottom: number;
  banner: number;
}

export function call<T = void>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!inApp) return Promise.reject(new Error("not running inside the app"));
  return invoke<T>(cmd, args);
}

/** A command whose argument is raw bytes, with string headers. */
export function callRaw<T>(cmd: string, bytes: Uint8Array, headers: Record<string, string>): Promise<T> {
  // Android's WebView cannot hand a request body to the app, so Tauri sends JSON there:
  // base64 keeps that small and quick (the Rust side accepts both).
  if (platform === "android") return toBase64(bytes).then((base64) => invoke<T>(cmd, { base64 }, { headers }));
  return invoke<T>(cmd, bytes, { headers });
}

function toBase64(bytes: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result);
      resolve(s.slice(s.indexOf(",") + 1));
    };
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([bytes as BlobPart]));
  });
}

export function kit<T = void>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!onMobile) return Promise.reject(new Error("mobile only"));
  return invoke<T>(`plugin:mobilekit|${cmd}`, args);
}

export function onKit<T>(event: string, cb: (payload: T) => void): void {
  if (onMobile) void addPluginListener<T>("mobilekit", event, cb);
}

export function fileSrc(path: string): string {
  return inApp ? convertFileSrc(path) : path;
}

/** Show the bottom banner and keep CSS variables in step with bars and banner. */
export async function setupChrome(bannerColor: string, darkBars: boolean): Promise<void> {
  const apply = (l: Layout) => {
    const s = document.documentElement.style;
    s.setProperty("--top", `${l.top}px`);
    s.setProperty("--bottom", `${l.bottom}px`);
    s.setProperty("--banner", `${l.banner}px`);
    window.dispatchEvent(new Event("resize"));
  };
  if (!onMobile) {
    document.documentElement.classList.add("browser");
    return;
  }
  document.documentElement.style.setProperty("--banner", "0px");
  await addPluginListener<Layout>("mobilekit", "layout", apply).catch((e) => console.warn("layout listener", e));
  apply(await kit<Layout>("get_layout"));
  await kit("set_system_bars", { dark: darkBars }).catch(() => {});
  const adUnitId = platform === "ios" ? BANNER_AD_UNIT.ios : BANNER_AD_UNIT.android;
  try {
    apply(await kit<Layout>("show_banner", { adUnitId, background: bannerColor }));
  } catch (e) {
    console.warn("banner", e);
  }
}

export function setBars(dark: boolean): void {
  kit("set_system_bars", { dark }).catch(() => {});
}

/** Ask Google Play / the App Store for its rating card. The store decides whether it shows. */
export function requestReview(): void {
  kit("request_review").catch(() => {});
}

export function share(paths: string[], mime: string, title = ""): Promise<void> {
  return kit("share_files", { paths, uris: [], mime, title });
}

// ---- Microphone and notification permissions ------------------------------------------

import { checkPermissions } from "@tauri-apps/api/core";

export type PermState = "granted" | "denied" | "prompt" | "prompt-with-rationale";
export interface Perms {
  microphone: PermState;
  notifications?: PermState;
}

export async function permissions(): Promise<Perms> {
  if (!onMobile) return { microphone: "granted" };
  return (await checkPermissions<Perms>("mobilekit")) ?? { microphone: "prompt" };
}

export async function askPermissions(which: ("microphone" | "notifications")[]): Promise<Perms> {
  if (!onMobile) return { microphone: "granted" };
  return await invoke<Perms>("plugin:mobilekit|request_permissions", { permissions: which });
}
