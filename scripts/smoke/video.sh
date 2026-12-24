#!/usr/bin/env bash
# Screen recording for Google Play's foreground-service declaration: start a recording,
# leave the app (it keeps recording, with its notification), use the notification, come
# back, add a bookmark and stop. Saves fgs-demo.mp4.
PKG=com.anuragstpl.earmark
source "$(dirname "$0")/head.sh"
source "$(dirname "$0")/store-head.sh"
store_setup
W='const w=ms=>new Promise(r=>setTimeout(r,ms));'
# Centre of an element in screen pixels.
xy() { python3 "$HERE/cdp.py" "(()=>{const r=document.getElementById('$1').getBoundingClientRect(); const d=devicePixelRatio; return Math.round((r.left+r.width/2)*d)+' '+Math.round((r.top+r.height/2)*d)})()" | tr -d '"'; }
REC=$(xy btn-rec); MARK=$(xy btn-mark)
echo "record button $REC, bookmark $MARK"
adb shell screenrecord --bit-rate 8000000 --time-limit 90 /sdcard/fgs.mp4 &
SR=$!
sleep 3
adb shell input tap $REC; sleep 6
adb shell input tap $MARK; sleep 3
# Leave the app: it keeps recording.
adb shell input keyevent KEYCODE_HOME; sleep 4
adb shell cmd statusbar expand-notifications; sleep 6
adb shell cmd statusbar collapse; sleep 2
# Lock the screen for a moment, then wake.
adb shell input keyevent KEYCODE_SLEEP; sleep 4
adb shell input keyevent KEYCODE_WAKEUP; sleep 1; adb shell wm dismiss-keyguard; sleep 3
adb shell am start -n "$PKG/.MainActivity" >/dev/null; sleep 4
adb shell input tap $MARK; sleep 3
adb shell input tap $REC; sleep 5
js "__em.rec()"
adb shell pkill -INT screenrecord; sleep 3; wait $SR 2>/dev/null
adb pull /sdcard/fgs.mp4 "$OUT/fgs-demo.mp4"
ls -la "$OUT"
finish
