#!/usr/bin/env bash
# Runs the simulator build of this app on an iPhone simulator: installs it, launches it,
# takes screenshots, and checks that it is running and has not crashed.
# Used by CI (.github/workflows/ios-sim.yml) and by the Mac release script.
# Run after: npm run tauri ios build -- --debug --target aarch64-sim
# Usage: scripts/ios-sim-test.sh [output-dir]
set -uo pipefail
OUT="${1:-ios-sim-out}"
mkdir -p "$OUT"
BUNDLE=$(python3 -c "import json;print(json.load(open('src-tauri/tauri.conf.json'))['identifier'])")
APP=$(find src-tauri/gen/apple/build -maxdepth 4 -type d -name "*.app" 2>/dev/null | head -1)
if [ -z "$APP" ]; then echo "FAIL: no simulator .app found under src-tauri/gen/apple/build"; exit 1; fi
EXE=$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$APP/Info.plist")
echo "app: $APP  bundle: $BUNDLE  executable: $EXE"

# The same simulator the walkthrough uses (the largest iPhone, newest runtime), left running
# between apps: restarting a new iOS simulator for every app is slow and was failing this check.
UDID=$(xcrun simctl list devices available -j | python3 -c "
import json,sys
d=json.load(sys.stdin)['devices']
rts=sorted([r for r in d if 'iOS' in r], reverse=True)
for want in ('Pro Max','Plus','Pro',''):
    for r in rts:
        for dev in d[r]:
            if dev['name'].startswith('iPhone') and want in dev['name']:
                print(dev['udid']); sys.exit()")
if [ -z "$UDID" ]; then echo "FAIL: no iPhone simulator available"; exit 1; fi
echo "simulator: $UDID ($(xcrun simctl list devices | grep "$UDID" | sed 's/ (.*//' | xargs))"
# Is the app running? Two independent checks. The launchctl list is read whole before matching: with
# pipefail, "launchctl list | grep -q" reports failure whenever grep stops reading early (SIGPIPE, status 141).
running() {
  local jobs; jobs=$(xcrun simctl spawn "$UDID" launchctl list 2>/dev/null)
  [[ "$jobs" == *"UIKitApplication:$BUNDLE"* ]] && return 0
  pgrep -f "$UDID/.*/$EXE.app/$EXE" > /dev/null 2>&1    # simulator apps are ordinary Mac processes
}

xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b > /dev/null 2>&1    # waits; a new iOS simulator's first start takes minutes
xcrun simctl uninstall "$UDID" "$BUNDLE" 2>/dev/null || true
if ! xcrun simctl install "$UDID" "$APP"; then
  sleep 10; xcrun simctl install "$UDID" "$APP" || { echo "FAIL: install"; exit 1; }
fi
# camera, microphone, photos and location answered up front so their prompts don't cover the app
xcrun simctl privacy "$UDID" grant all "$BUNDLE" 2>/dev/null || true
xcrun simctl location "$UDID" set 1.3521,103.8198 2>/dev/null || true

touch "$OUT/.start"
# SKIP_ATT: debug builds skip the tracking prompt in tests (release builds always ask)
launch() { SIMCTL_CHILD_SKIP_ATT=1 xcrun simctl launch "$UDID" "$BUNDLE" >> "$OUT/launch.txt" 2>&1; }
launch || { sleep 5; launch; } || { cat "$OUT/launch.txt"; echo "FAIL: launch"; exit 1; }
cat "$OUT/launch.txt"

# up to 90 s for the app to be up (relaunching once), then it must still be running 25 s later
UP=0
for i in $(seq 1 18); do
  sleep 5
  if running; then UP=1; break; fi
  [ "$i" = 6 ] && { echo "not running after 30 s, launching again"; launch; }
done
xcrun simctl io "$UDID" screenshot "$OUT/1-launch.png" >/dev/null 2>&1
sleep 25
xcrun simctl io "$UDID" screenshot "$OUT/2-after-30s.png" >/dev/null 2>&1
RUNNING=0
[ "$UP" = 1 ] && running && RUNNING=1

xcrun simctl spawn "$UDID" log show --last 3m --style compact \
  --predicate "process == \"$EXE\"" > "$OUT/app-log.txt" 2>/dev/null || true
CRASH=$(find "$HOME/Library/Logs/DiagnosticReports" -name "$EXE*" -newer "$OUT/.start" 2>/dev/null | head -1)
[ -n "$CRASH" ] && cp "$CRASH" "$OUT/crash.ips"

xcrun simctl terminate "$UDID" "$BUNDLE" 2>/dev/null || true
if [ "$RUNNING" = 1 ] && [ -z "$CRASH" ]; then
  echo "PASS: $BUNDLE launched and kept running"; echo PASS > "$OUT/result.txt"; exit 0
fi
[ -n "$CRASH" ] && grep -m3 -E '"exception"|"type"|"signal"|Termination' "$CRASH" | cut -c1-200
# the verdict is the last line, so the release script's summary shows it
echo "FAIL: started=$([ $UP = 1 ] && echo yes || echo no) still-running-30s-later=$([ $RUNNING = 1 ] && echo yes || echo no) crash-report=${CRASH:+yes}${CRASH:-none} (app log: $OUT/app-log.txt)"
echo FAIL > "$OUT/result.txt"; exit 1
