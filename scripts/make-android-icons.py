# Android app icons (Forge #359) from the app icon (build/icon.png, transparent corners):
#   python scripts/make-android-icons.py build/icon.png android/app/src/main/res
# Launcher icons (legacy square + round, adaptive foreground on the app's dark background), the splash
# screens (logo on the dark background, every size Capacitor generated) and the notification icon
# (ic_stat_forge: a white silhouette, as Android wants). Needs Pillow.
import glob
import os
import sys
from PIL import Image, ImageDraw

src, res = sys.argv[1], sys.argv[2]
BG = (15, 17, 21, 255)  # --bg #0f1115
logo = Image.open(src).convert('RGBA')
DENSITIES = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}


def on_bg(w, h, scale):
    canvas = Image.new('RGBA', (w, h), BG)
    inner = round(min(w, h) * scale)
    canvas.alpha_composite(logo.resize((inner, inner), Image.LANCZOS), ((w - inner) // 2, (h - inner) // 2))
    return canvas


def round_mask(img):
    mask = Image.new('L', img.size, 0)
    ImageDraw.Draw(mask).ellipse((0, 0, img.size[0] - 1, img.size[1] - 1), fill=255)
    out = Image.new('RGBA', img.size, (0, 0, 0, 0))
    out.paste(img, (0, 0), mask)
    return out


for name, f in DENSITIES.items():
    d = os.path.join(res, f'mipmap-{name}')
    os.makedirs(d, exist_ok=True)
    size = round(48 * f)
    on_bg(size, size, 0.84).save(os.path.join(d, 'ic_launcher.png'), optimize=True)
    round_mask(on_bg(size, size, 0.78)).save(os.path.join(d, 'ic_launcher_round.png'), optimize=True)
    # Adaptive foreground: 108 dp, only the inner 66 dp is always visible.
    fg = round(108 * f)
    canvas = Image.new('RGBA', (fg, fg), (0, 0, 0, 0))
    inner = round(fg * 0.58)
    canvas.alpha_composite(logo.resize((inner, inner), Image.LANCZOS), ((fg - inner) // 2, (fg - inner) // 2))
    canvas.save(os.path.join(d, 'ic_launcher_foreground.png'), optimize=True)
    # Notification icon: 24 dp, white where the logo is.
    n = round(24 * f)
    alpha = logo.resize((n, n), Image.LANCZOS).getchannel('A')
    white = Image.new('RGBA', (n, n), (255, 255, 255, 0))
    white.putalpha(alpha)
    nd = os.path.join(res, f'drawable-{name}')
    os.makedirs(nd, exist_ok=True)
    white.save(os.path.join(nd, 'ic_stat_forge.png'), optimize=True)

for path in glob.glob(os.path.join(res, 'drawable*', 'splash.png')):
    w, h = Image.open(path).size
    on_bg(w, h, 0.28).convert('RGB').save(path, optimize=True)

with open(os.path.join(res, 'values', 'ic_launcher_background.xml'), 'w', newline='\n') as fh:
    fh.write('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#0F1115</color>\n</resources>\n')
print('wrote', res)
