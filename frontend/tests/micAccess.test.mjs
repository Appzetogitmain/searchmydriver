// Microphone-access tests.   Run: npm run test:mic
//
// What is under test is `src/utils/micAccess.js`, the single gate every part
// of the app goes through to reach the microphone. Two invariants matter, and
// both of them are the difference between a call that connects and the
// "your microphone is used somewhere else" failure:
//
//   1. The app holds at most ONE mic stream, ever. Mobile WebViews hand the
//      device to one capture session; a stream we forgot to stop keeps it, and
//      the next getUserMedia fails with NotReadableError.
//   2. A busy device is retried, and the retry asks for raw audio, because on
//      Android the echo-cancellation path can be unavailable while plain
//      `{ audio: true }` works.
//
// Runs on plain node with a fake `navigator.mediaDevices` and a fake native
// bridge. No browser, no devices, nothing outside this process.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FRONTEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
let fail = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    fail += 1;
    failures.push(name);
    console.log(`  FAIL  ${name}`);
    console.log(`        ${err?.message?.split('\n')[0]}`);
  }
}

/* ------------------------------------------------------------------ fakes */

let stopCount = 0;

function makeStream(label) {
  const track = {
    kind: 'audio',
    label,
    readyState: 'live',
    enabled: true,
    stop() {
      this.readyState = 'ended';
      stopCount += 1;
    },
  };
  const tracks = [track];
  return {
    label,
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
  };
}

function mediaError(name) {
  const err = new Error(name);
  err.name = name;
  return err;
}

/**
 * Install a fake `navigator.mediaDevices.getUserMedia`.
 * `script` is one entry per call: an error name to reject with, or null to
 * resolve a fresh stream. The last entry repeats once exhausted.
 */
function installGetUserMedia(script) {
  const calls = [];
  const gum = async (constraints) => {
    const step = calls.length < script.length ? script[calls.length] : script[script.length - 1];
    calls.push(constraints);
    if (step) throw mediaError(step);
    return makeStream(`stream-${calls.length}`);
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: gum } },
    configurable: true,
    writable: true,
  });
  return calls;
}

/** Install the fake native wrapper bridge (or none). */
function installBridge(bridge) {
  globalThis.window = bridge ? { flutter_inappwebview: { callHandler: bridge } } : {};
}

const wantsProcessedAudio = (c) =>
  Boolean(c?.audio?.echoCancellation && c.audio.noiseSuppression && c.audio.autoGainControl);
const wantsRawAudio = (c) => c?.audio === true;

/* ------------------------------------------------------------------ setup */

installBridge(null);
installGetUserMedia([null]);

const { acquireMicrophone, releaseMicrophone, isMicrophoneBusy, micErrorMessage } = await import(
  '../src/utils/micAccess.js'
);

/** Every test starts with the mic free and the counters zeroed. */
function reset(script = [null], bridge = null) {
  releaseMicrophone();
  stopCount = 0;
  installBridge(bridge);
  return installGetUserMedia(script);
}

console.log('\nmicAccess — acquiring the microphone');

await check('plain browser, mic free: resolves a stream asking for processed audio', async () => {
  const calls = reset([null]);
  const stream = await acquireMicrophone();
  assert.equal(calls.length, 1, 'should need exactly one getUserMedia call');
  assert.ok(wantsProcessedAudio(calls[0]), 'first attempt must ask for echo cancellation');
  assert.ok(stream?.getAudioTracks().length, 'should hand back a stream with an audio track');
  assert.equal(isMicrophoneBusy(), true, 'the module should report it is holding the mic');
});

await check('device busy once, then free: retries and succeeds', async () => {
  const calls = reset(['NotReadableError', null]);
  const stream = await acquireMicrophone();
  assert.equal(calls.length, 2, 'should have retried exactly once');
  assert.ok(stream, 'should resolve a stream on the retry');
  assert.ok(isMicrophoneBusy(), 'the retried stream should be held');
});

await check('the retry drops the processed-audio constraints', async () => {
  const calls = reset(['NotReadableError', null]);
  await acquireMicrophone();
  assert.ok(wantsProcessedAudio(calls[0]), 'attempt 1 asks for processed audio');
  assert.ok(wantsRawAudio(calls[1]), 'attempt 2 must fall back to plain { audio: true }');
});

