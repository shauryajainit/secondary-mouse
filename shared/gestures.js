/**
 * shared/gestures.js — Hand-gesture classification, temporal stabilization, and
 * two-hand role assignment.
 *
 * Zero DOM dependencies: runs identically in the standalone demo page and in the
 * Chrome extension offscreen document.
 */

export const GESTURES = Object.freeze({
  IDLE: 'IDLE',
  POINT: 'POINT',
  CLICK: 'CLICK',
  RIGHT_CLICK: 'RIGHT_CLICK',
  HOLD: 'HOLD',
  THUMB_UP: 'THUMB_UP',
  THUMB_DOWN: 'THUMB_DOWN',
  OK_SIGN: 'OK_SIGN',
  OPEN_PALM: 'OPEN_PALM',
  FIST: 'FIST',
});

// Compact numeric wire IDs for low-latency port messaging (gesture definitions unchanged)
export const GESTURE_LIST = Object.freeze([
  GESTURES.IDLE,
  GESTURES.POINT,
  GESTURES.CLICK,
  GESTURES.RIGHT_CLICK,
  GESTURES.HOLD,
  GESTURES.THUMB_UP,
  GESTURES.THUMB_DOWN,
  GESTURES.OK_SIGN,
  GESTURES.OPEN_PALM,
  GESTURES.FIST,
]);

export const GESTURE_TO_ID = Object.freeze(
  Object.fromEntries(GESTURE_LIST.map((name, idx) => [name, idx]))
);

export function gestureToId(name) {
  return GESTURE_TO_ID[name] ?? 0;
}

export function idToGesture(id) {
  return GESTURE_LIST[id] ?? GESTURES.IDLE;
}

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
  // Faster exit debounce (frames) when leaving THUMB_UP / THUMB_DOWN scroll
  scrollExitFrames: 2,
  // Minimum vertical offset (as fraction of palm size) for THUMB_UP / THUMB_DOWN
  thumbVerticalMargin: 0.25,
  // Minimum distance from thumb tip to index MCP (as fraction of palm size) to reject tucked fist
  thumbTuckMinRatio: 0.45,
  // Max distance between thumb tip and index tip (normalized by wrist-to-middle-MCP) for OK_SIGN
  okPinchThreshold: 0.38,
});

function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function isFingerExtended(landmarks, tipIdx, pipIdx, margin) {
  const wrist = landmarks[LANDMARK.WRIST];
  const tipDist = dist2D(wrist, landmarks[tipIdx]);
  const pipDist = dist2D(wrist, landmarks[pipIdx]);
  return tipDist > pipDist * (1 + margin);
}

function isThumbExtended(landmarks, margin, tuckMinRatio) {
  const wrist = landmarks[LANDMARK.WRIST];
  const pinkyMcp = landmarks[LANDMARK.PINKY_MCP];
  const indexMcp = landmarks[LANDMARK.INDEX_MCP];
  const middleMcp = landmarks[LANDMARK.MIDDLE_MCP];
  const tip = landmarks[LANDMARK.THUMB_TIP];
  const ip = landmarks[LANDMARK.THUMB_IP];
  const mcp = landmarks[LANDMARK.THUMB_MCP];

  const palmSize = Math.max(0.04, dist2D(wrist, middleMcp));
  const awayFromWrist = dist2D(wrist, tip) > dist2D(wrist, ip) * (1 + margin * 0.5);
  const awayFromPalm = dist2D(pinkyMcp, tip) > dist2D(pinkyMcp, mcp) * (1 + margin);
  const notTuckedOnIndex = dist2D(tip, indexMcp) > palmSize * tuckMinRatio;

  return awayFromWrist && awayFromPalm && notTuckedOnIndex;
}

