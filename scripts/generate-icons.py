"""
Generate real 16x16, 48x48, and 128x128 PNG icons for the Air Mouse Chrome extension
using only Python's standard library (zlib + struct).
"""

import math
import os
import struct
import zlib

SIZES = (16, 48, 128)
OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "extension", "icons")


def png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def write_png(path: str, size: int, rgba_rows: list[bytes]) -> None:
    raw = b"".join(b"\x00" + row for row in rgba_rows)
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", ihdr)
        + png_chunk(b"IDAT", zlib.compress(raw, level=9))
        + png_chunk(b"IEND", b"")
    )
    with open(path, "wb") as f:
        f.write(png)


def render_icon(size: int) -> list[bytes]:
    rows: list[bytes] = []
    half = (size - 1) / 2.0
    radius = size * 0.46
    corner = size * 0.24

    for y in range(size):
        row = bytearray()
        for x in range(size):
            dx = x - half
            dy = y - half
            dist = math.hypot(dx, dy)

            # Rounded square badge SDF
            qx = abs(dx) - (half - corner)
            qy = abs(dy) - (half - corner)
            box_sdf = math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - corner

            if box_sdf > 0.6:
                row.extend((0, 0, 0, 0))
                continue

            alpha = int(max(0.0, min(1.0, 0.6 - box_sdf)) * 255)

            # Base gradient: deep navy -> vivid sky blue
            t = max(0.0, min(1.0, (x + y) / (2.0 * size)))
            r = int(14 + (2 - 14) * t)
            g = int(34 + (132 - 34) * t)
            b = int(74 + (199 - 74) * t)

            # Outer glowing reticle ring
            ring_r = radius * 0.64
            ring_w = max(1.15, size * 0.075)
            if abs(dist - ring_r) <= ring_w:
                blend = 1.0 - abs(dist - ring_r) / ring_w
                r = int(r + (56 - r) * blend)
                g = int(g + (219 - g) * blend)
                b = int(b + (248 - b) * blend)

            # Crisp white pointer dot in center
            dot_r = radius * 0.26
            if dist <= dot_r:
                r, g, b = 248, 252, 255
            elif dist <= dot_r + 1.2:
                blend = max(0.0, 1.0 - (dist - dot_r) / 1.2)
                r = int(r + (248 - r) * blend)
                g = int(g + (252 - g) * blend)
                b = int(b + (255 - b) * blend)

            row.extend((r, g, b, alpha))
        rows.append(bytes(row))
    return rows


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in SIZES:
        out_path = os.path.join(OUT_DIR, f"icon-{size}.png")
        write_png(out_path, size, render_icon(size))
        print(f"Generated {out_path} ({size}x{size})")


if __name__ == "__main__":
    main()

