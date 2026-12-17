/**
 * Hand Gesture RPS — Main Application
 *
 * Uses MediaPipe Tasks Vision (HandLandmarker) in VIDEO mode to track one hand
 * from the webcam, draw its 21 landmarks on a mirrored canvas overlay, and
 * classify Rock / Paper / Scissors (plus optional Thumbs Up, Peace, and OK)
 * using rotation-invariant wrist-to-joint distance heuristics.
 */

// ============================================================================
// Configuration & Constants
// ============================================================================

const MEDIAPIPE_VERSION = "0.10.21";
const MEDIAPIPE_BUNDLE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/vision_bundle.mjs`;
const MEDIAPIPE_WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm`;
const HAND_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

/**
 * Consecutive frames required before switching the displayed gesture.
 * Prevents single-frame flicker during hand transitions.
 */
const SMOOTHING_FRAMES = 5;

/**
 * Small margin applied to wrist->PIP distance when checking if a finger is extended.
 * A finger counts as extended when: dist(wrist, tip) > dist(wrist, PIP) * EXTENDED_MARGIN.
 */
const EXTENDED_MARGIN = 1.08;

/**
 * Geometric thresholds (relative to palmScale = dist(wrist, middleMCP)) used by
 * the optional extended gesture set (Thumbs Up, Peace, OK).
 */
const EXTRA_THRESHOLDS = {
  THUMB_OUTWARD_MARGIN: 1.12, // dist(pinkyMCP, thumbTip) > dist(pinkyMCP, thumbIP) * 1.12
  THUMB_CLEARANCE: 0.58,      // dist(indexMCP, thumbTip) / palmScale > 0.58
  OK_PINCH_MAX: 0.42,         // dist(thumbTip, indexTip) / palmScale < 0.42
  PEACE_SPREAD_MIN: 0.30,     // dist(indexTip, middleTip) / palmScale > 0.30
};

/**
 * MediaPipe 21-point hand landmark indices.
 * Reference: https://ai.google.dev/edge/mediapipe/solutions/vision/hand_landmarker
 */
const LANDMARK = {
  WRIST: 0,
  THUMB_MCP: 2,
  THUMB_IP: 3,
  THUMB_TIP: 4,
  INDEX_MCP: 5,
  INDEX_PIP: 6,
  INDEX_TIP: 8,
  MIDDLE_MCP: 9,
  MIDDLE_PIP: 10,
  MIDDLE_TIP: 12,
  RING_PIP: 14,
  RING_TIP: 16,
  PINKY_MCP: 17,
  PINKY_PIP: 18,
  PINKY_TIP: 20,
};

/**
 * Fallback skeleton connections for the 21 hand landmarks.
 * Used if HandLandmarker.HAND_CONNECTIONS is unavailable.
 */
const FALLBACK_HAND_CONNECTIONS = [
  { start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 3 }, { start: 3, end: 4 },
  { start: 0, end: 5 }, { start: 5, end: 6 }, { start: 6, end: 7 }, { start: 7, end: 8 },
  { start: 5, end: 9 }, { start: 9, end: 10 }, { start: 10, end: 11 }, { start: 11, end: 12 },
  { start: 9, end: 13 }, { start: 13, end: 14 }, { start: 14, end: 15 }, { start: 15, end: 16 },
  { start: 13, end: 17 }, { start: 0, end: 17 }, { start: 17, end: 18 }, { start: 18, end: 19 }, { start: 19, end: 20 },
];

const FINGERTIP_INDICES = new Set([4, 8, 12, 16, 20]);

const RPS_MOVES = ["rock", "paper", "scissors"];

/**
 * Metadata for each supported gesture.
 * Add entries here when extending classifyGesture().
 */
export const GESTURE_META = {
  rock: { id: "rock", label: "Rock", emoji: "✊" },
  paper: { id: "paper", label: "Paper", emoji: "✋" },
  scissors: { id: "scissors", label: "Scissors", emoji: "✌️" },
  thumbs_up: { id: "thumbs_up", label: "Thumbs Up", emoji: "👍" },
  peace: { id: "peace", label: "Peace", emoji: "✌️" },
  ok: { id: "ok", label: "OK", emoji: "👌" },
  none: { id: "none", label: "No gesture", emoji: "—" },
};

// ============================================================================
// Pure Gesture Classification (Rotation-Invariant)
// ============================================================================

/**
 * Computes 2D Euclidean distance between two normalized landmarks.
 * Scaling X by the video's aspectRatio keeps distances isotropic (rotation-invariant)
 * even when the webcam feed is rectangular (e.g., 16:9).
 *
 * @param {{ x: number, y: number }} a
 * @param {{ x: number, y: number }} b
 * @param {number} [aspectRatio=1] - videoWidth / videoHeight
 * @returns {number}
 */
