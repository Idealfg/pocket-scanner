"""Score text quality: OCR each filter result (saved as JPEG like the app) and compare with the true text.
Usage: python3 -I test/score-ocr.py test/out/quality
Prints character accuracy (100% = every letter read right) and saves 100% zoom crops for viewing."""
import difflib, glob, json, os, subprocess, sys
from PIL import Image

d = sys.argv[1]
truth = open(os.path.join(d, 'truth.txt')).read().split()
crops = []
for f in sorted(glob.glob(os.path.join(d, '*.rgba'))):
    base = f[:-5]
    meta = json.load(open(base + '.json'))
    im = Image.frombytes('RGBA', (meta['w'], meta['h']), open(f, 'rb').read()).convert('RGB')
    name = os.path.basename(base)
    jpg = base + '.jpg'
    if name.endswith('bw'):
        im.convert('1').save(base + '.png'); src = base + '.png'
    else:
        im.save(jpg, quality=85); src = jpg
    txt = subprocess.run(['tesseract', src, '-', '--psm', '6'], capture_output=True, text=True).stdout.split()
    sm = difflib.SequenceMatcher(None, ' '.join(truth), ' '.join(txt), autojunk=False)
    words_ok = len(set(enumerate(truth)) & set(enumerate(txt)))
    print(f'{name:16s} char accuracy {sm.ratio()*100:5.1f}%')
    crops.append((name, im.crop((120, 150, 820, 420))))
    os.remove(f); os.remove(base + '.json')
w, h = crops[0][1].size
sheet = Image.new('RGB', (w * 2 + 10, (h + 10) * ((len(crops) + 1) // 2)), 'grey')
for i, (n, c) in enumerate(crops):
    sheet.paste(c, ((i % 2) * (w + 10), (i // 2) * (h + 10)))
sheet.save(os.path.join(d, 'crops.png'))
print('order:', [n for n, _ in crops])
