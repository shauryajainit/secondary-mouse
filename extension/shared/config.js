/**
 * shared/config.js — Single unified configuration schema shared across the
 * standalone demo page, Chrome extension offscreen tracker, popup, and content script.
 */

import { DEFAULT_GESTURE_CONFIG } from './gestures.js';
import { DEFAULT_CURSOR_CONFIG } from './cursor.js';
import { DEFAULT_AIM_ASSIST_CONFIG } from './aimAssist.js';
import { DEFAULT_ANNOTATION_CONFIG } from './annotate.js';

export const DEFAULT_CONFIG = Object.freeze({
  ...DEFAULT_GESTURE_CONFIG,
  ...DEFAULT_CURSOR_CONFIG,
  ...DEFAULT_AIM_ASSIST_CONFIG,
  ...DEFAULT_ANNOTATION_CONFIG,
  showDebugOverlay: true,
  showDiagnostics: false,
  trackerHostMode: 'auto', // 'auto' (offscreen w/ automatic popup-window fallback) | 'window'
  realInputPauseMs: 5000, // Pause virtual cursor for 5s on Esc or sustained real mouse movement
  realMouseMovePauseMs: 300, // Sustained real mouse movement duration (ms) to trigger pause
});

export function createConfig(overrides = {}) {
  return { ...DEFAULT_CONFIG, ...overrides };
}

