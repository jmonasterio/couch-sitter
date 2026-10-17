# Icons

`icon.svg` is the master artwork (a sofa on the manifest's `#2c3e50`). Every
other file in here — plus `/favicon.ico` at the repo root — is generated from
the same rectangle coordinates by `scripts/make-icons.py` (Pillow only, no SVG
rasterizer needed):

```sh
python scripts/make-icons.py
```

| File | Purpose |
| --- | --- |
| `icon.svg` | `<link rel="icon" type="image/svg+xml">`, manifest `sizes: any` |
| `icon-{32,72,96,128,144,152,192,384,512}.png` | manifest `purpose: any`, apple-touch |
| `icon-maskable-{192,512}.png` | manifest `purpose: maskable` — glyph inset to 72% for the circular crop |
| `../favicon.ico` | 16/32/48 frames, for the implicit `/favicon.ico` request |

## Editing

Change geometry in **both** `icon.svg` and the `COUCH` list in
`scripts/make-icons.py`, then re-run the script. The dark notches either side
of the seat cushion are load-bearing: without them the silhouette collapses
into a featureless slab below ~32px.

## Why `favicon.ico` must be a real file

`wrangler.toml` sets `pages_build_output_dir = "."`, so an unknown path is
answered with `index.html` — a missing icon returns **200 `text/html`** rather
than 404. The browser can't decode it, silently falls back, and paints a stale
cached icon for the origin (this is exactly how the icons went missing
unnoticed). After changing icons, hard-reload: `sw.js` runtime-caches
responses, so a stale HTML-bodied `.png` can survive in the SW cache.
