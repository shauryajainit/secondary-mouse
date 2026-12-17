/**
 * gestures.js — Pure hand-gesture classification and temporal stabilization.
 *
 * Designed with zero DOM dependencies so it can run unchanged in a standalone
 * web app, a Chrome extension offscreen/side-panel page, or a service worker.
 */

export const GESTURES = Object.freeze({
  IDLE: 'IDLE',
  POINT: 'POINT',
  CLICK: 'CLICK',
  HOLD: 'HOLD',
});

export const LANDMARK = Object.freeze({
  WRIST: 0,
  THUMB_CMC: 1,
  THUMB_MCP: 2,
  THUMB_IP: 3,
  THUMB_TIP: 4,
  INDEX_MCP: 5,
  INDEX_PIP: 6,
  INDEX_DIP: 7,
  INDEX_TIP: 8,
  MIDDLE_MCP: 9,
  MIDDLE_PIP: 10,
  MIDDLE_DIP: 11,
  MIDDLE_TIP: 12,
  RING_MCP: 13,
  RING_PIP: 14,
  RING_DIP: 15,
  RING_TIP: 16,
  PINKY_MCP: 17,
  PINKY_PIP: 18,
  PINKY_DIP: 19,
  PINKY_TIP: 20,
});

export const DEFAULT_GESTURE_CONFIG = Object.freeze({
  // Required relative margin: dist(wrist, tip) > dist(wrist, pip) * (1 + margin)
  fingerExtensionMargin: 0.08,
  // Consecutive frames of the same raw gesture before switching committed state
  gestureConfirmFrames: 4,
});

/**
 * 2D Euclidean distance between two normalized hand landmarks.
 * Using 2D (x, y) is invariant to in-plane hand rotation and avoids noisy z-depth jitter.
 */
function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Rotation-invariant finger extension check:
 * A finger is extended when its tip is farther from the wrist than its PIP joint,
 * with a small relative margin to prevent borderline flicker.
 */
function isFingerExtended(landmarks, tipIdx, pipIdx, margin) {
  const wrist = landmarks[LANDMARK.WRIST];
  const tipDist = dist2D(wrist, landmarks[tipIdx]);
  const pipDist = dist2D(wrist, landmarks[pipIdx]);
  return tipDist > pipDist * (1 + margin);
}

/**
 * Rotation-invariant thumb extension check (for status display & future gestures).
 * Compares thumb tip distance against thumb IP from both wrist and pinky MCP.
 */
function isThumbExtended(landmarks, margin) {
  const wrist = landmarks[LANDMARK.WRIST];
  const pinkyMcp = landmarks[LANDMARK.PINKY_MCP];
  const tip = landmarks[LANDMARK.THUMB_TIP];
  const ip = landmarks[LANDMARK.THUMB_IP];
  const mcp = landmarks[LANDMARK.THUMB_MCP];

  const awayFromWrist = dist2D(wrist, tip) > dist2D(wrist, ip) * (1 + margin * 0.5);
  const awayFromPalm = dist2D(pinkyMcp, tip) > dist2D(pinkyMcp, mcp) * (1 + margin);
  return awayFromWrist && awayFromPalm;
}

/**
 * Classify a single frame's 21 MediaPipe hand landmarks into an Air Mouse gesture.
 *
 * Kept as one central function so additional gestures (e.g., scroll, right-click,
 * pinch) can be added cleanly in one place.
 *
 * Note on thumb: When pointing with 1, 2, or 3 fingers, users naturally leave their
 * thumb either tucked or relaxed outward. Therefore POINT / CLICK / HOLD evaluate
 * the four main fingers (index, middle, ring, pinky), while open palm (pinky up),
 * fist (all curled), and all other combinations map to IDLE. Thumb state is still
 * detected and returned in `fingers` for UI diagnostics and future gestures.
 *
 * @param {Array<{x: number, y: number, z?: number}> | null} landmarks
 * @param {Partial<typeof DEFAULT_GESTURE_CONFIG>} [config]
 * @returns {{
 *   gesture: 'IDLE' | 'POINT' | 'CLICK' | 'HOLD',
 *   fingers: { thumb: boolean, index: boolean, middle: boolean, ring: boolean, pinky: boolean },
 *   extendedCount: number,
 * }}
 */
