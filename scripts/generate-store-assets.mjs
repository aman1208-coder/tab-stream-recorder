import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const ICONS_DIR = path.join(ROOT_DIR, "icons");
const STORE_ASSETS_DIR = path.join(ROOT_DIR, "store-assets");

/**
 * Clamp a numeric value into `[min, max]`.
 * @param {number} val
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(val, min, max) {
  return val < min ? min : val > max ? max : val;
}

/**
 * Signed distance from point `(px, py)` to an axis-aligned rounded rectangle
 * centered at `(cx, cy)` with half-extents `(hw, hh)` and corner radius `r`.
 */
function sdRoundedBox(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inDist = Math.min(Math.max(qx, qy), 0);
  return outDist + inDist - r;
}

/**
 * Signed distance from point `(px, py)` to a circle at `(cx, cy)` of radius `r`.
 */
function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}

/**
 * Alpha blend foreground `(fr, fg, fb, fa)` (`0..1` alpha) onto pixel `idx` of `png.data`.
 */
function blendPixel(data, idx, fr, fg, fb, fa) {
  if (fa <= 0) {
    return;
  }
  const srcA = clamp(fa, 0, 1);
  const dstA = data[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) {
    return;
  }
  const dstR = data[idx];
  const dstG = data[idx + 1];
  const dstB = data[idx + 2];

  data[idx] = Math.round((fr * srcA + dstR * dstA * (1 - srcA)) / outA);
  data[idx + 1] = Math.round((fg * srcA + dstG * dstA * (1 - srcA)) / outA);
  data[idx + 2] = Math.round((fb * srcA + dstB * dstA * (1 - srcA)) / outA);
  data[idx + 3] = Math.round(outA * 255);
}

/**
 * Draw a filled anti-aliased rounded rectangle onto `png`.
 */
function fillRoundedRect(png, x, y, w, h, radius, r, g, b, alpha = 1) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const hw = w / 2;
  const hh = h / 2;
  const minX = Math.max(0, Math.floor(x - 2));
  const maxX = Math.min(png.width - 1, Math.ceil(x + w + 2));
  const minY = Math.max(0, Math.floor(y - 2));
  const maxY = Math.min(png.height - 1, Math.ceil(y + h + 2));

  for (let py = minY; py <= maxY; py += 1) {
    for (let px = minX; px <= maxX; px += 1) {
      const dist = sdRoundedBox(px + 0.5, py + 0.5, cx, cy, hw, hh, radius);
      const cov = clamp(0.5 - dist, 0, 1);
      if (cov > 0) {
        const idx = (png.width * py + px) << 2;
        blendPixel(png.data, idx, r, g, b, cov * alpha);
      }
    }
  }
}

/**
 * Draw an anti-aliased rounded rectangle border stroke onto `png`.
 */
function strokeRoundedRect(png, x, y, w, h, radius, thickness, r, g, b, alpha = 1) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const hw = w / 2;
  const hh = h / 2;
  const halfT = thickness / 2;
  const minX = Math.max(0, Math.floor(x - thickness - 2));
  const maxX = Math.min(png.width - 1, Math.ceil(x + w + thickness + 2));
  const minY = Math.max(0, Math.floor(y - thickness - 2));
  const maxY = Math.min(png.height - 1, Math.ceil(y + h + thickness + 2));

  for (let py = minY; py <= maxY; py += 1) {
    for (let px = minX; px <= maxX; px += 1) {
      const dist = Math.abs(sdRoundedBox(px + 0.5, py + 0.5, cx, cy, hw, hh, radius)) - halfT;
      const cov = clamp(0.5 - dist, 0, 1);
      if (cov > 0) {
        const idx = (png.width * py + px) << 2;
        blendPixel(png.data, idx, r, g, b, cov * alpha);
      }
    }
  }
}

/**
 * Draw a filled anti-aliased circle onto `png`.
 */
