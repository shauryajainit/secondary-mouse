/**
 * handTracker.js — MediaPipe Tasks Vision HandLandmarker wrapper (VIDEO mode, up to 2 hands).
 *
 * Uses a pinned jsDelivr CDN version of @mediapipe/tasks-vision with zero build step.
 * Flips MediaPipe's handedness labels to match the mirrored camera view, assigns
 * pointer/tool hand roles, and renders color-coded skeletons on the debug overlay.
 */

import { assignHandRoles } from './gestures.js';

export const MEDIAPIPE_VERSION = '0.10.18';
export const VISION_BUNDLE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/vision_bundle.mjs`;
export const WASM_BASE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm`;
export const HAND_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

/** Standard 21-point MediaPipe hand skeleton connections */
export const HAND_CONNECTIONS = Object.freeze([
  [0, 1], [1, 2], [2, 3], [3, 4],       // Thumb
  [0, 5], [5, 6], [6, 7], [7, 8],       // Index
  [5, 9], [9, 10], [10, 11], [11, 12],  // Middle
  [9, 13], [13, 14], [14, 15], [15, 16], // Ring
  [13, 17], [17, 18], [18, 19], [19, 20], // Pinky
  [0, 17],                               // Palm base
]);

/**
 * Flip MediaPipe's handedness label because the webcam view is mirrored:
 * a user's physical right hand is reported as "Left" in unmirrored image space.
 */
export function flipHandedness(rawLabel) {
  const lower = String(rawLabel || '').toLowerCase();
  if (lower === 'left') return 'right';
  if (lower === 'right') return 'left';
  return 'right';
}

export class HandTracker {
  /**
   * @param {{
   *   videoElement: HTMLVideoElement,
   *   canvasElement?: HTMLCanvasElement | null,
   *   config?: { activeRegionMargin?: number, showDebugOverlay?: boolean, pointerHand?: 'right' | 'left' },
   *   onResults?: (payload: {
   *     hands: Array<{ landmarks: Array<{x:number,y:number,z:number}>, handedness: 'left'|'right', rawHandedness: string, score: number }>,
   *     pointerHand: object | null,
   *     toolHand: object | null,
   *     landmarks: Array<{x:number,y:number,z:number}> | null,
   *     fps: number,
   *     timestampMs: number,
   *   }) => void,
   *   onStatus?: (status: { state: 'idle' | 'loading' | 'running' | 'error', message: string }) => void,
   *   onError?: (err: { code: string, message: string, cause?: unknown }) => void,
   * }} options
   */
  constructor({ videoElement, canvasElement = null, config = {}, onResults, onStatus, onError }) {
    this.video = videoElement;
    this.canvas = canvasElement;
    this.ctx = canvasElement ? canvasElement.getContext('2d') : null;
    this.config = config;
    this.onResults = onResults || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onError = onError || (() => {});

    this.handLandmarker = null;
    this.stream = null;
    this.running = false;
    this.rafId = null;
    this.lastVideoTime = -1;

    // Rolling FPS meter
    this._frameCount = 0;
    this._fpsWindowStart = 0;
    this.fps = 0;
  }

