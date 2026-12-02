"""Score the Magic settings sweep with Tesseract: FG's real slip and the blurry synthetic page."""
import difflib, glob, json, os, subprocess
from PIL import Image

d = 'test/out/sweep'
truths = {'slip': open('test/real/slip-truth.txt').read().split(),
          'blur': open('test/out/quality/truth.txt').read().split()}
rows = {}
for f in sorted(glob.glob(d + '/*.json')):
    name = os.path.basename(f)[:-5]
    tag, setting = name.split('-', 1)
    m = json.load(open(f))
    im = Image.frombytes('RGBA', (m['w'], m['h']), open(f[:-5] + '.rgba', 'rb').read()).convert('RGB')
    out = f[:-5] + '.jpg'
    im.save(out, quality=85)
    txt = subprocess.run(['tesseract', out, '-', '--psm', '6'], capture_output=True, text=True).stdout.split()
    rows.setdefault(setting, {})[tag] = difflib.SequenceMatcher(None, ' '.join(truths[tag]), ' '.join(txt), autojunk=False).ratio() * 100
for s, r in rows.items():
    print(f"{s:8s} slip {r.get('slip', 0):5.1f}%   blurry page {r.get('blur', 0):5.1f}%")
