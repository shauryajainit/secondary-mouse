/**
 * scripts/build.mjs — Builds the self-contained MV3 Chrome extension in /extension.
 *
 * 1. Copies single-source-of-truth modules from /shared into /extension/shared.
 * 2. Bundles /extension/content/content.js into /extension/content/content.bundle.js
 *    (IIFE) using esbuild so content scripts run reliably at document_idle on all sites.
 * 3. Verifies icons and local offline MediaPipe assets exist.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SHARED_SRC = path.join(ROOT, 'shared');
const EXT_DIR = path.join(ROOT, 'extension');
const EXT_SHARED = path.join(EXT_DIR, 'shared');

async function syncSharedModules() {
  await fs.mkdir(EXT_SHARED, { recursive: true });
  const files = await fs.readdir(SHARED_SRC);
  for (const file of files) {
    if (!file.endsWith('.js')) continue;
    await fs.copyFile(path.join(SHARED_SRC, file), path.join(EXT_SHARED, file));
  }
  console.log(`Synced ${files.filter((f) => f.endsWith('.js')).length} shared modules -> extension/shared/`);
}

async function bundleContentScript() {
  let esbuild;
  try {
    esbuild = await import('esbuild');
  } catch {
    throw new Error(
      'esbuild is not installed. Run "npm install" (or "npm.cmd install" on Windows) first.'
    );
  }

  const entryPoint = path.join(EXT_DIR, 'content', 'content.js');
  const outfile = path.join(EXT_DIR, 'content', 'content.bundle.js');

  await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    format: 'iife',
    target: ['chrome116'],
    outfile,
    sourcemap: false,
    minify: false,
    legalComments: 'none',
  });

  const stat = await fs.stat(outfile);
  console.log(`Bundled extension/content/content.bundle.js (${(stat.size / 1024).toFixed(1)} KB)`);
}

async function verifyRequiredAssets() {
  const required = [
    'manifest.json',
    'icons/icon-16.png',
    'icons/icon-48.png',
    'icons/icon-128.png',
    'vendor/mediapipe/vision_bundle.mjs',
    'vendor/mediapipe/wasm/vision_wasm_internal.js',
    'vendor/mediapipe/wasm/vision_wasm_internal.wasm',
    'vendor/mediapipe/hand_landmarker.task',
  ];

  const missing = [];
  for (const rel of required) {
    try {
      const st = await fs.stat(path.join(EXT_DIR, rel));
      if (st.size === 0) missing.push(rel);
    } catch {
      missing.push(rel);
    }
  }

  if (missing.length > 0) {
    console.warn('WARNING — missing extension assets (run npm run icons && npm run fetch-assets):');
    for (const m of missing) console.warn(`  - extension/${m}`);
  } else {
    console.log('Verified all icons and local offline MediaPipe assets exist.');
  }
}

async function main() {
  await syncSharedModules();
  await bundleContentScript();
  await verifyRequiredAssets();
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});

