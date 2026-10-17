#!/usr/bin/env python3
"""Rasterize the couch-sitter icon set from the geometry in icons/icon.svg.

The SVG is the master; this script mirrors its coordinates (a 512x512 view
box) so PNG output and vector output cannot drift in shape, only in format.
No SVG rasterizer is required (no cairo/rsvg dependency) — the artwork is
seven rounded rectangles, drawn here directly with Pillow at 4x and
downsampled, which gives cleaner edges than most rasterizers at 72px.

Usage:  python scripts/make-icons.py
Output: icons/icon-{size}.png, icons/icon-maskable-{size}.png, favicon.ico
"""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
ICONS = ROOT / "icons"

BG = "#2c3e50"          # manifest theme_color / background_color
FG = "#f8fafc"
SS = 4                  # supersample factor

# Geometry in the 512-unit space of icons/icon.svg: (x0, y0, x1, y1, radius).
# The two dark notches flanking the cushion are what make this read as a sofa
# rather than a slab at 16px — do not close them up.
COUCH = [
    (41, 122, 471, 222, 40),    # backrest, full width
    (41, 232, 123, 352, 30),    # left arm, rises above the cushion
    (389, 232, 471, 352, 30),   # right arm
    (141, 248, 371, 352, 28),   # seat cushion
    (41, 338, 471, 372, 16),    # base rail, ties arms + cushion together
    (62, 368, 112, 412, 14),    # left foot
    (400, 368, 450, 412, 14),   # right foot
]
CORNER = 92                     # background corner radius (non-maskable)

# Standard icons are edge-to-edge; maskable icons must survive an aggressive
# circular crop, so the glyph is scaled into the 80%-diameter safe area.
STANDARD_SIZES = [32, 72, 96, 128, 144, 152, 192, 384, 512]
MASKABLE_SIZES = [192, 512]
MASKABLE_SCALE = 0.72
FAVICON_SIZES = [16, 32, 48]


def render(size: int, *, maskable: bool) -> Image.Image:
    """Draw one icon at `size` px, supersampled then reduced."""
    px = size * SS
    k = px / 512
    img = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    if maskable:
        d.rectangle((0, 0, px, px), fill=BG)
        scale, offset = MASKABLE_SCALE, (1 - MASKABLE_SCALE) * 256
    else:
        d.rounded_rectangle((0, 0, px - 1, px - 1), radius=CORNER * k, fill=BG)
        scale, offset = 1.0, 0.0

    for x0, y0, x1, y1, r in COUCH:
        box = [(v * scale + offset) * k for v in (x0, y0, x1, y1)]
        d.rounded_rectangle(box, radius=r * scale * k, fill=FG)

    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    ICONS.mkdir(exist_ok=True)
    written = []

    for size in STANDARD_SIZES:
        path = ICONS / f"icon-{size}x{size}.png"
        render(size, maskable=False).save(path, "PNG", optimize=True)
        written.append(path)

    for size in MASKABLE_SIZES:
        path = ICONS / f"icon-maskable-{size}x{size}.png"
        render(size, maskable=True).save(path, "PNG", optimize=True)
        written.append(path)

    # Chrome requests /favicon.ico implicitly; without a real file the SPA
    # fallback answers it with index.html and the tab shows a stale icon.
    ico = ROOT / "favicon.ico"
    render(64, maskable=False).save(
        ico, "ICO", sizes=[(s, s) for s in FAVICON_SIZES]
    )
    written.append(ico)

    for path in written:
        print(f"{path.relative_to(ROOT).as_posix():40} {path.stat().st_size:>7} B")


if __name__ == "__main__":
    main()
