#!/usr/bin/env bash
# iOS twin of store-head.sh (sourced after ios-head.sh): App Store screenshots on the largest
# iPhone simulator (6.9", 1320x2868), status bar at 9:41, no full-screen ads and no banner.
store_setup() {
  connect
  noads
  nobanner
}
noads() {
  js "(()=>{localStorage.setItem('adplan.v1', JSON.stringify({finished:0,sinceLast:0,lastAt:Date.now()+864e5})); return 'no interstitials'})()"
}
nobanner() {
  js "(async()=>{await window.__TAURI_INTERNALS__.invoke('plugin:mobilekit|hide_banner'); await new Promise(r=>setTimeout(r,600)); return 'banner ' + getComputedStyle(document.documentElement).getPropertyValue('--banner')})()"
}
sshot() {
  WK_LIMIT=30 python3 "$HERE/wk.py" "window.__TAURI_INTERNALS__.invoke('plugin:mobilekit|hide_banner').then(()=>'ok')" >/dev/null 2>&1
  sleep "${2:-1}"; sleep 0.6
  xcrun simctl io "$UDID" screenshot "$OUT/store-$1.png" >/dev/null 2>&1
}
