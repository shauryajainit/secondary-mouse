# Hand Gesture RPS

A zero-build, single-page web app that detects **Rock, Paper, Scissors** (plus optional **Thumbs Up**, **Peace**, and **OK**) hand gestures in real time from your webcam using [MediaPipe Tasks Vision](https://ai.google.dev/edge/mediapipe/solutions/vision/hand_landmarker) (`HandLandmarker`).

## Features

- **Mirrored live camera feed** with a 21-point hand landmark & skeleton overlay (`<canvas>`).
- **Rotation-invariant gesture classification** (`classifyGesture()` in `app.js`) using wrist-to-fingertip vs. wrist-to-PIP distances — no ML training required.
- **5-frame gesture smoothing** with live stability progress bar and MediaPipe hand detection confidence readout.
- **Live telemetry**: FPS counter, `Hand detected / No hand` status pill, and a toggleable **Debug** panel showing per-finger extension status and tip/PIP distance ratios.
- **Play vs CPU mode**: 3-2-1-SHOOT countdown overlay, random computer move, round outcome banner, and live scoreboard (press `Space` to start a round hands-free).
- **Extended Gestures toggle**: enables `👍 Thumbs Up`, `✌️ Peace`, and `👌 OK` via the same classifier structure while keeping Play vs CPU locked to Rock / Paper / Scissors.
- **Resilient error handling**: clear messages and retry actions for denied camera permission, missing/busy camera, insecure context, and CDN/model load failures (with automatic GPU → CPU delegate fallback).

## Project Files

- `index.html` — Single-page semantic markup
- `style.css` — Dark, responsive layout and animations
- `app.js` — MediaPipe `HandLandmarker` (`@mediapipe/tasks-vision@0.10.21`), `classifyGesture()`, smoothing, camera lifecycle, and Play vs CPU game logic

## How to Run

Chrome requires `http://localhost` (or HTTPS) for `getUserMedia` webcam access and ES modules. Start a local static server from this folder:

### Using Python (recommended)

```bash
python -m http.server 8000
```

Then open **http://localhost:8000** in **Google Chrome** and click **Start Camera**.

### Alternative: Node.js

```bash
npx serve .
```

## Gesture Rules (`classifyGesture`)

For each non-thumb finger (index, middle, ring, pinky), the finger is **extended** when:

```text
dist(wrist, fingertip) > dist(wrist, PIP) × 1.08
```

Distances are aspect-ratio-corrected so detection stays accurate regardless of hand rotation.

| Gesture | Rule |
| --- | --- |
| **✊ Rock** | 0 fingers extended (index, middle, ring, pinky curled) |
| **✋ Paper** | All 4 fingers extended |
| **✌️ Scissors** | Index & middle extended; ring & pinky curled |
| **👍 Thumbs Up** *(Extended)* | All 4 fingers curled; thumb extended outward from the palm |
| **👌 OK** *(Extended)* | Thumb tip & index tip pinched together; middle, ring, pinky extended |
| **✌️ Peace** *(Extended)* | Index & middle extended upright in a V-shape (angled/narrow V stays Scissors) |

## Troubleshooting

- **Camera permission denied**: Click the camera/site-settings icon in Chrome's address bar, allow camera access for `localhost`, and click **Retry**.
- **Model failed to load**: Confirm you have internet access to `cdn.jsdelivr.net` (WASM/SDK) and `storage.googleapis.com` (`hand_landmarker.task`), then click **Retry**.
- **Opened via `file://`**: Always serve over `http://localhost` (e.g., `python -m http.server 8000`), as Chrome blocks ES modules and webcam access on `file://` URLs.

