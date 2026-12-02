# Makes a hard case from FG's slip (local only): a narrow 80 mm slip with a sharp blue shadow
# over the left half of the item rows, like FG's photo of 2 Dec 2026.
# Usage: python3 test/make-shadow-slip.py <in.png> <out-base>   -> out-base.rgba/.json/.png
import sys, json
import numpy as np
from PIL import Image, ImageFilter
src, out = sys.argv[1], sys.argv[2]
im = Image.open(src).convert('RGB').resize((440, 1070), Image.LANCZOS)  # 80 x 195 mm
a = np.asarray(im).astype(np.float32)
H, W = a.shape[:2]
yy, xx = np.mgrid[0:H, 0:W]
# shadow: rows 330..740, left of a slanted edge (x = 230 at the top, 300 at the bottom)
edge = 230 + (yy - 330) * 70 / 410
m = ((yy > 330) & (yy < 740) & (xx < edge)).astype(np.float32)
m = np.asarray(Image.fromarray((m * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(3))).astype(np.float32) / 255
mult = np.array([0.55, 0.68, 0.92], np.float32)  # darker and bluer: sky light in a shadow
a = a * (1 - m[..., None]) + a * mult * m[..., None]
a = np.clip(a, 0, 255).astype(np.uint8)
Image.fromarray(a).save(out + '.png')
rgba = np.dstack([a, np.full((H, W), 255, np.uint8)])
open(out + '.rgba', 'wb').write(rgba.tobytes())
json.dump({'w': W, 'h': H}, open(out + '.json', 'w'))
print(out, W, H)
