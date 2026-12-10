/** Keep in sync with backend/src/constants/socketEvents.js */

export const CONNECTION_EVENTS = Object.freeze({
  CONNECT: 'connect',
  DISCONNECT: 'disconnect',
  CONNECT_ERROR: 'connect_error',
});

/** Client → Server */
export const C2S_EVENTS = Object.freeze({
  PING: 'system:ping',

  DRIVER_LOCATION_UPDATE: 'driver:location:update',
  DRIVER_ONLINE: 'driver:online',
  DRIVER_OFFLINE: 'driver:offline',

  BOOKING_ACCEPT: 'booking:accept',
  BOOKING_REJECT: 'booking:reject',

  BOOKING_JOIN: 'booking:join',
  BOOKING_LEAVE: 'booking:leave',

  /** WebRTC App-to-App Calling signaling */
  CALL_SIGNAL: 'call:signal',
  CALL_REJECT: 'call:reject',
  CALL_END: 'call:end',
  /** Ack-based: returns `{ iceServers }` (STUN + optional TURN). */
  CALL_ICE_SERVERS: 'call:ice-servers',
  /** Ack-based: returns a call still ringing for this account (app opened from push). */
  CALL_FETCH_PENDING: 'call:fetch-pending',
  /** Fire-and-forget: client reports why a call's media failed (server logs it). */
  CALL_DIAGNOSTICS: 'call:diagnostics',
});

/** Server → Client */
export const S2C_EVENTS = Object.freeze({
  AUTH_ERROR: 'system:auth:error',
  PONG: 'system:pong',
  CONNECTED: 'system:connected',

  DRIVER_STATUS_CHANGED: 'driver:status:changed',

  /**
   * The signed-in driver's profile changed outside their app (admin edit, or
   * their service zone was renamed / re-drawn / deactivated). Handled
   * globally by `DriverProfileSync`, which re-fetches `/driver/profile`.
   */
  DRIVER_PROFILE_UPDATED: 'driver:profile:updated',
  TRIP_LOCATION_UPDATED: 'trip:location:updated',

  BOOKING_OFFERED: 'booking:offered',
  BOOKING_OFFER_WITHDRAWN: 'booking:offer:withdrawn',
  BOOKING_UPDATED: 'booking:updated',
  BOOKING_PAYMENT_REQUIRED: 'booking:payment:required',
  BOOKING_DRIVER_REASSIGNING: 'booking:driver:reassigning',
  BOOKING_EXTENSION_OFFERED: 'booking:extension:offered',
  BOOKING_EXTENSION_RESOLVED: 'booking:extension:resolved',
  // Driver receives the OTP to read out to the customer who's trying
  // to extend their ride. Payload: { bookingId, extensionId, otp,
  // additionalHours, fareDelta, expiresAt }
  BOOKING_EXTENSION_OTP: 'booking:extension:otp',
  // Extension paid successfully. Payload includes the full extension
  // sub-doc + updated extensions list so the UI can extend its
  // remaining-time bar without a refetch.
  BOOKING_EXTENSION_PAID: 'booking:extension:paid',
  BOOKING_NOSHOW_PROMPT: 'booking:noshow:prompt',

  // Post-trip ratings. Each side submits once after COMPLETED and the
  // other side hears about it here. Payload: { bookingId,
  // bookingNumber, stars, review, serviceType }
  BOOKING_RATED_BY_CUSTOMER: 'booking:rated:by_customer',
  BOOKING_RATED_BY_DRIVER: 'booking:rated:by_driver',

  NOTIFICATION: 'notification:new',
  /** Server cleared this account's dead FCM token — re-register push. */
  PUSH_TOKEN_INVALID: 'push:token:invalid',
  ADMIN_ALERT: 'admin:alert',

  /** WebRTC App-to-App Calling signaling */
  CALL_SIGNAL: 'call:signal',
  CALL_REJECTED: 'call:rejected',
  CALL_ENDED: 'call:ended',
});
