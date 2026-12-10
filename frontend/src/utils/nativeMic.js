/**
 * In-app calls need the microphone (`getUserMedia`). In a plain browser the
 * browser itself prompts, but inside the Flutter / React Native wrapper the
 * WebView refuses microphone access until the *native* app has been granted
 * Android's RECORD_AUDIO (or iOS' NSMicrophoneUsageDescription) permission and
 * has answered the WebView's permission request.
 *
 * This asks the wrapper to do that through whichever JS bridge it exposes.
 * Every bridge is called with the same name, `requestMicPermission`, so the
 * native side only needs to implement that one handler. See
 * `deploy/flutter-app-calling.md`.
 *
 * Resolves:
 *   true   – a bridge was found and reported the permission granted
 *   false  – a bridge was found and reported it denied
 *   null   – no native bridge (plain browser / PWA): just call getUserMedia
 */
export async function requestNativeMicPermission() {
  if (typeof window === 'undefined') return null;
  try {
    // Flutter — flutter_inappwebview: addJavaScriptHandler('requestMicPermission')
    // The handler's return value comes back as the promise's result.
    if (window.flutter_inappwebview?.callHandler) {
      const res = await window.flutter_inappwebview.callHandler('requestMicPermission');
      return normalize(res);
    }
    // Flutter — webview_flutter: JavaScriptChannel named 'RequestMicPermission'.
    // Channels are one-way, so we can't learn the answer; getUserMedia decides.
    if (window.RequestMicPermission?.postMessage) {
      window.RequestMicPermission.postMessage('requestMicPermission');
      return null;
    }
    // React Native — react-native-webview onMessage (also one-way).
    if (window.ReactNativeWebView?.postMessage) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'requestMicPermission' }));
      return null;
    }
    // Native Android — addJavascriptInterface(obj, 'Android')
    if (typeof window.Android?.requestMicPermission === 'function') {
      return normalize(window.Android.requestMicPermission());
    }
  } catch {
    // Bridge missing or threw — fall through to the browser flow.
  }
  return null;
}

function normalize(value) {
  if (value === true || value === 'true' || value === 1 || value === 'granted') return true;
  if (value === false || value === 'false' || value === 0 || value === 'denied') return false;
  return null;
}

/** True when this page is running inside a native wrapper's WebView. */
export function isNativeWebView() {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.flutter_inappwebview?.callHandler ||
      window.RequestMicPermission?.postMessage ||
      window.ReactNativeWebView?.postMessage ||
      window.Android,
  );
}
