"""Turn raw shot.py captures into the WebP files in ../assets.

Run it from the folder that holds the captures (hero.png, rename-clip.png and so on).
"""
from PIL import Image, ImageDraw
import os
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'assets') + '/'

def lights(im):
    # Grey, like an inactive macOS window: quieter than red/yellow/green on a minimal page.
    d = ImageDraw.Draw(im)
    for i in range(3):
        cx, cy, r = 52 + 40 * i, 51, 12
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(214, 213, 210), outline=(196, 195, 192), width=2)
    return im

def rounded(im, r):
    im = im.convert('RGBA')
    m = Image.new('L', im.size, 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, im.size[0] - 1, im.size[1] - 1], r, fill=255)
    im.putalpha(m)
    return im

def save(im, name, width=None):
    if width and im.size[0] > width:
        im = im.resize((width, round(im.size[1] * width / im.size[0])), Image.LANCZOS)
    im.save(OUT + name, 'WEBP', quality=88, method=6)
    print(name, im.size, os.path.getsize(OUT + name) // 1024, 'KB')

save(lights(Image.open('hero.png').convert('RGB')), 'hero.webp')
for src, name in [('rename-clip.png', 'smart-rename.webp'), ('search-clip.png', 'search-meaning.webp'),
                  ('ask-clip.png', 'ask-folder.webp'), ('rules-clip.png', 'folder-rules.webp')]:
    save(rounded(Image.open(src), 26), name)
