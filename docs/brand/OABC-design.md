# OABC — Orca Agentic Bot Console

Logo design guide (repository copy of the owner kit, updated for the approved
`#FF5C16` accent).

> **Disclaimer:** OABC is an unofficial, independent community companion tool
> for Orca and is not affiliated with, endorsed by, or sponsored by StablyAI.

## Concept

- **O = Orca ring.** A thick ring sits behind the letters. A dorsal fin rises from its top right, like an orca breaking the surface.
- **ABC in front.** Bold letters sit in the centre of the ring. A halo in the background colour cuts the ring where the letters cross it, so the letters stay readable.
- **Agent node.** The ring has a gap at the lower right, and an accent dot fills it. The dot stands for the bot: a live node or signal.
- **Full name below.** ORCA AGENTIC BOT CONSOLE is set in widely spaced capitals with a short accent bar underneath.

## Files

| File | Use |
|---|---|
| `OABC-logo-light.svg` / `.png` | Primary logo. Transparent background, for white or light surfaces |
| `OABC-logo-dark.svg` / `.png` | Reverse logo on Deep Ink, for dark surfaces |
| `OABC-app-icon.svg` / `.png` | App icon, 512×512 with rounded corners (radius 116) |

The text in every SVG has been converted to outlines, so no font needs to be installed. The PNGs are exported at 3× (light/dark) and 512 px (icon).

## Colours

| Name | Hex | Role |
|---|---|---|
| Deep Ink | `#0A1628` | Ring, fin, letters (light version); background (dark version) |
| White | `#FFFFFF` | Background (light version); ring, fin, letters (dark version) |
| OABC Orange | `#FF5C16` | Agent dot and accent bar only (approved OABC accent, replacing Orca Teal `#14B8A6`) |

Use only the approved orange accent. The earlier alternative accent trials
(Blue `#2563EB`, Orange `#F97316`, Rose `#E11D48`) are not part of the shipped
identity.

## Typography

- **Typeface:** Space Grotesk (Google Fonts, SIL Open Font License 1.1)
- **ABC monogram:** Bold 700, tracking −2%
- **Full name:** SemiBold 600, all caps, tracking +26%

The logo mark ships as outlines and does not require the font at render time.
The repository also ships the Space Grotesk variable font and its SIL OFL notice
for tools and future branded material; see `public/assets/fonts/`.

## Construction (320 × 340 unit grid for the mark)

- Ring centre (160, 190), radius 120, stroke 28
- Ring gap ≈ 26°, from about 24° to 50° clockwise from 3 o'clock
- Agent dot centre (256, 262), radius 13, in the accent colour
- Fin based on the top right of the ring, tip at (214, 2)
- ABC is centred in the ring at 112 units, with a 12-unit halo in the background colour
- In the full logo the name sits about 180 units below the ring centre, with the 56 × 4 accent bar under it

## Usage

- **Clear space:** keep at least the height of the letter "A" clear on every side.
- **Minimum size:** full logo 160 px wide; mark only (ring + ABC) 32 px; below that, use the app icon.
- **Backgrounds:** use the light version on white or light grey and the dark version on Deep Ink or dark photos. On a busy image, put the logo on a solid panel.

### Don't

- Stretch, skew or rotate the logo
- Change the ring's thickness or remove the fin
- Put the accent colour on the letters or the ring
- Place the logo on a gradient or a colour with low contrast
- Re-typeset the name in another font

## Repository integration

Source of truth: the owner kit and the owner-accepted P1 Wednesday round-2
mocks (`P1/wednesday/r2/`). Only the agent dot and the accent bar changed, from
`#14B8A6` to `#FF5C16`; shape, other colours, type outlines and proportions are
unchanged.

| Output | Location | Notes |
|---|---|---|
| Light / dark logo | `public/assets/brand/OABC-logo-{light,dark}.svg` and `.png` | PNG at 3× (1680 × 1320) |
| App icon | `public/assets/brand/OABC-app-icon.svg` and `.png` | 512 × 512 PNG, the pixel orca from `public/next/logo.js` |
| Web favicon | `public/favicon.ico` | 32 × 32 single-image ICO drawn with `OABC-app-icon.png` (see below) |
| Splash backdrop | `public/assets/brand/OABC-splash-{light,dark}.svg` and `.png` | 1280 × 800, pixel orca at 306 px (6 px per dot) with the accent bar |
| Windows app / installer icon | `src-tauri/icons/icon.ico` | 16/24/32/48/64/128/256 px |
| Windows PNG icon set | `src-tauri/icons/icon.png`, `32x32.png`, `128x128.png`, `128x128@2x.png` | 512/32/128/256 px |
| Tray icons | `src-tauri/icons/tray-{16,24,32}.png` | transparent PNG per DPI, drawn dot for dot at each size |
| GitHub social preview | `docs/brand/github-social-preview.png` | 1280 × 640, pixel orca at 408 px (8 px per dot) on Deep Ink with the accent bar |
| Space Grotesk variable font | `public/assets/fonts/SpaceGrotesk-VariableFont_wght.ttf` | Google Fonts `ofl/spacegrotesk` |
| Font licence | `public/assets/fonts/SpaceGrotesk-OFL.txt` | SIL OFL 1.1 |
| Chakra Petch 500/600/700 (new page only) | `public/assets/fonts/ChakraPetch-{Medium,SemiBold,Bold}.ttf`, `ChakraPetch-OFL.txt` | Google Fonts `ofl/chakrapetch`, SIL OFL 1.1 |

Font provenance: Google Fonts repository path `ofl/spacegrotesk`, file
`SpaceGrotesk[wght].ttf` (variable weight 300–700), last upstream change
`2861cb7b12f90c0a294a12ed666e381e2211872f` (2020-10-09), copyright 2020 The
Space Grotesk Project Authors, licensed under SIL OFL 1.1. The exact downloaded
bytes are shipped unchanged in `public/assets/fonts/`.

## Web favicon provenance (P5)

`public/favicon.ico` is derived from the approved OABC brand asset
`public/assets/brand/OABC-app-icon.png`, not from unrelated artwork:

- Artwork: the original pixel orca curled into an O, in `public/next/logo.js`
  (24 and 48 dot versions). `tools/oabc-icons.py` draws every size from it.
- Source: `public/assets/brand/OABC-app-icon.png`, 512 × 512 PNG, SHA-256
  `c2a91aef016e0d37e6384807c3f23948b4fe8187ee2572dc483f440b1041d470`.
- Output: a single-entry 32 × 32 32-bit BGRA ICO, SHA-256
  `6bccde8b37f79e0ce1c6f8d5518e7d322acd2634fddfe9e940cbf9e9bb3ad314`.
- It replaces the earlier "ABC in a ring" icon. The light and dark logos
  still show that earlier mark and are used by the previous page only.

## License, ownership and disclaimer

The owner confirmed and granted public distribution of the OABC brand asset
set and all of its derivatives in this repository, including the SVGs, PNG
exports, desktop/tray icons, social preview, `public/favicon.ico`, and any
modified or generated versions, under the MIT License (see `LICENSE`). This
permission covers the OABC brand assets and use of the OABC mark in this
project; it does not grant rights to the Orca name or any third-party
trademark.

OABC is an unofficial, independent community companion tool for Orca and is
not affiliated with, endorsed by, or sponsored by StablyAI.
