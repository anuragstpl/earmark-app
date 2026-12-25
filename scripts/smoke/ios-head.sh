#!/usr/bin/env bash
# iOS twin of head.sh (sourced by smoke.sh when SMOKE_HEAD=ios-head.sh): installs and opens the
# simulator build on an iPhone simulator, then reaches its WKWebView through the simulator's Web Inspector
# so the same `js` / `shot` steps drive the screens. Usage: SMOKE_HEAD=ios-head.sh smoke.sh <App.app> [out]
set -u
APP="$1"; OUT="${2:-ios-smoke-out}"
HERE="$(cd "$(dirname "${BASH_SOURCE[1]}")" && pwd)"
mkdir -p "$OUT"
BUNDLE="$PKG"
EXE=$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$APP/Info.plist")

# The largest iPhone available (its screenshots fit the App Store's 6.9" slot), newest runtime first
UDID=$(xcrun simctl list devices available -j | python3 -c "
import json,sys
d=json.load(sys.stdin)['devices']
rts=sorted([r for r in d if 'iOS' in r], reverse=True)
for want in ('Pro Max','Plus','Pro',''):
    for r in rts:
        for dev in d[r]:
            if dev['name'].startswith('iPhone') and want in dev['name']:
                print(dev['udid']); sys.exit()")
echo "simulator: $UDID ($(xcrun simctl list devices | grep "$UDID" | sed 's/ (.*//' | xargs))"

shot() { xcrun simctl io "$UDID" screenshot "$OUT/$1.png" >/dev/null 2>&1; }
WK_DEAD=0
js() {
  if [ "$WK_DEAD" = 1 ]; then echo "EXCEPTION skipped: web inspector not reachable" | tee -a "$OUT/js.log"; return 0; fi
  python3 "$HERE/wk.py" "$1" | tee -a "$OUT/js.log"
}
calm() { :; }
connect() {
  # the Web Inspector socket of this simulator (its launchd_sim process has the UDID in its arguments)
  LPID=$(pgrep -f "launchd_sim.*$UDID" | head -1)
  SOCK=$(lsof -aUp "$LPID" 2>/dev/null | awk '/webinspectord_sim.socket/{print $NF}' | head -1)
  [ -z "$SOCK" ] && SOCK=$(lsof -aUc launchd_sim 2>/dev/null | awk '/webinspectord_sim.socket/{print $NF}' | head -1)
  export WK_SOCKET="$SOCK" WK_BUNDLE="$BUNDLE"
  echo "web inspector socket: ${SOCK:-not found}"
  P=$(WK_DEBUG=1 WK_LIMIT=60 python3 "$HERE/wk.py" "location.href + ' ' + document.readyState" 2> "$OUT/wk-probe.txt")
  echo "probe: $P"; tail -n 25 "$OUT/wk-probe.txt"
  case "$P" in EXCEPTION*|"") WK_DEAD=1; echo "web inspector not reachable: JS steps skipped, screenshots only" ;; *) WK_DEAD=0 ;; esac
}
finish() {
  xcrun simctl spawn "$UDID" log show --last 15m --style compact --predicate "process == \"$EXE\"" \
    2>/dev/null | tail -600 > "$OUT/app-log.txt" || true
  CRASH=$(find "$HOME/Library/Logs/DiagnosticReports" -name "$EXE*" -newer "$OUT/.start" 2>/dev/null | head -1)
  RUNNING=0
  xcrun simctl spawn "$UDID" launchctl list 2>/dev/null | grep -F "UIKitApplication:$BUNDLE" > /dev/null && RUNNING=1
  if [ -n "$CRASH" ]; then cp "$CRASH" "$OUT/crash.ips"; fi
  EXC=$(grep -c "^EXCEPTION" "$OUT/js.log" 2>/dev/null || true)
  if [ -z "$CRASH" ] && [ "$RUNNING" = 1 ]; then echo "PASS (js exceptions: ${EXC:-0})" > "$OUT/result.txt"
  else echo "FAIL running=$RUNNING crash=${CRASH:-none} js-exceptions=${EXC:-0}" > "$OUT/result.txt"; fi
  cat "$OUT/result.txt"; ls -la "$OUT"
}

# The Android steps some smoke scripts use, mapped to the simulator (the rest have no iOS twin)
adb() {
  case "$*" in
    "shell am force-stop"*) xcrun simctl terminate "$UDID" "$BUNDLE" 2>/dev/null; true ;;
    "shell am start"*) SIMCTL_CHILD_SKIP_ATT=1 xcrun simctl launch "$UDID" "$BUNDLE" >/dev/null 2>&1; true ;;
    "exec-out screencap"*) local t; t="$(mktemp -t shot).png"; xcrun simctl io "$UDID" screenshot "$t" >/dev/null 2>&1; cat "$t"; rm -f "$t" ;;
    "shell pidof"*) xcrun simctl spawn "$UDID" launchctl list 2>/dev/null | awk -v b="UIKitApplication:$BUNDLE" 'index($3,b)==1{print $1}' | head -1 ;;
    "emu geo fix"*) set -- $*; xcrun simctl location "$UDID" set "$5,$4" 2>/dev/null; true ;;
    "shell run-as"*|"exec-out run-as"*|"exec-in run-as"*)  # the app's files are plain folders on the Mac
      shift 3; local d; d=$(xcrun simctl get_app_container "$UDID" "$BUNDLE" data 2>/dev/null)
      (cd "${d:-/tmp}" && "$@") ;;
    "push"*) true ;;
    "shell input"*|"shell settings"*|"shell svc"*|"shell wm"*|"logcat"*|"install"*|"forward"*|"shell uiautomator"*|"pull /sdcard/ui.xml"*|"shell cmd"*|"shell dumpsys"*|"shell cat /proc"*)
      true ;;
    *) echo "[ios] no simulator twin for: adb $*" >> "$OUT/js.log"; true ;;
  esac
}

# only this simulator runs, so the Web Inspector socket found below is the right one
xcrun simctl list devices booted | grep -oE "[0-9A-F-]{36}" | grep -v "$UDID" | xargs -n1 xcrun simctl shutdown 2>/dev/null || true
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 || sleep 30
xcrun simctl status_bar "$UDID" override --time "9:41" --batteryState charged --batteryLevel 100 \
  --wifiBars 3 --cellularBars 4 --dataNetwork wifi 2>/dev/null || true
xcrun simctl uninstall "$UDID" "$BUNDLE" 2>/dev/null || true
xcrun simctl install "$UDID" "$APP"
xcrun simctl privacy "$UDID" grant all "$BUNDLE" 2>/dev/null || true
xcrun simctl location "$UDID" set 1.3521,103.8198 2>/dev/null || true
touch "$OUT/.start"
# SKIP_ATT: debug builds skip the tracking prompt so it doesn't cover the screens (checked in the launch test)
SIMCTL_CHILD_SKIP_ATT=1 xcrun simctl launch "$UDID" "$BUNDLE"
sleep 15
