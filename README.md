# Air Mouse — Webcam Hand-Gesture Virtual Mouse

A standalone, zero-build HTML/CSS/JS test site for controlling a virtual cursor with hand gestures via MediaPipe Tasks Vision (`HandLandmarker`). The tracking, gesture classification, smoothing, and cursor-event modules are intentionally decoupled from the demo page so they can be ported directly into a Chrome extension.

## Quick Start

ES modules and `navigator.mediaDevices.getUserMedia` require a local HTTP server (not `file://`).

1. Open a terminal in this folder (`camera reader`):
   ```bash
   python -m http.server 8000
   ```
2. Open Chrome and navigate to:
   ```
   http://localhost:8000
   ```
3. Click **Start Camera** and grant webcam permission when prompted.

> MediaPipe Tasks Vision (`@mediapipe/tasks-vision@0.10.18`) and `hand_landmarker.task` are loaded from jsDelivr / Google Cloud Storage on first start, so an internet connection is required when starting the camera.

## Gestures

Finger extension is rotation-invariant: a finger counts as extended when `distance(wrist, tip) > distance(wrist, PIP) * (1 + margin)`.

| Hand Pose | Gesture | Behavior |
| --- | --- | --- |
| 1 finger (index only) | `POINT` | Moves the virtual cursor (mirrored X, active-region mapped, One Euro filtered) |
| 2 fingers (index + middle) | `CLICK` | Freezes cursor at the last `POINT` position and fires a single click (400 ms cooldown) |
| 3 fingers (index + middle + ring) | `HOLD` | Freezes at the last `POINT` position to send `pointerdown`/`mousedown`, then follows your hand to drag until released (`pointerup`/`mouseup`) |
| Fist, open palm, or anything else | `IDLE` | Parks the cursor in place with no actions |

## Project Structure

- `index.html` — Demo test playground (7 buttons of varied sizes including a 28×24px tiny target, toggle switch, checkbox, counter, hover card, draggable box + drop zone, status telemetry, tuning sliders, event log, and corner camera preview).
- `style.css` — Demo page styles only.
- `handTracker.js` — MediaPipe `HandLandmarker` wrapper (`VIDEO` mode, 1 hand, `requestAnimationFrame` loop, FPS counter, GPU→CPU fallback, debug landmark & active-region overlay).
- `gestures.js` — Pure `classifyGesture(landmarks, config)` function and `GestureStabilizer` (consecutive-frame debounce). Zero DOM dependencies.
- `cursor.js` — Self-contained `VirtualCursor` + `OneEuroFilter`. Injects its own cursor DOM & CSS, applies mirrored active-region mapping, freezes on click/hold entry, and dispatches synthetic `pointer*`/`mouse*`/`click` events via `document.elementFromPoint`.
- `app.js` — Connects the core modules to the demo test page and holds the single live-tunable `config` object.

## Porting to a Chrome Extension (Manifest V3)

The codebase is split along the exact boundary required for a Chrome extension:

1. **Extension Page (Side Panel or Dedicated Tab) → runs `handTracker.js` + `gestures.js`**
   - Content scripts injected into arbitrary websites cannot reliably request or persist webcam access (permissions are scoped per origin and blocked by many site CSPs/iframes).
   - Instead, run `HandTracker` and `classifyGesture` / `GestureStabilizer` inside an extension-owned page (e.g., Chrome Side Panel or a pinned extension tab where camera permission is granted once for `chrome-extension://<id>`).
   - On each frame, send lightweight cursor packets (`{ tip, gesture, rawGesture, gestureChanged, timestampMs }` or `{ noHand: true }`) to the active tab via a `chrome.runtime.Port` / `chrome.tabs.sendMessage` (relayed through the background service worker if needed).
   - Note for MV3 CSP: bundle the `@mediapipe/tasks-vision` JS, WASM binaries, and `hand_landmarker.task` locally inside the extension package (instead of loading remote scripts from jsDelivr), since MV3 disallows remotely hosted code.

2. **Content Script → runs `cursor.js`**
   - Inject `cursor.js` into target pages as a content script.
   - `VirtualCursor` already injects its own scoped cursor stylesheet and overlay `<div>`, manages One Euro smoothing and freeze semantics, and dispatches standard DOM events (`pointermove`, `mousemove`, `mouseover`, `mouseout`, `pointerdown`, `mousedown`, `pointerup`, `mouseup`, `click`) via `document.elementFromPoint`.
   - Simply feed incoming extension messages directly into `cursor.update(...)` and `cursor.updateNoHand(...)`.

