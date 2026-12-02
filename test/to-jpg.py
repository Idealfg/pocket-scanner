"""Turn raw RGBA test photos (from make-photos.js) into JPEGs next to them."""
import glob, json, sys
from PIL import Image

for f in glob.glob(sys.argv[1] + '/*.rgba'):
    m = json.load(open(f[:-5] + '.json'))
    Image.frombytes('RGBA', (m['w'], m['h']), open(f, 'rb').read()).convert('RGB').save(f[:-5] + '.jpg', quality=88)
