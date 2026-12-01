import json, sys, glob, os
from PIL import Image
for f in glob.glob(os.path.join(sys.argv[1], '*.rgba')):
    meta = json.load(open(f[:-5] + '.json'))
    im = Image.frombytes('RGBA', (meta['w'], meta['h']), open(f, 'rb').read()).convert('RGB')
    im.thumbnail((700, 700)); im.save(f[:-5] + '.png'); os.remove(f); os.remove(f[:-5] + '.json')
