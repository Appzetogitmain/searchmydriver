import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Firebase Admin SDK initialization.
 *
 * Loads service account credentials lazily so the server can boot
 * without Firebase configured (useful in early dev / CI). When
 * credentials are missing, all helpers return `null` and emit a
 * one-time warning so callers must check before using.
 *
 * Three credential sources, in priority order:
 *  1. FIREBASE_SERVICE_ACCOUNT_JSON              — raw JSON string
 *  2. FIREBASE_SERVICE_ACCOUNT_JSON_BASE64       — base64-encoded JSON
 *  3. FIREBASE_SERVICE_ACCOUNT_PATH              — path to JSON file
 *
 * Realtime Database URL is read from FIREBASE_DATABASE_URL and must
 * look like `https://<project-id>-default-rtdb.<region>.firebasedatabase.app`.
 */

let initializedApp = null;
let initWarned = false;
let dynamicAdminModule = null;

function getEnvJson() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (raw) return raw;

  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64;
  if (b64) return Buffer.from(b64, 'base64').toString('utf8');

  const path = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  if (path) {
    try {
      return readFileSync(resolve(process.cwd(), path), 'utf8');
    } catch (err) {
      console.warn(`[firebase] Failed to read service account at ${path}:`, err.message);
      return null;
    }
  }
  return null;
}

function warnOnce(message) {
  if (initWarned) return;
  initWarned = true;
  console.warn(`[firebase] ${message}`);
}

/**
 * Initialize Firebase Admin SDK. Safe to call multiple times — only the first
 * invocation actually initializes; subsequent calls are no-ops. Returns the
 * App instance, or null if credentials are not configured.
 */
export async function initializeFirebase() {
  if (initializedApp) return initializedApp;

  const jsonStr = getEnvJson();
  const databaseURL = process.env.FIREBASE_DATABASE_URL;

  if (!jsonStr || !databaseURL) {
    warnOnce(
      'Firebase credentials not fully configured. Live location features will be disabled. ' +
        'Set FIREBASE_SERVICE_ACCOUNT_JSON (or _BASE64 / _PATH) and FIREBASE_DATABASE_URL to enable.',
    );
    return null;
  }

  let serviceAccount;
  try {
    serviceAccount = JSON.parse(jsonStr);
    if (serviceAccount.private_key) {
      // Fix double escaped newlines in env variables
      serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
    }
  } catch (err) {
    warnOnce(`Could not parse FIREBASE_SERVICE_ACCOUNT_JSON: ${err.message}`);
    return null;
  }

  try {
    if (!dynamicAdminModule) {
      dynamicAdminModule = (await import('firebase-admin')).default;
    }
    initializedApp = dynamicAdminModule.initializeApp({
      credential: dynamicAdminModule.credential.cert(serviceAccount),
      databaseURL,
    });
    console.log(`✅ Firebase Admin initialized (project: ${serviceAccount.project_id})`);
    return initializedApp;
  } catch (err) {
    console.warn('[firebase] Initialization failed:', err.message);
    return null;
  }
}

/**
 * Returns the firebase-admin module, or null if not initialized.
 * Callers MUST handle the null case so the rest of the app keeps working
 * when Firebase isn't configured yet.
 */
export function getFirebaseAdmin() {
  if (!initializedApp) return null;
  return dynamicAdminModule;
}

/**
 * Convenience: returns the Realtime Database reference root, or null.
 */
export function getRtdb() {
  const admin = getFirebaseAdmin();
  if (!admin) return null;
  return admin.database();
}

/**
 * Returns true when Firebase is fully wired up and safe to write to.
 * Use this at the top of feature-flagged code paths.
 */
export function isFirebaseReady() {
  return Boolean(initializedApp);
}

/**
 * FCM error codes meaning the token is permanently unusable for this project:
 * the device unsubscribed, the token is malformed, or it was issued against a
 * different Firebase project / VAPID key ("SenderId mismatch"). Retrying never
 * helps — the device has to mint a fresh token.
 */
export const INVALID_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/mismatched-credential',
]);

/**
 * Ask FCM whether `token` can receive pushes from this project, without
 * delivering anything (dry run). Used when a device registers, so a dead or
 * foreign token is rejected up front instead of silently failing on every
 * later send.
 *
 * Fails open: when Firebase isn't configured or FCM is unreachable we cannot
 * tell, so the token is treated as valid rather than blocking registration.
 *
 * @returns {Promise<{ valid: boolean, code?: string }>}
 */