/**
 * Classify a single frame's 21 MediaPipe hand landmarks into an Air Mouse gesture.
 *
 * Gesture rules:
 * - OK sign (thumb+index pinch, middle+ring+pinky up) -> OK_SIGN
 * - Index + pinky up, middle + ring curled            -> RIGHT_CLICK (thumb tucked or out)
 * - 1 finger (index only)                             -> POINT
 * - 2 fingers (index + middle)                        -> CLICK
 * - 3 fingers (index + middle + ring)                 -> HOLD
 * - Thumb only, clearly vertical UP                   -> THUMB_UP (scroll up)
 * - Thumb only, clearly vertical DOWN                 -> THUMB_DOWN (scroll down)
 * - All 5 fingers extended                            -> OPEN_PALM (park cursor; exit annotate on tool hand)
 * - All 5 fingers curled                              -> FIST (park cursor; undo on tool hand)
 * - Sideways thumb or other poses                     -> IDLE
 *
 * @param {Array<{x: number, y: number, z?: number}> | null} landmarks
 * @param {Partial<typeof DEFAULT_GESTURE_CONFIG>} [config]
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
  const thumbVerticalMargin =
    config.thumbVerticalMargin ?? DEFAULT_GESTURE_CONFIG.thumbVerticalMargin;
  const thumbTuckMinRatio =
    config.thumbTuckMinRatio ?? DEFAULT_GESTURE_CONFIG.thumbTuckMinRatio;
  const okPinchThreshold = config.okPinchThreshold ?? DEFAULT_GESTURE_CONFIG.okPinchThreshold;

  const fingers = {
    thumb: isThumbExtended(landmarks, margin, thumbTuckMinRatio),
    index: isFingerExtended(landmarks, LANDMARK.INDEX_TIP, LANDMARK.INDEX_PIP, margin),
    middle: isFingerExtended(landmarks, LANDMARK.MIDDLE_TIP, LANDMARK.MIDDLE_PIP, margin),
    ring: isFingerExtended(landmarks, LANDMARK.RING_TIP, LANDMARK.RING_PIP, margin),
    pinky: isFingerExtended(landmarks, LANDMARK.PINKY_TIP, LANDMARK.PINKY_PIP, margin),
  };

  const extendedCount = Object.values(fingers).filter(Boolean).length;

  const wrist = landmarks[LANDMARK.WRIST];
  const middleMcp = landmarks[LANDMARK.MIDDLE_MCP];
  const palmSize = Math.max(0.04, dist2D(wrist, middleMcp));

  const thumbTip = landmarks[LANDMARK.THUMB_TIP];
  const indexTip = landmarks[LANDMARK.INDEX_TIP];
  const pinchRatio = dist2D(thumbTip, indexTip) / palmSize;

  let gesture = GESTURES.IDLE;

  if (pinchRatio < okPinchThreshold && fingers.middle && fingers.ring && fingers.pinky) {
    // OK_SIGN (👌): thumb tip & index tip touching while middle, ring, pinky are extended
    gesture = GESTURES.OK_SIGN;
  } else if (fingers.index && !fingers.middle && !fingers.ring && fingers.pinky) {
    // RIGHT_CLICK (🤘): index + pinky extended, middle + ring curled (thumb tucked or out)
    gesture = GESTURES.RIGHT_CLICK;
  } else if (fingers.index && !fingers.middle && !fingers.ring && !fingers.pinky) {
    // 1 finger (index only) = POINT
    gesture = GESTURES.POINT;
  } else if (fingers.index && fingers.middle && !fingers.ring && !fingers.pinky) {
    // 2 fingers (index + middle) = CLICK
    gesture = GESTURES.CLICK;
  } else if (fingers.index && fingers.middle && fingers.ring && !fingers.pinky) {
    // 3 fingers (index + middle + ring) = HOLD (drag / draw)
    gesture = GESTURES.HOLD;
  } else if (
    fingers.thumb &&
    !fingers.index &&
    !fingers.middle &&
    !fingers.ring &&
    !fingers.pinky
  ) {
    // Thumb-only pose: distinguish vertical THUMB_UP / THUMB_DOWN from sideways thumb (IDLE).
    const thumbMcp = landmarks[LANDMARK.THUMB_MCP];
    const vMargin = palmSize * thumbVerticalMargin;
    const dx = Math.abs(thumbTip.x - thumbMcp.x);
    const dyUp = thumbMcp.y - thumbTip.y;
    const dyDown = thumbTip.y - thumbMcp.y;

    const clearlyUp =
      dyUp > vMargin && thumbTip.y < wrist.y - vMargin && dyUp > dx * 1.15;
    const clearlyDown =
      dyDown > vMargin && thumbTip.y > wrist.y + vMargin && dyDown > dx * 1.15;

    if (clearlyUp) {
      gesture = GESTURES.THUMB_UP;
    } else if (clearlyDown) {
      gesture = GESTURES.THUMB_DOWN;
    } else {
      gesture = GESTURES.IDLE;
    }
  } else if (
    fingers.thumb &&
    fingers.index &&
    fingers.middle &&
    fingers.ring &&
    fingers.pinky
  ) {
    gesture = GESTURES.OPEN_PALM;
  } else if (
    !fingers.thumb &&
    !fingers.index &&
    !fingers.middle &&
    !fingers.ring &&
    !fingers.pinky
  ) {
    gesture = GESTURES.FIST;
  } else {
    gesture = GESTURES.IDLE;
  }

  return { gesture, fingers, extendedCount };
}

export function isScrollGesture(gesture) {
  return gesture === GESTURES.THUMB_UP || gesture === GESTURES.THUMB_DOWN;
}

/**
 * Assign detected hands to POINTER HAND and TOOL HAND roles.
 */
export function assignHandRoles(hands, pointerHandPref = 'right') {
  if (!hands || hands.length === 0) {
    return { pointer: null, tool: null };
  }
  if (hands.length === 1) {
    return { pointer: hands[0], tool: null };
  }

  const pref = pointerHandPref === 'left' ? 'left' : 'right';
  const [h0, h1] = hands;

  if (h0.handedness === pref && h1.handedness !== pref) {
    return { pointer: h0, tool: h1 };
  }
  if (h1.handedness === pref && h0.handedness !== pref) {
    return { pointer: h1, tool: h0 };
  }

  const x0 = h0.landmarks?.[LANDMARK.WRIST]?.x ?? 0.5;
  const x1 = h1.landmarks?.[LANDMARK.WRIST]?.x ?? 0.5;
  const rightMost = x0 <= x1 ? h0 : h1;
  const leftMost = rightMost === h0 ? h1 : h0;

  return pref === 'right'
    ? { pointer: rightMost, tool: leftMost }
    : { pointer: leftMost, tool: rightMost };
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

  update(rawGesture) {
    const enterFrames = Math.max(
      1,
      Math.round(this.config.gestureConfirmFrames ?? DEFAULT_GESTURE_CONFIG.gestureConfirmFrames)
    );
    const scrollExitFrames = Math.max(
      1,
      Math.min(
        enterFrames,
        Math.round(this.config.scrollExitFrames ?? DEFAULT_GESTURE_CONFIG.scrollExitFrames)
      )
    );

    const previous = this.committed;

    if (rawGesture === this.candidate) {
      this.candidateFrames += 1;
    } else {
      this.candidate = rawGesture;
      this.candidateFrames = 1;
    }

    const exitingScroll = isScrollGesture(this.committed) && !isScrollGesture(this.candidate);
    const requiredFrames = exitingScroll ? scrollExitFrames : enterFrames;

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

