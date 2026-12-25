#!/usr/bin/env bash
# Store screenshots (1080x1920): recording with bookmarks (a speech-like test sound, since
# the emulator's microphone is silent), the notification, recordings and the player, search
# and settings. The longer recordings in the list are sample entries (store_library.py) whose
# audio is a copy of the one recorded here.
PKG=com.anuragstpl.earmark
source "$(dirname "$0")/${SMOKE_HEAD:-head.sh}"
source "$(dirname "$0")/${STORE_HEAD:-store-head.sh}"
store_setup
W='const w=ms=>new Promise(r=>setTimeout(r,ms));'
js "(async()=>{$W const r=await __em.record({voice:true, skip:false, quality:'high'}); await w(26000); await __em.mark(); await w(25000); return r + ' | ' + __em.rec()})()"
js "(async()=>{$W await w(20000); await __em.mark(); await w(30000); return __em.rec()})()"
js "(async()=>{$W await w(20000); await __em.mark(); await w(20000); await __em.label(['Newton’s second law','Exam question','Worked example']); await w(8000); return __em.rec()})()"
sshot 1-recording 0.5
# Snooze the emulator's own notices (serial console, keyboard) so only Earmark's shows.
for k in $(adb shell dumpsys notification --noredact | grep -o 'key=0|android|[^ :]*' | sed 's/key=//' | sort -u); do
  adb shell "cmd notification snooze --for 600000 '$k'" >/dev/null 2>&1 < /dev/null
done
adb shell cmd statusbar expand-notifications; sleep 3
sshot 4-notification 0.5
adb shell cmd statusbar collapse; sleep 2
js "(async()=>{$W await __em.stop(); await w(1000); document.getElementById('sv-name').value='Physics lecture'; document.querySelector('[data-pick=Lectures]').click(); document.getElementById('sv-done').click(); await w(800); return JSON.stringify(JSON.parse(__em.view()).recordings.map(r=>[r.id,r.name,r.durationMs]))})()"
VIEWDIR=$(python3 "$HERE/cdp.py" "JSON.parse(__em.view()).dir" | tr -d '"')
REAL=$(python3 "$HERE/cdp.py" "JSON.parse(__em.view()).recordings[0].file" | tr -d '"')
echo "recordings in $VIEWDIR, real file $REAL"
python3 "$HERE/store_library.py" "$HERE/emlib" > "$OUT/store-library.txt"
# Each sample's audio is the recording made above, padded with an MP4 "free" box so its file
# size matches its length at High quality (about 16 KB a second).
adb exec-out run-as "$PKG" cat "$VIEWDIR/$REAL" > "$HERE/emlib-real.m4a"
while read -r id cat; do
  python3 -c "
import json,struct,sys
src,dst,meta=sys.argv[1:4]
d=json.load(open(meta)); want=d['durationMs']*16
a=open(src,'rb').read(); pad=max(0,want-len(a)-8)
open(dst,'wb').write(a+struct.pack('>I',pad+8)+b'free'+bytes(pad))" "$HERE/emlib-real.m4a" "$HERE/emlib/$id.m4a" "$HERE/emlib/$id.done.json"
  adb push "$HERE/emlib/$id.m4a" "/data/local/tmp/$id.m4a" >/dev/null < /dev/null
  adb shell run-as "$PKG" cp "/data/local/tmp/$id.m4a" "$VIEWDIR/$id.m4a" < /dev/null
done < "$OUT/store-library.txt"
for f in "$HERE"/emlib/*.wave "$HERE"/emlib/*.done.json; do
  n=$(basename "$f")
  adb push "$f" "/data/local/tmp/$n" >/dev/null && adb shell run-as "$PKG" cp "/data/local/tmp/$n" "$VIEWDIR/$n"
done
CATS=$(awk '{printf "[\"%s\",\"%s\"],", $1, ($2=="-"?"":$2)}' "$OUT/store-library.txt")
js "(async()=>{$W await __em.reload(); const v=JSON.parse(__em.view()); for(const [id,cat] of [$CATS]){const r=v.recordings.find(x=>x.id===id); if(r) await __em.rename(id, r.name, cat);} await w(500); return JSON.stringify(JSON.parse(__em.view()).recordings.map(r=>[r.name,r.category,r.durationMs,r.bookmarks.length]))})()"
js "(async()=>{$W __em.openLibrary(); await w(800); const v=JSON.parse(__em.view()); const i=v.recordings.findIndex(r=>r.name==='Biology lecture'); const o=await __em.open(i); await w(1500); await __em.seek(52000); return o})()"
sshot 2-library 1
js "(async()=>{$W __em.setTrim(160000, 2865000); await w(800); return document.getElementById('p-meta').innerText})()"
sshot 3-trim 1
js "(async()=>{$W __em.setTrim(0, 2916000); document.getElementById('p-close').click(); await w(600); const r=await __em.search('exam'); await w(500); return r})()"
sshot 5-search 1
js "(async()=>{$W await __em.search(''); __em.back(); await w(900); __em.settings(); await w(400); document.getElementById('set-skip').getAttribute('aria-checked')==='false' && document.getElementById('set-skip').click(); await w(800); return document.getElementById('sheet').innerText.slice(0,120)})()"
sshot 6-settings 1
finish