export function classifyGesture(landmarks, config = DEFAULT_GESTURE_CONFIG) {
  const emptyFingers = {
    thumb: false,
    index: false,
    middle: false,
    ring: false,
    pinky: false,
  };

  if (!landmarks || landmarks.length < 21) {
    return { gesture: GESTURES.IDLE, fingers: emptyFingers, extendedCount: 0 };
  }

  const margin = config.fingerExtensionMargin ?? DEFAULT_GESTURE_CONFIG.fingerExtensionMargin;

  const fingers = {
    thumb: isThumbExtended(landmarks, margin),
    index: isFingerExtended(landmarks, LANDMARK.INDEX_TIP, LANDMARK.INDEX_PIP, margin),
    middle: isFingerExtended(landmarks, LANDMARK.MIDDLE_TIP, LANDMARK.MIDDLE_PIP, margin),
    ring: isFingerExtended(landmarks, LANDMARK.RING_TIP, LANDMARK.RING_PIP, margin),
    pinky: isFingerExtended(landmarks, LANDMARK.PINKY_TIP, LANDMARK.PINKY_PIP, margin),
  };

  const extendedCount = Object.values(fingers).filter(Boolean).length;

  let gesture = GESTURES.IDLE;

  if (fingers.index && !fingers.middle && !fingers.ring && !fingers.pinky) {
    // 1 finger (index only) = POINT
    gesture = GESTURES.POINT;
  } else if (fingers.index && fingers.middle && !fingers.ring && !fingers.pinky) {
    // 2 fingers (index + middle) = CLICK
    gesture = GESTURES.CLICK;
  } else if (fingers.index && fingers.middle && fingers.ring && !fingers.pinky) {
    // 3 fingers (index + middle + ring) = HOLD (drag)
    gesture = GESTURES.HOLD;
  } else {
    // Anything else (fist, open palm, pinky-only, etc.) = IDLE
    gesture = GESTURES.IDLE;
  }

  return { gesture, fingers, extendedCount };
}

/**
 * Temporal stabilizer that requires N consecutive identical frames before
 * committing a state transition, eliminating single-frame gesture flicker.
 */
export class GestureStabilizer {
  constructor(config = {}) {
    this.config = config;
    this.committed = GESTURES.IDLE;
    this.candidate = GESTURES.IDLE;
    this.candidateFrames = 0;
  }

  /**
   * Feed a raw gesture classification for the current frame.
   * @param {'IDLE' | 'POINT' | 'CLICK' | 'HOLD'} rawGesture
   * @returns {{
   *   gesture: string,
   *   previous: string,
   *   raw: string,
   *   changed: boolean,
   *   pendingFrames: number,
   *   requiredFrames: number,
   * }}
   */
  update(rawGesture) {
    const requiredFrames = Math.max(
      1,
      Math.round(this.config.gestureConfirmFrames ?? DEFAULT_GESTURE_CONFIG.gestureConfirmFrames)
    );
    const previous = this.committed;

    if (rawGesture === this.candidate) {
      this.candidateFrames += 1;
    } else {
      this.candidate = rawGesture;
      this.candidateFrames = 1;
    }

    let changed = false;
    if (this.candidate !== this.committed && this.candidateFrames >= requiredFrames) {
      this.committed = this.candidate;
      changed = true;
    }

    return {
      gesture: this.committed,
      previous,
      raw: rawGesture,
      changed,
      pendingFrames: this.candidateFrames,
      requiredFrames,
    };
  }

  reset() {
    this.committed = GESTURES.IDLE;
    this.candidate = GESTURES.IDLE;
    this.candidateFrames = 0;
  }
}

