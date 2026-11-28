# Phone app icons (Forge #305) from the app icon (build/icon.png, transparent corners):
#   python scripts/make-mobile-icons.py build/icon.png src/mobile/public/icons
# icon-192 / icon-512 ("any": the logo as is), maskable-512 (logo inside Android's safe zone on the
# app's dark background, so a round or squircle mask never cuts it) and apple-touch-icon (180, dark).
import sys
from PIL import Image
src, out = sys.argv[1], sys.argv[2]
BG = (15, 17, 21, 255)  # --bg #0f1115
logo = Image.open(src).convert('RGBA')

def plain(size):
    return logo.resize((size, size), Image.LANCZOS)

def on_bg(size, scale):
    canvas = Image.new('RGBA', (size, size), BG)
    inner = round(size * scale)
    canvas.alpha_composite(logo.resize((inner, inner), Image.LANCZOS), ((size - inner) // 2, (size - inner) // 2))
    return canvas

plain(192).save(f'{out}/icon-192.png', optimize=True)
plain(512).save(f'{out}/icon-512.png', optimize=True)
on_bg(512, 0.72).save(f'{out}/maskable-512.png', optimize=True)  # safe zone = inner 80% circle
on_bg(180, 0.86).convert('RGB').save(f'{out}/apple-touch-icon.png', optimize=True)
print('wrote', out)
