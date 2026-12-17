/**
 * extension/setup/setup.js — Visible permission setup page.
 *
 * Offscreen documents cannot display Chrome's webcam permission prompt, so this
 * page calls getUserMedia once under the extension origin, confirms access, stops
 * the test stream immediately, and notifies the service worker.
 */

const grantBtn = document.getElementById('grant-btn');
const startBtn = document.getElementById('start-btn');
const statusBox = document.getElementById('status-box');
const previewWrap = document.getElementById('preview-wrap');
const setupVideo = document.getElementById('setup-video');

let activeTestStream = null;

function stopTestStream() {
  if (!activeTestStream) return;
  for (const track of activeTestStream.getTracks()) {
    track.stop();
  }
  activeTestStream = null;
  setupVideo.srcObject = null;
}

function setStatus(kind, text) {
  statusBox.dataset.kind = kind;
  statusBox.textContent = text;
}

async function checkExistingPermission() {
  try {
    if (navigator.permissions?.query) {
      const perm = await navigator.permissions.query({ name: 'camera' });
      if (perm.state === 'granted') {
        await chrome.runtime.sendMessage({ type: 'CAMERA_PERMISSION_GRANTED', autoStart: false });
        setStatus('ok', 'Camera permission is already granted for Air Mouse! You can enable tracking now.');
        grantBtn.textContent = 'Test Camera Again';
        startBtn.hidden = false;
      }
    }
  } catch {
    // Some Chrome builds don't support permissions.query({ name: 'camera' })
  }
}

grantBtn.addEventListener('click', async () => {
  grantBtn.disabled = true;
  setStatus('info', 'Requesting camera permission...');

  try {
    stopTestStream();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    activeTestStream = stream;
    setupVideo.srcObject = stream;
    previewWrap.hidden = false;
    await setupVideo.play();

    // Stop the temporary setup stream shortly after confirming camera works
    // so the offscreen document can take exclusive ownership cleanly.
    setTimeout(() => {
      stopTestStream();
    }, 1500);

    await chrome.runtime.sendMessage({ type: 'CAMERA_PERMISSION_GRANTED', autoStart: false });
    setStatus(
      'ok',
      'Camera permission granted! Click "Enable Air Mouse Now" or use Alt+Shift+A on any webpage.'
    );
    grantBtn.textContent = 'Camera Verified';
    startBtn.hidden = false;
  } catch (err) {
    stopTestStream();
    previewWrap.hidden = true;
    if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
      setStatus(
        'error',
        'Camera permission was denied. Click the camera icon in Chrome’s address bar (or open chrome://settings/content/camera) to allow access for Air Mouse, then try again.'
      );
    } else if (err?.name === 'NotFoundError') {
      setStatus('error', 'No webcam was found on this device. Connect a camera and try again.');
    } else {
      setStatus('error', `Could not access camera: ${err?.message || 'Unknown error'}`);
    }
  } finally {
    grantBtn.disabled = false;
  }
});

startBtn.addEventListener('click', async () => {
  stopTestStream();
  startBtn.disabled = true;
  const res = await chrome.runtime.sendMessage({ type: 'SET_ENABLED', enabled: true });
  if (res?.ok) {
    setStatus('ok', 'Air Mouse is now ON! Switch to any webpage to use hand gestures (Alt+Shift+A to toggle).');
    startBtn.textContent = 'Air Mouse Running';
  } else {
    setStatus('error', res?.error || 'Could not start Air Mouse.');
    startBtn.disabled = false;
  }
});

window.addEventListener('pagehide', stopTestStream);
checkExistingPermission();

