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
  trackerHostMode: 'offscreen', // Always run tracker in offscreen document (never visible popup window)
  realInputPauseMs: 5000, // Pause virtual cursor for 5s on genuine mouse move or Esc
  // Tab switching gestures (THUMB_LEFT / THUMB_RIGHT)
  tabSwitchEnabled: true,
  tabSwitchHoldDelayMs: 1000, // Hold ~1s before auto-repeat starts
  tabSwitchRepeatMs: 800, // Repeat every ~0.8s while held
  tabSwitchCooldownMs: 600, // Minimum cooldown between tab switches
  tabSwitchSwapDirection: false, // Swap THUMB_LEFT / THUMB_RIGHT directions
  tabSwitchDisabledInAnnotate: true, // Prevent accidental tab switch while annotating
});

export function createConfig(overrides = {}) {
  return { ...DEFAULT_CONFIG, ...overrides };
}