function fillCircle(png, cx, cy, radius, r, g, b, alpha = 1) {
  const minX = Math.max(0, Math.floor(cx - radius - 2));
  const maxX = Math.min(png.width - 1, Math.ceil(cx + radius + 2));
  const minY = Math.max(0, Math.floor(cy - radius - 2));
  const maxY = Math.min(png.height - 1, Math.ceil(cy + radius + 2));

  for (let py = minY; py <= maxY; py += 1) {
    for (let px = minX; px <= maxX; px += 1) {
      const dist = sdCircle(px + 0.5, py + 0.5, cx, cy, radius);
      const cov = clamp(0.5 - dist, 0, 1);
      if (cov > 0) {
        const idx = (png.width * py + px) << 2;
        blendPixel(png.data, idx, r, g, b, cov * alpha);
      }
    }
  }
}

/**
 * Draw an anti-aliased ring stroke onto `png`.
 */
function strokeCircle(png, cx, cy, radius, thickness, r, g, b, alpha = 1) {
  const halfT = thickness / 2;
  const minX = Math.max(0, Math.floor(cx - radius - thickness - 2));
  const maxX = Math.min(png.width - 1, Math.ceil(cx + radius + thickness + 2));
  const minY = Math.max(0, Math.floor(cy - radius - thickness - 2));
  const maxY = Math.min(png.height - 1, Math.ceil(cy + radius + thickness + 2));

  for (let py = minY; py <= maxY; py += 1) {
    for (let px = minX; px <= maxX; px += 1) {
      const dist = Math.abs(sdCircle(px + 0.5, py + 0.5, cx, cy, radius)) - halfT;
      const cov = clamp(0.5 - dist, 0, 1);
      if (cov > 0) {
        const idx = (png.width * py + px) << 2;
        blendPixel(png.data, idx, r, g, b, cov * alpha);
      }
    }
  }
}

/**
 * Generate a crisp anti-aliased record icon at `size x size`.
 * @param {number} size
 * @returns {Buffer}
 */
function generateIconPng(size) {
  const png = new PNG({ width: size, height: size });
  const center = size / 2;
  const pad = size * 0.0625;
  const boxSize = size - pad * 2;
  const cornerRadius = size * 0.23;

  // Dark-slate rounded squircle base for contrast on both light and dark browser toolbars
  fillRoundedRect(png, pad, pad, boxSize, boxSize, cornerRadius, 22, 27, 34, 1);
  strokeRoundedRect(
    png,
    pad + 0.5,
    pad + 0.5,
    boxSize - 1,
    boxSize - 1,
    Math.max(1, cornerRadius - 0.5),
    Math.max(1, size * 0.03),
    56,
    66,
    78,
    0.9
  );

  // Subtle outer light ring
  const ringRadius = size * 0.31;
  const ringThickness = Math.max(1.15, size * 0.055);
  strokeCircle(png, center, center, ringRadius, ringThickness, 240, 246, 252, 0.92);

  // Core crimson record circle (#D93025)
  const coreRadius = size * 0.2;
  fillCircle(png, center, center, coreRadius, 217, 48, 37, 1);

  // Subtle specular highlight inside record core on 48px+ icons
  if (size >= 48) {
    fillCircle(
      png,
      center - coreRadius * 0.25,
      center - coreRadius * 0.25,
      coreRadius * 0.35,
      255,
      120,
      110,
      0.28
    );
  }

  return PNG.sync.write(png);
}

/**
 * Generate the 1280x800 promotional store banner (`store-assets/promo-1280x800.png`).
 * Features a dark-slate background, ambient crimson/amber glow, red record badge,
 * audio mixing waveform bars, and a geometric vector-style browser + extension popup UI frame.
 *
 * @returns {Buffer}
 */
