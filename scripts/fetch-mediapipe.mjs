/**
 * scripts/fetch-mediapipe.mjs — Downloads the pinned MediaPipe Tasks Vision bundle,
 * WASM runtime files, and hand_landmarker.task model into extension/vendor/mediapipe/
 * so the MV3 Chrome extension runs 100% offline with zero remotely hosted code.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'extension', 'vendor', 'mediapipe');

const VERSION = '0.10.18';
const CDN_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}`;
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const ASSETS = [
  { url: `${CDN_BASE}/vision_bundle.mjs`, dest: 'vision_bundle.mjs' },
  { url: `${CDN_BASE}/wasm/vision_wasm_internal.js`, dest: 'wasm/vision_wasm_internal.js' },
  { url: `${CDN_BASE}/wasm/vision_wasm_internal.wasm`, dest: 'wasm/vision_wasm_internal.wasm' },
  {
    url: `${CDN_BASE}/wasm/vision_wasm_nosimd_internal.js`,
    dest: 'wasm/vision_wasm_nosimd_internal.js',
  },
  {
    url: `${CDN_BASE}/wasm/vision_wasm_nosimd_internal.wasm`,
    dest: 'wasm/vision_wasm_nosimd_internal.wasm',
  },
  { url: MODEL_URL, dest: 'hand_landmarker.task' },
];

async function downloadFile(url, targetPath) {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(targetPath, buf);
  return buf.length;
}

async function main() {
  const force = process.argv.includes('--force');
  console.log(`Bundling MediaPipe @mediapipe/tasks-vision@${VERSION} into ${OUT_DIR}`);

  for (const asset of ASSETS) {
    const targetPath = path.join(OUT_DIR, asset.dest);
    if (!force) {
      try {
        const stat = await fs.stat(targetPath);
        if (stat.size > 0) {
          console.log(`  [cached] ${asset.dest} (${(stat.size / 1024).toFixed(1)} KB)`);
          continue;
        }
      } catch {
        // File does not exist yet
      }
    }
    const bytes = await downloadFile(asset.url, targetPath);
    console.log(`  [saved]  ${asset.dest} (${(bytes / 1024).toFixed(1)} KB)`);
  }

  console.log('Done bundling MediaPipe assets.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

