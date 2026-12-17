# Air Mouse — Webcam Hand-Gesture Virtual Mouse

A standalone, zero-build HTML/CSS/JS test site for controlling a virtual cursor and drawing on-screen annotations with one or two hands via MediaPipe Tasks Vision (`HandLandmarker`). The tracking, gesture classification, smoothing, aim assist, scrolling, annotation, and cursor-event modules are intentionally decoupled from the demo page so they can be ported directly into a Chrome extension.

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

## Two-Hand Roles

`HandLandmarker` runs with `numHands: 2` and flips MediaPipe's handedness labels to match the mirrored camera preview:

- **Pointer Hand** (default: **Right**, switchable to **Left** in Settings): drives the virtual cursor, clicks, drags, scrolls, and draws strokes/circles while annotating.
- **Tool Hand** (the other hand): reserved for annotation commands (circle tool, undo, exit). It never moves the cursor.
- **Single-hand fallback**: if only one hand is visible, it acts as the pointer hand so everything works seamlessly with one hand. Each hand has its own independent gesture debouncer.

## Gestures

Finger extension is rotation-invariant: a finger counts as extended when `distance(wrist, tip) > distance(wrist, PIP) * (1 + margin)`.

### Pointer Hand
| Hand Pose | Gesture | Normal Mode | Annotation Mode |
| --- | --- | --- | --- |
| 1 finger (index only) | `POINT` | Moves virtual cursor (with Aim Assist) | Moves pen/circle cursor (Aim Assist paused) |
| 2 fingers (index + middle) | `CLICK` | Freezes & clicks once (400 ms cooldown) | Suspended (won't click page elements) |
| 3 fingers (index + middle + ring) | `HOLD` | Freezes to grab, then drags page targets | Draws freehand Pen stroke or drags Circle radius from start centre |
| Thumb clearly UP (4 fingers curled) | `THUMB_UP` | Freezes cursor & scrolls UP (ramped) | Still scrolls UP |
| Thumb clearly DOWN (4 fingers curled) | `THUMB_DOWN` | Freezes cursor & scrolls DOWN (ramped) | Still scrolls DOWN |
| OK sign 👌 (thumb+index pinch, 3 fingers up) | `OK_SIGN` | Hold ~0.8 s (either hand) to enter Annotation Mode | Parked |
| Open palm / Fist / Sideways thumb | `OPEN_PALM` / `FIST` / `IDLE` | Cursor parked | Cursor parked |

### Tool Hand (Annotation Commands)
| Hand Pose | Gesture | Action |
| --- | --- | --- |
| OK sign 👌 (when Annotation Mode is OFF) | `OK_SIGN` | Hold ~0.8 s (progress ring) to **enter** Annotation Mode |
| OK sign 👌 (while annotating) | `OK_SIGN` | Selects **Circle** tool while held (returns to **Pen** when released; never switches mid-stroke) |
| Fist (all 5 curled, while annotating) | `FIST` | Hold ~0.8 s (progress ring) to **Undo** the last annotation (fires once per hold) |
| Open palm (all 5 extended, while annotating) | `OPEN_PALM` | Hold ~1.2 s (progress ring) to **Exit** Annotation Mode |

> Fallback toolbar controls (**Annotate / Exit**, **Undo**, **Clear All**) are also available on-screen.

## Annotation Mode Details

- **Vector overlay (`annotate.js`)**: full-viewport fixed `<canvas>` (`pointer-events: none`) handling `devicePixelRatio`, window `resize`, and `scroll` re-rendering from a vector list of strokes and circles so resizing or scrolling never loses drawings.
- **Pen tool**: smooth quadratic midpoint freehand strokes, ignoring consecutive points closer than ~2 px.
- **Circle tool**: records the cursor position where pointer `HOLD` starts as the circle centre and grows radius = `distance(centre, cursor)` live in any direction with a floating radius label (`r: N px`), committing on release.
- **Aim Assist automatically pauses** while annotating so target snapping never distorts drawn lines, and resumes automatically on exit.

## Settings (Unified Live `config`)

- **Core**: Active Region Margin, One Euro Stillness (`minCutoff`) & Fast Speed (`beta`), Finger Margin, Confirm Frames, Click Cooldown.
- **Aim Assist**: Master toggle, individual layer toggles (**Slowdown**, **Snap**, **Visual**), Snap Radius (`60 px`), Snap Strength (`55%`), Slowdown Factor (`0.40×`).
- **Thumb Scroll**: Base Speed (`180 px/s`), Max Speed (`1100 px/s`), ~1.5 s smooth ramp, nearest scrollable ancestor detection with `window` fallback.
- **Annotation & Two-Hand**: Pointer Hand (`Right` / `Left`), Pen Colour presets (6 colours), Pen Width (`1–18 px`), OK Pinch Threshold (`0.38`), Enter Hold (`800 ms`), Exit Hold (`1200 ms`), Undo Hold (`800 ms`).

## Project Structure

- `index.html` — Demo test playground (whiteboard practice pad, 7 multi-size buttons, 10-button Aim Assist strip, toggle switch, checkbox, counter, hover card, draggable box + drop zone, inner scrollable panel, tall page scroll track, dual-hand live telemetry, tuning sliders, event log, floating annotation toolbar, and corner camera preview).
- `style.css` — Demo page styles only.
- `handTracker.js` — MediaPipe `HandLandmarker` wrapper (`VIDEO` mode, `numHands: 2`, flipped mirrored handedness, role assignment, dual-hand color-coded debug overlay).
- `gestures.js` — Pure `classifyGesture(landmarks, config)` (`POINT`, `CLICK`, `HOLD`, `THUMB_UP`, `THUMB_DOWN`, `OK_SIGN`, `OPEN_PALM`, `FIST`, `IDLE`), `assignHandRoles`, and `GestureStabilizer`. Zero DOM dependencies.
- `aimAssist.js` — Interactive target detector (~200 ms + `MutationObserver`), slowdown friction, magnetic snap with 1.5× hysteresis & movement-direction preference, fast-flick override, and scoped target highlight CSS.
- `annotate.js` — Standalone Annotation Mode vector canvas engine (strokes, circles, DPR/resize/scroll handling, charge timers with release latches, undo/clear).
- `cursor.js` — Self-contained `VirtualCursor` + `OneEuroFilter` + `AimAssist` integration + delta-time continuous scrolling + annotation cursor shapes, live circle radius badge, and SVG circular charge progress ring.
- `app.js` — Connects the core modules to the demo test page and holds the single live-tunable `config` object.

## Porting to a Chrome Extension (Manifest V3)

1. **Extension Page (Side Panel or Dedicated Tab) → runs `handTracker.js` + `gestures.js`**
   - Runs webcam capture + 2-hand MediaPipe tracking once under `chrome-extension://<id>` (avoiding per-site camera permission prompts and CSP blocks), with local bundled MediaPipe JS/WASM/model assets.
   - Streams compact per-frame pointer & tool hand packets to the active tab via `chrome.runtime.Port` / `chrome.tabs.sendMessage`.

2. **Content Script → runs `cursor.js` + `aimAssist.js` + `annotate.js`**
   - Injects the virtual cursor, aim-assist target scanner, and full-viewport annotation canvas overlay directly into web pages.
   - `annotate.js` only depends on cursor coordinates, per-hand gesture states, config, and a `<canvas>`, so it mounts cleanly onto any webpage as a content-script overlay.
