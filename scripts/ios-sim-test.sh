#!/usr/bin/env bash
# Runs the simulator build of this app on an iPhone simulator: installs it, launches it,
# takes screenshots, and checks that it is still running and has not crashed.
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

# An iPhone Pro simulator (newest runtime first). The walkthrough uses a different one (the largest),
# so the tracking prompt this test leaves on screen doesn't cover the walkthrough.
UDID=$(xcrun simctl list devices available -j | python3 -c "
import json,sys
d=json.load(sys.stdin)['devices']
rts=sorted([r for r in d if 'iOS' in r], reverse=True)
tests=(lambda n: n.endswith(' Pro'), lambda n: 'Pro Max' not in n and 'Plus' not in n, lambda n: True)
for t in tests:
    for r in rts:
        for dev in d[r]:
            if dev['name'].startswith('iPhone') and t(dev['name']):
                print(dev['udid']); sys.exit()")
if [ -z "$UDID" ]; then echo "FAIL: no iPhone simulator available"; exit 1; fi
echo "simulator: $UDID"
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1 || sleep 30
xcrun simctl uninstall "$UDID" "$BUNDLE" 2>/dev/null || true
if ! xcrun simctl install "$UDID" "$APP"; then echo "FAIL: install"; exit 1; fi
# camera, microphone, photos and location answered up front so their prompts don't cover the app
xcrun simctl privacy "$UDID" grant all "$BUNDLE" 2>/dev/null || true
xcrun simctl location "$UDID" set 1.3521,103.8198 2>/dev/null || true

touch "$OUT/.start"
if ! xcrun simctl launch "$UDID" "$BUNDLE" > "$OUT/launch.txt" 2>&1; then
  cat "$OUT/launch.txt"; echo "FAIL: launch"; exit 1
fi
cat "$OUT/launch.txt"
sleep 12; xcrun simctl io "$UDID" screenshot "$OUT/1-launch.png" >/dev/null 2>&1
sleep 15; xcrun simctl io "$UDID" screenshot "$OUT/2-after-30s.png" >/dev/null 2>&1

RUNNING=0
xcrun simctl spawn "$UDID" launchctl list 2>/dev/null | grep -q "UIKitApplication:$BUNDLE" && RUNNING=1
xcrun simctl spawn "$UDID" log show --last 3m --style compact \
  --predicate "process == \"$EXE\"" > "$OUT/app-log.txt" 2>/dev/null || true
CRASH=$(find "$HOME/Library/Logs/DiagnosticReports" -name "$EXE*" -newer "$OUT/.start" 2>/dev/null | head -1)
[ -n "$CRASH" ] && cp "$CRASH" "$OUT/crash.ips"

xcrun simctl terminate "$UDID" "$BUNDLE" 2>/dev/null || true
if [ "$RUNNING" = 1 ] && [ -z "$CRASH" ]; then
  echo "PASS: $BUNDLE launched and kept running for 30 s"; echo PASS > "$OUT/result.txt"; exit 0
fi
echo "FAIL: running=$RUNNING crash=${CRASH:-none}"; echo FAIL > "$OUT/result.txt"; exit 1
