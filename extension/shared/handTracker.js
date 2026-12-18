/**
 * shared/handTracker.js — Low-latency MediaPipe Tasks Vision HandLandmarker wrapper (VIDEO mode).
 *
 * Optimizations:
 * - GPU delegate first with automatic CPU fallback.
 * - Dynamic `numHands`: starts at 1 hand by default (only switches to 2 via `setOptions`
 *   when annotation mode needs the tool hand).
 * - Camera constraints locked to 640x480 @ 30fps (`max: 30`) to avoid unnecessary 60fps decode.
 * - Downscales frames to 320x240 on a dedicated offscreen canvas before detection (4x fewer
 *   pixels uploaded/processed with full normalized landmark precision).
 * - Non-queuing frame skip + cooperative main-thread yield (`minYieldMs`) so Chrome's shared
 *   extension renderer thread ALWAYS stays free to open toolbar popups & side panels instantly.
 * - Reports per-frame stage timings (`camMs`, `detectMs`, `captureEpochMs`) for latency HUD.
 */

import { assignHandRoles } from './gestures.js';

export const MEDIAPIPE_VERSION = '0.10.18';
export const VISION_BUNDLE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/vision_bundle.mjs`;
export const WASM_BASE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}/wasm`;
export const HAND_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

export const HAND_CONNECTIONS = Object.freeze([
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
]);

