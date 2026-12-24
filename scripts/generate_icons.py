#!/usr/bin/env python3
"""Generate crisp RGBA PNG icons for X Link Radar using pure stdlib."""

import math
import pathlib
import struct
import zlib


def make_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def encode_png(width: int, height: int, rgba_bytes: bytes) -> bytes:
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        raw.extend(rgba_bytes[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=9)
    return (
        b"\x89PNG\r\n\x1a\n"
        + make_chunk(b"IHDR", ihdr)
        + make_chunk(b"IDAT", idat)
        + make_chunk(b"IEND", b"")
    )


def rounded_rect_sdf(px: float, py: float, cx: float, cy: float, half: float, radius: float) -> float:
    dx = abs(px - cx) - (half - radius)
    dy = abs(py - cy) - (half - radius)
    ox = max(dx, 0.0)
    oy = max(dy, 0.0)
    return math.hypot(ox, oy) + min(max(dx, dy), 0.0) - radius


def point_in_triangle(px: float, py: float, a, b, c) -> bool:
    def sign(p1, p2, p3):
        return (p1[0] - p3[0]) * (p2[1] - p3[1]) - (p2[0] - p3[0]) * (p1[1] - p3[1])

    d1 = sign((px, py), a, b)
    d2 = sign((px, py), b, c)
    d3 = sign((px, py), c, a)
    has_neg = (d1 < 0) or (d2 < 0) or (d3 < 0)
    has_pos = (d1 > 0) or (d2 > 0) or (d3 > 0)
    return not (has_neg and has_pos)


def sample_pixel(u: float, v: float):
    bg_d = rounded_rect_sdf(u, v, 0.5, 0.5, 0.46, 0.22)
    if bg_d > 0.0:
        return (0.0, 0.0, 0.0, 0.0)

    grad = max(0.0, min(1.0, v * 0.85 + u * 0.15))
    r = (224 * (1 - grad) + 190 * grad) / 255.0
    g = (128 * (1 - grad) + 89 * grad) / 255.0
    b = (94 * (1 - grad) + 60 * grad) / 255.0

    if -0.028 < bg_d <= 0.0:
        r = min(1.0, r + 0.09)
        g = min(1.0, g + 0.08)
        b = min(1.0, b + 0.07)

    cx, cy = 0.5, 0.52
    rad = math.hypot(u - cx, v - cy)
    ang = math.atan2(v - cy, u - cx)
    in_arc_1 = abs(rad - 0.30) < 0.026 and (-2.6 < ang < -1.15 or 0.45 < ang < 1.95)
    in_arc_2 = abs(rad - 0.40) < 0.020 and (-2.45 < ang < -1.35 or 0.60 < ang < 1.75)

    white_alpha = 0.0
    if in_arc_1:
        white_alpha = max(white_alpha, 0.52)
    if in_arc_2:
        white_alpha = max(white_alpha, 0.30)

    t1 = ((0.56, 0.18), (0.31, 0.54), (0.50, 0.54))
    t2 = ((0.44, 0.82), (0.69, 0.46), (0.50, 0.46))
    if point_in_triangle(u, v, *t1) or point_in_triangle(u, v, *t2):
        white_alpha = 1.0

    if math.hypot(u - 0.74, v - 0.27) < 0.055:
        white_alpha = max(white_alpha, 0.92)

    if white_alpha > 0.0:
        r = r * (1.0 - white_alpha) + 1.0 * white_alpha
        g = g * (1.0 - white_alpha) + 0.98 * white_alpha
        b = b * (1.0 - white_alpha) + 0.96 * white_alpha

    return (r, g, b, 1.0)


def render_icon(size: int, samples: int = 4) -> bytes:
    buf = bytearray(size * size * 4)
    inv = 1.0 / (samples * samples)
    idx = 0
    for y in range(size):
        for x in range(size):
            ar = ag = ab = aa = 0.0
            for sy in range(samples):
                for sx in range(samples):
                    u = (x + (sx + 0.5) / samples) / size
                    v = (y + (sy + 0.5) / samples) / size
                    sr, sg, sb, sa = sample_pixel(u, v)
                    ar += sr * sa
                    ag += sg * sa
                    ab += sb * sa
                    aa += sa
            aa *= inv
            if aa > 0.0:
                cr = int(round(max(0.0, min(1.0, (ar * inv) / aa)) * 255))
                cg = int(round(max(0.0, min(1.0, (ag * inv) / aa)) * 255))
                cb = int(round(max(0.0, min(1.0, (ab * inv) / aa)) * 255))
                ca = int(round(max(0.0, min(1.0, aa)) * 255))
            else:
                cr = cg = cb = ca = 0
            buf[idx] = cr
            buf[idx + 1] = cg
            buf[idx + 2] = cb
            buf[idx + 3] = ca
            idx += 4
    return encode_png(size, size, bytes(buf))


def main() -> None:
    root = pathlib.Path(__file__).resolve().parent.parent
    icons_dir = root / "extension" / "icons"
    icons_dir.mkdir(parents=True, exist_ok=True)
    for size in (16, 48, 128):
        out_path = icons_dir / f"icon{size}.png"
        out_path.write_bytes(render_icon(size))
        print(f"Generated {out_path} ({out_path.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
