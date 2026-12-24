#!/usr/bin/env bash
# Smoke test on an emulator: records with a test tone (bookmarks, the notification's
# Bookmark button with the app in the background, pause), stops and names it, plays it back
# and seeks, saves a trimmed copy, records with Skip silence, and rescues a recording cut
# short by force-stopping the app.
PKG=com.anuragstpl.earmark
source "$(dirname "$0")/head.sh"
shot 01-ready
connect
W='const w=ms=>new Promise(r=>setTimeout(r,ms));'
js "JSON.stringify({banner: getComputedStyle(document.documentElement).getPropertyValue('--banner'), top: getComputedStyle(document.documentElement).getPropertyValue('--top')})"

echo "== record with a tone, two bookmarks"
js "(async()=>{$W const r=await __em.record({tone:true, skip:false}); await w(2500); await __em.mark(); await w(2500); await __em.mark(); await w(1500); return r + ' | ' + __em.rec()})()"
shot 02-recording

echo "== app in the background: notification and its Bookmark button"
adb shell input keyevent KEYCODE_HOME; sleep 3
adb shell dumpsys notification --noredact | grep -A3 -i "pkg=$PKG" | head -12 > "$OUT/notification.txt"; cat "$OUT/notification.txt"
adb shell cmd statusbar expand-notifications; sleep 2
shot 03-notification
adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1; adb pull /sdcard/ui.xml "$OUT/ui.xml" >/dev/null 2>&1
XY=$(python3 -c "
import re,xml.etree.ElementTree as E
for n in E.parse('$OUT/ui.xml').getroot().iter('node'):
  if (n.get('text') or '').lower()=='bookmark' or (n.get('content-desc') or '').lower()=='bookmark':
    a=list(map(int,re.findall(r'\d+',n.get('bounds'))));print((a[0]+a[2])//2,(a[1]+a[3])//2);break")
echo "bookmark button at: $XY"
if [ -z "$XY" ]; then
  # Collapsed notification: expand it to show its buttons.
  XY2=$(python3 -c "
import re,xml.etree.ElementTree as E
for n in E.parse('$OUT/ui.xml').getroot().iter('node'):
  if 'Recording' in (n.get('text') or ''):
    a=list(map(int,re.findall(r'\d+',n.get('bounds'))));print((a[0]+a[2])//2,(a[1]+a[3])//2);break")
  [ -n "$XY2" ] && adb shell input swipe $XY2 $(echo $XY2 | awk '{print $1, $2+300}') 300; sleep 2
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1; adb pull /sdcard/ui.xml "$OUT/ui.xml" >/dev/null 2>&1
  XY=$(python3 -c "
import re,xml.etree.ElementTree as E
for n in E.parse('$OUT/ui.xml').getroot().iter('node'):
  if (n.get('text') or '').lower()=='bookmark':
    a=list(map(int,re.findall(r'\d+',n.get('bounds'))));print((a[0]+a[2])//2,(a[1]+a[3])//2);break")
  echo "bookmark button after expanding: $XY"
  shot 03b-notification-expanded
fi
[ -n "$XY" ] && adb shell input tap $XY; sleep 2
adb shell cmd statusbar collapse; sleep 1
adb shell am start -n "$PKG/.MainActivity" >/dev/null; sleep 3
js "__em.rec()"

echo "== pause 2 s, resume, stop"
js "(async()=>{$W await __em.pause(); await w(2000); const p=__em.rec(); await __em.pause(); await w(1500); return p + ' | ' + __em.rec()})()"
js "(async()=>{$W const r=await __em.stop(); await w(800); return r})()"
shot 04-saved
js "(async()=>{$W document.getElementById('sv-name').value='Biology lecture'; document.querySelector('[data-pick=Lectures]').click(); document.getElementById('sv-done').click(); await w(800); return JSON.stringify(JSON.parse(__em.view()).recordings.map(r=>[r.name,r.category,r.durationMs,r.size,r.bookmarks.length,r.file]))})()"

echo "== play, seek, bookmarks"
js "(async()=>{$W const o=await __em.open(0); await w(1200); return o})()"
shot 05-player
js "__em.play()"
shot 06-playing
js "__em.seek(4000)"
js "(async()=>{$W __em.pauseAudio(); await w(300); const a=__em.jump(1); await w(300); const b=__em.jump(-1); return 'next bookmark at ' + a + ', back to ' + b})()"

echo "== trim 1.0 to 5.0 s"
js "__em.trim(1000, 5000)"
shot 07-trimmed
js "(async()=>{$W const r=await __em.play(); __em.pauseAudio(); return r})()"

echo "== skip silence: 11 s with a 1 s tone every 5 s"
js "(async()=>{$W __em.back(); await w(600); __em.back(); await w(800); const r=await __em.record({tone:true, skip:true}); await w(6000); const mid=__em.rec(); await w(5000); const end=__em.rec(); return r + ' | ' + mid + ' | ' + end})()"
shot 08-skipping
js "(async()=>{$W const r=await __em.stop(); await w(600); document.getElementById('sv-done')?.click(); await w(500); return r})()"

echo "== rescue: force-stop the app mid-recording"
js "(async()=>{$W const r=await __em.record({tone:true, skip:false}); await w(5000); return r + ' | ' + __em.rec()})()"
adb shell am force-stop "$PKG"; sleep 3
adb shell run-as "$PKG" sh -c 'find . -path "*recordings*" -type f -exec ls -la {} \;' > "$OUT/files-after-kill.txt" 2>&1; cat "$OUT/files-after-kill.txt"
adb shell am start -W -n "$PKG/.MainActivity" >/dev/null; sleep 12; calm
connect
shot 09-after-rescue
js "(async()=>{$W return JSON.stringify(JSON.parse(__em.view()).recordings.map(r=>[r.name,r.durationMs,r.file,r.recovered,r.bookmarks.length]))})()"
js "(async()=>{$W const o=await __em.open(0); await w(800); const p=await __em.play(); __em.pauseAudio(); return o + ' | ' + p})()"
shot 10-rescued-player

echo "== search"
js "__em.search('biology')"
js "(async()=>{$W const r=await __em.search(''); return r})()"
shot 11-library

adb shell run-as "$PKG" sh -c 'find . -path "*recordings*" -type f -exec ls -la {} \;' > "$OUT/files.txt" 2>&1; cat "$OUT/files.txt"
F=$(adb shell run-as "$PKG" sh -c 'find . -name "*.m4a" | head -1' | tr -d '\r')
[ -n "$F" ] && adb exec-out run-as "$PKG" cat "$F" > "$OUT/sample.m4a"
A=$(adb shell run-as "$PKG" sh -c 'find . -name "*.aac" | head -1' | tr -d '\r')
[ -n "$A" ] && adb exec-out run-as "$PKG" cat "$A" > "$OUT/rescued.aac"
finish