/**
 * Flip MediaPipe's handedness label because the webcam view is mirrored.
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
   *   visionBundleUrl?: string,
   *   wasmBaseUrl?: string,
   *   modelUrl?: string,
   *   loopMode?: 'raf' | 'video',
   *   timerWorkerUrl?: string | null,
   *   targetFps?: number,
   *   initialNumHands?: number,
   *   detectWidth?: number,
   *   detectHeight?: number,
   *   minYieldMs?: number,
   *   onResults?: Function,
   *   onStatus?: Function,
   *   onError?: Function,
   *   onInitLog?: (entry: { count: number, reason: string, delegate: string, ts: number }) => void,
   * }} options
   */
  constructor({
    videoElement,
    canvasElement = null,
    config = {},
    visionBundleUrl = VISION_BUNDLE_URL,
    wasmBaseUrl = WASM_BASE_URL,
    modelUrl = HAND_MODEL_URL,
    loopMode = 'raf',
    timerWorkerUrl = null,
    targetFps = 30,
    initialNumHands = 1,
    detectWidth = 320,
    detectHeight = 240,
    minYieldMs = 4,
    onResults,
    onStatus,
    onError,
    onInitLog,
  }) {
    this.video = videoElement;
    this.canvas = canvasElement;
    this.ctx = canvasElement ? canvasElement.getContext('2d') : null;
    this.config = config;
    this.visionBundleUrl = visionBundleUrl;
    this.wasmBaseUrl = wasmBaseUrl;
    this.modelUrl = modelUrl;
    this.loopMode = loopMode;
    this.timerWorkerUrl = timerWorkerUrl;
    this.targetFps = Math.max(10, Math.min(30, targetFps));
    this.numHands = initialNumHands === 2 ? 2 : 1;
    this.detectWidth = Math.max(0, Number(detectWidth) || 0);
    this.detectHeight = Math.max(0, Number(detectHeight) || 0);
    this.minYieldMs = Math.max(0, Number(minYieldMs) || 0);
    this.onResults = onResults || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onError = onError || (() => {});
    this.onInitLog = onInitLog || (() => {});

    this.handLandmarker = null;
    this._modelPromise = null;
    this._startPromise = null;
    this._visionFileset = null;
    this._delegate = null;
    this._updatingNumHands = false;

    // Dedicated downscale canvas for fast MediaPipe input upload
    this._detectCanvas = null;
    this._detectCtx = null;
    if (this.detectWidth > 0 && this.detectHeight > 0 && typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      c.width = this.detectWidth;
      c.height = this.detectHeight;
      this._detectCanvas = c;
      this._detectCtx = c.getContext('2d', { alpha: false, desynchronized: true });
    }

    this.stream = null;
    this.running = false;
    this.starting = false;

    // Loop handles & non-queuing frame-skip state
    this.rafId = null;
    this.rvfcId = null;
    this.timeoutId = null;
    this.timerWorker = null;
    this.loopDriver = loopMode === 'raf' ? 'raf' : 'idle';
    this._processing = false;
    this._nextAllowedFrameMs = 0;
    this._droppedFrames = 0;

    // Strictly increasing timestamps & frame deduplication
    this.lastVideoTime = -1;
    this._lastDetectTimestampMs = -1;
    this._lastResultAtMs = 0;

    // Init audit & FPS diagnostics
    this.initCount = 0;
    this.lastInitReason = 'never';
    this._frameCount = 0;
    this._loopTickCount = 0;
    this._fpsWindowStart = 0;
    this.fps = 0;
    this.loopFps = 0;
  }

  /**
   * Dynamically switch between 1 hand (fast default) and 2 hands (annotation mode)
   * without restarting the camera or reloading WASM.
   */
  async setNumHands(count) {
    const next = count === 2 ? 2 : 1;
    if (next === this.numHands) return;
    this.numHands = next;

    if (!this.handLandmarker || this._updatingNumHands) return;
    this._updatingNumHands = true;
    try {
      if (typeof this.handLandmarker.setOptions === 'function') {
        await this.handLandmarker.setOptions({ numHands: this.numHands });
      }
    } catch (err) {
      console.warn('[Air Mouse Tracker] setOptions(numHands) failed:', err);
    } finally {
      this._updatingNumHands = false;
    }
  }

  async _ensureModelLoaded(reason = 'initial-start', forceRecreate = false) {
    if (forceRecreate && this.handLandmarker) {
      try {
        this.handLandmarker.close();
      } catch {
        // Ignore close errors
      }
      this.handLandmarker = null;
      this._modelPromise = null;
    }

    if (this.handLandmarker) return this.handLandmarker;
    if (this._modelPromise) return this._modelPromise;

    this._modelPromise = (async () => {
      this.onStatus({ state: 'loading', message: 'Loading MediaPipe HandLandmarker...' });

      let FilesetResolver;
      let HandLandmarker;
      try {
        const visionModule = await import(this.visionBundleUrl);
        FilesetResolver = visionModule.FilesetResolver;
        HandLandmarker = visionModule.HandLandmarker;
        if (!FilesetResolver || !HandLandmarker) {
          throw new Error('MediaPipe bundle missing HandLandmarker exports.');
        }
      } catch (cause) {
        throw Object.assign(
          new Error('Failed to load MediaPipe Tasks Vision bundle.'),
          { code: 'MODEL_LOAD_FAILED', cause }
        );
      }

      if (!this._visionFileset) {
        try {
          this._visionFileset = await FilesetResolver.forVisionTasks(this.wasmBaseUrl);
        } catch (cause) {
          throw Object.assign(
            new Error('Failed to initialize MediaPipe WASM runtime.'),
            { code: 'WASM_LOAD_FAILED', cause }
          );
        }
      }

      const createWithDelegate = async (delegate) =>
        HandLandmarker.createFromOptions(this._visionFileset, {
          baseOptions: {
            modelAssetPath: this.modelUrl,
            delegate,
          },
          runningMode: 'VIDEO',
          numHands: this.numHands,
          // Keep full 100% frame sensing reliable at bottom & corners even when wrist approaches border
          minHandDetectionConfidence: 0.42,
          minHandPresenceConfidence: 0.32,
          minTrackingConfidence: 0.32,
        });

      let chosenDelegate = 'GPU';
      try {
        this.handLandmarker = await createWithDelegate('GPU');
      } catch (gpuErr) {
        chosenDelegate = 'CPU';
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

      this._delegate = chosenDelegate;
      this.initCount += 1;
      this.lastInitReason = reason;
      console.info(
        `[Air Mouse Tracker] HandLandmarker initialized (#${this.initCount}, delegate=${chosenDelegate}, numHands=${this.numHands}, input=${this.detectWidth || 640}x${this.detectHeight || 480}, reason=${reason})`
      );
      this.onInitLog({
        count: this.initCount,
        reason,
        delegate: chosenDelegate,
        ts: Date.now(),
      });
      return this.handLandmarker;
    })();

    try {
      return await this._modelPromise;
    } catch (err) {
      this._modelPromise = null;
      throw err;
    }
  }

  async start(reason = 'initial-start') {
    if (this.running) return;
    if (this._startPromise) return this._startPromise;

    this.starting = true;
    this._startPromise = this._startInternal(reason);
    try {
      await this._startPromise;
    } finally {
      this.starting = false;
      this._startPromise = null;
    }
  }

  async restart(reason = 'watchdog-restart') {
    console.warn(`[Air Mouse Tracker] Restarting stream & landmarker (reason=${reason})`);
    this._stopLoopOnly();
    this._stopStreamOnly();
    this.running = false;
    await this._ensureModelLoaded(reason, true);
    await this.start(reason);
  }

  async _startInternal(reason) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const err = {
        code: 'CAMERA_UNSUPPORTED',
        message: 'Webcam API (getUserMedia) is unavailable in this context.',
      };
      this.onStatus({ state: 'error', message: err.message });
      this.onError(err);
      return;
    }

    try {
      await this._ensureModelLoaded(reason, false);
      this.onStatus({ state: 'loading', message: 'Requesting webcam access...' });

      if (!this.stream || !this._isStreamLive()) {
        this._stopStreamOnly();
        console.info(`[Air Mouse Tracker] Opening 640x480@30 webcam stream (reason=${reason})`);
        this.stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: 'user',
            width: { ideal: 640, max: 640 },
            height: { ideal: 480, max: 480 },
            frameRate: { ideal: 30, max: 30 },
          },
          audio: false,
        });
      }

      this.video.srcObject = this.stream;
      this.video.playsInline = true;
      this.video.muted = true;
      await this.video.play();

      this._syncCanvasSize();
      this.running = true;
      this._processing = false;
      this._nextAllowedFrameMs = 0;
      this.lastVideoTime = -1;
      this._frameCount = 0;
      this._loopTickCount = 0;
      this._droppedFrames = 0;
      this._fpsWindowStart = performance.now();
      this._lastResultAtMs = performance.now();
      this.fps = 0;
      this.loopFps = 0;

      this.onStatus({
        state: 'running',
        message: `Tracking active (${this.numHands} hand${this.numHands > 1 ? 's' : ''})`,
      });
      this._startLoop();
    } catch (rawErr) {
      this.stop();
      const normalized = this._normalizeError(rawErr);
      this.onStatus({ state: 'error', message: normalized.message });
      this.onError(normalized);
    }
  }

  _isStreamLive() {
    if (!this.stream) return false;
    const tracks = this.stream.getVideoTracks();
    return tracks.length > 0 && tracks[0].readyState === 'live';
  }

  _stopLoopOnly() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.rvfcId !== null && typeof this.video?.cancelVideoFrameCallback === 'function') {
      try {
        this.video.cancelVideoFrameCallback(this.rvfcId);
      } catch {
        // Ignore
      }
      this.rvfcId = null;
    }
    if (this.timeoutId !== null) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
    if (this.timerWorker) {
      try {
        this.timerWorker.postMessage({ type: 'stop' });
        this.timerWorker.terminate();
      } catch {
        // Ignore
      }
      this.timerWorker = null;
    }
    this._processing = false;
  }

  _stopStreamOnly() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.video) {
      this.video.srcObject = null;
    }
  }

  stop() {
    this.running = false;
    this._stopLoopOnly();
    this._stopStreamOnly();
    this._clearCanvas();
    this.fps = 0;
    this.loopFps = 0;
    this.loopDriver = 'stopped';
    this.onStatus({ state: 'idle', message: 'Camera stopped' });
  }

  destroy() {
    this.stop();
    if (this.handLandmarker) {
      try {
        this.handLandmarker.close();
      } catch {
        // Ignore
      }
      this.handLandmarker = null;
    }
    this._modelPromise = null;
  }

  getDiagnostics() {
    const track = this.stream?.getVideoTracks?.()[0] || null;
    const now = performance.now();
    return {
      running: this.running,
      starting: this.starting,
      loopDriver: this.loopDriver,
      loopFps: this.loopFps,
      detectFps: this.fps,
      numHands: this.numHands,
      detectWidth: this._detectCanvas ? this.detectWidth : this.video?.videoWidth || 640,
      detectHeight: this._detectCanvas ? this.detectHeight : this.video?.videoHeight || 480,
      droppedFrames: this._droppedFrames,
      videoReadyState: this.video ? this.video.readyState : -1,
      videoWidth: this.video ? this.video.videoWidth : 0,
      videoHeight: this.video ? this.video.videoHeight : 0,
      trackState: track ? `${track.readyState}${track.muted ? ' (muted)' : ''}` : 'none',
      lastResultAgeMs:
        this.running && this._lastResultAtMs > 0
          ? Math.max(0, Math.round(now - this._lastResultAtMs))
          : -1,
      initCount: this.initCount,
      lastInitReason: this.lastInitReason,
      delegate: this._delegate || 'none',
    };
  }

  _startLoop() {
    this._stopLoopOnly();

    if (this.loopMode === 'raf') {
      this.loopDriver = 'raf';
      this._rafStep();
      return;
    }

    // Offscreen / background-safe non-queuing driver:
    // 1) Attach rVFC for lowest latency when a new decoded camera frame lands.
    // 2) Drive a one-shot unthrottled Web Worker timer that schedules the NEXT tick
    //    only AFTER the current frame completes + cooperative main-thread yield.
    const hasRVFC = typeof this.video?.requestVideoFrameCallback === 'function';
    if (hasRVFC) {
      this.loopDriver = 'rVFC';
      this._scheduleRVFC();
    }

    if (this.timerWorkerUrl && typeof Worker !== 'undefined') {
      try {
        this.timerWorker = new Worker(this.timerWorkerUrl);
        this.timerWorker.onmessage = (ev) => {
          if (!this.running) return;
          if (ev.data?.type === 'tick') {
            const elapsed = this._processFrame('worker-timer', null);
            this._scheduleNextWorkerTick(elapsed);
          }
        };
        this.loopDriver = hasRVFC ? 'rVFC+worker' : 'worker-timer';
        this._scheduleNextWorkerTick(0);
        return;
      } catch (err) {
        console.warn('[Air Mouse Tracker] Timer worker unavailable, using setTimeout:', err);
        this.timerWorker = null;
      }
    }

    this.loopDriver = hasRVFC ? 'rVFC+timeout' : 'timeout';
    this._scheduleNextTimeoutTick(0);
  }

  _computeNextDelayMs(frameElapsedMs) {
    const targetPeriodMs = Math.round(1000 / Math.max(10, this.targetFps));
    // Always yield at least minYieldMs so Chrome's shared extension UI thread stays responsive
    return Math.max(this.minYieldMs, Math.round(targetPeriodMs - frameElapsedMs));
  }

  _scheduleNextWorkerTick(frameElapsedMs) {
    if (!this.running || !this.timerWorker) return;
    this.timerWorker.postMessage({
      type: 'schedule',
      delayMs: this._computeNextDelayMs(frameElapsedMs),
      eventName: 'tick',
    });
  }

  _scheduleNextTimeoutTick(frameElapsedMs) {
    if (!this.running) return;
    if (this.timeoutId !== null) clearTimeout(this.timeoutId);
    this.timeoutId = setTimeout(() => {
      this.timeoutId = null;
      if (!this.running) return;
      const elapsed = this._processFrame('timeout', null);
      this._scheduleNextTimeoutTick(elapsed);
    }, this._computeNextDelayMs(frameElapsedMs));
  }

  _scheduleRVFC() {
    if (!this.running || typeof this.video?.requestVideoFrameCallback !== 'function') return;
    this.rvfcId = this.video.requestVideoFrameCallback((_now, metadata) => {
      this.rvfcId = null;
      if (!this.running) return;
      this._processFrame('rVFC', metadata);
      this._scheduleRVFC();
    });
  }

  _rafStep = () => {
    if (!this.running) return;
    this._processFrame('raf', null);
    this.rafId = requestAnimationFrame(this._rafStep);
  };

  _processFrame(_source, rvfcMetadata) {
    if (!this.running || !this.handLandmarker || !this.video || this._updatingNumHands) return 0;

    const frameStartPerf = performance.now();
    this._loopTickCount += 1;

    // Update FPS counters over 500ms windows even if no new video frame arrived
    const windowMs = frameStartPerf - this._fpsWindowStart;
    if (windowMs >= 500) {
      this.fps = Math.round((this._frameCount * 1000) / windowMs);
      this.loopFps = Math.round((this._loopTickCount * 1000) / windowMs);
      this._frameCount = 0;
      this._loopTickCount = 0;
      this._fpsWindowStart = frameStartPerf;
    }

    // Drop/skip frame if already processing or inside cooperative UI yield window
    if (this._processing || frameStartPerf < this._nextAllowedFrameMs) {
      this._droppedFrames += 1;
      return 0;
    }

    if (this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return 0;
    if (this.video.videoWidth === 0 || this.video.videoHeight === 0) return 0;

    // Skip duplicate video frames (always process newest camera frame)
    if (this.video.currentTime === this.lastVideoTime) return 0;

    // Strictly increasing integer-ms timestamps for MediaPipe detectForVideo
    const detectTs = Math.trunc(frameStartPerf);
    if (detectTs <= this._lastDetectTimestampMs) return 0;

    this._processing = true;
    const captureEpochMs = Date.now();
    try {
      this._syncCanvasSize();
      this.lastVideoTime = this.video.currentTime;
      this._lastDetectTimestampMs = detectTs;
      this._frameCount += 1;

      // Stage 1: Camera frame preparation & downscaling (640x480 -> 320x240)
      let detectInput = this.video;
      if (this._detectCtx && this._detectCanvas) {
        this._detectCtx.drawImage(this.video, 0, 0, this.detectWidth, this.detectHeight);
        detectInput = this._detectCanvas;
      }
      const prepEndPerf = performance.now();
      let camCaptureAgeMs = 0;
      if (rvfcMetadata && typeof rvfcMetadata.presentationTime === 'number') {
        const delta = frameStartPerf - rvfcMetadata.presentationTime;
        if (delta > 0 && delta < 100) camCaptureAgeMs = delta;
      }
      const camMs = (prepEndPerf - frameStartPerf) + camCaptureAgeMs;

      // Stage 2: Landmark detection
      const detStartPerf = prepEndPerf;
      const hands = [];
      try {
        const result = this.handLandmarker.detectForVideo(detectInput, detectTs);
        this._lastResultAtMs = performance.now();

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
        return performance.now() - frameStartPerf;
      }
      const detectEndPerf = performance.now();
      const detectMs = detectEndPerf - detStartPerf;

      const { pointer, tool } = assignHandRoles(hands, this.config.pointerHand || 'right');

      if (this.ctx && this.canvas) {
        this._drawOverlay(pointer, tool);
      }

      this.onResults({
        hands,
        pointerHand: pointer,
        toolHand: tool,
        landmarks: pointer?.landmarks || null,
        fps: this.fps,
        timestampMs: detectEndPerf,
        timings: {
          camMs,
          detectMs,
          captureEpochMs: Math.round(captureEpochMs - camCaptureAgeMs),
        },
      });

      const totalElapsed = performance.now() - frameStartPerf;
      // Guarantee cooperative main-thread yield before accepting another frame
      this._nextAllowedFrameMs = performance.now() + this.minYieldMs;
      return totalElapsed;
    } finally {
      this._processing = false;
    }
  }

  _normalizeError(err) {
    if (err?.code === 'MODEL_LOAD_FAILED' || err?.code === 'WASM_LOAD_FAILED') {
      return { code: err.code, message: err.message, cause: err.cause };
    }
    if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
      return {
        code: 'CAMERA_DENIED',
        message: 'Camera permission has not been granted yet. Open Camera Setup to allow access.',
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

  drawHandSkeletonOnContext(ctx, w, h, landmarks, role) {
    if (!landmarks || !ctx) return;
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
      ctx.arc(x, y, isHighlight ? 6 : 3, 0, Math.PI * 2);
      ctx.fillStyle = isHighlight ? (isTool ? '#e879f9' : '#22d3ee') : '#f8fafc';
      ctx.fill();
      ctx.lineWidth = isHighlight ? 2 : 1.25;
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

    const margin = Math.min(0.35, Math.max(0.125, this.config.activeRegionMargin ?? 0.125));
    const rx = margin * w;
    const ry = margin * h;
    const rw = (1 - 2 * margin) * w;
    const rh = (1 - 2 * margin) * h;

    ctx.save();
    // Outer 100% full-frame sensing perimeter
    ctx.strokeStyle = 'rgba(34, 197, 94, 0.45)';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, w - 2, h - 2);
    // Inner active cursor region (max 75%)
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.8)';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(rx, ry, rw, rh);
    ctx.restore();

    if (toolHand?.landmarks) this.drawHandSkeletonOnContext(ctx, w, h, toolHand.landmarks, 'tool');
    if (pointerHand?.landmarks) {
      this.drawHandSkeletonOnContext(ctx, w, h, pointerHand.landmarks, 'pointer');
    }
  }
}
