"""Removes the emulator's own "Android System" notices (serial console, keyboard) below the
first notification card in a notification-shade screenshot, keeping the app's card.
Usage: python3 clean_notification.py <in.png> <out.png>"""
import sys
from PIL import Image, ImageDraw

src, out = sys.argv[1:3]
im = Image.open(src).convert("RGB")
W, H = im.size
card = im.getpixel((W // 2, 900))
bg = im.getpixel((W // 2, 560))
xs = [x for x in range(W) if im.getpixel((x, 900)) == card]
L, R = min(xs), max(xs)
ys = [y for y in range(600, H) if im.getpixel((W // 2, y)) == card]
top, bot = min(ys), max(ys)
div = None
for y in range(top + 200, bot):
    row = [im.getpixel((x, y)) for x in range(L + 40, R - 40, 8)]
    if all(p != card for p in row) and len(set(row)) <= 2:
        div = y
        break
if div is None:
    im.save(out)
    sys.exit("no second notification found; saved unchanged")
rr = 44
d = ImageDraw.Draw(im)
d.rectangle([L - 4, div, R + 4, bot + 10], fill=bg)
d.rectangle([L - 2, div - rr, L + rr, div], fill=bg)
d.pieslice([L, div - 2 * rr, L + 2 * rr, div], 90, 180, fill=card)
d.rectangle([R - rr, div - rr, R + 2, div], fill=bg)
d.pieslice([R - 2 * rr, div - 2 * rr, R, div], 0, 90, fill=card)
im.save(out)
print("cleaned below y", div)
