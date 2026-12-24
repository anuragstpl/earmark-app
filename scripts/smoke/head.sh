#!/usr/bin/env bash
# Shared start of each app's emulator smoke test (sourced): installs and opens the app,
# then connects to its WebView over DevTools so `js` can drive the screens.
set -u
APK="$1"; OUT="${2:-smoke-out}"
HERE="$(cd "$(dirname "${BASH_SOURCE[1]}")" && pwd)"
mkdir -p "$OUT"
shot() { adb exec-out screencap -p > "$OUT/$1.png"; }
js() { python3 "$HERE/cdp.py" "$1" | tee -a "$OUT/js.log"; }
calm() {
  for _ in 1 2 3; do
    adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1; adb pull /sdcard/ui.xml "$OUT/ui.xml" >/dev/null 2>&1
    if grep -q "isn't responding" "$OUT/ui.xml" 2>/dev/null; then
      xy=$(python3 -c "
import re,xml.etree.ElementTree as E
for n in E.parse('$OUT/ui.xml').getroot().iter('node'):
  if n.get('text')=='Wait':
    a=list(map(int,re.findall(r'\d+',n.get('bounds'))));print((a[0]+a[2])//2,(a[1]+a[3])//2);break")
      [ -n "$xy" ] && adb shell input tap $xy; sleep 2
    else return 0; fi
  done
}
connect() {
  PID=$(adb shell pidof "$PKG" | tr -d '\r')
  SOCK=$(adb shell cat /proc/net/unix | grep -o "webview_devtools_remote_$PID" | head -1)
  echo "pid=$PID sock=$SOCK"
  adb forward --remove-all; adb forward tcp:9222 "localabstract:$SOCK"; sleep 2
}
finish() {
  adb logcat -d | grep -v AppsFilter | grep -iE "$PKG|mobilekit|Tauri|AndroidRuntime|chromium|FATAL|crash|died|libc|DEBUG" | tail -600 > "$OUT/logcat.txt" 2>/dev/null || true
  adb logcat -d -b crash > "$OUT/crash.txt" 2>/dev/null || true
  ls -la "$OUT"
}
adb shell settings put global hide_error_dialogs 1
adb shell settings put system screen_off_timeout 600000
adb shell svc power stayon true
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard || true
adb install -r -g "$APK"
sleep 45; calm
adb shell input keyevent KEYCODE_HOME; sleep 2; calm
adb shell am start -W -n "$PKG/.MainActivity"
sleep 15; calm
