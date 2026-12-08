#!/usr/bin/env python3
"""Super-resolved orthophoto tiles for a small core area (photostream.js "SR ring": data/sr/<name>.json + data/sr/<z>/<x>/<y>.jpg).

The basemap.at 30 cm orthophoto (z18, ~0.4 m/px, CC BY 4.0) is upscaled 4x with Real-ESRGAN (realesrgan-x4plus, run
locally: https://github.com/xinntao/Real-ESRGAN/releases, realesrgan-ncnn-vulkan), reduced to z19 (~0.2 m/px) and mixed
with the bicubic original (MIX share of the model output): the model gives crisp roof / road edges but paints surfaces
flat, the original keeps the real grain. Position is unchanged (same tile grid), so buildings and roads still fit.

  python3 tools/build_sr.py fetch                      # download the z18 source tiles into the cache (no GPU)
  python3 tools/build_sr.py run /path/to/realesrgan-ncnn-vulkan   # upscale + cut tiles (GPU, ~1.5 min per 400 m block)

Needs Pillow. Resumable: finished blocks are skipped.
"""
import json, math, os, subprocess, sys, time, urllib.request
from PIL import Image

NAME = 'absam'
BBOX = (47.276, 11.488, 47.300, 11.522)      # south, west, north, east: Absam + Hall in Tirol
Z_SRC, Z_OUT = 18, 19
BLOCK, PAD = 4, 32                           # block = BLOCK x BLOCK source tiles, PAD px of neighbours around it (no seams)
MIX, QUALITY = 0.55, 84
URL = 'https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/{z}/{y}/{x}.jpeg'
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
OUT = os.path.join(ROOT, 'data', 'sr')
CACHE = os.environ.get('SR_CACHE', os.path.join(ROOT, 'tools', '.sr_cache'))


def tile(lat, lon, z):
    n = 2 ** z
    return int((lon + 180) / 360 * n), int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)


def src_range():
    x0, y1 = tile(BBOX[0], BBOX[1], Z_SRC)
    x1, y0 = tile(BBOX[2], BBOX[3], Z_SRC)
    # whole blocks
    x1 = x0 + math.ceil((x1 - x0 + 1) / BLOCK) * BLOCK - 1
    y1 = y0 + math.ceil((y1 - y0 + 1) / BLOCK) * BLOCK - 1
    return x0, y0, x1, y1


def src_path(x, y):
    return os.path.join(CACHE, 'src', f'{x}_{y}.jpg')


def fetch():
    x0, y0, x1, y1 = src_range()
    os.makedirs(os.path.join(CACHE, 'src'), exist_ok=True)
    n = 0
    for y in range(y0 - 1, y1 + 2):
        for x in range(x0 - 1, x1 + 2):
            p = src_path(x, y)
            if os.path.exists(p):
                continue
            req = urllib.request.Request(URL.format(z=Z_SRC, x=x, y=y), headers={'User-Agent': 'Mozilla/5.0'})
            for attempt in range(5):
                try:
                    data = urllib.request.urlopen(req, timeout=20).read()
                    break
                except Exception as e:
                    if attempt == 4:
                        raise
                    time.sleep(2 + 3 * attempt)
            with open(p, 'wb') as f:
                f.write(data)
            n += 1
    print(f'fetched {n} tiles, range x {x0}..{x1} y {y0}..{y1} ({(x1 - x0 + 1) * (y1 - y0 + 1)} tiles)')


def run(binary):
    x0, y0, x1, y1 = src_range()
    work = os.path.join(CACHE, 'work')
    os.makedirs(work, exist_ok=True)
    S = BLOCK * 256
    k = Z_OUT - Z_SRC                        # output tiles per source tile = 2^k per axis
    for by in range(y0, y1 + 1, BLOCK):
        for bx in range(x0, x1 + 1, BLOCK):
            done = os.path.join(work, f'{bx}_{by}.done')
            if os.path.exists(done):
                continue
            big = Image.new('RGB', (S + 512, S + 512))
            for j in range(-1, BLOCK + 1):
                for i in range(-1, BLOCK + 1):
                    big.paste(Image.open(src_path(bx + i, by + j)).convert('RGB'), ((i + 1) * 256, (j + 1) * 256))
            inp = big.crop((256 - PAD, 256 - PAD, 256 + S + PAD, 256 + S + PAD))
            pi, po = os.path.join(work, 'in.png'), os.path.join(work, 'out.png')
            inp.save(pi)
            subprocess.run([binary, '-i', pi, '-o', po, '-n', 'realesrgan-x4plus', '-s', '4'], check=True,
                           cwd=os.path.dirname(os.path.abspath(binary)), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            W = S * 2 ** k
            sr = Image.open(po).convert('RGB').crop((PAD * 4, PAD * 4, PAD * 4 + S * 4, PAD * 4 + S * 4)).resize((W, W), Image.LANCZOS)
            orig = inp.crop((PAD, PAD, PAD + S, PAD + S)).resize((W, W), Image.BICUBIC)
            mix = Image.blend(orig, sr, MIX)
            for j in range(BLOCK * 2 ** k):
                for i in range(BLOCK * 2 ** k):
                    tx, ty = bx * 2 ** k + i, by * 2 ** k + j
                    d = os.path.join(OUT, str(Z_OUT), str(tx))
                    os.makedirs(d, exist_ok=True)
                    mix.crop((i * 256, j * 256, i * 256 + 256, j * 256 + 256)).save(os.path.join(d, f'{ty}.jpg'), quality=QUALITY, optimize=True)
            open(done, 'w').close()
            print('block', bx, by, flush=True)
    m = 2 ** k
    with open(os.path.join(OUT, NAME + '.json'), 'w') as f:
        json.dump({'z': Z_OUT, 'x0': x0 * m, 'y0': y0 * m, 'x1': (x1 + 1) * m - 1, 'y1': (y1 + 1) * m - 1,
                   'source': 'basemap.at Orthofoto (CC BY 4.0), upscaled with Real-ESRGAN, mixed with the original'}, f)
    print('done')


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == 'fetch':
        fetch()
    elif len(sys.argv) > 2 and sys.argv[1] == 'run':
        run(sys.argv[2])
    else:
        print(__doc__)
