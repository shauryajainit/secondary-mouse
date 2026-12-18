# Air Mouse — Hand-Gesture Virtual Mouse (Chrome MV3 Extension + Standalone Demo)

Control the browser cursor, left/right click, drag, scroll smoothly, and draw vector annotations hands-free using your webcam and local MediaPipe hand tracking. All vision processing runs **100% locally on your device** — camera frames never leave your machine and are never stored.

---

## Repository Layout

- `shared/` — Single-source-of-truth ES modules reused by both the Chrome extension and the standalone demo (`config.js`, `gestures.js`, `handTracker.js`, `inputDispatcher.js`, `aimAssist.js`, `annotate.js`, `cursor.js`).
- `extension/` — Self-contained Manifest V3 Chrome extension ready for **Load unpacked** (includes bundled offline MediaPipe JS/WASM/model, service worker, `USER_MEDIA` offscreen tracker, camera setup page, live-preview popup, Shadow DOM content script, and generated PNG icons).
- `demo/` — Standalone test website (`demo/index.html`, `demo/style.css`, `demo/app.js`) with interactive targets, precision aim-assist strip, right-click zone, whiteboard, and scroll tracks.
- `scripts/` — Reproducible build & asset scripts (`generate-icons.py`, `fetch-mediapipe.mjs`, `build.mjs`).

---

## Build & Load the Chrome Extension (MV3)

### 1. Build Steps
From the project root:

```bash
npm install
npm run icons
npm run fetch-assets
npm run build
```

*(On Windows PowerShell if `npm.ps1` is blocked by execution policy, use `npm.cmd install`, `npm.cmd run icons`, `npm.cmd run fetch-assets`, and `npm.cmd run build`.)*

What each step does:
- `npm run icons` — Generates 16×16, 48×48, and 128×128 PNG icons in `extension/icons/`.
- `npm run fetch-assets` — Downloads pinned `@mediapipe/tasks-vision@0.10.18` (`vision_bundle.mjs`, SIMD/non-SIMD WASM files) and `hand_landmarker.task` into `extension/vendor/mediapipe/` so zero remote code runs in MV3.
- `npm run build` — Syncs `shared/*.js` into `extension/shared/` and bundles `extension/content/content.js` into `extension/content/content.bundle.js` via `esbuild`.

### 2. Load Unpacked in Chrome
1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the `extension/` folder.

### 3. Grant Camera Permission
Chrome MV3 offscreen documents cannot display a permission prompt directly:
1. On first install, Air Mouse automatically opens the **Camera Setup** tab (`setup/setup.html`). You can also open it anytime from the extension popup (**Open Camera Setup**).
2. Click **Grant Camera Access** and choose **Allow** in Chrome's prompt.
3. Click **Enable Air Mouse Now**, toggle the switch in the popup, or press **`Alt + Shift + A`** on any `http://` or `https://` webpage.
4. Turning Air Mouse **OFF** closes the offscreen document and stops all webcam tracks immediately.

---

## Run the Standalone Demo Test Page

1. From the project root, start a local server:
   ```bash
   python -m http.server 8000
   ```
2. Open Chrome to:
   ```
   http://localhost:8000/demo/
   ```
3. Click **Start Camera** and allow webcam access.

---

## Full Gesture Table

Finger extension is rotation-invariant (`distance(wrist, tip) > distance(wrist, PIP) * (1 + margin)`). With 2 hands visible, your **Pointer Hand** (default: Right, switchable in Settings) drives the cursor while your **Tool Hand** controls annotation commands; with 1 hand visible, it acts as the Pointer Hand.

