# Flutter app: enable in-app calling in the WebView

The web app's calls use the microphone (WebRTC `getUserMedia`). Inside the
Flutter wrapper the WebView refuses microphone access unless the app grants it,
so calls fail with "Microphone permission is blocked" there, even though they
work in Chrome. Four changes are needed in the Flutter project.

## 1. OS permissions

`android/app/src/main/AndroidManifest.xml`:

```xml
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
```

`ios/Runner/Info.plist`:

```xml
<key>NSMicrophoneUsageDescription</key>
<string>Used for in-app calls with your driver or customer.</string>
```

## 2. Grant the WebView's permission request

Use whichever plugin the app already has (the web code supports both).

**flutter_inappwebview** (plus `permission_handler`):

```dart
InAppWebView(
  initialSettings: InAppWebViewSettings(
    mediaPlaybackRequiresUserGesture: false, // ringtone + remote audio
    allowsInlineMediaPlayback: true,         // iOS: play audio inline
  ),
  onPermissionRequest: (controller, request) async {
    final granted = await Permission.microphone.request().isGranted;
    return PermissionResponse(
      resources: request.resources,
      action: granted ? PermissionResponseAction.GRANT : PermissionResponseAction.DENY,
    );
  },
  // ...existing options
)
```

**webview_flutter** (4.x, plus `permission_handler`):

```dart
final params = WebViewPlatform.instance is WebKitWebViewPlatform
    ? WebKitWebViewControllerCreationParams(
        allowsInlineMediaPlayback: true,
        mediaTypesRequiringUserAction: const <PlaybackMediaTypes>{},
      )
    : const PlatformWebViewControllerCreationParams();

final controller = WebViewController.fromPlatformCreationParams(
  params,
  onPermissionRequest: (request) async {
    final granted = await Permission.microphone.request().isGranted;
    granted ? request.grant() : request.deny();
  },
);

if (controller.platform is AndroidWebViewController) {
  (controller.platform as AndroidWebViewController)
      .setMediaPlaybackRequiresUserGesture(false);
}
```

## 2b. Expose a `requestMicPermission` JS handler (recommended)

The web app now asks the wrapper for the microphone *before* it calls
`getUserMedia`, so the native dialog appears up front instead of the call
failing. Register one handler by that name; return `true`/`false`.

**flutter_inappwebview:**

```dart
controller.addJavaScriptHandler(
  handlerName: 'requestMicPermission',
  callback: (args) async => await Permission.microphone.request().isGranted,
);
```

**webview_flutter** — add a `JavaScriptChannel` named `RequestMicPermission`
(one-way; the web side then just calls `getUserMedia` and reports the result):

```dart
controller.addJavaScriptChannel(
  'RequestMicPermission',
  onMessageReceived: (_) => Permission.microphone.request(),
);
```

Without this, calling still works in a WebView that grants the permission via
`onPermissionRequest` (section 2) — this only makes the prompt happen earlier
and lets the driver screen show an "Allow" button instead of a dead Call button.

## 3. The WebView must load the site over https

`getUserMedia` only works in a secure context. Load `https://searchmydrivers.com`,
never an `http://` URL.

## 4. Open the call when the "Incoming Call" push is tapped

The push has `data.type = "INCOMING_CALL"` and `data.url` (for example
`/driver/trip/<bookingId>`). On tap, load `https://searchmydrivers.com` + `data.url`
in the WebView (or just bring the WebView to the front). Once the page's socket
reconnects, it fetches the still-ringing call and shows the incoming-call
screen on its own. Calls ring for 40 seconds.

## 4b. Create a `calls` notification channel (Android)

The "Incoming Call" push is now sent on channel id `calls`, with a 45-second
TTL and its own notification tag (`call-<callId>`), so it can't be replaced by
other notifications for the same trip and a stale call never rings. Create the
channel in the app so it can carry a ringtone and bypass Do Not Disturb:

```dart
const channel = AndroidNotificationChannel(
  'calls',
  'Calls',
  description: 'Incoming in-app calls',
  importance: Importance.max,
  playSound: true,
);
await FlutterLocalNotificationsPlugin()
    .resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>()
    ?.createNotificationChannel(channel);
```

Without the channel Android falls back to the default one — calls still
arrive, just without a distinct ring.

## 5. Server-side prerequisite: TURN

Independently of the app, the backend must have `TURN_URLS` (+ `TURN_SECRET`)
set — see `deploy/coturn/README.md`. Mobile networks use carrier-grade NAT, and
without a TURN relay most calls between a driver on mobile data and a customer
elsewhere never connect, however correct the app is. The backend logs
`[call] ⚠️  No TURN_URLS configured` at boot when it is missing, and every
failed call logs the candidate types both sides gathered
(`[call] media diagnostics ... relayTried=... turn=missing`).

## Test

Driver app on one phone, customer on another. Call each way: with the app in
the foreground, in the background (tap the push), and after denying the mic
once (expect a clear error, then allow it in Settings).

## Troubleshooting: "your microphone is busy in another app"

This is `getUserMedia` failing with `NotReadableError`: the OS gave the app the
permission, but the microphone *device* is already captured. The web app now
releases its own stream centrally and retries a busy device twice (once with
plain `{ audio: true }`, for devices whose echo-cancellation path is
unavailable) before it gives up, so a one-off clash resolves itself. If it
still happens every time, it is one of these, all on the native side:

- **Two WebViews are alive.** Section 4 above matters: on an "Incoming Call"
  push, *navigate the existing WebView* or bring it to the front. Creating a
  second WebView (or pushing a new route that builds one) leaves two copies of
  the page running; the first still holds the mic, so the second can never get
  it. Same thing if the customer and driver flows are separate WebViews.
- **Another plugin holds the mic** — speech-to-text, an audio recorder, a
  `flutter_sound`/`record` instance that was never disposed. Dispose it before
  the WebView loads.
- **`MODIFY_AUDIO_SETTINGS` is missing** from the Android manifest (section 1).
  Without it the voice-communication capture mode can fail to open.
- **An OS-level call is in progress.** Android gives the mic to the phone app;
  nothing the WebView can do. The web app falls back to the phone dialer.

To confirm which one it is, watch `adb logcat | grep -i "AudioRecord\|WebRTC"`
while tapping Call.