  /**
   * Lazy-load MediaPipe Tasks Vision + HandLandmarker model (GPU with CPU fallback).
   */
  async _ensureModelLoaded() {
    if (this.handLandmarker) return;

    this.onStatus({ state: 'loading', message: 'Loading MediaPipe HandLandmarker...' });

    let FilesetResolver;
    let HandLandmarker;
    try {
      const visionModule = await import(VISION_BUNDLE_URL);
      FilesetResolver = visionModule.FilesetResolver;
      HandLandmarker = visionModule.HandLandmarker;
      if (!FilesetResolver || !HandLandmarker) {
        throw new Error('MediaPipe bundle missing HandLandmarker exports.');
      }
    } catch (cause) {
      throw Object.assign(
        new Error(
          'Failed to load MediaPipe Tasks Vision from jsDelivr CDN. Check your internet connection and reload.'
        ),
        { code: 'MODEL_LOAD_FAILED', cause }
      );
    }

    let vision;
    try {
      vision = await FilesetResolver.forVisionTasks(WASM_BASE_URL);
    } catch (cause) {
      throw Object.assign(
        new Error('Failed to initialize MediaPipe WASM runtime from CDN.'),
        { code: 'WASM_LOAD_FAILED', cause }
      );
    }

    const createWithDelegate = async (delegate) =>
      HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: HAND_MODEL_URL,
          delegate,
        },
        runningMode: 'VIDEO',
        numHands: 2,
        minHandDetectionConfidence: 0.55,
        minHandPresenceConfidence: 0.55,
        minTrackingConfidence: 0.55,
      });

    try {
      this.handLandmarker = await createWithDelegate('GPU');
    } catch (gpuErr) {
      console.warn('[Air Mouse] GPU delegate unavailable, falling back to CPU:', gpuErr);
      try {
        this.handLandmarker = await createWithDelegate('CPU');
      } catch (cpuErr) {
        throw Object.assign(
          new Error('Failed to load the HandLandmarker model file.'),
          { code: 'MODEL_LOAD_FAILED', cause: cpuErr }
        );
      }
    }
  }

  async start() {
    if (this.running) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const err = {
        code: 'CAMERA_UNSUPPORTED',
        message:
          'Webcam API (getUserMedia) is unavailable. Make sure you are running on localhost or HTTPS in Chrome.',
      };
      this.onStatus({ state: 'error', message: err.message });
      this.onError(err);
      return;
    }

    try {
      await this._ensureModelLoaded();

      this.onStatus({ state: 'loading', message: 'Requesting webcam access...' });

      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 30, max: 60 },
        },
        audio: false,
      });

      this.video.srcObject = this.stream;
      this.video.playsInline = true;
      this.video.muted = true;
      await this.video.play();

      this._syncCanvasSize();
      this.running = true;
      this.lastVideoTime = -1;
      this._frameCount = 0;
      this._fpsWindowStart = performance.now();
      this.fps = 0;

      this.onStatus({ state: 'running', message: 'Tracking active (2 hands)' });
      this._loop();
    } catch (rawErr) {
      this.stop();
      const normalized = this._normalizeError(rawErr);
      this.onStatus({ state: 'error', message: normalized.message });
      this.onError(normalized);
    }
  }

  stop() {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.video) {
      this.video.srcObject = null;
    }
    this._clearCanvas();
    this.fps = 0;
    this.onStatus({ state: 'idle', message: 'Camera stopped' });
  }

  _normalizeError(err) {
    if (err?.code === 'MODEL_LOAD_FAILED' || err?.code === 'WASM_LOAD_FAILED') {
      return { code: err.code, message: err.message, cause: err.cause };
    }
    if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
      return {
        code: 'CAMERA_DENIED',
        message:
          'Camera permission was denied. Allow camera access in your browser address bar and click "Start Camera" again.',
        cause: err,
      };
    }
    if (err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError') {
      return {
        code: 'CAMERA_NOT_FOUND',
        message: 'No webcam was detected on this device. Connect a camera and try again.',
        cause: err,
      };
    }
    if (err?.name === 'NotReadableError' || err?.name === 'TrackStartError') {
      return {
        code: 'CAMERA_IN_USE',
        message: 'Webcam is already in use by another application or tab.',
        cause: err,
      };
    }
    return {
      code: 'UNKNOWN_ERROR',
      message: err?.message || 'Unexpected error starting camera or hand tracker.',
      cause: err,
    };
  }

  _syncCanvasSize() {
    if (!this.canvas || !this.video) return;
    const w = this.video.videoWidth || 640;
    const h = this.video.videoHeight || 480;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  _clearCanvas() {
    if (!this.ctx || !this.canvas) return;
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  _drawHandSkeleton(landmarks, role) {
    if (!landmarks || !this.ctx || !this.canvas) return;
    const { width: w, height: h } = this.canvas;
    const ctx = this.ctx;
    const isTool = role === 'tool';

    ctx.save();
    ctx.strokeStyle = isTool ? 'rgba(192, 132, 252, 0.85)' : 'rgba(56, 189, 248, 0.85)';
    ctx.lineWidth = 2.5;
    for (const [startIdx, endIdx] of HAND_CONNECTIONS) {
      const a = landmarks[startIdx];
      const b = landmarks[endIdx];
      ctx.beginPath();
      ctx.moveTo(a.x * w, a.y * h);
      ctx.lineTo(b.x * w, b.y * h);
      ctx.stroke();
    }

    for (let i = 0; i < landmarks.length; i++) {
      const pt = landmarks[i];
      const x = pt.x * w;
      const y = pt.y * h;
      const isHighlight = isTool ? i === 4 || i === 8 : i === 8;

      ctx.beginPath();
      ctx.arc(x, y, isHighlight ? 6.5 : 3.5, 0, Math.PI * 2);
      ctx.fillStyle = isHighlight ? (isTool ? '#e879f9' : '#22d3ee') : '#f8fafc';
      ctx.fill();
      ctx.lineWidth = isHighlight ? 2.5 : 1.5;
      ctx.strokeStyle = isHighlight ? '#0f172a' : isTool ? '#9333ea' : '#0284c7';
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawOverlay(pointerHand, toolHand) {
    if (!this.ctx || !this.canvas) return;
    const { width: w, height: h } = this.canvas;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, w, h);

    if (this.config.showDebugOverlay === false) return;

    // Active region guide box (matches cursor.js activeRegionMargin)
    const margin = Math.min(0.42, Math.max(0, this.config.activeRegionMargin ?? 0.15));
    const rx = margin * w;
    const ry = margin * h;
    const rw = (1 - 2 * margin) * w;
    const rh = (1 - 2 * margin) * h;

    ctx.save();
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.7)';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(rx, ry, rw, rh);
    ctx.restore();

    if (toolHand?.landmarks) this._drawHandSkeleton(toolHand.landmarks, 'tool');
    if (pointerHand?.landmarks) this._drawHandSkeleton(pointerHand.landmarks, 'pointer');
  }

  _loop = () => {
    if (!this.running) return;

    const now = performance.now();

    if (this.video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      this._syncCanvasSize();

      if (this.video.currentTime !== this.lastVideoTime) {
        this.lastVideoTime = this.video.currentTime;

        // Rolling FPS counter over 500ms windows
        this._frameCount += 1;
        const windowMs = now - this._fpsWindowStart;
        if (windowMs >= 500) {
          this.fps = Math.round((this._frameCount * 1000) / windowMs);
          this._frameCount = 0;
          this._fpsWindowStart = now;
        }

        const hands = [];
        try {
          const result = this.handLandmarker.detectForVideo(this.video, now);
          const rawLandmarks = result?.landmarks || [];
          const rawHandednesses = result?.handednesses || result?.handedness || [];

          for (let i = 0; i < rawLandmarks.length; i++) {
            const cat = rawHandednesses[i]?.[0];
            const rawLabel = cat?.categoryName || 'Right';
            hands.push({
              landmarks: rawLandmarks[i],
              handedness: flipHandedness(rawLabel),
              rawHandedness: rawLabel,
              score: cat?.score ?? 1,
            });
          }
        } catch (detectErr) {
          console.error('[Air Mouse] Frame detection error:', detectErr);
        }

        const { pointer, tool } = assignHandRoles(hands, this.config.pointerHand || 'right');

        this._drawOverlay(pointer, tool);
        this.onResults({
          hands,
          pointerHand: pointer,
          toolHand: tool,
          landmarks: pointer?.landmarks || null,
          fps: this.fps,
          timestampMs: now,
        });
      }
    }

    this.rafId = requestAnimationFrame(this._loop);
  };
}