await check('AbortError is treated as busy and retried', async () => {
  const calls = reset(['AbortError', null]);
  await acquireMicrophone();
  assert.equal(calls.length, 2);
});

await check('TrackStartError is treated as busy and retried', async () => {
  const calls = reset(['TrackStartError', null]);
  await acquireMicrophone();
  assert.equal(calls.length, 2);
});

await check('device busy throughout: three attempts, then NotReadableError', async () => {
  const calls = reset(['NotReadableError']);
  const started = Date.now();
  await assert.rejects(acquireMicrophone(), (err) => err.name === 'NotReadableError');
  assert.equal(calls.length, 3, 'one attempt plus two retries, then give up');
  // 400ms + 900ms of backoff must actually have been waited out: retrying
  // instantly would hit the same still-closing capture session.
  assert.ok(Date.now() - started >= 1200, 'the backoff between attempts must be real');
});

await check('a failed acquire leaves nothing held', async () => {
  reset(['NotReadableError']);
  await assert.rejects(acquireMicrophone());
  assert.equal(isMicrophoneBusy(), false, 'no stream may be left behind after a failure');
});

console.log('\nmicAccess — errors that will not fix themselves');

await check('NotAllowedError throws at once, with no retry', async () => {
  const calls = reset(['NotAllowedError', null]);
  await assert.rejects(acquireMicrophone(), (err) => err.name === 'NotAllowedError');
  assert.equal(calls.length, 1, 'a denied permission must not be retried');
});

await check('NotFoundError throws at once, with no retry', async () => {
  const calls = reset(['NotFoundError', null]);
  await assert.rejects(acquireMicrophone(), (err) => err.name === 'NotFoundError');
  assert.equal(calls.length, 1);
});

await check('OverconstrainedError throws at once, with no retry', async () => {
  const calls = reset(['OverconstrainedError', null]);
  await assert.rejects(acquireMicrophone(), (err) => err.name === 'OverconstrainedError');
  assert.equal(calls.length, 1);
});

await check('an unknown error throws at once, with no retry', async () => {
  const calls = reset(['SomethingNobodyHasSeen', null]);
  await assert.rejects(acquireMicrophone());
  assert.equal(calls.length, 1);
});

console.log('\nmicAccess — one live stream, ever');

await check('acquiring twice stops the first stream before asking again', async () => {
  reset([null]);
  const first = await acquireMicrophone();
  assert.equal(first.getAudioTracks()[0].readyState, 'live');
  const second = await acquireMicrophone();
  assert.equal(
    first.getAudioTracks()[0].readyState,
    'ended',
    'the first stream must be stopped, or the device stays captured',
  );
  assert.equal(second.getAudioTracks()[0].readyState, 'live');
  assert.notEqual(first, second);
});

await check('the old stream is released BEFORE getUserMedia runs again', async () => {
  reset([null]);
  const first = await acquireMicrophone();
  let stateWhenAsked = null;
  const prev = navigator.mediaDevices.getUserMedia;
  navigator.mediaDevices.getUserMedia = async (c) => {
    stateWhenAsked = first.getAudioTracks()[0].readyState;
    return prev(c);
  };
  await acquireMicrophone();
  assert.equal(
    stateWhenAsked,
    'ended',
    'releasing after the new request would still collide with the old session',
  );
});

await check('releaseMicrophone stops the held stream', async () => {
  reset([null]);
  const stream = await acquireMicrophone();
  releaseMicrophone();
  assert.equal(stream.getAudioTracks()[0].readyState, 'ended');
  assert.equal(isMicrophoneBusy(), false);
});

await check('releaseMicrophone is idempotent and safe with nothing held', async () => {
  reset([null]);
  releaseMicrophone();
  releaseMicrophone();
  const stream = await acquireMicrophone();
  releaseMicrophone();
  const before = stopCount;
  releaseMicrophone();
  assert.equal(stopCount, before, 'a second release must not stop anything twice');
  assert.equal(stream.getAudioTracks()[0].readyState, 'ended');
});

await check('releaseMicrophone(stream) also stops a stream it never handed out', async () => {
  reset([null]);
  const held = await acquireMicrophone();
  const stray = makeStream('stray');
  releaseMicrophone(stray);
  assert.equal(stray.getAudioTracks()[0].readyState, 'ended', 'the caller’s stream is stopped');
  assert.equal(held.getAudioTracks()[0].readyState, 'ended', 'and so is the one we were holding');
  assert.equal(isMicrophoneBusy(), false);
});