export async function validateFcmToken(token) {
  const admin = getFirebaseAdmin();
  if (!admin || !token) return { valid: Boolean(token) };
  try {
    await admin.messaging().send({ token, data: { type: 'validate' } }, true);
    return { valid: true };
  } catch (err) {
    // This probe message is fixed and well-formed, so `invalid-argument` here
    // can only mean the token itself is malformed (e.g. a placeholder string).
    if (INVALID_TOKEN_CODES.has(err?.code) || err?.code === 'messaging/invalid-argument') {
      return { valid: false, code: err.code };
    }
    console.warn('[firebase] Could not validate FCM token (accepting it):', err?.code || err?.message);
    return { valid: true };
  }
}

/**
 * Sends a push notification to a specific token.
 * Returns `{ success, error?, invalidToken? }`. Prefer `sendPushToRecipient`
 * (utils/socketEmitters.js), which also clears dead tokens.
 */
export async function sendFcmNotification(token, payload) {
  const admin = getFirebaseAdmin();
  if (!admin) {
    console.warn('[firebase] FCM not sent: Firebase admin not initialized.');
    return { success: false, error: 'Firebase admin not initialized' };
  }
  
  if (!token) return { success: false, error: 'Token is missing' };

  try {
    // An incoming call is not an ordinary booking notification: it must have
    // its own tag (sharing `booking-{id}` let any other notification for the
    // same trip replace the ringing one, and vice versa), it must not
    // auto-dismiss while the call is still ringing, and it must expire with
    // the call instead of arriving minutes later for a call that is long over.
    const isCall = payload.data?.type === 'INCOMING_CALL';
    const callId = payload.data?.callId;
    const tag = isCall && callId
      ? `call-${callId}`
      : payload.data?.notificationId
        ? `notif-${payload.data.notificationId}`
        : payload.data?.bookingId
          ? `booking-${payload.data.bookingId}`
          : null;
    // The server stops ringing after RING_TIMEOUT_MS (40s); a few seconds of
    // slack covers delivery.
    const CALL_TTL_SECONDS = 45;

    const response = await admin.messaging().send({
      token,
      notification: {
        title: payload.title || 'SearchMyDriver Notification',
        body: payload.body || '',
      },
      data: payload.data ? Object.fromEntries(
        Object.entries(payload.data).map(([k, v]) => [k, String(v)])
      ) : {},
      // Native Flutter app (fcmTokenApp). High priority so it wakes the phone
      // and shows in the notification bar even when the app is killed.
      android: {
        priority: 'high',
        ...(isCall ? { ttl: CALL_TTL_SECONDS * 1000 } : {}),
        notification: {
          sound: 'default',
          defaultVibrateTimings: true,
          ...(tag ? { tag } : {}),
          ...(isCall ? { channelId: 'calls', visibility: 'public' } : {}),
        },
      },
      apns: {
        headers: {
          'apns-priority': '10',
          ...(isCall
            ? { 'apns-expiration': String(Math.floor(Date.now() / 1000) + CALL_TTL_SECONDS) }
            : {}),
        },
        payload: { aps: { sound: 'default' } },
      },
      webpush: {
        headers: {
          Urgency: 'high',
          ...(isCall ? { TTL: String(CALL_TTL_SECONDS) } : {}),
        },
        notification: {
          icon: '/favicon.png',
          // Same tag as the in-app copy of this notification, so the phone
          // never shows it twice.
          // `notif-*` is the in-app copy's own tag: replacing it must stay
          // silent, where a booking update or a call should re-alert.
          ...(tag ? { tag, ...(payload.data?.notificationId ? {} : { renotify: true }) } : {}),
          // Chrome hides a notification after ~20s; the call rings for 40.
          ...(isCall ? { requireInteraction: true } : {}),
        }
      }
    });
    console.log('[firebase] FCM notification sent successfully:', response);
    return { success: true };
  } catch (err) {
    console.error('[firebase] FCM send failed:', err?.code, err.message);
    // Token belongs to an uninstalled app / revoked permission, or was issued
    // by a different Firebase project ("SenderId mismatch") — callers should
    // clear it so we stop retrying a dead token.
    const invalidToken = INVALID_TOKEN_CODES.has(err?.code);
    return { success: false, error: err.message, code: err?.code, invalidToken };
  }
}
