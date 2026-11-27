from PIL import Image, ImageDraw
import os
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'assets') + '/'

def lights(im):
    d = ImageDraw.Draw(im)
    for i, c in enumerate([(255, 95, 87), (254, 188, 46), (40, 200, 64)]):
        cx, cy, r = 52 + 40 * i, 51, 12
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=c)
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
    im.save(OUT + name, 'WEBP', quality=86, method=6)
    print(name, im.size)

save(lights(Image.open('hero5.png').convert('RGB')), 'hero.webp')
save(lights(Image.open('tools2.png').convert('RGB')), 'tools.webp')
for src, name in [('rename2-clip.png', 'smart-rename.webp'), ('search1-clip.png', 'search-meaning.webp'),
                  ('ask1-clip.png', 'ask-folder.webp'), ('explain1-clip.png', 'explain-project.webp'),
                  ('rules2-clip.png', 'folder-rules.webp')]:
    save(rounded(Image.open(src), 26), name)