await check('a track that ended on its own does not count as busy', async () => {
  reset([null]);
  const stream = await acquireMicrophone();
  assert.equal(isMicrophoneBusy(), true);
  stream.getAudioTracks()[0].readyState = 'ended'; // e.g. the OS revoked it
  assert.equal(isMicrophoneBusy(), false);
});

await check('a stream whose tracks throw on stop does not break the next call', async () => {
  reset([null]);
  const stream = await acquireMicrophone();
  stream.getAudioTracks()[0].stop = () => {
    throw new Error('InvalidStateError');
  };
  releaseMicrophone(); // must not propagate
  const next = await acquireMicrophone();
  assert.ok(next, 'a throwing stop() must not block the next acquire');
});

console.log('\nmicAccess — probing (the permission banner)');

await check('probe resolves null and holds nothing', async () => {
  reset([null]);
  const result = await acquireMicrophone({ probe: true });
  assert.equal(result, null, 'a probe hands back no stream');
  assert.equal(isMicrophoneBusy(), false, 'a probe must never keep the device');
  assert.equal(stopCount, 1, 'the probed stream is stopped straight away');
});

await check('a probe does not get in the way of the call that follows', async () => {
  reset([null]);
  await acquireMicrophone({ probe: true });
  const stream = await acquireMicrophone();
  assert.ok(stream?.getAudioTracks()[0].readyState === 'live');
});

await check('a probe retries a busy device too', async () => {
  const calls = reset(['NotReadableError', null]);
  await acquireMicrophone({ probe: true });
  assert.equal(calls.length, 2);
  assert.equal(isMicrophoneBusy(), false);
});

await check('a probe releases a stream already held before testing', async () => {
  reset([null]);
  const held = await acquireMicrophone();
  await acquireMicrophone({ probe: true });
  assert.equal(held.getAudioTracks()[0].readyState, 'ended');
  assert.equal(isMicrophoneBusy(), false);
});

console.log('\nmicAccess — the native wrapper bridge');

await check('no bridge (plain browser): goes straight to getUserMedia', async () => {
  const calls = reset([null], null);
  await acquireMicrophone();
  assert.equal(calls.length, 1);
});

await check('bridge grants: proceeds to getUserMedia', async () => {
  const calls = reset([null], async () => true);
  const stream = await acquireMicrophone();
  assert.equal(calls.length, 1);
  assert.ok(stream);
});

await check('bridge denies: NotAllowedError, and getUserMedia is never called', async () => {
  const calls = reset([null], async () => false);
  await assert.rejects(acquireMicrophone(), (err) => err.name === 'NotAllowedError');
  assert.equal(calls.length, 0, 'no point prompting the WebView once the app said no');
});

await check('bridge denies: nothing is left held', async () => {
  reset([null], async () => false);
  await assert.rejects(acquireMicrophone());
  assert.equal(isMicrophoneBusy(), false);
});

await check('bridge denies a probe too', async () => {
  const calls = reset([null], async () => false);
  await assert.rejects(acquireMicrophone({ probe: true }), (err) => err.name === 'NotAllowedError');
  assert.equal(calls.length, 0);
});

await check('bridge throws: falls through to the browser flow', async () => {
  const calls = reset([null], async () => {
    throw new Error('bridge is gone');
  });
  const stream = await acquireMicrophone();
  assert.equal(calls.length, 1, 'a broken bridge must not block the call');
  assert.ok(stream);
});

await check('bridge answers "granted"/"denied" as strings', async () => {
  let calls = reset([null], async () => 'granted');
  assert.ok(await acquireMicrophone());
  assert.equal(calls.length, 1);
  calls = reset([null], async () => 'denied');
  await assert.rejects(acquireMicrophone(), (err) => err.name === 'NotAllowedError');
  assert.equal(calls.length, 0);
});

await check('bridge answers something meaningless: treated as "no answer"', async () => {
  const calls = reset([null], async () => undefined);
  assert.ok(await acquireMicrophone(), 'an unreadable answer must not block the call');
  assert.equal(calls.length, 1);
});