### Pointer Hand
| Hand Pose | Gesture | Normal Mode | Annotation Mode |
| --- | --- | --- | --- |
| 1 finger (Index only) | `POINT` | Moves cursor (mirrored X, active-region mapped, One Euro filtered, Aim Assist) | Moves pen/circle cursor (Aim Assist suspended) |
| 2 fingers (Index + Middle) | `CLICK` | Freezes at last `POINT` position and left-clicks once (400 ms cooldown) | Suspended (won't click page targets) |
| Index + Pinky (Middle & Ring curled; thumb tucked or out) | `RIGHT_CLICK` | Freezes at last `POINT` position, dispatches button-2 down/up + `contextmenu` (500 ms cooldown). Opens custom Shadow DOM menu if the page does not call `preventDefault()` | Suspended |
| 3 fingers (Index + Middle + Ring) | `HOLD` | Freezes to press down, then follows hand to drag until release | Draws smooth freehand Pen stroke, or drags Circle radius from start centre |
| Thumb clearly UP (≤40° from vertical, other 4 curled) | `THUMB_UP` | Freezes cursor, shows `▲`, scrolls UP continuously (ramped) | Still scrolls UP |
| Thumb clearly DOWN (≤40° from vertical, other 4 curled) | `THUMB_DOWN` | Freezes cursor, shows `▼`, scrolls DOWN continuously (ramped) | Still scrolls DOWN |
| Thumb clearly RIGHT (≤30° from horizontal in mirrored view, 5-frame debounce) | `THUMB_RIGHT` | Freezes cursor, shows `→`, switches to **Next Tab** (wraps around; hold ~1 s to auto-repeat) | Disabled by default (configurable) |
| Thumb clearly LEFT (≤30° from horizontal in mirrored view, 5-frame debounce) | `THUMB_LEFT` | Freezes cursor, shows `←`, switches to **Previous Tab** (wraps around; hold ~1 s to auto-repeat) | Disabled by default (configurable) |
| OK sign 👌 (thumb+index pinch, middle+ring+pinky up) | `OK_SIGN` | Hold ~0.8 s (either hand) to enter Annotation Mode | Parked |
| Open palm / Fist / Diagonal thumb (30°–50° dead zone) | `OPEN_PALM` / `FIST` / `IDLE` | Cursor parked | Cursor parked |

### Tool Hand (Annotation Mode Commands)
| Hand Pose | Gesture | Action |
| --- | --- | --- |
| OK sign 👌 (when Annotation Mode is OFF) | `OK_SIGN` | Hold ~0.8 s (progress ring) to **enter** Annotation Mode |
| OK sign 👌 (while annotating) | `OK_SIGN` | Selects **Circle** tool while held (returns to **Pen** on release; never switches mid-stroke) |
| Fist (all 5 curled, while annotating) | `FIST` | Hold ~0.8 s (progress ring) to **Undo** last stroke/circle |
| Open palm (all 5 extended, while annotating) | `OPEN_PALM` | Hold ~1.2 s (progress ring) to **Exit** Annotation Mode |

**Global Shortcut:** `Alt + Shift + A` toggles Air Mouse ON / OFF (customizable at `chrome://extensions/shortcuts`).

---

## Architecture, Privacy & Known Limitations

- **Offscreen Tracker + Service Worker Relay**: Webcam capture and MediaPipe run in an extension offscreen document (`chrome.offscreen`, reason `USER_MEDIA`) so tracking persists seamlessly across tab switches. The MV3 service worker relays compact normalized frames to the active tab and fails quietly on restricted origins (`chrome://`, `edge://`, Chrome Web Store).
- **Shadow DOM Isolation**: All injected page UI (virtual cursor, custom right-click menu, toast notifications, annotation toolbar, and full-viewport vector canvas) lives inside an isolated Shadow DOM host (`pointer-events: none`, `z-index: 2147483647`) so webpage CSS cannot break it.
- **Privacy**: No frames leave the device or are stored. A visible camera-active badge appears in both the popup and active page while tracking runs, password field values are never inspected or copied, and turning the toggle OFF immediately stops all camera tracks.
- **Untrusted Events (`isTrusted = false`) & Future `chrome.debugger` Phase**: Script-dispatched DOM events work on most webpages, but browser-gated actions (native OS context menus, `<input type="file">` pickers, fullscreen API, some video players, and clipboard writes) require a trusted user gesture. Air Mouse handles this gracefully by providing a custom Shadow DOM context menu and displaying a non-intrusive toast (*"This page needs a real click"*) when a blocked action is detected. All DOM event synthesis is isolated behind `shared/inputDispatcher.js` so a future phase can swap in a `chrome.debugger` (`Input.dispatchMouseEvent`) dispatcher for fully trusted input (which displays Chrome's yellow debugger banner).

---

## Manual Test Checklist

- [ ] **Camera Setup & Permission**: Load unpacked extension → verify `setup/setup.html` opens → grant permission → toggle ON in popup → verify toolbar badge reads `ON`, popup shows live mirrored landmark preview, and toggling OFF immediately turns off your webcam indicator light.
- [ ] **Global Shortcut**: Press `Alt + Shift + A` on an open webpage to toggle Air Mouse ON and OFF without opening the popup.
- [ ] **Settings Live Sync**: Adjust Pointer Hand, Active Region, Aim Assist sliders, Scroll Speed, and Pen Colour in the popup → confirm changes apply immediately on the active tab and persist after reopening Chrome.
- [ ] **Right Click on a Link**: Point at any `<a href="https://...">` link and perform `RIGHT_CLICK` (Index + Pinky) → verify the Shadow DOM menu appears with **Open link in new tab** → point + 2-finger `CLICK` that item → confirm the link opens in a background tab.
- [ ] **Right Click on a Text Field / Selected Text**: Select text on a webpage (not a password field) and `RIGHT_CLICK` → click **Copy selected text** → verify toast confirms copy (or warns cleanly if clipboard is blocked). Verify right-clicking a password field never offers or logs its contents.
- [ ] **Right Click on a Page With Its Own Context Menu**: Test on `demo/index.html` (**App-Handled Context Menu** pad) or a web app like Figma/Notion → verify `RIGHT_CLICK` opens the app's own custom menu and Air Mouse's fallback menu does NOT appear on top of it.
- [ ] **Google Docs**: Open a Google Doc → test `POINT`, `CLICK` toolbar buttons, `THUMB_UP` / `THUMB_DOWN` scrolling, `RIGHT_CLICK` (Docs handles `contextmenu` itself), and Annotation Mode drawing (`OK_SIGN` 0.8s → `HOLD` freehand & circles → `FIST` undo → `OPEN_PALM` exit).
- [ ] **Tab Switching While Camera Runs**: Turn Air Mouse ON on Tab A → switch to Tab B (`https://...`) → verify the cursor disappears from Tab A and tracks smoothly on Tab B without restarting the camera. Switch to `chrome://extensions` or Chrome Web Store → verify it fails quietly with no console errors, then resumes when returning to a normal webpage.
- [ ] **Tab Switching Gestures (`THUMB_RIGHT` / `THUMB_LEFT`)**:
  - Open **3+ tabs** in the current Chrome window (including at least one `chrome://` tab, e.g. `chrome://extensions`).
  - Point your thumb sideways to your **right** (`THUMB_RIGHT`, index/middle/ring/pinky curled) → verify it switches to the **next tab**, cancels any active hold, shows the `→ Next tab: <title>` Shadow DOM toast on normal pages, and displays the virtual cursor immediately at the same relative position without needing a `POINT` gesture first.
  - Point your thumb sideways to your **left** (`THUMB_LEFT`) → verify it switches to the **previous tab** and shows `← Prev tab: <title>`.
  - Keep switching past the last and first tabs → verify it **wraps around** cleanly at both ends within the current window only, and switches cleanly into and back out of `chrome://` tabs (with no toast/overlay error on `chrome://`).
  - **Hold to repeat**: hold `THUMB_RIGHT` (or `THUMB_LEFT`) for ~1 s → verify it fires once immediately on entry, then auto-repeats at ~0.8 s intervals (and obeys your configured Repeat Delay, Cooldown, and Swap Direction settings).
  - **No false triggers during scroll**: perform `THUMB_UP` and `THUMB_DOWN` scrolling and tilt slightly → verify the 30°–50° diagonal dead zone returns `IDLE` and never accidentally switches tabs.
  - **Disabled in Annotation Mode**: enter Annotation Mode (`OK_SIGN` 0.8 s) and perform `THUMB_LEFT` / `THUMB_RIGHT` → verify nothing switches while annotating (until you uncheck **Off in Draw** in settings).
