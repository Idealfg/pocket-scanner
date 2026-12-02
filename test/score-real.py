"""Score FG's real slip: Tesseract reads each filter result; compare with the typed-out true text.
Also saves a side-by-side sheet and a zoomed crop of the coloured (blue light) area.
Usage: python3 -I test/score-real.py"""
import difflib, glob, json, os, subprocess
from PIL import Image

d = 'test/out/real'
truth = open('test/real/slip-truth.txt').read().split()
def score(path):
    txt = subprocess.run(['tesseract', path, '-', '--psm', '6'], capture_output=True, text=True).stdout.split()
    return difflib.SequenceMatcher(None, ' '.join(truth), ' '.join(txt), autojunk=False).ratio() * 100

print('original photo      %.1f%%' % score('test/real/slip-original.png'))
print('magic in the app v1 %.1f%%' % score('test/real/slip-magic-v1.png'))
ims = []
for name in ['original', 'magic', 'noshadow', 'gray', 'bw']:
    m = json.load(open(f'{d}/{name}.json'))
    im = Image.frombytes('RGBA', (m['w'], m['h']), open(f'{d}/{name}.rgba', 'rb').read()).convert('RGB')
    im.save(f'{d}/{name}.png')
    print(f'{name:19s} %.1f%%' % score(f'{d}/{name}.png'))
    ims.append(im)
h = 900
row = [im.resize((int(im.size[0] * h / im.size[1]), h)) for im in ims]
sheet = Image.new('RGB', (sum(r.size[0] for r in row) + 10 * len(row), h), 'grey')
x = 0
for r in row:
    sheet.paste(r, (x, 0)); x += r.size[0] + 10
sheet.save(f'{d}/sheet.png')
# zoom: the blue-light rows (Salt And Pepper ... Gls Mr P) at full size, original vs magic
z = [im.crop((0, int(im.size[1] * 0.37), int(im.size[0] * 0.75), int(im.size[1] * 0.50))) for im in (ims[0], ims[1])]
zs = Image.new('RGB', (z[0].size[0], z[0].size[1] * 2 + 10), 'grey')
zs.paste(z[0], (0, 0)); zs.paste(z[1], (0, z[0].size[1] + 10))
zs.save(f'{d}/zoom.png')