function generatePromoBannerPng() {
  const width = 1280;
  const height = 800;
  const png = new PNG({ width, height });

  // 1. Dark-slate gradient background with soft radial crimson & amber ambient glow
  for (let y = 0; y < height; y += 1) {
    const ny = y / height;
    for (let x = 0; x < width; x += 1) {
      const nx = x / width;
      const idx = (width * y + x) << 2;

      let r = 13 + nx * 8 + ny * 7;
      let g = 17 + nx * 9 + ny * 9;
      let b = 23 + nx * 12 + ny * 14;

      // Ambient crimson glow behind left badge & right recorder frame
      const dRed = Math.hypot(x - 310, y - 340) / 420;
      if (dRed < 1) {
        const glow = (1 - dRed) * (1 - dRed) * 0.24;
        r += 217 * glow;
        g += 48 * glow;
        b += 37 * glow;
      }

      const dCard = Math.hypot(x - 860, y - 410) / 480;
      if (dCard < 1) {
        const glow = (1 - dCard) * (1 - dCard) * 0.14;
        r += 217 * glow;
        g += 85 * glow;
        b += 45 * glow;
      }

      png.data[idx] = Math.round(clamp(r, 0, 255));
      png.data[idx + 1] = Math.round(clamp(g, 0, 255));
      png.data[idx + 2] = Math.round(clamp(b, 0, 255));
      png.data[idx + 3] = 255;
    }
  }

  // 2. Left Hero Brand Emblem & Audio Waveform Showcase
  fillRoundedRect(png, 96, 140, 148, 148, 34, 22, 27, 34, 1);
  strokeRoundedRect(png, 96, 140, 148, 148, 34, 2.5, 68, 78, 92, 1);
  strokeCircle(png, 170, 214, 46, 8, 240, 246, 252, 0.95);
  fillCircle(png, 170, 214, 30, 217, 48, 37, 1);
  fillCircle(png, 162, 206, 10, 255, 130, 120, 0.3);

  // Live REC pill next to hero emblem
  fillRoundedRect(png, 266, 188, 118, 44, 22, 217, 48, 37, 0.18);
  strokeRoundedRect(png, 266, 188, 118, 44, 22, 2, 217, 48, 37, 0.9);
  fillCircle(png, 294, 210, 8, 217, 48, 37, 1);
  fillRoundedRect(png, 314, 204, 50, 12, 6, 240, 246, 252, 0.92);

  // Geometric typographic headline & subtitle blocks
  fillRoundedRect(png, 96, 326, 360, 24, 12, 240, 246, 252, 0.95);
  fillRoundedRect(png, 96, 366, 280, 24, 12, 201, 209, 217, 0.78);
  fillRoundedRect(png, 96, 412, 330, 12, 6, 139, 148, 158, 0.55);
  fillRoundedRect(png, 96, 434, 290, 12, 6, 139, 148, 158, 0.45);

  // Tab + Microphone Web Audio Mixing Waveform Visualizer Card
  fillRoundedRect(png, 96, 484, 368, 112, 16, 22, 27, 34, 0.95);
  strokeRoundedRect(png, 96, 484, 368, 112, 16, 1.5, 48, 54, 61, 1);
  const waveHeights = [22, 38, 56, 34, 64, 48, 26, 58, 70, 44, 30, 62, 50, 36, 54, 28, 42, 24];
  for (let i = 0; i < waveHeights.length; i += 1) {
    const barH = waveHeights[i];
    const bx = 122 + i * 18;
    const by = 540 - barH / 2;
    const isAccent = i % 3 === 0;
    const isAmber = i % 5 === 2;
    if (isAccent) {
      fillRoundedRect(png, bx, by, 8, barH, 4, 217, 48, 37, 0.95);
    } else if (isAmber) {
      fillRoundedRect(png, bx, by, 8, barH, 4, 249, 171, 0, 0.92);
    } else {
      fillRoundedRect(png, bx, by, 8, barH, 4, 139, 148, 158, 0.65);
    }
  }

  // Feature chips row (OPFS Disk Stream / Pause & Resume / Multi-Tab)
  fillRoundedRect(png, 96, 620, 112, 34, 17, 33, 38, 45, 1);
  strokeRoundedRect(png, 96, 620, 112, 34, 17, 1.5, 217, 48, 37, 0.8);
  fillRoundedRect(png, 118, 632, 68, 10, 5, 230, 237, 243, 0.85);

  fillRoundedRect(png, 220, 620, 116, 34, 17, 33, 38, 45, 1);
  strokeRoundedRect(png, 220, 620, 116, 34, 17, 1.5, 249, 171, 0, 0.85);
  fillRoundedRect(png, 242, 632, 72, 10, 5, 249, 171, 0, 0.9);

  fillRoundedRect(png, 348, 620, 116, 34, 17, 33, 38, 45, 1);
  strokeRoundedRect(png, 348, 620, 116, 34, 17, 1.5, 88, 166, 255, 0.75);
  fillRoundedRect(png, 370, 632, 72, 10, 5, 201, 209, 217, 0.85);

  // 3. Right Geometric Browser Window Frame
  const winX = 524;
  const winY = 116;
  const winW = 660;
  const winH = 540;

  // Drop shadow
  fillRoundedRect(png, winX + 10, winY + 14, winW, winH, 20, 0, 0, 0, 0.42);
  // Browser shell
  fillRoundedRect(png, winX, winY, winW, winH, 18, 22, 27, 34, 1);
  strokeRoundedRect(png, winX, winY, winW, winH, 18, 2, 48, 54, 61, 1);

  // Window titlebar & traffic lights
  fillCircle(png, winX + 28, winY + 26, 6.5, 255, 95, 86, 1);
  fillCircle(png, winX + 50, winY + 26, 6.5, 255, 189, 46, 1);
  fillCircle(png, winX + 72, winY + 26, 6.5, 39, 201, 63, 1);

  // URL / Tab bar
  fillRoundedRect(png, winX + 104, winY + 13, 430, 26, 8, 13, 17, 23, 1);
  strokeRoundedRect(png, winX + 104, winY + 13, 430, 26, 8, 1, 48, 54, 61, 1);
  fillRoundedRect(png, winX + 120, winY + 22, 180, 8, 4, 139, 148, 158, 0.65);

  // Extension toolbar badge icon in top-right of browser bar
  fillRoundedRect(png, winX + 602, winY + 12, 32, 28, 7, 33, 38, 45, 1);
  fillCircle(png, winX + 615, winY + 26, 7, 217, 48, 37, 1);
  fillRoundedRect(png, winX + 622, winY + 10, 18, 14, 7, 217, 48, 37, 1);

  // Video player canvas inside browser frame
  fillRoundedRect(png, winX + 24, winY + 56, winW - 48, 356, 12, 13, 17, 23, 1);
  strokeRoundedRect(png, winX + 24, winY + 56, winW - 48, 356, 12, 1.5, 38, 44, 52, 1);

  // Subtle video stage play/stream graphics
  strokeCircle(png, winX + 215, winY + 230, 58, 3, 217, 48, 37, 0.35);
  fillCircle(png, winX + 215, winY + 230, 38, 217, 48, 37, 0.22);
  fillCircle(png, winX + 215, winY + 230, 18, 217, 48, 37, 0.9);

  // Video player scrubber bar
  fillRoundedRect(png, winX + 48, winY + 382, 310, 6, 3, 48, 54, 61, 1);
  fillRoundedRect(png, winX + 48, winY + 382, 196, 6, 3, 217, 48, 37, 1);
  fillCircle(png, winX + 244, winY + 385, 7, 240, 246, 252, 1);

  // Bottom browser content skeleton cards
  fillRoundedRect(png, winX + 24, winY + 432, 280, 84, 10, 33, 38, 45, 0.7);
  fillRoundedRect(png, winX + 42, winY + 452, 170, 12, 6, 201, 209, 217, 0.65);
  fillRoundedRect(png, winX + 42, winY + 476, 220, 10, 5, 139, 148, 158, 0.45);

  // 4. Floating Extension Popup Card Overlay (bottom-right of browser window)
  const popX = 876;
  const popY = 180;
  const popW = 284;
  const popH = 446;

  fillRoundedRect(png, popX + 8, popY + 12, popW, popH, 16, 0, 0, 0, 0.5);
  fillRoundedRect(png, popX, popY, popW, popH, 14, 26, 32, 40, 1);
  strokeRoundedRect(png, popX, popY, popW, popH, 14, 2, 68, 76, 86, 1);

  // Popup header + live recording status pill
  fillRoundedRect(png, popX + 18, popY + 20, 118, 12, 6, 240, 246, 252, 0.9);
  fillRoundedRect(png, popX + 184, popY + 15, 82, 22, 11, 217, 48, 37, 0.2);
  strokeRoundedRect(png, popX + 184, popY + 15, 82, 22, 11, 1.5, 217, 48, 37, 0.95);
  fillCircle(png, popX + 198, popY + 26, 4.5, 217, 48, 37, 1);
  fillRoundedRect(png, popX + 210, popY + 22, 44, 8, 4, 240, 246, 252, 0.9);

  // Active tab timer card inside popup
  fillRoundedRect(png, popX + 18, popY + 52, popW - 36, 96, 10, 16, 20, 26, 1);
  strokeRoundedRect(png, popX + 18, popY + 52, popW - 36, 96, 10, 1, 48, 54, 61, 1);
  fillRoundedRect(png, popX + 32, popY + 68, 140, 10, 5, 139, 148, 158, 0.75);
  fillRoundedRect(png, popX + 78, popY + 96, 128, 30, 8, 240, 246, 252, 0.95);

  // Quality + Save Folder + Record Microphone settings block
  fillRoundedRect(png, popX + 18, popY + 162, popW - 36, 94, 10, 16, 20, 26, 1);
  strokeRoundedRect(png, popX + 18, popY + 162, popW - 36, 94, 10, 1, 48, 54, 61, 1);
  fillRoundedRect(png, popX + 30, popY + 176, popW - 60, 22, 6, 33, 38, 45, 1);
  fillRoundedRect(png, popX + 30, popY + 204, popW - 60, 22, 6, 33, 38, 45, 1);
  // Checked red mic checkbox + label bar
  fillRoundedRect(png, popX + 30, popY + 233, 14, 14, 4, 217, 48, 37, 1);
  fillRoundedRect(png, popX + 52, popY + 236, 114, 8, 4, 201, 209, 217, 0.85);

  // Pause (amber) + Stop (crimson/slate) side-by-side buttons
  fillRoundedRect(png, popX + 18, popY + 270, 118, 38, 8, 249, 171, 0, 1);
  fillRoundedRect(png, popX + 54, popY + 284, 46, 10, 5, 22, 27, 34, 0.9);

  fillRoundedRect(png, popX + 148, popY + 270, 118, 38, 8, 217, 48, 37, 1);
  fillRoundedRect(png, popX + 184, popY + 284, 46, 10, 5, 255, 255, 255, 0.95);

  // Multi-tab Active Recordings list rows
  fillRoundedRect(png, popX + 18, popY + 328, 110, 8, 4, 139, 148, 158, 0.7);
  fillRoundedRect(png, popX + 214, popY + 324, 52, 16, 5, 217, 48, 37, 0.25);

  // Row 1 (Active red)
  fillRoundedRect(png, popX + 18, popY + 348, popW - 36, 36, 8, 16, 20, 26, 1);
  strokeRoundedRect(png, popX + 18, popY + 348, popW - 36, 36, 8, 1.2, 217, 48, 37, 0.85);
  fillCircle(png, popX + 32, popY + 366, 4.5, 217, 48, 37, 1);
  fillRoundedRect(png, popX + 44, popY + 362, 116, 8, 4, 230, 237, 243, 0.85);
  fillRoundedRect(png, popX + 216, popY + 356, 40, 20, 5, 48, 54, 61, 1);

  // Row 2 (Paused amber)
  fillRoundedRect(png, popX + 18, popY + 392, popW - 36, 36, 8, 16, 20, 26, 1);
  strokeRoundedRect(png, popX + 18, popY + 392, popW - 36, 36, 8, 1.2, 249, 171, 0, 0.85);
  fillCircle(png, popX + 32, popY + 410, 4.5, 249, 171, 0, 1);
  fillRoundedRect(png, popX + 44, popY + 406, 102, 8, 4, 230, 237, 243, 0.8);
  fillRoundedRect(png, popX + 216, popY + 400, 40, 20, 5, 48, 54, 61, 1);

  return PNG.sync.write(png);
}

function main() {
  fs.mkdirSync(ICONS_DIR, { recursive: true });
  fs.mkdirSync(STORE_ASSETS_DIR, { recursive: true });

  for (const size of [16, 48, 128]) {
    const iconPath = path.join(ICONS_DIR, `icon${size}.png`);
    const buf = generateIconPng(size);
    fs.writeFileSync(iconPath, buf);
    console.log(`Generated ${path.relative(ROOT_DIR, iconPath)} (${size}x${size}, ${buf.length} bytes)`);
  }

  const promoPath = path.join(STORE_ASSETS_DIR, "promo-1280x800.png");
  const promoBuf = generatePromoBannerPng();
  fs.writeFileSync(promoPath, promoBuf);
  console.log(`Generated ${path.relative(ROOT_DIR, promoPath)} (1280x800, ${promoBuf.length} bytes)`);
}

main();