function distance2D(a, b, aspectRatio = 1) {
  const dx = (a.x - b.x) * aspectRatio;
  const dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

/**
 * Evaluates whether a non-thumb finger is extended by comparing the distance
 * from the wrist to the fingertip against the distance from the wrist to its PIP joint.
 *
 * @param {Array<{ x: number, y: number, z?: number }>} landmarks
 * @param {number} pipIndex
 * @param {number} tipIndex
 * @param {number} aspectRatio
 * @returns {{ extended: boolean, ratio: number }}
 */
function evaluateFinger(landmarks, pipIndex, tipIndex, aspectRatio) {
  const wrist = landmarks[LANDMARK.WRIST];
  const pip = landmarks[pipIndex];
  const tip = landmarks[tipIndex];

  const pipDist = distance2D(wrist, pip, aspectRatio);
  const tipDist = distance2D(wrist, tip, aspectRatio);
  const ratio = pipDist > 1e-6 ? tipDist / pipDist : 0;

  return {
    extended: tipDist > pipDist * EXTENDED_MARGIN,
    ratio,
  };
}

/**
 * Evaluates whether the thumb is extended outward away from the palm.
 * Uses pinky MCP as the opposite-palm anchor so the check stays rotation-invariant.
 *
 * @param {Array<{ x: number, y: number, z?: number }>} landmarks
 * @param {number} palmScale
 * @param {number} aspectRatio
 * @returns {{ extended: boolean, ratio: number }}
 */
function evaluateThumb(landmarks, palmScale, aspectRatio) {
  const pinkyMcp = landmarks[LANDMARK.PINKY_MCP];
  const indexMcp = landmarks[LANDMARK.INDEX_MCP];
  const thumbIp = landmarks[LANDMARK.THUMB_IP];
  const thumbTip = landmarks[LANDMARK.THUMB_TIP];

  const ipDist = distance2D(pinkyMcp, thumbIp, aspectRatio);
  const tipDist = distance2D(pinkyMcp, thumbTip, aspectRatio);
  const outwardRatio = ipDist > 1e-6 ? tipDist / ipDist : 0;
  const clearance = palmScale > 1e-6 ? distance2D(indexMcp, thumbTip, aspectRatio) / palmScale : 0;

  return {
    extended:
      outwardRatio > EXTRA_THRESHOLDS.THUMB_OUTWARD_MARGIN &&
      clearance > EXTRA_THRESHOLDS.THUMB_CLEARANCE,
    ratio: outwardRatio,
  };
}

/**
 * Classifies a 21-point MediaPipe hand landmark array into a gesture.
 *
 * Core RPS logic (rotation-invariant, no ML training required):
 * - For each of index, middle, ring, and pinky: extended iff dist(wrist, tip) > dist(wrist, PIP) * 1.08.
 * - Rock:     0 fingers extended
 * - Paper:    all 4 fingers extended
 * - Scissors: index and middle extended; ring and pinky curled
 * - Else:     No gesture
 *
 * Optional extra gestures (when options.includeExtraGestures === true):
 * - OK (👌):        thumb tip pinched near index tip, with middle, ring, and pinky extended
 * - Thumbs Up (👍): 0 non-thumb fingers extended, with thumb clearly extended away from palm
 * - Peace (✌️):     index & middle extended upright in a V-shape; tilted/narrow V remains Scissors
 *
 * @param {Array<{ x: number, y: number, z?: number }> | null} landmarks
 * @param {{ aspectRatio?: number, includeExtraGestures?: boolean }} [options]
 * @returns {{
 *   gesture: string,
 *   label: string,
 *   emoji: string,
 *   extendedCount: number,
 *   fingers: {
 *     thumb: { extended: boolean, ratio: number },
 *     index: { extended: boolean, ratio: number },
 *     middle: { extended: boolean, ratio: number },
 *     ring: { extended: boolean, ratio: number },
 *     pinky: { extended: boolean, ratio: number }
 *   } | null,
 *   metrics: { pinchRatio: number, spreadRatio: number } | null
 * }}
 */
export function classifyGesture(landmarks, options = {}) {
  if (!Array.isArray(landmarks) || landmarks.length < 21) {
    return {
      gesture: GESTURE_META.none.id,
      label: GESTURE_META.none.label,
      emoji: GESTURE_META.none.emoji,
      extendedCount: 0,
      fingers: null,
      metrics: null,
    };
  }

  const aspectRatio = options.aspectRatio || 1;
  const includeExtraGestures = Boolean(options.includeExtraGestures);

  const wrist = landmarks[LANDMARK.WRIST];
  const middleMcp = landmarks[LANDMARK.MIDDLE_MCP];
  const palmScale = Math.max(distance2D(wrist, middleMcp, aspectRatio), 1e-6);

  const fingers = {
    thumb: evaluateThumb(landmarks, palmScale, aspectRatio),
    index: evaluateFinger(landmarks, LANDMARK.INDEX_PIP, LANDMARK.INDEX_TIP, aspectRatio),
    middle: evaluateFinger(landmarks, LANDMARK.MIDDLE_PIP, LANDMARK.MIDDLE_TIP, aspectRatio),
    ring: evaluateFinger(landmarks, LANDMARK.RING_PIP, LANDMARK.RING_TIP, aspectRatio),
    pinky: evaluateFinger(landmarks, LANDMARK.PINKY_PIP, LANDMARK.PINKY_TIP, aspectRatio),
  };

  const extendedCount =
    Number(fingers.index.extended) +
    Number(fingers.middle.extended) +
    Number(fingers.ring.extended) +
    Number(fingers.pinky.extended);

  // Additional scale-normalized ratios for extra gestures and debug telemetry
  const pinchRatio =
    distance2D(landmarks[LANDMARK.THUMB_TIP], landmarks[LANDMARK.INDEX_TIP], aspectRatio) /
    palmScale;
  const spreadRatio =
    distance2D(landmarks[LANDMARK.INDEX_TIP], landmarks[LANDMARK.MIDDLE_TIP], aspectRatio) /
    palmScale;

  let meta = GESTURE_META.none;

  // 1. Extra gesture: OK (thumb+index pinch while middle, ring, pinky are extended)
  if (
    includeExtraGestures &&
    pinchRatio < EXTRA_THRESHOLDS.OK_PINCH_MAX &&
    fingers.middle.extended &&
    fingers.ring.extended &&
    fingers.pinky.extended
  ) {
    meta = GESTURE_META.ok;
  } else if (extendedCount === 0) {
    // 2. Rock vs Thumbs Up (when all 4 fingers are curled)
    if (includeExtraGestures && fingers.thumb.extended) {
      meta = GESTURE_META.thumbs_up;
    } else {
      meta = GESTURE_META.rock;
    }
  } else if (extendedCount === 4) {
    // 3. Paper (all 4 non-thumb fingers extended)
    meta = GESTURE_META.paper;
  } else if (
    fingers.index.extended &&
    fingers.middle.extended &&
    !fingers.ring.extended &&
    !fingers.pinky.extended
  ) {
    // 4. Scissors (or Peace when extra gestures are enabled and fingers form an upright V)
    if (includeExtraGestures) {
      const avgTipX = (landmarks[LANDMARK.INDEX_TIP].x + landmarks[LANDMARK.MIDDLE_TIP].x) / 2;
      const avgTipY = (landmarks[LANDMARK.INDEX_TIP].y + landmarks[LANDMARK.MIDDLE_TIP].y) / 2;
      const dx = Math.abs(avgTipX - wrist.x) * aspectRatio;
      const dy = avgTipY - wrist.y; // negative when pointing upward in image coords
      const isUprightV =
        dy < -palmScale * 0.5 &&
        Math.abs(dy) > dx &&
        spreadRatio > EXTRA_THRESHOLDS.PEACE_SPREAD_MIN;

      meta = isUprightV ? GESTURE_META.peace : GESTURE_META.scissors;
    } else {
      meta = GESTURE_META.scissors;
    }
  }

  return {
    gesture: meta.id,
    label: meta.label,
    emoji: meta.emoji,
    extendedCount,
    fingers,
    metrics: { pinchRatio, spreadRatio },
  };
}

/**
 * Evaluates a single Rock-Paper-Scissors round.
 *
 * @param {"rock" | "paper" | "scissors"} playerMove
 * @param {"rock" | "paper" | "scissors"} cpuMove
 * @returns {"win" | "lose" | "draw"}
 */
export function evaluateRpsRound(playerMove, cpuMove) {
  if (playerMove === cpuMove) return "draw";
  if (
    (playerMove === "rock" && cpuMove === "scissors") ||
    (playerMove === "paper" && cpuMove === "rock") ||
    (playerMove === "scissors" && cpuMove === "paper")
  ) {
    return "win";
  }
  return "lose";
}

// ============================================================================
// Application Runtime (Browser-only)
// ============================================================================

if (typeof document !== "undefined") {
  initApp();
}

function initApp() {
  // DOM references
  const dom = {
    videoStage: document.getElementById("videoStage"),
    video: document.getElementById("webcamVideo"),
    canvas: document.getElementById("overlayCanvas"),
    modeDetectBtn: document.getElementById("modeDetectBtn"),
    modeGameBtn: document.getElementById("modeGameBtn"),
    cameraToggleBtn: document.getElementById("cameraToggleBtn"),
    cameraToggleLabel: document.getElementById("cameraToggleLabel"),
    debugToggleBtn: document.getElementById("debugToggleBtn"),
    debugPanel: document.getElementById("debugPanel"),
    debugRawGesture: document.getElementById("debugRawGesture"),
    debugExtraMetrics: document.getElementById("debugExtraMetrics"),
    errorBanner: document.getElementById("errorBanner"),
    errorTitle: document.getElementById("errorTitle"),
    errorMessage: document.getElementById("errorMessage"),
    retryBtn: document.getElementById("retryBtn"),
    handStatusBadge: document.getElementById("handStatusBadge"),
    handStatusText: document.getElementById("handStatusText"),
    fpsValue: document.getElementById("fpsValue"),
    stageOverlay: document.getElementById("stageOverlay"),
    stageSpinner: document.getElementById("stageSpinner"),
    stageIcon: document.getElementById("stageIcon"),
    stageHeading: document.getElementById("stageHeading"),
    stageSubtext: document.getElementById("stageSubtext"),
    countdownOverlay: document.getElementById("countdownOverlay"),
    countdownNumber: document.getElementById("countdownNumber"),
    countdownHint: document.getElementById("countdownHint"),
    gestureEmoji: document.getElementById("gestureEmoji"),
    gestureName: document.getElementById("gestureName"),
    stabilityBadge: document.getElementById("stabilityBadge"),
    stabilityText: document.getElementById("stabilityText"),
    stabilityBarTrack: document.getElementById("stabilityBarTrack"),
    stabilityBarFill: document.getElementById("stabilityBarFill"),
    confidenceText: document.getElementById("confidenceText"),
    confidenceBarTrack: document.getElementById("confidenceBarTrack"),
    confidenceBarFill: document.getElementById("confidenceBarFill"),
    extraGesturesToggle: document.getElementById("extraGesturesToggle"),
    legendChips: Array.from(document.querySelectorAll(".legend-chip")),
    extraLegendChips: Array.from(document.querySelectorAll(".legend-extra")),

    // Play vs Computer elements
    gameCard: document.getElementById("gameCard"),
    resetScoreBtn: document.getElementById("resetScoreBtn"),
    scorePlayer: document.getElementById("scorePlayer"),
    scoreDraws: document.getElementById("scoreDraws"),
    scoreCpu: document.getElementById("scoreCpu"),
    roundPlayerEmoji: document.getElementById("roundPlayerEmoji"),
    roundPlayerLabel: document.getElementById("roundPlayerLabel"),
    roundCpuEmoji: document.getElementById("roundCpuEmoji"),
    roundCpuLabel: document.getElementById("roundCpuLabel"),
    roundBanner: document.getElementById("roundBanner"),
    playRoundBtn: document.getElementById("playRoundBtn"),
  };

  const ctx = dom.canvas.getContext("2d");

  // Runtime state
  const state = {
    handLandmarker: null,
    handConnections: FALLBACK_HAND_CONNECTIONS,
    modelLoading: false,
    stream: null,
    running: false,
    rafId: null,
    lastVideoTime: -1,

    // Mode & classifier configuration
    appMode: "detect", // "detect" | "game"
    extraGesturesEnabled: false,

    // Gesture smoothing state
    displayedGesture: "none",
    candidateGesture: "none",
    candidateFrames: 0,
    latestRawGesture: "none",

    // FPS calculation (rolling 1-second timestamp window)
    frameTimestamps: [],
    lastFpsUpdate: 0,

    // Play vs Computer state
    game: {
      active: false,
      timers: [],
      score: { player: 0, draws: 0, cpu: 0 },
    },
  };

  // --------------------------------------------------------------------------
  // UI Helpers
  // --------------------------------------------------------------------------

  function showError(title, message, allowRetry = true) {
    dom.errorTitle.textContent = title;
    dom.errorMessage.textContent = message;
    dom.errorBanner.hidden = false;
    dom.retryBtn.hidden = !allowRetry;
  }

  function clearError() {
    dom.errorBanner.hidden = true;
    dom.retryBtn.hidden = true;
  }

  function setStageOverlay({ visible, loading = false, icon = "📷", heading = "", subtext = "" }) {
    dom.stageOverlay.hidden = !visible;
    if (!visible) return;
    dom.stageSpinner.hidden = !loading;
    dom.stageIcon.hidden = loading;
    dom.stageIcon.textContent = icon;
    dom.stageHeading.textContent = heading;
    dom.stageSubtext.innerHTML = subtext;
  }

  function setHandStatus(mode) {
    dom.handStatusBadge.classList.remove("status-idle", "status-detected", "status-none");
    if (mode === "detected") {
      dom.handStatusBadge.classList.add("status-detected");
      dom.handStatusText.textContent = "Hand detected";
    } else if (mode === "none") {
      dom.handStatusBadge.classList.add("status-none");
      dom.handStatusText.textContent = "No hand";
    } else {
      dom.handStatusBadge.classList.add("status-idle");
      dom.handStatusText.textContent = "Camera off";
    }
  }

  function setCameraButton(running, busy = false) {
    dom.cameraToggleBtn.disabled = busy;
    dom.cameraToggleBtn.classList.toggle("is-running", running);
    if (busy) {
      dom.cameraToggleLabel.textContent = running ? "Stopping..." : "Starting...";
    } else {
      dom.cameraToggleLabel.textContent = running ? "Stop Camera" : "Start Camera";
    }
  }

  function isExtraGesturesActive() {
    // Play vs CPU strictly uses Rock / Paper / Scissors for reliable rounds
    return state.appMode === "detect" && state.extraGesturesEnabled;
  }

  function syncGestureSetUI() {
    const inGame = state.appMode === "game";
    dom.extraGesturesToggle.disabled = inGame;
    const showExtras = isExtraGesturesActive();
    for (const chip of dom.extraLegendChips) {
      chip.hidden = !showExtras;
    }
  }

  function setAppMode(mode) {
    if (state.appMode === mode) return;
    cancelCountdown();
    state.appMode = mode;

    const isGame = mode === "game";
    dom.modeDetectBtn.classList.toggle("is-active", !isGame);
    dom.modeDetectBtn.setAttribute("aria-pressed", String(!isGame));
    dom.modeGameBtn.classList.toggle("is-active", isGame);
    dom.modeGameBtn.setAttribute("aria-pressed", String(isGame));
    dom.gameCard.hidden = !isGame;

    // Reset smoother when switching modes so stale extra gestures don't linger in game mode
    state.candidateGesture = "none";
    state.candidateFrames = 0;
    if (isGame && !RPS_MOVES.includes(state.displayedGesture)) {
      state.displayedGesture = "none";
      renderDisplayedGesture("none", false);
    }

    syncGestureSetUI();
  }

  function renderDisplayedGesture(gestureId, animate = false) {
    const meta = GESTURE_META[gestureId] || GESTURE_META.none;
    dom.gestureEmoji.textContent = meta.emoji;
    dom.gestureName.textContent = meta.label;

    if (animate && gestureId !== "none") {
      dom.gestureEmoji.classList.remove("pop");
      void dom.gestureEmoji.offsetWidth;
      dom.gestureEmoji.classList.add("pop");
      setTimeout(() => dom.gestureEmoji.classList.remove("pop"), 180);
    }

    for (const chip of dom.legendChips) {
      chip.classList.toggle("is-active", chip.dataset.gesture === gestureId);
    }
  }

  function renderStability(rawGesture) {
    let frames = 0;
    let badgeText = "Waiting";
    let badgeClass = "";

    if (!state.running) {
      frames = 0;
      badgeText = "Idle";
    } else if (rawGesture === state.displayedGesture) {
      frames = state.displayedGesture === "none" ? 0 : SMOOTHING_FRAMES;
      badgeText = state.displayedGesture === "none" ? "Waiting" : "Stable";
      badgeClass = state.displayedGesture === "none" ? "" : "is-locked";
    } else {
      frames = Math.min(state.candidateFrames, SMOOTHING_FRAMES);
      badgeText = "Settling";
      badgeClass = "is-settling";
    }

    const pct = Math.round((frames / SMOOTHING_FRAMES) * 100);
    dom.stabilityText.textContent = `${frames} / ${SMOOTHING_FRAMES} frames`;
    dom.stabilityBarFill.style.width = `${pct}%`;
    dom.stabilityBarTrack.setAttribute("aria-valuenow", String(pct));

    dom.stabilityBadge.textContent = badgeText;
    dom.stabilityBadge.className = `stability-badge ${badgeClass}`.trim();
  }

  function renderConfidence(score) {
    if (typeof score !== "number" || Number.isNaN(score)) {
      dom.confidenceText.textContent = "—";
      dom.confidenceBarFill.style.width = "0%";
      dom.confidenceBarTrack.setAttribute("aria-valuenow", "0");
      return;
    }
    const pct = Math.max(0, Math.min(100, Math.round(score * 100)));
    dom.confidenceText.textContent = `${pct}%`;
    dom.confidenceBarFill.style.width = `${pct}%`;
    dom.confidenceBarTrack.setAttribute("aria-valuenow", String(pct));
  }

  function renderDebug(classification) {
    dom.debugRawGesture.textContent = `Raw: ${classification ? classification.gesture : "none"}`;

    const fingerKeys = ["thumb", "index", "middle", "ring", "pinky"];
    for (const key of fingerKeys) {
      const row = document.querySelector(`.finger-row[data-finger="${key}"]`);
      const ratioEl = document.getElementById(`ratio-${key}`);
      const stateEl = document.getElementById(`state-${key}`);

      if (!classification || !classification.fingers) {
        row.classList.remove("is-extended");
        ratioEl.textContent = "—";
        stateEl.textContent = "—";
        continue;
      }

      const info = classification.fingers[key];
      row.classList.toggle("is-extended", info.extended);
      ratioEl.textContent = `${info.ratio.toFixed(2)}×`;
      stateEl.textContent = info.extended ? "Extended" : "Curled";
    }

    if (classification?.metrics) {
      const { pinchRatio, spreadRatio } = classification.metrics;
      dom.debugExtraMetrics.textContent = ` Pinch: ${pinchRatio.toFixed(2)} · V-spread: ${spreadRatio.toFixed(2)}`;
    } else {
      dom.debugExtraMetrics.textContent = "";
    }
  }

  function resetTelemetry() {
    state.displayedGesture = "none";
    state.candidateGesture = "none";
    state.candidateFrames = 0;
    state.latestRawGesture = "none";
    state.frameTimestamps = [];
    dom.fpsValue.textContent = "0";

    setHandStatus("idle");
    renderDisplayedGesture("none", false);
    renderStability("none");
    renderConfidence(null);
    renderDebug(null);
  }

  // --------------------------------------------------------------------------
  // Play vs Computer Mode (3-2-1 Countdown + Random CPU Pick + Score)
  // --------------------------------------------------------------------------

  function updateScoreboard() {
    dom.scorePlayer.textContent = String(state.game.score.player);
    dom.scoreDraws.textContent = String(state.game.score.draws);
    dom.scoreCpu.textContent = String(state.game.score.cpu);
  }

  function setRoundBanner(text, outcomeClass = "") {
    dom.roundBanner.textContent = text;
    dom.roundBanner.className = `round-banner ${outcomeClass}`.trim();
  }

  function cancelCountdown() {
    for (const id of state.game.timers) {
      clearTimeout(id);
    }
    state.game.timers = [];
    state.game.active = false;
    dom.countdownOverlay.hidden = true;
    dom.playRoundBtn.disabled = false;
    dom.playRoundBtn.textContent = "Start 3-2-1 Round";
  }

  function showCountdownStep(text, hint) {
    dom.countdownOverlay.hidden = false;
    dom.countdownNumber.textContent = text;
    dom.countdownHint.textContent = hint;

    // Retrigger CSS pulse animation on each tick
    dom.countdownNumber.style.animation = "none";
    void dom.countdownNumber.offsetWidth;
    dom.countdownNumber.style.animation = "";
  }

  async function startGameRound() {
    if (state.game.active) return;

    // Auto-start the camera if the user clicks Play before starting the webcam
    if (!state.running) {
      await startCamera();
      if (!state.running) return;
    }

    state.game.active = true;
    dom.playRoundBtn.disabled = true;
    dom.playRoundBtn.textContent = "Round in progress...";

    dom.roundPlayerEmoji.textContent = "🤔";
    dom.roundPlayerLabel.textContent = "Get ready...";
    dom.roundCpuEmoji.textContent = "🤖";
    dom.roundCpuLabel.textContent = "Thinking...";
    setRoundBanner("Hold Rock, Paper, or Scissors steady!");

    const steps = [
      { delay: 0, text: "3", hint: "Get your hand in view..." },
      { delay: 850, text: "2", hint: "Choose Rock, Paper, or Scissors..." },
      { delay: 1700, text: "1", hint: "Hold steady!" },
      { delay: 2550, text: "SHOOT!", hint: "Locking in gesture..." },
    ];

    for (const step of steps) {
      const id = setTimeout(() => showCountdownStep(step.text, step.hint), step.delay);
      state.game.timers.push(id);
    }

    const resolveId = setTimeout(() => {
      finishGameRound();
    }, 2850);
    state.game.timers.push(resolveId);
  }

  function finishGameRound() {
    // Prefer the smoothed gesture; fall back to latest raw RPS gesture if user moved right on "SHOOT!"
    let playerMove = RPS_MOVES.includes(state.displayedGesture) ? state.displayedGesture : null;
    if (!playerMove && RPS_MOVES.includes(state.latestRawGesture)) {
      playerMove = state.latestRawGesture;
    }

    const cpuMove = RPS_MOVES[Math.floor(Math.random() * RPS_MOVES.length)];
    const cpuMeta = GESTURE_META[cpuMove];

    dom.roundCpuEmoji.textContent = cpuMeta.emoji;
    dom.roundCpuLabel.textContent = cpuMeta.label;

    if (!playerMove) {
      dom.roundPlayerEmoji.textContent = "❓";
      dom.roundPlayerLabel.textContent = "No RPS gesture";
      setRoundBanner("No Rock, Paper, or Scissors detected — try again!", "outcome-draw");
    } else {
      const playerMeta = GESTURE_META[playerMove];
      dom.roundPlayerEmoji.textContent = playerMeta.emoji;
      dom.roundPlayerLabel.textContent = playerMeta.label;

      const outcome = evaluateRpsRound(playerMove, cpuMove);
      if (outcome === "win") {
        state.game.score.player += 1;
        setRoundBanner(`You win! ${playerMeta.label} beats ${cpuMeta.label}.`, "outcome-win");
      } else if (outcome === "lose") {
        state.game.score.cpu += 1;
        setRoundBanner(`CPU wins! ${cpuMeta.label} beats ${playerMeta.label}.`, "outcome-lose");
      } else {
        state.game.score.draws += 1;
        setRoundBanner(`Draw! You both chose ${playerMeta.label}.`, "outcome-draw");
      }
      updateScoreboard();
    }

    cancelCountdown();
  }

  // --------------------------------------------------------------------------
  // MediaPipe Model Loading
  // --------------------------------------------------------------------------

  async function ensureHandLandmarker() {
    if (state.handLandmarker) return state.handLandmarker;
    if (state.modelLoading) return null;

    state.modelLoading = true;
    setStageOverlay({
      visible: true,
      loading: true,
      heading: "Loading hand tracking model...",
      subtext: "Fetching MediaPipe HandLandmarker from CDN (cached after first load).",
    });

    try {
      const visionModule = await import(MEDIAPIPE_BUNDLE_URL);
      const { FilesetResolver, HandLandmarker } = visionModule;

      if (HandLandmarker.HAND_CONNECTIONS) {
        state.handConnections = HandLandmarker.HAND_CONNECTIONS;
      }

      const filesetResolver = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);

      const commonOptions = {
        runningMode: "VIDEO",
        numHands: 1,
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      };

      try {
        // Prefer GPU delegate for smooth real-time FPS
        state.handLandmarker = await HandLandmarker.createFromOptions(filesetResolver, {
          ...commonOptions,
          baseOptions: {
            modelAssetPath: HAND_MODEL_URL,
            delegate: "GPU",
          },
        });
      } catch (gpuError) {
        console.warn("GPU delegate unavailable, falling back to CPU delegate:", gpuError);
        state.handLandmarker = await HandLandmarker.createFromOptions(filesetResolver, {
          ...commonOptions,
          baseOptions: {
            modelAssetPath: HAND_MODEL_URL,
            delegate: "CPU",
          },
        });
      }

      return state.handLandmarker;
    } catch (error) {
      console.error("Failed to load MediaPipe HandLandmarker:", error);
      throw new Error(
        `Could not load the MediaPipe hand tracking model. Check your internet connection and verify access to jsdelivr.net and storage.googleapis.com. (${error.message || error})`
      );
    } finally {
      state.modelLoading = false;
    }
  }

  // --------------------------------------------------------------------------
  // Camera Lifecycle
  // --------------------------------------------------------------------------

  function describeCameraError(err) {
    const name = err?.name || "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      return {
        title: "Camera Permission Denied",
        message:
          "Please allow webcam access in your browser's address bar (click the camera/site-settings icon), then click Retry.",
      };
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return {
        title: "No Camera Found",
        message: "No webcam was detected on this device. Connect a camera and try again.",
      };
    }
    if (name === "NotReadableError" || name === "TrackStartError") {
      return {
        title: "Camera In Use",
        message:
          "Your camera appears to be in use by another application or browser tab. Close it and click Retry.",
      };
    }
    if (name === "SecurityError") {
      return {
        title: "Insecure Context",
        message:
          "Webcam access requires localhost or HTTPS. Start a local server (e.g. python -m http.server 8000) and open http://localhost:8000.",
      };
    }
    return {
      title: "Camera Error",
      message: err?.message || "Unable to access the webcam.",
    };
  }

  async function startCamera() {
    clearError();
    setCameraButton(false, true);

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showError(
        "Webcam Unavailable",
        "Your browser does not expose getUserMedia here. Make sure you are running Chrome via a local server (http://localhost:8000) rather than opening the HTML file directly.",
        false
      );
      setCameraButton(false, false);
      return;
    }

    try {
      // Step 1: Load the MediaPipe model (if not already loaded)
      await ensureHandLandmarker();

      // Step 2: Request webcam stream
      setStageOverlay({
        visible: true,
        loading: true,
        heading: "Requesting camera access...",
        subtext: "Approve the camera permission prompt in Chrome to start live detection.",
      });

      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: "user",
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });
      } catch (constraintErr) {
        if (constraintErr?.name === "OverconstrainedError") {
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        } else {
          throw constraintErr;
        }
      }

      state.stream = stream;
      dom.video.srcObject = stream;

      const [videoTrack] = stream.getVideoTracks();
      if (videoTrack) {
        videoTrack.addEventListener("ended", () => {
          if (state.running) {
            stopCamera();
            showError("Camera Disconnected", "The webcam feed ended unexpectedly. Click Retry to reconnect.");
          }
        });
      }

      await new Promise((resolve, reject) => {
        const onLoaded = () => {
          dom.video.removeEventListener("error", onError);
          resolve();
        };
        const onError = () => {
          dom.video.removeEventListener("loadedmetadata", onLoaded);
          reject(new Error("Failed to read video stream metadata."));
        };
        if (dom.video.readyState >= 1) {
          resolve();
        } else {
          dom.video.addEventListener("loadedmetadata", onLoaded, { once: true });
          dom.video.addEventListener("error", onError, { once: true });
        }
      });

      await dom.video.play();

      // Match canvas and stage aspect ratio to the exact camera feed so landmarks align 1:1
      syncCanvasSize();

      state.running = true;
      state.lastVideoTime = -1;
      state.frameTimestamps = [];
      setStageOverlay({ visible: false });
      setHandStatus("none");
      setCameraButton(true, false);

      // Start the VIDEO detection loop
      state.rafId = requestAnimationFrame(detectLoop);
    } catch (error) {
      stopCamera();
      const isModelError =
        typeof error?.message === "string" && error.message.includes("MediaPipe hand tracking model");
      if (isModelError) {
        showError("Model Load Failed", error.message, true);
        setStageOverlay({
          visible: true,
          loading: false,
          icon: "⚠️",
          heading: "Model failed to load",
          subtext: "Verify your internet connection and click <strong>Retry</strong>.",
        });
      } else {
        const { title, message } = describeCameraError(error);
        showError(title, message, true);
        setStageOverlay({
          visible: true,
          loading: false,
          icon: "🚫",
          heading: title,
          subtext: "Grant camera permission in Chrome and click <strong>Retry</strong>.",
        });
      }
    }
  }

  function stopCamera() {
    cancelCountdown();
    state.running = false;

    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }

    if (state.stream) {
      for (const track of state.stream.getTracks()) {
        track.stop();
      }
      state.stream = null;
    }

    dom.video.srcObject = null;
    ctx.clearRect(0, 0, dom.canvas.width, dom.canvas.height);

    resetTelemetry();
    setCameraButton(false, false);
    setStageOverlay({
      visible: true,
      loading: false,
      icon: "📷",
      heading: "Ready to detect gestures",
      subtext: "Click <strong>Start Camera</strong> to enable your webcam and begin tracking.",
    });
  }

  function syncCanvasSize() {
    const width = dom.video.videoWidth;
    const height = dom.video.videoHeight;
    if (!width || !height) return;

    if (dom.canvas.width !== width || dom.canvas.height !== height) {
      dom.canvas.width = width;
      dom.canvas.height = height;
    }
    dom.videoStage.style.aspectRatio = `${width} / ${height}`;
  }

  // --------------------------------------------------------------------------
  // Drawing 21 Hand Landmarks & Connections
  // --------------------------------------------------------------------------

  function drawHandOverlay(landmarks) {
    const { width, height } = dom.canvas;
    ctx.clearRect(0, 0, width, height);

    if (!landmarks || landmarks.length < 21) return;

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // Draw skeleton connections
    ctx.strokeStyle = "rgba(34, 211, 238, 0.85)";
    ctx.lineWidth = Math.max(2.5, width * 0.0035);
    ctx.beginPath();
    for (const connection of state.handConnections) {
      const start = landmarks[connection.start];
      const end = landmarks[connection.end];
      if (!start || !end) continue;
      ctx.moveTo(start.x * width, start.y * height);
      ctx.lineTo(end.x * width, end.y * height);
    }
    ctx.stroke();

    // Draw all 21 landmark joints
    const baseRadius = Math.max(3.5, width * 0.0045);
    for (let i = 0; i < landmarks.length; i++) {
      const pt = landmarks[i];
      const x = pt.x * width;
      const y = pt.y * height;
      const isTip = FINGERTIP_INDICES.has(i);
      const isWrist = i === LANDMARK.WRIST;

      ctx.beginPath();
      ctx.arc(x, y, isTip ? baseRadius * 1.45 : isWrist ? baseRadius * 1.3 : baseRadius, 0, Math.PI * 2);

      if (isTip) {
        ctx.fillStyle = "#34d399";
      } else if (isWrist) {
        ctx.fillStyle = "#818cf8";
      } else {
        ctx.fillStyle = "#f8fafc";
      }
      ctx.fill();

      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "#090d16";
      ctx.stroke();
    }

    ctx.restore();
  }

  // --------------------------------------------------------------------------
  // Smoothing & Detection Loop (requestAnimationFrame)
  // --------------------------------------------------------------------------

  function updateSmoothing(rawGesture) {
    state.latestRawGesture = rawGesture;

    if (rawGesture === state.candidateGesture) {
      state.candidateFrames += 1;
    } else {
      state.candidateGesture = rawGesture;
      state.candidateFrames = 1;
    }

    if (
      state.candidateFrames >= SMOOTHING_FRAMES &&
      state.displayedGesture !== state.candidateGesture
    ) {
      state.displayedGesture = state.candidateGesture;
      renderDisplayedGesture(state.displayedGesture, true);
    }

    renderStability(rawGesture);
  }

  function updateFps(now) {
    state.frameTimestamps.push(now);
    const cutoff = now - 1000;
    while (state.frameTimestamps.length > 0 && state.frameTimestamps[0] < cutoff) {
      state.frameTimestamps.shift();
    }

    if (now - state.lastFpsUpdate >= 200) {
      dom.fpsValue.textContent = String(state.frameTimestamps.length);
      state.lastFpsUpdate = now;
    }
  }

  function detectLoop(now) {
    if (!state.running) return;

    if (dom.video.readyState >= 2 && dom.video.currentTime !== state.lastVideoTime) {
      state.lastVideoTime = dom.video.currentTime;
      syncCanvasSize();
      updateFps(now);

      try {
        const result = state.handLandmarker.detectForVideo(dom.video, now);
        const landmarks = result.landmarks?.[0] || null;
        const confidence = result.handednesses?.[0]?.[0]?.score ?? null;

        if (landmarks) {
          setHandStatus("detected");
          drawHandOverlay(landmarks);

          const aspectRatio = dom.canvas.width / (dom.canvas.height || 1);
          const classification = classifyGesture(landmarks, {
            aspectRatio,
            includeExtraGestures: isExtraGesturesActive(),
          });

          updateSmoothing(classification.gesture);
          renderConfidence(confidence);
          renderDebug(classification);
        } else {
          setHandStatus("none");
          ctx.clearRect(0, 0, dom.canvas.width, dom.canvas.height);
          updateSmoothing("none");
          renderConfidence(null);
          renderDebug(null);
        }
      } catch (err) {
        console.error("Frame detection error:", err);
      }
    }

    state.rafId = requestAnimationFrame(detectLoop);
  }

  // --------------------------------------------------------------------------
  // Event Listeners
  // --------------------------------------------------------------------------

  dom.cameraToggleBtn.addEventListener("click", () => {
    if (state.running) {
      stopCamera();
    } else {
      startCamera();
    }
  });

  dom.retryBtn.addEventListener("click", () => {
    startCamera();
  });

  dom.debugToggleBtn.addEventListener("click", () => {
    const willOpen = dom.debugPanel.hidden;
    dom.debugPanel.hidden = !willOpen;
    dom.debugToggleBtn.setAttribute("aria-expanded", String(willOpen));
  });

  dom.modeDetectBtn.addEventListener("click", () => setAppMode("detect"));
  dom.modeGameBtn.addEventListener("click", () => setAppMode("game"));

  dom.extraGesturesToggle.addEventListener("change", () => {
    state.extraGesturesEnabled = dom.extraGesturesToggle.checked;
    syncGestureSetUI();
  });

  dom.playRoundBtn.addEventListener("click", () => {
    startGameRound();
  });

  dom.resetScoreBtn.addEventListener("click", () => {
    state.game.score = { player: 0, draws: 0, cpu: 0 };
    updateScoreboard();
    dom.roundPlayerEmoji.textContent = "—";
    dom.roundPlayerLabel.textContent = "Waiting";
    dom.roundCpuEmoji.textContent = "—";
    dom.roundCpuLabel.textContent = "Waiting";
    setRoundBanner("Score reset. Show Rock, Paper, or Scissors when the countdown hits 0.");
  });

  window.addEventListener("keydown", (event) => {
    if (
      event.code === "Space" &&
      state.appMode === "game" &&
      !state.game.active &&
      event.target.tagName !== "BUTTON" &&
      event.target.tagName !== "INPUT"
    ) {
      event.preventDefault();
      startGameRound();
    }
  });

  window.addEventListener("beforeunload", () => {
    if (state.stream) {
      for (const track of state.stream.getTracks()) {
        track.stop();
      }
    }
  });

  // Initialize clean idle UI
  syncGestureSetUI();
  updateScoreboard();
  resetTelemetry();
}
