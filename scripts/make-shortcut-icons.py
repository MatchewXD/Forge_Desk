# Makes the Workday/Weekend desktop-shortcut icons: the app icon with a badge in the corner.
#   python scripts/make-shortcut-icons.py build/icon.png tools/shortcuts
# Workday = amber badge with a white "play" triangle (the work queue runs).
# Weekend = blue badge with a white crescent moon (apps only, no queue).
import sys
from PIL import Image, ImageDraw
src, out_dir = sys.argv[1], sys.argv[2]
base = Image.open(src).convert('RGBA').resize((1024, 1024), Image.LANCZOS)

S = 4  # draw the badge supersampled, then shrink it, for smooth edges
D = 470  # badge diameter at 1024
CX, CY = 1024 - D // 2 - 8, 1024 - D // 2 - 8


def badge(color, glyph):
    size = D * S
    im = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    ring = int(size * 0.07)
    d.ellipse((0, 0, size - 1, size - 1), fill=(255, 255, 255, 255))  # white ring
    d.ellipse((ring, ring, size - 1 - ring, size - 1 - ring), fill=color)
    c, r = size / 2, size / 2 - ring
    if glyph == 'play':
        d.polygon([(c - r * 0.32, c - r * 0.48), (c - r * 0.32, c + r * 0.48), (c + r * 0.52, c)],
                  fill=(255, 255, 255, 255))
    else:  # moon: a white disc with a colored disc cut out of its upper right
        m = r * 0.55
        d.ellipse((c - m, c - m, c + m, c + m), fill=(255, 255, 255, 255))
        o = m * 0.55
        d.ellipse((c - m + o, c - m - o * 0.6, c + m + o, c + m - o * 0.6), fill=color)
    return im.resize((D, D), Image.LANCZOS)


sizes = [16, 24, 32, 48, 64, 128, 256]
for name, color, glyph in (('workday', (245, 158, 11, 255), 'play'),
                           ('weekend', (59, 130, 246, 255), 'moon')):
    im = base.copy()
    im.alpha_composite(badge(color, glyph), (CX - D // 2, CY - D // 2))
    frames = [im.resize((s, s), Image.LANCZOS) for s in sizes]
    frames[-1].save(f'{out_dir}/{name}.ico', format='ICO', sizes=[(s, s) for s in sizes],
                    append_images=frames[:-1])
    if len(sys.argv) > 3:  # optional preview folder
        im.resize((256, 256), Image.LANCZOS).save(f'{sys.argv[3]}/{name}-preview.png')
    print('wrote', f'{out_dir}/{name}.ico')
