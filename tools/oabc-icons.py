#!/usr/bin/env python3
"""Write the app icons from the pixel logo in public/next/logo.js.

Usage: python3 tools/oabc-icons.py icons.json
icons.json holds {"16": [r, g, b, a, ...], "24": ..., "32": ..., "48": ..., "51": ..., "64": ...},
read in a browser with oabcIcon(n).getContext('2d').getImageData(0, 0, n, n).data.
Every size is drawn as whole pixels (nearest neighbour), never resampled.
"""
import json
import struct
import sys
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ICONS = ROOT / 'src-tauri' / 'icons'
BRAND = ROOT / 'public' / 'assets' / 'brand'
# output size -> (drawn size, pixels per dot)
PLAN = {16: (16, 1), 24: (24, 1), 32: (32, 1), 48: (48, 1), 64: (64, 1), 128: (64, 2), 256: (51, 5), 512: (51, 10)}


def scaled(art, size):
    n, k = PLAN[size]
    src, pad = bytes(art[str(n)]), (size - n * k) // 2
    out = bytearray(size * size * 4)
    for y in range(n * k):
        for x in range(n * k):
            a = (y // k * n + x // k) * 4
            b = ((y + pad) * size + x + pad) * 4
            out[b:b + 4] = src[a:a + 4]
    return bytes(out)


def png(px, size):
    chunk = lambda kind, data: struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    rows = b''.join(b'\0' + px[y * size * 4:(y + 1) * size * 4] for y in range(size))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows, 9)) + chunk(b'IEND', b'')


def bmp(px, size):
    color, mask, stride = bytearray(), bytearray(), (size + 31) // 32 * 4
    for y in reversed(range(size)):
        row = bytearray(stride)
        for x in range(size):
            r, g, b, a = px[(y * size + x) * 4:(y * size + x) * 4 + 4]
            color += bytes((b, g, r, a))
            if not a:
                row[x // 8] |= 128 >> x % 8
        mask += row
    return struct.pack('<IiiHHIIiiII', 40, size, size * 2, 1, 32, 0, len(color) + len(mask), 0, 0, 0, 0) + bytes(color + mask)


def ico(art, sizes):
    data = [png(scaled(art, s), s) if s == 256 else bmp(scaled(art, s), s) for s in sizes]
    head, at = struct.pack('<HHH', 0, 1, len(sizes)), 6 + 16 * len(sizes)
    for size, body in zip(sizes, data):
        head += struct.pack('<BBBBHHII', size % 256, size % 256, 0, 0, 1, 32, len(body), at)
        at += len(body)
    return head + b''.join(data)


def svg(art):
    n, px, runs = 51, bytes(art['51']), []
    for y in range(n):
        x = 0
        while x < n:
            c, start = px[(y * n + x) * 4:(y * n + x) * 4 + 4], x
            while x < n and px[(y * n + x) * 4:(y * n + x) * 4 + 4] == c:
                x += 1
            if c[3]:
                runs.append(f'<path fill="#{c[:3].hex()}" d="M{start} {y}h{x - start}v1h-{x - start}z"/>')
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 51 51" width="512" height="512" shape-rendering="crispEdges" role="img" aria-label="OABC">\n' + '\n'.join(runs) + '\n</svg>\n').encode()


def main():
    art = json.loads(Path(sys.argv[1]).read_text())
    files = {ICONS / 'icon.ico': ico(art, [16, 24, 32, 48, 64, 128, 256]), ROOT / 'public' / 'favicon.ico': ico(art, [32]), BRAND / 'OABC-app-icon.svg': svg(art)}
    for path, size in {ICONS / '32x32.png': 32, ICONS / '128x128.png': 128, ICONS / '128x128@2x.png': 256, ICONS / 'icon.png': 512, ICONS / 'tray-16.png': 16, ICONS / 'tray-24.png': 24, ICONS / 'tray-32.png': 32, BRAND / 'OABC-app-icon.png': 512}.items():
        files[path] = png(scaled(art, size), size)
    for path, body in files.items():
        path.write_bytes(body)
        print(path.relative_to(ROOT), len(body))


if __name__ == '__main__':
    main()
