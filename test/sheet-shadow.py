# Side-by-side sheet of test/out/shadow (magic, noshadow, gray) -> test/out/shadow/<name>.png
import json, sys
from PIL import Image
d = 'test/out/shadow'; ims = []
for n in ['magic', 'noshadow', 'gray']:
    m = json.load(open(f'{d}/{n}.json'))
    ims.append(Image.frombytes('RGBA', (m['w'], m['h']), open(f'{d}/{n}.rgba', 'rb').read()).convert('RGB').crop((0, 280, m['w'], 1180)))
W = sum(i.size[0] for i in ims) + 20
s = Image.new('RGB', (W, ims[0].size[1]), 'grey'); x = 0
for i in ims: s.paste(i, (x, 0)); x += i.size[0] + 10
s.resize((W // 2, s.size[1] // 2)).save(f'{d}/{sys.argv[1]}.png')
