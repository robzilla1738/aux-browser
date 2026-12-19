# Aux brand files

The Aux name, the arch logo and the app icon are Aux's marks. [TRADEMARKS.md](../../TRADEMARKS.md) says how they may be used; the Apache License doesn't cover them.

`arch-mark.svg` is the logo and the source of every other file here: a 1024 × 1024 viewBox, two paths in a `scale(12.8)` group with an 80 × 80 clip. Nothing is traced, cropped or reshaped. [inventory.json](inventory.json) pins the mark, each derived file and where the build uses it.

| File | What it is |
| --- | --- |
| `aux-mark-white.svg` | The mark itself, byte for byte. |
| `aux-mark-dark.svg`, `aux-mark-current.svg` | The mark with a dark or `currentColor` fill. Only the fill changes. |
| `aux-mark-white.png` | The whole transparent 1024 px canvas, rasterized. Its margins stay as drawn. |
| `MenuBarIcon.png`, `MenuBarIcon@2x.png` | 16 and 32 px white template images for the Computer Use helper's menu bar item. |
| `aux-icon-1024.png` | The default app icon (Aurora on obsidian) on Apple's macOS grid. |
| `Aux.iconset/`, `Aux.icns` | Sizes of `aux-icon-1024.png` and the ICNS built from them. |
| `extension/favicon-*.png`, `slipstream-white.png`, `icon-rim.html` | The extension's favicons, the Slipstream mark and the icon rim study. |

## Regenerate

Run from the repository root after `pnpm run setup`. Pages are rendered in Chromium's guarded headless shell ([screenshot.mjs](../../scripts/lib/screenshot.mjs); set `AUX_HEADLESS_SHELL` or run `npx playwright install chromium-headless-shell`). Scripts that change Chromium files write them into [chromium/tree](../../chromium/tree) with [stage.py](../../chromium/stage.py) and need a Chromium checkout or clone with the pinned commits as `--source`.

```sh
python3 scripts/prepare-aux-artwork.py                      # SVG variants, white raster, menu bar images
python3 scripts/make-app-icons.py --source $src             # app icons from assets/app-icons/render.html (needs Xcode)
node scripts/make-icon.mjs                                  # Aux.iconset and Aux.icns from aux-icon-1024.png
python3 scripts/prepare-product-logos.py --source $src      # Chromium's product logo and favicon
node scripts/make-cursor-mark.mjs                           # the Computer Use helper's cursor path
node scripts/make-native-lucide-icons.mjs                   # the native Lucide icon tables
node scripts/record-aux-brand.mjs                           # inventory.json
python3 scripts/make-dmg-background.py                      # assets/dmg/background.png and @2x from background.html
```

`make-app-icons.py` also writes the Settings previews in `apps/agent-extension/src/assets/app-icons` and runs `make-icon.mjs` and `record-aux-brand.mjs`. Rasters depend on the renderer's anti-aliasing and the Mac's fonts, so a different Chrome or macOS release can change edge and text pixels; the committed files are the ones Aux ships. `make-cursor-mark.mjs --check` and `make-native-lucide-icons.mjs --check` compare their outputs with the tree, and `scripts/lib/generated-sources.test.mjs` runs both.

The extension's art and sounds have their own generators: [make-extension-art.mjs](../../scripts/make-extension-art.mjs) draws `assets/extension-art` from `scenes.html`, and [make-extension-sounds.py](../../scripts/make-extension-sounds.py) synthesizes `assets/extension-sounds`. The built-in skill icons are not committed: the build's `web` step draws them with [make-skill-icons.mjs](../../scripts/make-skill-icons.mjs).
