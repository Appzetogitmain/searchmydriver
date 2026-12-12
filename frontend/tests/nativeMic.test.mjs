// Native-wrapper microphone-bridge tests.   Run: npm run test:bridge
//
// `src/utils/nativeMic.js` is the shim between the web app and whatever
// wrapper is hosting it. In a plain browser there is no bridge and the browser
// prompts by itself; inside the Flutter / React Native WebView the page must
// ask the *native* app for RECORD_AUDIO first, or `getUserMedia` is refused
// before the user ever sees a prompt.
//
// Four wrappers are supported and only two of them can answer, so the
// three-way result (true / false / null) and the precedence between bridges
// are what these tests pin down. Getting `null` wrong is the worst case: a
// "no answer" read as "denied" would kill in-app calling in every browser.
import assert from 'node:assert';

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

globalThis.window = {};
const { requestNativeMicPermission, isNativeWebView } = await import('../src/utils/nativeMic.js');

const setWindow = (w) => {
  globalThis.window = w;
};

console.log('\nnativeMic — no wrapper (plain browser or PWA)');

await check('no window at all: null, and not a WebView', async () => {
  const saved = globalThis.window;
  delete globalThis.window;
  try {
    assert.equal(await requestNativeMicPermission(), null);
    assert.equal(isNativeWebView(), false);
  } finally {
    globalThis.window = saved;
  }
});

await check('a window with no bridge: null, and not a WebView', async () => {
  setWindow({});
  assert.equal(await requestNativeMicPermission(), null);
  assert.equal(isNativeWebView(), false);
});

console.log('\nnativeMic — flutter_inappwebview (the only bridge that can answer)');

const flutter = (callHandler) => setWindow({ flutter_inappwebview: { callHandler } });

await check('it is called by the agreed handler name', async () => {
  const seen = [];
  flutter(async (...args) => {
    seen.push(args);
    return true;
  });
  await requestNativeMicPermission();
  assert.deepEqual(seen, [['requestMicPermission']], 'the native side implements this one name');
});

await check('granted answers all mean true', async () => {
  for (const value of [true, 'true', 1, 'granted']) {
    flutter(async () => value);
    assert.equal(await requestNativeMicPermission(), true, `${JSON.stringify(value)} should be true`);
  }
});

await check('denied answers all mean false', async () => {
  for (const value of [false, 'false', 0, 'denied']) {
    flutter(async () => value);
    assert.equal(await requestNativeMicPermission(), false, `${JSON.stringify(value)} should be false`);
  }
});

await check('an answer nobody can read means "no answer", never "denied"', async () => {
  // This is the dangerous one: reading an unknown reply as a denial would
  // break calling on every wrapper whose handler returns a map or nothing.
  for (const value of [null, undefined, 'maybe', 2, {}, [], NaN, '']) {
    flutter(async () => value);
    assert.equal(
      await requestNativeMicPermission(),
      null,
      `${JSON.stringify(value) ?? String(value)} should be treated as no answer`,
    );
  }
});

await check('a handler that rejects is treated as no answer', async () => {
  flutter(async () => {
    throw new Error('channel closed');
  });
  assert.equal(await requestNativeMicPermission(), null);
});

await check('a handler that throws synchronously is treated as no answer', async () => {
  flutter(() => {
    throw new Error('not registered');
  });
  assert.equal(await requestNativeMicPermission(), null);
});

await check('a non-promise return value still works', async () => {
  flutter(() => true);
  assert.equal(await requestNativeMicPermission(), true);
});

await check('flutter_inappwebview present but without callHandler is not a bridge', async () => {
  setWindow({ flutter_inappwebview: {} });
  assert.equal(await requestNativeMicPermission(), null);
  assert.equal(isNativeWebView(), false);
});

console.log('\nnativeMic — the one-way bridges');

await check('webview_flutter channel: posts the request, answers null', async () => {
  const posted = [];
  setWindow({ RequestMicPermission: { postMessage: (m) => posted.push(m) } });
  assert.equal(
    await requestNativeMicPermission(),
    null,
    'a one-way channel cannot answer, so getUserMedia must decide',
  );
  assert.deepEqual(posted, ['requestMicPermission']);
  assert.equal(isNativeWebView(), true);
});

await check('react-native-webview: posts JSON the native side can switch on', async () => {
  const posted = [];
  setWindow({ ReactNativeWebView: { postMessage: (m) => posted.push(m) } });
  assert.equal(await requestNativeMicPermission(), null);
  assert.equal(posted.length, 1);
  assert.deepEqual(JSON.parse(posted[0]), { type: 'requestMicPermission' });
  assert.equal(isNativeWebView(), true);
});

await check('a one-way bridge that throws on postMessage is treated as no answer', async () => {
  setWindow({
    RequestMicPermission: {
      postMessage: () => {
        throw new Error('detached');
      },
    },
  });
  assert.equal(await requestNativeMicPermission(), null);
});

console.log('\nnativeMic — plain Android JavascriptInterface');

await check('a synchronous Android interface is read and normalised', async () => {
  for (const [value, expected] of [[true, true], ['true', true], ['granted', true],
    [false, false], ['denied', false], ['whatever', null]]) {
    setWindow({ Android: { requestMicPermission: () => value } });
    assert.equal(await requestNativeMicPermission(), expected, `Android returned ${String(value)}`);
  }
});

await check('an Android object without the method is still a WebView, but answers null', async () => {
  setWindow({ Android: {} });
  assert.equal(await requestNativeMicPermission(), null);
  assert.equal(isNativeWebView(), true, 'window.Android alone means a wrapper is hosting us');
});

console.log('\nnativeMic — precedence when a wrapper exposes several bridges');

await check('the bridge that can answer wins over the ones that cannot', async () => {
  const posted = [];
  setWindow({
    flutter_inappwebview: { callHandler: async () => false },
    RequestMicPermission: { postMessage: (m) => posted.push(m) },
    ReactNativeWebView: { postMessage: (m) => posted.push(m) },
    Android: { requestMicPermission: () => true },
  });
  assert.equal(await requestNativeMicPermission(), false, 'the two-way answer must be used');
  assert.deepEqual(posted, [], 'and the one-way channels must not be poked as well');
});

await check('the flutter channel is preferred over react-native and Android', async () => {
  const posted = [];
  setWindow({
    RequestMicPermission: { postMessage: (m) => posted.push(`flutter:${m}`) },
    ReactNativeWebView: { postMessage: (m) => posted.push(`rn:${m}`) },
    Android: { requestMicPermission: () => true },
  });
  assert.equal(await requestNativeMicPermission(), null);
  assert.deepEqual(posted, ['flutter:requestMicPermission'], 'exactly one bridge is used');
});

console.log('\nnativeMic — isNativeWebView');

await check('true for every supported wrapper', () => {
  const wrappers = [
    { flutter_inappwebview: { callHandler: () => {} } },
    { RequestMicPermission: { postMessage: () => {} } },
    { ReactNativeWebView: { postMessage: () => {} } },
    { Android: { requestMicPermission: () => {} } },
  ];
  for (const w of wrappers) {
    setWindow(w);
    assert.equal(isNativeWebView(), true, `${Object.keys(w)[0]} should count as a WebView`);
  }
});

await check('false for a plain page, so the browser does its own prompting', () => {
  setWindow({ location: {}, document: {} });
  assert.equal(isNativeWebView(), false);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.log(`failed: ${failures.join(', ')}`);
  process.exit(1);
}
