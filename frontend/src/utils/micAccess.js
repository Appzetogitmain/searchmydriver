/**
 * The one place the app asks for the microphone.
 *
 * Everything that needs the mic (in-app calls, the "enable calling" banner)
 * goes through `acquireMicrophone`, for two reasons:
 *
 *  1. **Only ever one live mic stream.** Android WebViews and most mobile
 *     browsers hand the microphone to a single capture session. A stream that
 *     was never stopped — a call that ended badly, a permission probe, a
 *     screen that unmounted mid-prompt — keeps holding the device, and the
 *     next `getUserMedia` fails with `NotReadableError`, which the user sees
 *     as "your microphone is being used by another app". Releasing whatever
 *     we still hold *before* asking again removes that whole class of bug.
 *
 *  2. **A busy mic is usually busy for a moment, not forever.** The OS needs a
 *     beat to tear down the previous capture session (the ringtone's audio
 *     focus, a just-ended call, the dialer). So a failure is retried, and the
 *     retry drops the processed-audio constraints: on Android the echo
 *     cancellation / AGC path asks for the hardware voice-communication
 *     source, which can be unavailable while plain `{ audio: true }` works.
 */
// Extension spelled out so this module also loads under plain node, which is
// how `tests/micAccess.test.mjs` exercises it. Vite resolves it either way.
import { requestNativeMicPermission } from './nativeMic.js';

/** Preferred: processed audio, which is what a voice call wants. */
const PREFERRED_CONSTRAINTS = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};
/** Fallback: raw capture, for devices whose processed path is unavailable. */
const BASIC_CONSTRAINTS = { audio: true };

/** Errors that mean "the device is busy right now" — worth retrying. */
const BUSY_ERRORS = new Set(['NotReadableError', 'AbortError', 'TrackStartError']);

/** Backoff between attempts, in ms. One short, one longer. */
const RETRY_DELAYS_MS = [400, 900];

/** The stream we currently hold, so it can never be left running. */
let activeStream = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stopStream(stream) {
  if (!stream) return;
  try {
    stream.getTracks().forEach((t) => t.stop());
  } catch {
    /* already gone */
  }
}

/**
 * Stop the microphone stream this module handed out, if any. Safe to call
 * repeatedly and when no call is up.
 */
export function releaseMicrophone(stream) {
  if (stream && stream !== activeStream) stopStream(stream);
  if (activeStream) {
    stopStream(activeStream);
    activeStream = null;
  }
}

/** True while this module is holding a live mic stream. */
export function isMicrophoneBusy() {
  return Boolean(activeStream?.getAudioTracks().some((t) => t.readyState === 'live'));
}

/**
 * Ask the native wrapper for RECORD_AUDIO (a no-op in a plain browser, where
 * the browser prompts by itself).
 *
 * Resolves true / false / null — see `nativeMic.requestNativeMicPermission`.
 * Throws `NotAllowedError` only when the wrapper explicitly said no, so the
 * caller can show "blocked in settings" rather than a generic failure.
 */
async function ensureNativePermission() {
  const native = await requestNativeMicPermission();
  if (native === false) {
    const err = new Error('Microphone permission denied by the app');
    err.name = 'NotAllowedError';
    throw err;
  }
  return native;
}

/**
 * Get a microphone stream, retrying a busy device.
 *
 * `{ probe: true }` means "I only wanted to know whether this works" — the
 * stream is stopped before resolving, so a permission check never leaves the
 * mic held (and never blocks the call that follows).
 */
export async function acquireMicrophone({ probe = false } = {}) {
  // Never ask for the device while we are still holding it.
  releaseMicrophone();
  await ensureNativePermission();

  let lastError;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    // First try wants processed audio; later tries accept whatever the device
    // will give us, which is better than no call at all.
    const constraints = attempt === 0 ? PREFERRED_CONSTRAINTS : BASIC_CONSTRAINTS;
    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      if (probe) {
        stopStream(stream);
        return null;
      }
      activeStream = stream;
      return stream;
    } catch (err) {
      lastError = err;
      // A denial or a missing device will not fix itself by waiting.
      if (!BUSY_ERRORS.has(err?.name)) throw err;
      if (attempt === RETRY_DELAYS_MS.length) break;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError;
}

/** User-facing explanation for a failed `acquireMicrophone`. */
export function micErrorMessage(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Microphone permission is blocked. Allow it in your browser/app settings to make calls.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'No microphone found on this device.';
  }
  if (BUSY_ERRORS.has(name)) {
    return 'Your microphone is busy in another app. Close it (or end that call) and try again.';
  }
  return 'Could not access the microphone.';
}
