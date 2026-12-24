#!/usr/bin/env bash
# Shared start of each app's store-screenshot run (sourced after head.sh): a 1080x1920
# screen, a tidy status bar (demo mode: 9:41, full battery, no notifications), the app
# reopened at that size, and no banner.
store_setup() {
  adb shell wm size 1080x1920
  adb shell wm density 420
  adb shell settings put global sysui_demo_allowed 1
  adb shell am broadcast -a com.android.systemui.demo -e command enter >/dev/null
  adb shell am broadcast -a com.android.systemui.demo -e command clock -e hhmm 0941 >/dev/null
  adb shell am broadcast -a com.android.systemui.demo -e command battery -e level 100 -e plugged false >/dev/null
  adb shell am broadcast -a com.android.systemui.demo -e command network -e wifi show -e level 4 >/dev/null
  adb shell am broadcast -a com.android.systemui.demo -e command network -e mobile show -e datatype none -e level 4 >/dev/null
  adb shell am broadcast -a com.android.systemui.demo -e command notifications -e visible false >/dev/null
  adb shell am force-stop "$PKG"; sleep 2
  adb shell am start -W -n "$PKG/.MainActivity" >/dev/null
  sleep 12; calm
  connect
  nobanner
}
# Hides the banner (store screenshots show the app, not a test ad).
nobanner() {
  js "(async()=>{await window.__TAURI_INTERNALS__.invoke('plugin:mobilekit|hide_banner'); await new Promise(r=>setTimeout(r,600)); return 'banner ' + getComputedStyle(document.documentElement).getPropertyValue('--banner')})()"
}
# A store screenshot: shot <name> after the screen settles. Some screens show the banner again
# (to match its colour), so it is hidden again first.
sshot() {
  python3 "$HERE/cdp.py" "window.__TAURI_INTERNALS__.invoke('plugin:mobilekit|hide_banner').then(()=>'ok')" >/dev/null 2>&1
  sleep "${2:-1}"; sleep 0.6
  adb exec-out screencap -p > "$OUT/store-$1.png"
}