await check('the bridge is asked before the device, every time', async () => {
  const order = [];
  const calls = reset([null], async () => {
    order.push('bridge');
    return true;
  });
  const prev = navigator.mediaDevices.getUserMedia;
  navigator.mediaDevices.getUserMedia = async (c) => {
    order.push('getUserMedia');
    return prev(c);
  };
  await acquireMicrophone();
  assert.deepEqual(order, ['bridge', 'getUserMedia']);
  assert.equal(calls.length, 1);
});

console.log('\nmicAccess — what the user is told');

await check('a busy device says "busy", not "blocked"', () => {
  const msg = micErrorMessage(mediaError('NotReadableError'));
  assert.match(msg, /busy/i);
  assert.doesNotMatch(msg, /permission|blocked|settings/i, 'sending them to Settings would be wrong');
});

await check('AbortError and TrackStartError get the same "busy" wording', () => {
  assert.match(micErrorMessage(mediaError('AbortError')), /busy/i);
  assert.match(micErrorMessage(mediaError('TrackStartError')), /busy/i);
});

await check('a denied permission points at settings', () => {
  assert.match(micErrorMessage(mediaError('NotAllowedError')), /settings/i);
  assert.match(micErrorMessage(mediaError('SecurityError')), /settings/i);
});

await check('a missing device says so', () => {
  assert.match(micErrorMessage(mediaError('NotFoundError')), /no microphone/i);
  assert.match(micErrorMessage(mediaError('OverconstrainedError')), /no microphone/i);
});

await check('an unknown or absent error still yields a sentence', () => {
  assert.ok(micErrorMessage(mediaError('WeirdError')).length > 10);
  assert.ok(micErrorMessage(undefined).length > 10);
  assert.ok(micErrorMessage({}).length > 10);
});

/* --------------------------------------------- source-level invariants ---
 * The bug these tests exist for came back the moment one screen opened the
 * microphone on its own. Keep every caller on the gate.
 */
console.log('\ncalling code routes all microphone access through micAccess');

const read = (rel) => readFileSync(path.join(FRONTEND, rel), 'utf8');

await check('useWebRTC never calls getUserMedia directly', () => {
  const src = read('src/hooks/useWebRTC.js');
  // Naming it is fine — `canUseAppCalling` feature-detects it. Calling it is not.
  assert.doesNotMatch(src, /getUserMedia\s*\(/, 'the call path must go through acquireMicrophone');
  assert.match(src, /from '\.\.\/utils\/micAccess'/);
});

await check('useWebRTC releases the mic through the gate, not by stopping tracks itself', () => {
  const src = read('src/hooks/useWebRTC.js');
  assert.doesNotMatch(
    src,
    /getTracks\(\)\.forEach\(\(t\) => t\.stop\(\)\)/,
    'stopping tracks locally leaves the gate thinking it still holds the device',
  );
  assert.ok(src.split('releaseMicrophone(').length - 1 >= 3, 'teardown and both abandoned-stream paths');
});

await check('MicPermissionBanner probes rather than holding the device', () => {
  const src = read('src/components/MicPermissionBanner.jsx');
  assert.doesNotMatch(src, /getUserMedia/);
  assert.match(src, /acquireMicrophone\(\{ probe: true \}\)/);
});

await check('every user screen with a Call button shows the mic banner', () => {
  const pages = [
    'src/features/user/booking/pages/DriverAssignedPage.jsx',
    'src/features/user/activity/pages/TripDetailsPage.jsx',
    'src/features/user/tracking/pages/DriverReachedPage.jsx',
  ];
  for (const page of pages) {
    const src = read(page);
    assert.match(src, /placeCall\(/, `${page} should place in-app calls`);
    assert.match(src, /<MicPermissionBanner/, `${page} is missing the mic banner`);
    assert.match(src, /import MicPermissionBanner/, `${page} is missing the banner import`);
  }
});

await check('the driver screens still show it too', () => {
  for (const page of [
    'src/features/driver/trips/pages/NavigateToCustomerPage.jsx',
    'src/features/driver/trips/pages/DriverActiveTripPage.jsx',
  ]) {
    assert.match(read(page), /<MicPermissionBanner/, `${page} is missing the mic banner`);
  }
});

/* ------------------------------------------------------------------ done */

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.log(`failed: ${failures.join(', ')}`);
  process.exit(1);
}
