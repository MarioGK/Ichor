# Ichor Brand & Icon Assets

The **Ichor** mark ("Winged Bloom") pairs forged metallic blade-wings with a translucent three-petal arterial-crimson blood bloom.

## Files

### Vectors (scalable from 16 px favicon to print)

| File | Variant | Background | Primary use |
|---|---|---|---|
| `icon.svg` | Mark only, dark mode | Transparent (for dark grounds) | Browser favicon (`prefers-color-scheme: dark`), sidebar brand mark, inline UI |
| `icon-light.svg` | Mark only, light mode | Transparent (for light grounds) | Browser favicon (`prefers-color-scheme: light`), light-mode docs and pages |
| `icon-mono.svg` | Single-color silhouette (`currentColor`) | Transparent | Monochrome UI chrome, tray icons, SVG masks |
| `wordmark.svg` | Horizontal mark + `ICHOR` wordmark (dark) | Transparent (for dark grounds) | Dark headers, README banners, docs |
| `wordmark-light.svg` | Horizontal mark + `ICHOR` wordmark (light) | Transparent (for light grounds) | Light headers, light docs, print |

### Raster PNGs (PWA, notifications, social, high-res)

| File | Dimensions | Mode | Background | Primary use |
|---|---|---|---|---|
| `app-192.png` | 192 × 192 | RGB | `#000000` | Web app manifest (`purpose: "any"`) |
| `app-512.png` | 512 × 512 | RGB | `#000000` | Web app manifest (`purpose: "any"`), install splash |
| `app-maskable-512.png` | 512 × 512 | RGB | `#000000` | Web app manifest (`purpose: "maskable"`), mark centered inside 64% safe box (well within W3C 80% safe circle) |
| `apple-touch-180.png` | 180 × 180 | RGB | `#000000` | `<link rel="apple-touch-icon" sizes="180x180">` |
| `badge-96.png` | 96 × 96 | RGBA | Transparent | Web Push notification badge (pure `#FFFFFF` silhouette + alpha) |
| `mark-1024.png` | 1024 × 1024 | RGB | `#000000` | High-resolution mark without name |
| `lockup-stacked.png` | 1024 × 1024 | RGB | `#000000` | High-resolution stacked mark + `ICHOR` wordmark (dark) |
| `lockup-horizontal.png` | 1344 × 756 | RGB | `#000000` | Wide hero / OG / README banner lockup (dark) |
| `lockup-light.png` | 1024 × 1024 | RGB | `#FFFFFF` | High-resolution stacked mark + `ICHOR` wordmark (light) |

## Brand Colors (WCAG AA >= 4.5:1 verified)

### Dark ground (`#000000`, card `#0A0B0E`, raised `#13151B`)

| Role | Token / Hex | Contrast on `#000000` | Contrast on `#0A0B0E` | Contrast on `#13151B` | Notes |
|---|---|---|---|---|---|
| **Primary crimson accent (text & buttons)** | `#FF4D5E` | **6.48:1** | **6.07:1** | **5.63:1** | Use `#000000` ink on `#FF4D5E` filled buttons (**6.48:1**) |
| **Crimson hover / bright accent** | `#FF6675` | **7.41:1** | **6.94:1** | **6.44:1** | Hover state for links and primary actions |
| **Arterial core (decorative only)** | `#D41328` | 3.74:1 | 3.51:1 | 3.25:1 | Icon bloom, glows, borders—do not use for body text |
| **Deep oxblood (decorative only)** | `#690512` | 1.32:1 | 1.24:1 | 1.15:1 | Subtle tinted surfaces and shadows |
| **Forged silver primary text** | `#F5F6F8` | **19.5:1** | **18.2:1** | **16.9:1** | Primary foreground ink |
| **Forged silver muted text** | `#9AA3B2` | **8.09:1** | **7.57:1** | **7.02:1** | Secondary text and icons |

### Light ground (`#FFFFFF`, card `#F7F7F9`, raised `#EFEFEF`)

| Role | Token / Hex | Contrast on `#FFFFFF` | Contrast on `#F7F7F9` | Contrast on `#EFEFEF` | Notes |
|---|---|---|---|---|---|
| **Primary crimson accent (text & buttons)** | `#B80F24` | **6.71:1** | **6.27:1** | **5.83:1** | Use `#FFFFFF` ink on `#B80F24` filled buttons (**6.71:1**) |
| **Crimson hover / active accent** | `#9E0B1D` | **8.34:1** | **7.79:1** | **7.25:1** | Hover/pressed state on light grounds |
| **Obsidian primary text** | `#111318` | **18.7:1** | **17.4:1** | **16.2:1** | Primary foreground ink |
| **Obsidian steel secondary text** | `#4E5869` | **7.18:1** | **6.71:1** | **6.23:1** | Secondary text and borders |

### CSS custom properties reference

```css
/* Dark mode */
--accent: #ff4d5e;
--accent-hover: #ff6675;
--accent-ink: #000000;

/* Light mode */
--accent-light: #b80f24;
--accent-light-hover: #9e0b1d;
--accent-light-ink: #ffffff;
```

## Usage Guidelines

1. **Favicon & HTML head:**
   ```html
   <link rel="icon" href="/ichor/icon.svg" type="image/svg+xml" media="(prefers-color-scheme: dark)">
   <link rel="icon" href="/ichor/icon-light.svg" type="image/svg+xml" media="(prefers-color-scheme: light)">
   <link rel="apple-touch-icon" sizes="180x180" href="/ichor/apple-touch-180.png">
   ```
2. **Web App Manifest (`app.webmanifest`):**
   ```json
   "icons": [
     { "src": "/ichor/app-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any" },
     { "src": "/ichor/app-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any" },
     { "src": "/ichor/app-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
   ]
   ```
3. **Push notifications:** Pass `/ichor/badge-96.png` as `badge` and `/ichor/app-192.png` as `icon`.
4. **Clear space:** Maintain at least 12% padding around the outer wingtips (`icon.svg` already includes ~14% built-in safe margin on its `512 × 512` viewBox).
5. **Do not:** Stretch the aspect ratio, recolor the blood bloom to blue/cyan, or place `icon.svg` (light silver wings) on a white background—use `icon-light.svg` on light surfaces.
