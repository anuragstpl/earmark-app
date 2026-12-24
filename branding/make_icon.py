# Earmark's icon: a dark bookmark with a sound wave in it, on recording red.
import cairosvg

BG = "#ff4d3d"

def art(scale=1.0, mono=False):
    s = scale
    X = lambda v: 512 + (v - 512) * s
    W = lambda v: v * s
    mark = "#ffffff" if mono else "#121214"
    bm = f'M{X(332)} {X(232)} H{X(692)} V{X(812)} L{X(512)} {X(682)} L{X(332)} {X(812)} Z'
    parts = [f'<path d="{bm}" fill="{mark}" stroke="{mark}" stroke-width="{W(36)}" stroke-linejoin="round"/>']
    if not mono:
        for i, h in enumerate([90, 200, 290, 170, 100]):
            x = 402 + i * 55
            parts.append(f'<rect x="{X(x - 15)}" y="{X(470 - h / 2)}" width="{W(30)}" height="{W(h)}" rx="{W(15)}" fill="#ff6a5c"/>')
    return "".join(parts)

def svg(body, bg=None):
    b = f'<rect width="1024" height="1024" fill="{bg}"/>' if bg else ""
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">{b}{body}</svg>'

files = {
    "icon.svg": svg(art(1.0), BG),
    "icon-fg.svg": svg(art(0.72)),
    "icon-bg.svg": svg("", BG),
    "icon-mono.svg": svg(art(0.72, mono=True)),
}
for name, content in files.items():
    open(name, "w").write(content)
    cairosvg.svg2png(bytestring=content.encode(), write_to=name.replace(".svg", ".png"), output_width=1024, output_height=1024)
cairosvg.svg2png(bytestring=files["icon.svg"].encode(), write_to="play-icon-512.png", output_width=512, output_height=512)
print("ok")
