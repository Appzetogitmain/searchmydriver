import Booking from '../models/booking.model.js';
import { Driver } from '../models/driverModels/driver.model.js';
import ServicePricing from '../models/servicePricing.model.js';
import { ApiError } from '../utils/apiError.js';
import { tripKm, resetTripDistance } from './tripDistance.service.js';
import { SERVICE_TYPES } from '../constants/serviceTypes.js';
import { withdrawCurrentOfferService } from './bookingDispatch.service.js';
import {
  schedulePromptTimer,
  cancelNoShowSchedule,
} from './bookingNoShowTimeout.service.js';
import {
  BOOKING_STATUS,
  ACTIVE_BOOKING_STATUSES,
  PAYMENT_MODE,
  BOOKING_PAYMENT_STATUS,
  PAYMENT_POLICY,
  DISPATCH,
  DISPATCH_RESPONSE,
  SCHEDULED_BOOKING,
} from '../constants/bookingStatus.js';
import { S2C_EVENTS } from '../constants/socketEvents.js';
import {
  emitToUser,
  emitToBooking,
  emitToAdmins,
  emitToDriver,
  emitNotification,
} from '../utils/socketEmitters.js';
import { cancelPaymentTimeout } from './bookingPaymentTimeout.service.js';
import { cancelScheduledBookingJobs } from './bookingScheduled.service.js';
import {
  loadCancellationPolicy,
  computeDriverCancellation,
  computeUserCancellation,
  evaluateDriverCancelChance,
  todayKey,
} from './bookingCancellation.service.js';
import {
  issueBookingRefundService,
  REFUND_INITIATED_BY,
} from './refund.service.js';
import { dispatchNextDriverService } from './bookingDispatch.service.js';
import {
  recordPlatformRevenue,
  PLATFORM_REVENUE_SOURCE,
} from './platformRevenue.service.js';
import { updateDriverTripStatusLive } from './driverLocation.service.js';
import {
  settleWaitingBuffer,
  refundFareOverpayment,
  releaseBookingBufferHold,
  clearPendingExtensionsOnTerminate,
  buildCommissionRevenueMeta,
  settleDriverEarning,
  amountDueForBooking,
} from './bookingExtension.service.js';
import {
  debitWalletService,
} from './wallet.service.js';
import { calculateFinalTripFare } from './pricing.service.js';
import { buildDriverFareSnapshot } from './booking.service.js';
import { WALLET_TXN_SOURCE } from '../models/walletTransaction.model.js';

/**
 * Generate a numeric OTP of the configured length. We zero-pad so codes that
 * happen to start with a 0 still render as N digits on the client (e.g.
 * "0381" not "381" — important for a fixed-width PIN input).
 */
function generateRideOtp() {
  const len = PAYMENT_POLICY.RIDE_OTP_LENGTH;
  const max = 10 ** len;
  const n = Math.floor(Math.random() * max);
  return String(n).padStart(len, '0');
}

/**
 * Trip-execution state transitions.
 *
 * Owns every status change that happens AFTER the dispatcher has paired a
 * driver with a booking. Splitting this from `booking.service.js` keeps the
 * dispatching concerns (wave search, offer/accept/reject) cleanly apart from
 * the trip-lifecycle concerns (heading to pickup → arrived → started →
 * completed → cancelled-by-driver).
 *
 * State diagram (this file's responsibility):
 *
 *   driver_assigned ─┐
 *                    ├─► en_route ─► arrived ─► started ─► completed
 *   (after payment)  │                                          │
 *                    │                                          ▼
 *                    └─► cancelled_by_driver  (allowed until ARRIVED)
 *
 * Every successful transition broadcasts `BOOKING_UPDATED` on the user, the
 * booking room, the driver and admins — the same fan-out shape the rest of
 * the lifecycle uses, so frontend consumers don't need to special-case any
 * event.
 */

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

const STATUSES_DRIVER_CAN_CANCEL = Object.freeze([
  BOOKING_STATUS.DRIVER_ASSIGNED,
  BOOKING_STATUS.AWAITING_PAYMENT,
  BOOKING_STATUS.EN_ROUTE,
  BOOKING_STATUS.ARRIVED,
  // STARTED is allowed too — the driver pays the admin-configured
  // penalty (see computeDriverCancellation) instead of being blocked.
  BOOKING_STATUS.STARTED,
]);

/**
 * Look up the booking that belongs to `driverId` and verify the driver is
 * authorised to act on it. The same guard is used by every transition below.
 *
 * Populates `userId` (basic customer profile) and `carId` (vehicle the
 * driver is meeting) so the sanitized booking returned by each transition
 * controller keeps the same shape as the initial `GET /driver/bookings/:id`
 * fetch — otherwise the active-trip page would lose customer/car details
 * after the first transition (e.g. "Start trip") because the store would
 * be replaced with a stub that has bare ObjectIds instead of populated
 * docs.
 */
async function loadDriverBooking(driverId, bookingId) {
  const booking = await Booking.findOne({ _id: bookingId, isDeleted: false })
    .populate('userId', 'name phone_no email profilePicture createdAt')
    .populate({
      path: 'carId',
      select:
        'vehicleNumber transmission image carTypeId brandId modelId fuelTypeId',
      populate: [
        { path: 'carTypeId', select: 'name' },
        { path: 'brandId', select: 'name' },
        { path: 'modelId', select: 'name' },
        { path: 'fuelTypeId', select: 'name' },
      ],
    });
  if (!booking) throw new ApiError(404, 'Booking not found');
  // `driverId` is left as a raw ObjectId here — the auth check below
  // and every transition's mutate-and-save flow expect that. The
  // driver's own profile isn't needed in the response (the FE has it
  // from `useDriverAuthStore`).
  if (!booking.driverId || String(booking.driverId) !== String(driverId)) {
    throw new ApiError(403, 'You are not assigned to this booking');
  }
  return booking;
}

/**
 * Build the patch we broadcast on every transition.
 *
 * We deliberately keep this payload narrow: a UI consumer only needs to
 * know "what changed" — the full booking can always be refetched. The
 * shape mirrors what `applyUpdate` in the user/driver active-booking
 * stores already merges, so no client-side changes are needed when we
 * add new transitions.
 *
 * A payload is requested per-audience:
 *   - 'user'    → includes the OTP code (the customer reads it out to the
 *                 driver).
 *   - 'driver'  → strips the OTP code and substitutes `otpRequired: true`.
 *                 We never trust the driver app with the code itself.
 *   - 'room'    → same as driver (admins watching the booking shouldn't
 *                 leak the OTP to anyone tailing the room).
 */
function buildUpdatePayload(booking, audience = 'room') {
  // `driverId` is normally a raw ObjectId here, but loadDriverBooking
  // (and a few other callers) sometimes hand us a populated Mongoose
  // doc. Stringify the `_id` so the wire payload is always a plain id
  // string the FE store can compare against its own populated object.
  const driverIdValue = booking.driverId
    ? String(booking.driverId._id || booking.driverId)
    : null;
  const base = {
    bookingId: String(booking._id),
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    paymentMode: booking.paymentMode,
    paymentMethod: booking.paymentMethod || null,
    // Drivers get their own earning view, not the customer's fare: the
    // driver app reads `fareSnapshot.driverEarning` and would show ₹0
    // (and see the commission) if handed the raw snapshot.
    fareSnapshot:
      audience === 'driver'
        ? buildDriverFareSnapshot(booking)
        : booking.fareSnapshot || null,
    invoiceNumber: booking.invoiceNumber || null,
    driverId: driverIdValue,
    timeline: booking.timeline ? booking.timeline.toObject?.() || booking.timeline : null,
    cancellation: booking.cancellation
      ? booking.cancellation.toObject?.() || booking.cancellation
      : null,
    // Lets the completed-trip screens explain a fare that came in under
    // the quote: "billed for 3 of 5 booked days", plus the wallet refund.
    fareProration: booking.fareProration
      ? booking.fareProration.toObject?.() || booking.fareProration
      : null,
  };

  if (booking.rideStartOtp?.code) {
    if (audience === 'user') {
      base.rideStartOtp = {
        code: booking.rideStartOtp.code,
        generatedAt: booking.rideStartOtp.generatedAt,
        verifiedAt: booking.rideStartOtp.verifiedAt,
      };
    } else {
      base.otpRequired = !booking.rideStartOtp.verifiedAt;
    }
  }
  return base;
}

function broadcastUpdate(booking) {
  emitToUser(booking.userId, S2C_EVENTS.BOOKING_UPDATED, buildUpdatePayload(booking, 'user'));
  if (booking.driverId) {
    emitToDriver(
      booking.driverId,
      S2C_EVENTS.BOOKING_UPDATED,
      buildUpdatePayload(booking, 'driver'),
    );
  }
  emitToBooking(booking._id, S2C_EVENTS.BOOKING_UPDATED, buildUpdatePayload(booking, 'room'));
  emitToAdmins(S2C_EVENTS.BOOKING_UPDATED, buildUpdatePayload(booking, 'room'));
}

/**
 * Enforce a small whitelist of allowed source statuses for a transition.
 * Throws a 409 (conflict) so the client knows this was a stale action
 * rather than a permission issue.
 */
function assertStatus(booking, allowed, label) {
  if (!allowed.includes(booking.status)) {
    throw new ApiError(
      409,
      `Cannot ${label} while booking is "${booking.status}"`,
    );
  }
}

/**
 * Belt-and-braces: a ride can only be ended / completed if it really
 * started through the OTP handshake. STARTED is only ever set by
 * `startTripService` after the OTP matches, but this guard stops any
 * future code path (or a hand-edited row) from closing out a ride the
 * customer never verified. Bookings with no OTP at all (legacy rows
 * from before the OTP flow) are let through.
 */
function assertRideOtpVerified(booking, label) {
  const otp = booking.rideStartOtp;
  if (otp?.code && !otp.verifiedAt) {
    throw new ApiError(
      409,
      `Cannot ${label} — the ride was never started with the customer's OTP`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* Transitions                                                         */
/* ------------------------------------------------------------------ */

/**
 * Resolve the per-service `RIDE_BUFFER_MINUTES` override (admin-tunable
 * via the pricing modal) that defines the "you can start heading to
 * pickup now" window for scheduled rides. Falls back to the
 * platform-wide constant when pricing isn't configured. Best-effort —
 * any DB error degrades to the default.
 */
async function resolveEnRouteLeadMinutes(serviceType) {
  if (!serviceType) return SCHEDULED_BOOKING.RIDE_BUFFER_MINUTES;
  try {
    const pricing = await ServicePricing.findOne({ serviceType })
      .select('scheduledDispatch')
      .lean();
    const value = Number(pricing?.scheduledDispatch?.RIDE_BUFFER_MINUTES);
    if (Number.isFinite(value) && value >= 0) return value;
  } catch {
    // fall through to default
  }
  return SCHEDULED_BOOKING.RIDE_BUFFER_MINUTES;
}

/**
 * Authoritative "are we close enough to pickup time?" guard, used by
 * every driver-side trip transition (en-route, arrived, start). The
 * caller passes a human verb so the thrown error reads naturally —
 * "head out" for en-route, "mark arrival" for arrived, "start the
 * ride" for start.
 *
 * IMPORTANT: we intentionally do NOT key this off `bookingType`.
 * Earlier versions only blocked when `bookingType === 'scheduled'`,
 * which created a fail-open hole the moment a row's `bookingType`
 * field was missing / mis-tagged / migrated from an older shape. The
 * only fact that matters here is what the customer told us about
 * pickup time — `hourly.scheduledStartAt`. If that's more than
 * `leadMinutes` in the future, the driver has no business being on
 * their way to the pickup yet, full stop.
 *
 * Instant bookings get `scheduledStartAt = now` at creation time, so
 * the guard is a no-op for them in practice (already past the
 * threshold).
 *
 * Returns silently on pass; throws `ApiError(409)` on fail.
 */
async function assertWithinScheduledLead(booking, verb) {
  const startMs = booking?.hourly?.scheduledStartAt
    ? new Date(booking.hourly.scheduledStartAt).getTime()
    : NaN;
  if (!Number.isFinite(startMs)) return; // non-hourly / legacy row
  const leadMinutes = await resolveEnRouteLeadMinutes(booking.serviceType);
  const minutesAway = Math.ceil((startMs - Date.now()) / 60_000);
  if (minutesAway > leadMinutes) {
    const pickupAt = new Date(startMs);
    throw new ApiError(
      409,
      `Pickup is scheduled for ${pickupAt.toLocaleString()} — you can ${verb} within ${leadMinutes} min of that time (still ${minutesAway} min away).`,
      {
        scheduledStartAt: pickupAt.toISOString(),
        minutesUntilPickup: minutesAway,
        leadMinutes,
      },
    );
  }
}

/**
 * driver_assigned → en_route
 *
 * Driver tells us "I've started heading to the pickup". We block this
 * transition while a pre-pay booking is still `awaiting_payment` — there's
 * no point driving to a pickup the customer hasn't paid for yet.
 *
 * For SCHEDULED bookings the tap is also gated on time-of-day: drivers
 * can only flip into EN_ROUTE once pickup is within `RIDE_BUFFER_MINUTES`
 * of now. Tapping earlier would lock them out of every other dispatch
 * wave (the radius search filters on `isOnTrip = false`) for hours or
 * days while still doing nothing physically — exactly the dispatch
 * dead-zone bug we hit when a driver tapped "Start to pickup" 24 days
 * before pickup. The guard mirrors `shouldImmediatelyLockDriver` in the
 * dispatcher so accept-time and start-time both honour the same window.
 */
export async function markDriverEnRouteService(driverId, bookingId) {
  const booking = await loadDriverBooking(driverId, bookingId);
  assertStatus(booking, [BOOKING_STATUS.DRIVER_ASSIGNED], 'start the trip');

  if (
    booking.paymentMode === PAYMENT_MODE.PRE_RIDE &&
    booking.paymentStatus !== BOOKING_PAYMENT_STATUS.PAID
  ) {
    throw new ApiError(
      409,
      'Customer has chosen Pay Now but has not paid yet — wait for confirmation',
    );
  }

  // Time gate — based purely on `hourly.scheduledStartAt`, not on
  // any `bookingType` flag. See `assertWithinScheduledLead` for the
  // reasoning. Instant bookings sail through (their scheduled time
  // is "now") so the check is free for the hot path.
  await assertWithinScheduledLead(booking, 'head out');

  booking.status = BOOKING_STATUS.EN_ROUTE;
  booking.timeline.enRouteAt = new Date();
  await booking.save();

  // Scheduled bookings deliberately leave `isOnTrip` false at accept
  // time so the driver can keep receiving non-overlapping offers
  // until pickup is close. Once they tap "On the way" they're
  // physically committed — flip the flag now so the dispatcher stops
  // offering anything else, regardless of buffer maths.
  Driver.updateOne({ _id: driverId }, { $set: { isOnTrip: true } }).catch((err) =>
    console.warn(
      '[bookingTrip] failed to set driver.isOnTrip on en-route:',
      err?.message,
    ),
  );
  updateDriverTripStatusLive(driverId, true).catch(() => {});

  broadcastUpdate(booking);
  return booking.toObject();
}

/**
 * Maximum distance (metres) between the driver's reported location and
 * the booking pickup at which we accept an "I have arrived" tap. Keeps
 * drivers honest — they can't flip the booking to ARRIVED from across
 * town to harvest the post-arrival cancellation fee. Tuned generously
 * enough to swallow GPS jitter on phones with a fix (1 km — drivers can
 * mark arrival as soon as they are close, e.g. waiting at the gate/lane).
 */
export const ARRIVAL_PROXIMITY_METERS = 1000;

const EARTH_RADIUS_METERS = 6371000;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Haversine distance in metres between two `{ lat, lng }` points. Lives
 * here to keep the trip service self-contained — the FE has its own
 * mirror in `utils/geo.js`.
 */
function haversineMeters(a, b) {
  if (
    !a ||
    !b ||
    typeof a.lat !== 'number' ||
    typeof a.lng !== 'number' ||
    typeof b.lat !== 'number' ||
    typeof b.lng !== 'number'
  ) {
    return Number.POSITIVE_INFINITY;
  }
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(h));
}

/**
 * en_route → arrived
 *
 * Generates a fresh ride-start OTP at the same time and emits it to the user
 * only. The driver simultaneously receives `otpRequired: true` so their UI
 * swaps the Start CTA for an OTP input. Regenerating on every arrival means
 * a flaky network won't leave a stale code lying around.
 *
 * Proximity guard: the driver must report a location within
 * `ARRIVAL_PROXIMITY_METERS` of the pickup. The FE also disables the
 * CTA outside the radius; this is the server-side enforcement so a
 * scripted request can't bypass it.
 */
export async function markDriverArrivedService(driverId, bookingId, { driverCoords } = {}) {
  const booking = await loadDriverBooking(driverId, bookingId);
  assertStatus(booking, [BOOKING_STATUS.EN_ROUTE], 'mark arrival');

  // Defence-in-depth: the en-route gate already ran, but if a driver
  // somehow ended up in EN_ROUTE outside the lead window (stale FE
  // state, scripted request, clock skew between save + arrival), don't
  // let them lock arrival in. Arrival is what starts the no-show
  // timers and the customer-facing free-wait window, so a too-early
  // tap would silently start charging.
  await assertWithinScheduledLead(booking, 'mark arrival');

  const pickupCoords = (() => {
    const c = booking.pickup?.location?.coordinates;
    if (!Array.isArray(c) || c.length !== 2) return null;
    return { lat: c[1], lng: c[0] };
  })();

  if (!pickupCoords) {
    throw new ApiError(500, 'Pickup coordinates missing from booking');
  }
  if (
    !driverCoords ||
    typeof driverCoords.lat !== 'number' ||
    typeof driverCoords.lng !== 'number'
  ) {
    throw new ApiError(
      400,
      'Driver location is required to mark arrival — enable location and try again',
    );
  }

  const distance = haversineMeters(driverCoords, pickupCoords);
  if (distance > ARRIVAL_PROXIMITY_METERS) {
    throw new ApiError(
      409,
      `You're too far from the pickup (${Math.round(distance)} m). Move within ${ARRIVAL_PROXIMITY_METERS / 1000} km to mark arrival.`,
      { distanceMeters: Math.round(distance), maxDistanceMeters: ARRIVAL_PROXIMITY_METERS },
    );
  }

  const arrivedAt = new Date();
  booking.status = BOOKING_STATUS.ARRIVED;
  booking.timeline.arrivedAt = arrivedAt;
  booking.rideStartOtp = {
    code: generateRideOtp(),
    generatedAt: arrivedAt,
    verifiedAt: null,
    attempts: 0,
  };
  // Reset any prior no-show state — every fresh ARRIVED transition
  // starts a clean window. (Possible if the booking was bounced
  // back via re-dispatch.)
  booking.noShow = {
    promptSentAt: null,
    promptDeadlineAt: null,
    customerResponse: '',
    respondedAt: null,
    firedFor: 0,
  };
  // Snapshot the active waiting-charge policy so the live driver UI
  // can render a "free wait 15:00 → ₹2/min after" ticker without
  // having to fetch pricing separately. The actual `chargeRupees`
  // stays 0 until Start; these knobs just communicate the policy.
  try {
    const pricing = await ServicePricing.findOne({
      serviceType: booking.serviceType,
      isActive: true,
    })
      .select('waitingCharge')
      .lean();
    booking.waiting = booking.waiting || {};
    Object.assign(booking.waiting, {
      waitedMinutes: 0,
      billableMinutes: 0,
      chargeRupees: 0,
      freeMinutes: Math.max(
        0,
        Number(pricing?.waitingCharge?.freeWaitingMinutes) || 0,
      ),
      perMinuteRupees: Math.max(
        0,
        Number(pricing?.waitingCharge?.chargePerMinute) || 0,
      ),
      noShow: false,
    });
  } catch (err) {
    console.warn(
      '[bookingTrip] waiting policy snapshot on arrival failed:',
      err?.message,
    );
  }
  await booking.save();

  // Kick off the "are you coming?" prompt schedule. Failure here is
  // non-fatal — the arrival itself is fine, the customer just won't
  // get the gentle nudge after 30 min.
  schedulePromptTimer(booking._id, arrivedAt).catch((err) =>
    console.warn('[bookingTrip] no-show schedule failed:', err?.message),
  );

  broadcastUpdate(booking);

  // Push "driver arrived" to the customer's phone so it shows even when
  // the app is closed; tapping it opens the tracking screen. The OTP is
  // deliberately left out — it would be readable on the lock screen.
  (async () => {
    const driver = await Driver.findById(driverId).select('name').lean();
    await emitNotification(
      { userId: booking.userId },
      {
        title: 'Your driver has arrived 🚗',
        body: `${driver?.name || 'Your driver'} is waiting at your pickup point. Share your ride OTP to start the trip.`,
        severity: 'success',
        data: {
          type: 'DRIVER_ARRIVED',
          bookingId: String(booking._id),
          url: `/user/book/assigned/${booking._id}`,
        },
      },
    );
  })().catch((err) =>
    console.warn('[bookingTrip] driver-arrived notification failed:', err?.message),
  );

  return booking.toObject();
}

/**
 * arrived → started
 *
 * Customer reads out the OTP they were shown when the driver hit Arrived;
 * the driver types it back. We bail (without changing the status) if the
 * code doesn't match. After RIDE_OTP_MAX_ATTEMPTS we still allow further
 * attempts but flag the booking so admins can intervene — the booking
 * itself is never auto-cancelled by OTP failures.
 */
export async function startTripService(driverId, bookingId, { otp } = {}) {
  const booking = await loadDriverBooking(driverId, bookingId);
  assertStatus(booking, [BOOKING_STATUS.ARRIVED], 'start the ride');

  // Same belt-and-braces guard as `markDriverArrivedService`. The
  // customer's clock for waiting / billing literally starts ticking
  // off this transition, so a too-early start would short-charge.
  await assertWithinScheduledLead(booking, 'start the ride');

  const expected = booking.rideStartOtp?.code;
  if (!expected) {
    throw new ApiError(
      409,
      'No start OTP has been generated yet — mark arrival first',
    );
  }

  const submitted = String(otp || '').trim();
  if (!submitted) {
    throw new ApiError(400, 'OTP is required to start the ride');
  }
  if (submitted !== String(expected)) {
    booking.rideStartOtp.attempts = (booking.rideStartOtp.attempts || 0) + 1;
    await booking.save();
    const tooMany =
      booking.rideStartOtp.attempts >= PAYMENT_POLICY.RIDE_OTP_MAX_ATTEMPTS;
    throw new ApiError(
      400,
      tooMany
        ? 'OTP entered incorrectly too many times — please confirm with the customer'
        : 'Incorrect OTP',
    );
  }

  const startedAt = new Date();
  booking.status = BOOKING_STATUS.STARTED;
  booking.timeline.startedAt = startedAt;
  booking.rideStartOtp.verifiedAt = startedAt;

  // Compute the waiting charge accrued between ARRIVED → STARTED so
  // completion has the final number to add to the customer's bill.
  // Best-effort: a missing pricing config just leaves waiting at 0.
  await applyWaitingChargeOnStart(booking, startedAt);

  // Once the trip has actually started, no-show flow is no longer
  // relevant. Clear any pending prompt deadline so the scheduler
  // doesn't auto-complete a ride that's now in progress.
  cancelNoShowSchedule(booking._id);
  if (booking.noShow) {
    booking.noShow.promptDeadlineAt = null;
  }

  await booking.save();

  // Check if driver has a kit, if not send a warning
  try {
    const { getDriverKitEligibility } = await import('../utils/kitEligibility.util.js');
    const eligibility = await getDriverKitEligibility(driverId);
    if (!eligibility.hasKit) {
      const hasPendingOrder = !!eligibility.activeOrder;
      const body = hasPendingOrder
        ? 'Your Driver Kit purchase has been placed and is currently awaiting admin approval.'
        : 'You have started a trip without a Driver Kit. A penalty will be deducted at the end of this trip. Please purchase a kit to avoid this.';
      emitNotification(
        { driverId },
        {
          title: hasPendingOrder ? 'Driver Kit Awaiting Approval' : 'Missing Driver Kit',
          body,
          severity: 'warning',
        }
      ).catch(() => {});
    }
  } catch (err) {
    console.warn('[bookingTrip] failed to check kit status on start:', err?.message);
  }

  // Zero the distance meter at the moment the ride begins. Without this the
  // cursor still holds the driver's position from the drive to pickup, and
  // the first measured leg would bill that approach as ride distance.
  resetTripDistance(booking._id).catch((err) =>
    console.warn('[bookingTrip] failed to reset trip distance:', err?.message),
  );

  broadcastUpdate(booking);
  return booking.toObject();
}

/**
 * Snapshot the waiting charge onto `booking.waiting` based on how long
 * the driver waited at pickup. Uses the admin-configured
 * `waitingCharge.{freeWaitingMinutes, chargePerMinute}` policy.
 *
 * The math:
 *   waitedMinutes   = (startedAt − arrivedAt) in minutes
 *   billableMinutes = max(0, waitedMinutes − freeWaitingMinutes)
 *   chargeRupees    = billableMinutes × chargePerMinute
 *
 * The function is async because it has to look up the pricing doc;
 * the result is stamped on the booking POJO. Callers should `save()`
 * the booking afterwards.
 *
 * `flags.noShow` lets the no-show auto-complete path mark the row so
 * the audit knows this wait was unilateral.
 */
async function applyWaitingChargeOnStart(booking, startedAt, flags = {}) {
  const arrivedAt = booking.timeline?.arrivedAt;
  if (!arrivedAt) {
    booking.waiting = booking.waiting || {};
    Object.assign(booking.waiting, {
      waitedMinutes: 0,
      billableMinutes: 0,
      chargeRupees: 0,
      // Don't wipe the buffer snapshot — we still need `bufferRupees`
      // for settlement at trip-end. Only clear the per-charge counters.
      noShow: !!flags.noShow,
    });
    return;
  }
  // Prefer the policy snapshotted onto the booking at creation. Fall
  // back to live pricing only for legacy bookings created before the
  // snapshot landed (those won't have `perMinuteRupees` filled in).
  const snapshot = booking.waiting || {};
  let freeMinutes = Number(snapshot.freeMinutes);
  let perMinute = Number(snapshot.perMinuteRupees);
  const maxBillable = Number(snapshot.maxBillableMinutes) || 0;
  if (!Number.isFinite(freeMinutes) || !Number.isFinite(perMinute)) {
    try {
      const pricing = await ServicePricing.findOne({
        serviceType: booking.serviceType,
        isActive: true,
      }).lean();
      freeMinutes = Math.max(
        0,
        Number(pricing?.waitingCharge?.freeWaitingMinutes) || 0,
      );
      perMinute = Math.max(
        0,
        Number(pricing?.waitingCharge?.chargePerMinute) || 0,
      );
    } catch (err) {
      console.warn('[bookingTrip] waiting-charge pricing lookup failed:', err?.message);
      freeMinutes = 0;
      perMinute = 0;
    }
  }
  freeMinutes = Math.max(0, freeMinutes || 0);
  perMinute = Math.max(0, perMinute || 0);

  // Compute billable in raw milliseconds first, then convert. Doing
  // `Math.ceil(waitedMs / 60000)` BEFORE subtracting the free window
  // was the old behaviour and it bit us: a driver who started within
  // the free wait (say 10s into a 30s free window) saw `waitedMinutes
  // = 1`, billable = 1 − 0.5 = 0.5, and was billed for 30s of "wait"
  // that never happened. We now only bill the strictly post-free
  // duration.
  const waitedMs = Math.max(0, startedAt.getTime() - new Date(arrivedAt).getTime());
  const waitedMinutes = Math.round((waitedMs / 60000) * 100) / 100;
  const freeMs = Math.max(0, freeMinutes) * 60000;
  const billableMs = Math.max(0, waitedMs - freeMs);
  let billableMinutes = billableMs / 60000;
  if (maxBillable > 0) billableMinutes = Math.min(billableMinutes, maxBillable);
  billableMinutes = Math.round(billableMinutes * 100) / 100;
  const chargeRupees = Math.round(billableMinutes * perMinute * 100) / 100;

  booking.waiting = booking.waiting || {};
  Object.assign(booking.waiting, {
    waitedMinutes,
    billableMinutes,
    chargeRupees,
    freeMinutes,
    perMinuteRupees: perMinute,
    noShow: !!flags.noShow,
  });
}

/**
 * started → payment requested (calculates final fare and sets paymentStatus to pending if unpaid)
 *
 * Driver reaches destination and requests final fare calculation and payment settlement.
 * Real-time updates are emitted to user and driver so customer can pay online/wallet or driver can collect cash.
 */
export async function calculateAndRequestPaymentService(driverId, bookingId, { actualKm = 0 } = {}) {
  const booking = await loadDriverBooking(driverId, bookingId);
  // Only the customer ends the trip; the driver can just re-open the fare
  // once they have (the fare stays frozen at the customer's end time).
  if (booking.status === BOOKING_STATUS.STARTED && !booking.timeline?.tripEndedAt) {
    throw new ApiError(409, 'Waiting for the customer to end the trip.');
  }
  return endTripAndRequestPayment(booking, { actualKm, endedBy: 'driver' });
}

/**
 * started → trip ended, by the customer.
 *
 * The user taps "End trip" once they've reached the drop. Same effect as the
 * driver's Complete trip: the final fare is calculated and shown to both
 * sides, and the driver then confirms the online / cash payment, which
 * completes the trip (`completeTripService`).
 */
export async function userEndTripService(userId, bookingId) {
  const booking = await Booking.findOne({ _id: bookingId, userId, isDeleted: false });
  if (!booking) throw new ApiError(404, 'Booking not found');
  return endTripAndRequestPayment(booking, { endedBy: 'user' });
}

async function endTripAndRequestPayment(booking, { actualKm = 0, endedBy }) {
  assertStatus(booking, [BOOKING_STATUS.STARTED], 'end the trip');
  assertRideOtpVerified(booking, 'end the trip');

  const now = new Date();
  // Freeze the end of the ride on the first End-trip tap, so a second tap (or
  // the driver confirming payment later) doesn't bill the time spent paying.
  booking.timeline = booking.timeline || {};
  if (!booking.timeline.tripEndedAt) {
    booking.timeline.tripEndedAt = now;
    booking.timeline.tripEndedBy = endedBy || null;
  }
  const endedAt = new Date(booking.timeline.tripEndedAt);
  const startedAt = booking.timeline?.startedAt ? new Date(booking.timeline.startedAt) : null;
  const actualDurationMin = startedAt ? Math.ceil((endedAt.getTime() - startedAt.getTime()) / (1000 * 60)) : 0;

  // Distance comes from the server's own metering of the driver's GPS stream,
  // never from the caller. The `actualKm` in the request body is the driver's
  // app reporting a number that feeds the per-km charge and therefore their
  // own earnings; it is accepted only as a fallback for rides that produced
  // no usable GPS at all (permission denied, signal dead the whole trip).
  const meteredKm = tripKm(booking);
  const billableKm = meteredKm > 0 ? meteredKm : Math.max(0, Number(actualKm) || 0);
  if (meteredKm === 0 && Number(actualKm) > 0) {
    console.warn(
      '[bookingTrip] booking', String(booking._id),
      'had no metered distance — falling back to client-reported', actualKm, 'km',
    );
  }

  // Dynamically recalculate final trip fare (Time + KM for One-Way, Hours base for Round Trip)
  try {
    const finalTripFare = await calculateFinalTripFare({
      booking,
      actualDurationMin,
      actualKm: billableKm,
    });
    if (finalTripFare?.fareBreakdown) {
      const bd = finalTripFare.fareBreakdown;
      const baseFare = bd.packagePrice ?? bd.dailyRateTotal ?? 0;
      const subtotal = bd.subtotal ?? 0;
      const extras = Math.max(0, Number(subtotal) - Number(baseFare));
      booking.fareSnapshot = {
        pricingId: finalTripFare.pricingId || booking.fareSnapshot?.pricingId || null,
        baseFare: Math.round((Number(baseFare) + Number.EPSILON) * 100) / 100,
        extras: Math.round((Number(extras) + Number.EPSILON) * 100) / 100,
        serviceCharge: Math.round((Number(bd.serviceCharge || 0) + Number.EPSILON) * 100) / 100,
        gst: Math.round((Number(bd.gstAmount || 0) + Number.EPSILON) * 100) / 100,
        discount: Math.round((Number(bd.subscriptionDiscount || 0) + Number.EPSILON) * 100) / 100,
        total: Math.round((Number(bd.totalPayable || 0) + Number.EPSILON) * 100) / 100,
        breakdown: bd,
      };
    }
  } catch (err) {
    console.warn('[bookingTrip] recalculate final trip fare failed in calculateAndRequestPaymentService:', err?.message);
  }

  // Stamp invoice number if not already stamped
  if (!booking.invoiceNumber) {
    const yyyymmdd = now.toISOString().slice(0, 10).replace(/-/g, '');
    const suffix = booking.bookingNumber ? booking.bookingNumber.slice(-4).toUpperCase() : Math.random().toString(36).substring(2, 6).toUpperCase();
    booking.invoiceNumber = `INV-${yyyymmdd}-${suffix}`;
  }

  const due = amountDueForBooking(booking);
  if (due > 0 && booking.paymentStatus !== BOOKING_PAYMENT_STATUS.PAID) {
    booking.paymentStatus = BOOKING_PAYMENT_STATUS.PENDING;
  } else {
    booking.paymentStatus = BOOKING_PAYMENT_STATUS.PAID;
  }

  await booking.save();

  const userPayload = {
    bookingId: String(booking._id),
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    paymentMode: booking.paymentMode,
    fareSnapshot: booking.fareSnapshot,
    invoiceNumber: booking.invoiceNumber,
    timeline: booking.timeline?.toObject?.() || booking.timeline,
  };
  emitToUser(booking.userId, S2C_EVENTS.BOOKING_UPDATED, userPayload);
  emitToBooking(booking._id, S2C_EVENTS.BOOKING_UPDATED, userPayload);
  if (booking.driverId) {
    const { paymentMode: _pm, ...driverPayload } = userPayload;
    emitToDriver(booking.driverId, S2C_EVENTS.BOOKING_UPDATED, {
      ...driverPayload,
      fareSnapshot: buildDriverFareSnapshot(booking),
    });
  }
  emitToAdmins(S2C_EVENTS.BOOKING_UPDATED, userPayload);

  return booking;
}

/**
 * started → completed
 *
 * Ride is done. Confirms trip completion once payment is verified or cash is collected.
 * Also flips the driver's `isOnTrip` flag so the next dispatch wave can offer them new work.
 */
export async function completeTripService(driverId, bookingId, { actualKm = 0, paymentMethod } = {}) {
  const booking = await loadDriverBooking(driverId, bookingId);
  assertStatus(booking, [BOOKING_STATUS.STARTED], 'complete the ride');
  assertRideOtpVerified(booking, 'complete the ride');
  if (!booking.timeline?.tripEndedAt) {
    throw new ApiError(409, 'Waiting for the customer to end the trip.');
  }

  const completedAt = new Date();
  const startedAt = booking.timeline?.startedAt ? new Date(booking.timeline.startedAt) : null;
  // Bill up to when the ride ended, not when payment was confirmed.
  const rideEndedAt = booking.timeline?.tripEndedAt ? new Date(booking.timeline.tripEndedAt) : completedAt;
  const actualDurationMin = startedAt ? Math.ceil((rideEndedAt.getTime() - startedAt.getTime()) / (1000 * 60)) : 0;

  // Distance comes from the server's own metering of the driver's GPS stream,
  // never from the caller. The `actualKm` in the request body is the driver's
  // app reporting a number that feeds the per-km charge and therefore their
  // own earnings; it is accepted only as a fallback for rides that produced
  // no usable GPS at all (permission denied, signal dead the whole trip).
  const meteredKm = tripKm(booking);
  const billableKm = meteredKm > 0 ? meteredKm : Math.max(0, Number(actualKm) || 0);
  if (meteredKm === 0 && Number(actualKm) > 0) {
    console.warn(
      '[bookingTrip] booking', String(booking._id),
      'had no metered distance — falling back to client-reported', actualKm, 'km',
    );
  }

  // Dynamically recalculate final trip fare (Time + KM for One-Way, Hours base for Round Trip)
  try {
    const finalTripFare = await calculateFinalTripFare({
      booking,
      actualDurationMin,
      actualKm: billableKm,
    });
    if (finalTripFare?.fareBreakdown) {
      const bd = finalTripFare.fareBreakdown;
      const baseFare = bd.packagePrice ?? bd.dailyRateTotal ?? 0;
      const subtotal = bd.subtotal ?? 0;
      const extras = Math.max(0, Number(subtotal) - Number(baseFare));
      booking.fareSnapshot = {
        pricingId: finalTripFare.pricingId || booking.fareSnapshot?.pricingId || null,
        baseFare: Math.round((Number(baseFare) + Number.EPSILON) * 100) / 100,
        extras: Math.round((Number(extras) + Number.EPSILON) * 100) / 100,
        serviceCharge: Math.round((Number(bd.serviceCharge || 0) + Number.EPSILON) * 100) / 100,
        gst: Math.round((Number(bd.gstAmount || 0) + Number.EPSILON) * 100) / 100,
        discount: Math.round((Number(bd.subscriptionDiscount || 0) + Number.EPSILON) * 100) / 100,
        total: Math.round((Number(bd.totalPayable || 0) + Number.EPSILON) * 100) / 100,
        breakdown: bd,
      };
    }
  } catch (err) {
    console.warn('[bookingTrip] recalculate final trip fare failed:', err?.message);
  }

  // Stamp invoice number (INV-YYYYMMDD-XXXX)
  if (!booking.invoiceNumber) {
    const yyyymmdd = completedAt.toISOString().slice(0, 10).replace(/-/g, '');
    const suffix = booking.bookingNumber ? booking.bookingNumber.slice(-4).toUpperCase() : Math.random().toString(36).substring(2, 6).toUpperCase();
    booking.invoiceNumber = `INV-${yyyymmdd}-${suffix}`;
  }

  // Payment Verification / Settlement:
  const due = amountDueForBooking(booking);
  if (paymentMethod === 'cash') {
    const driverDoc = await Driver.findById(driverId).select('wallet.balance').lean();
    if (Number(driverDoc?.wallet?.balance || 0) < 0) {
      throw new ApiError(
        400,
        'Cannot collect cash payment with a negative wallet balance. Please ask the customer to complete payment online or recharge your wallet.'
      );
    }
    // Driver explicitly confirmed collecting cash
    booking.paymentMethod = 'cash';
    booking.paymentStatus = BOOKING_PAYMENT_STATUS.PAID;
    const ledger = booking.payment?.toObject?.() || booking.payment || {};
    booking.payment = {
      ...ledger,
      amountPaidRupees: Number(((ledger.amountPaidRupees || 0) + due).toFixed(2)),
    };
    booking.timeline.paymentReceivedAt = new Date();
  } else if (due > 0 && booking.paymentStatus !== BOOKING_PAYMENT_STATUS.PAID) {
    throw new ApiError(400, 'Customer has not completed payment yet. Please wait for online payment or collect cash.');
  }

  booking.status = BOOKING_STATUS.COMPLETED;
  booking.timeline.completedAt = completedAt;

  // Async trigger referral logic
  import('../services/referral.service.js').then(({ handleUserTripCompleted, handleDriverTripCompleted }) => {
    handleUserTripCompleted(booking).catch((err) => console.error('[referral] handleUserTripCompleted error:', err));
    if (booking.driverId) {
      handleDriverTripCompleted(booking.driverId).catch((err) => console.error('[referral] handleDriverTripCompleted error:', err));
    }
  });

  // Settle the pre-collected waiting buffer: caps `waiting.chargeRupees`
  // at the buffer and credits the unused portion back to the user's
  // wallet. Best-effort — wallet failure is logged inside the helper so
  // trip completion never wedges on a refund.
  await settleWaitingBuffer(booking);

  // Credit back the prepaid days the trip never used (outstation finishing
  // early). Runs after the waiting settlement so the effective total it
  // compares against is final. Idempotent and best-effort.
  await refundFareOverpayment(booking);

  // Sweep any mid-flow extension intents (OTP unverified / unpaid).
  // The customer no longer has the ride active, so a stale row would
  // leave the driver's OTP banner glued to their screen and would also
  // be a fraud vector if the FE ever resumed it.
  await clearPendingExtensionsOnTerminate(booking, 'trip_completed');

  await booking.save();

  // Free the driver up for new offers. Failure here is non-fatal — admins
  // can clear stale isOnTrip flags from the admin panel if needed.
  if (booking.driverId) {
    Driver.updateOne({ _id: booking.driverId }, { $set: { isOnTrip: false } }).catch((err) =>
      console.warn('[bookingTrip] failed to clear driver.isOnTrip:', err?.message),
    );
    updateDriverTripStatusLive(booking.driverId, false).catch(() => {});
  }

  // Book the platform's commission as revenue. Same fareSnapshot the
  // booking was created with — guaranteed in lockstep with what the
  // customer paid. Best-effort: a failure here logs but never wedges
  // trip completion.
  const commission = Number(booking.fareSnapshot?.breakdown?.platformCommission) || 0;
  if (commission > 0) {
    recordPlatformRevenue({
      source: PLATFORM_REVENUE_SOURCE.COMMISSION,
      amountRupees: commission,
      bookingId: booking._id,
      bookingNumber: booking.bookingNumber || '',
      serviceType: booking.serviceType || '',
      userId: booking.userId,
      driverId: booking.driverId || null,
      meta: buildCommissionRevenueMeta(booking),
    }).catch((err) =>
      console.warn(
        '[bookingTrip] failed to log commission revenue:',
        err?.message,
      ),
    );
  }

  // --- No Kit Penalty Logic ---
  let deductedPenalty = 0;
  try {
    const { getDriverKitEligibility } = await import('../utils/kitEligibility.util.js');
    const PlatformSettings = (await import('../models/platformSettings.model.js')).default;
    
    const eligibility = await getDriverKitEligibility(booking.driverId);
    if (!eligibility.hasKit) {
      const settings = await PlatformSettings.findOne().lean();
      const penaltyAmount = Number(settings?.noKitPenaltyAmount) || 50;

      if (penaltyAmount > 0) {
        // Deduct from driver's wallet. Goes through the wallet service so
        // the penalty shows up in the driver's transaction history — a bare
        // `$inc` here left them staring at an unexplained balance drop.
        await debitWalletService({
          userId: booking.driverId,
          userType: 'Driver',
          amount: penaltyAmount,
          source: WALLET_TXN_SOURCE.NO_KIT_PENALTY,
          description: `No Driver Kit penalty — trip ${booking.bookingNumber || ''}`,
          refType: 'Booking',
          refId: String(booking._id),
          allowNegative: true,
        });

        // Record as Platform Revenue
        recordPlatformRevenue({
          source: PLATFORM_REVENUE_SOURCE.NO_KIT_PENALTY,
          amountRupees: penaltyAmount,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber || '',
          serviceType: booking.serviceType || '',
          userId: null,
          driverId: booking.driverId || null,
          meta: { reason: 'Completed trip without a kit' },
        }).catch(() => {});

        deductedPenalty = penaltyAmount;
      }
    }
  } catch (err) {
    console.warn('[bookingTrip] failed to process no kit penalty:', err?.message);
  }
  // ----------------------------

  // Notify admins instantly that the trip completed and show commission collected
  emitNotification(
    { admin: true },
    {
      title: commission > 0 ? 'Commission Auto-Collected' : 'Trip Completed',
      body: commission > 0 
        ? `Trip ${booking.bookingNumber || ''} completed. ₹${commission} commission auto-deducted from driver's wallet.`
        : `Trip ${booking.bookingNumber || ''} completed. No commission was collected on this trip.`,
      severity: commission > 0 ? 'success' : 'info',
    }
  ).catch(() => {});

  if (booking.driverId) {
    const bd = booking.fareSnapshot?.breakdown || {};
    const dEarn = round2(Number(bd.driverEarning) || 0);
    const tPay = round2(Number(bd.totalPayable) || 0);
    const isCash = booking.paymentMethod === 'cash';
    const amountOwed = round2(tPay - dEarn);
    const delta = isCash ? -amountOwed : dEarn;

    let dBody = `Your trip ${booking.bookingNumber || ''} has been completed successfully.`;
    if (delta < 0) {
      dBody += ` ₹${Math.abs(delta)} was deducted from your wallet for platform fees/taxes.`;
    } else if (delta > 0) {
      dBody += ` ₹${delta} has been credited to your wallet.`;
    }
    
    if (deductedPenalty > 0) {
      dBody += ` Additionally, ₹${deductedPenalty} was deducted because you have not purchased a Driver Kit.`;
    }

    emitNotification(
      { driverId: booking.driverId },
      {
        title: 'Trip Completed',
        body: dBody,
        severity: deductedPenalty > 0 ? 'warning' : 'success',
      }
    ).catch(() => {});
  }

  if (booking.userId) {
    emitNotification(
      { userId: booking.userId },
      {
        title: 'Trip Completed',
        body: `Your trip ${booking.bookingNumber || ''} has been completed. Hope you had a great ride!`,
        severity: 'success',
      }
    ).catch(() => {});
  }

  // Settle the driver's earning into their wallet. Mirrors the
  // commission revenue write above — booking ↔ accounting are now
  // both balanced at COMPLETED. Best-effort: a failure here just
  // logs (admin can reconcile from the booking later) so trip
  // completion never wedges on a wallet write.
  await settleDriverEarning(booking).catch((err) =>
    console.warn(
      '[bookingTrip] failed to settle driver earning:',
      err?.message,
    ),
  );

  await warnDriverIfWalletBlocksDispatch(booking).catch(() => {});

  broadcastUpdate(booking);
  return booking.toObject();
}

/**
 * A cash trip settles by debiting the driver the platform's share of the
 * cash they collected, which routinely pushes their balance below zero —
 * and a negative balance silently removes them from EVERY cash dispatch
 * wave (`requirePositiveWalletBalance` in `findAllEligibleOnlineDrivers`).
 *
 * Left unannounced that reads as a broken app: the driver is online, the
 * toggle is green, and requests simply never arrive. Tell them the moment
 * it happens, and tell them exactly how much clears it.
 *
 * Best-effort — never blocks trip completion.
 */
async function warnDriverIfWalletBlocksDispatch(booking) {
  if (!booking?.driverId) return;
  const driver = await Driver.findById(booking.driverId)
    .select('wallet')
    .lean();
  const balance = round2(Number(driver?.wallet?.balance) || 0);
  if (balance >= 0) return;

  const shortBy = round2(Math.abs(balance));
  await emitNotification(
    { driverId: booking.driverId },
    {
      title: 'Top up to keep getting rides',
      body:
        `Your wallet balance is −₹${shortBy}. Cash bookings are only sent to ` +
        `drivers with ₹0 or more, so you will not receive new cash ride ` +
        `requests until you add ₹${shortBy}.`,
      severity: 'warning',
      data: { type: 'WALLET_BLOCKS_DISPATCH', walletBalance: balance, shortBy },
    },
  );
}

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/* ------------------------------------------------------------------ */
/* Driver-cancel helpers (re-dispatch vs. terminate)                    */
/* ------------------------------------------------------------------ */

/**
 * Debit the driver's wallet for a cancellation penalty AND book the
 * same rupee as platform revenue. The penalty + revenue write are
 * paired so the platform-revenue ledger always matches the sum of
 * driver-wallet deductions — easy reconciliation for accounting.
 *
 * Non-fatal — we log instead of throwing so the booking transition
 * itself never wedges on a wallet write.
 *
 * `booking` is required (not just `bookingId`) so we can tag the
 * revenue row with the bookingNumber + serviceType, matching the
 * shape `recordPlatformRevenue` uses for the other revenue sources.
 */
async function applyDriverPenalty(driverId, penaltyRupees, booking) {
  if (!penaltyRupees || penaltyRupees <= 0) return;
  try {
    await debitWalletService({
      userId: driverId,
      userType: 'Driver',
      amount: penaltyRupees,
      source: WALLET_TXN_SOURCE.DRIVER_CANCELLATION_PENALTY,
      description: `Cancellation penalty — booking ${booking?.bookingNumber || ''}`,
      refType: 'Booking',
      refId: booking?._id ? String(booking._id) : '',
      allowNegative: true,
    });
  } catch (err) {
    console.warn(
      '[bookingTrip] failed to debit driver wallet on cancel:',
      err?.message,
    );
  }
  // The full penalty goes to the platform. Best-effort: a failed
  // revenue write just means the audit lags — the wallet was already
  // debited, so we never want this to throw.
  if (booking?._id) {
    recordPlatformRevenue({
      source: PLATFORM_REVENUE_SOURCE.DRIVER_PENALTY,
      amountRupees: penaltyRupees,
      bookingId: booking._id,
      bookingNumber: booking.bookingNumber || '',
      serviceType: booking.serviceType || '',
      userId: booking.userId || null,
      driverId,
      meta: {
        reason: booking.cancellation?.reason || 'cancelled_by_driver',
        status: booking.status || '',
      },
    }).catch((err) =>
      console.warn(
        '[bookingTrip] failed to record driver-penalty revenue:',
        err?.message,
      ),
    );
  }
}

/**
 * Spend one cancellation chance for the driver, rolling the day-key
 * over if this is the first cancel of a new calendar day. Best-effort;
 * a failure here just means the audit counter lags — never blocks the
 * cancellation itself.
 */
async function spendDriverCancelChance(driverId, dateKey) {
  if (!driverId || !dateKey) return;
  try {
    const driver = await Driver.findById(driverId).select('cancellationChances').lean();
    const sameDay = driver?.cancellationChances?.dateKey === dateKey;
    if (sameDay) {
      await Driver.updateOne(
        { _id: driverId },
        { $inc: { 'cancellationChances.used': 1 } },
      );
    } else {
      await Driver.updateOne(
        { _id: driverId },
        { $set: { cancellationChances: { dateKey, used: 1 } } },
      );
    }
  } catch (err) {
    console.warn(
      '[bookingTrip] failed to record driver cancellation chance:',
      err?.message,
    );
  }
}

/**
 * Re-dispatch path: the driver bailed on a paid pre-STARTED booking. We
 * keep the payment intact and put the booking back on the dispatcher
 * (SEARCHING) so the next available driver picks it up without the
 * customer having to repay. Driver penalty is applied here too.
 *
 * If the dispatcher can't find anyone in the next wave,
 * `dispatchNextDriverService` will eventually call
 * `adminMarkNoDriversFoundService`, which fires the refund.
 */
async function redispatchAfterDriverCancel(booking, driverId, policy, chance) {
  const { driverPenalty } = computeDriverCancellation(booking, policy, chance);

  // Stamp this driver's cancellation onto the dispatch history so the
  // admin/dispatch audit shows why we're searching again. We reuse the
  // existing offers schema (response = CANCELLED on the driver row).
  if (booking.dispatch) {
    const offer = booking.dispatch.offers?.find(
      (o) => String(o.driverId) === String(driverId),
    );
    if (offer) {
      offer.response = DISPATCH_RESPONSE.CANCELLED;
      offer.respondedAt = new Date();
    }
    booking.dispatch.pendingOfferIds = [];
    booking.dispatch.currentExpiresAt = null;
    // Reset radius / attempts so the new search starts fresh from the
    // configured starting radius — the customer shouldn't inherit an
    // already-fully-expanded wave from the cancelling driver's offer.
    booking.dispatch.currentRadiusMeters = DISPATCH.SEARCH_RADIUS_START_METERS;
    booking.dispatch.attemptsCount = 0;
  }

  booking.status = BOOKING_STATUS.SEARCHING;
  booking.driverId = null;
  booking.timeline.driverAssignedAt = null;
  booking.timeline.paymentDeadlineAt = null;
  // Record the previous driver's cancellation. We don't terminate the
  // booking so `cancellation` stays for the FE to surface a popup; it
  // gets cleared the moment a new driver accepts.
  booking.cancellation = {
    reason: 'driver_cancelled_reassigning',
    cancelledBy: 'driver',
    feeCharged: driverPenalty,
    refundAmount: 0,
  };

  booking.depopulate();
  await booking.save();

  // Kill the Pay Now timer (irrelevant now — booking is back in
  // SEARCHING and the payment is already locked in).
  cancelPaymentTimeout(booking._id);
  cancelNoShowSchedule(booking._id);

  await applyDriverPenalty(driverId, driverPenalty, booking);

  // Free the cancelling driver so the dispatcher can hand them their
  // next offer, then start a fresh dispatch wave.
  Driver.updateOne({ _id: driverId }, { $set: { isOnTrip: false } }).catch((err) =>
    console.warn(
      '[bookingTrip] failed to clear driver.isOnTrip on re-dispatch:',
      err?.message,
    ),
  );
  updateDriverTripStatusLive(driverId, false).catch(() => {});

  // Tell the user app to surface the "driver cancelled — searching
  // again" popup, and broadcast the new SEARCHING state to everyone.
  emitToUser(booking.userId, S2C_EVENTS.BOOKING_DRIVER_REASSIGNING, {
    bookingId: String(booking._id),
    reason: 'driver_cancelled',
  });
  broadcastUpdate(booking);

  // Kick off a fresh dispatch wave. Errors here are non-fatal — the
  // dispatch service has its own retry path and ultimately calls
  // adminMarkNoDriversFoundService (which issues a refund).
  dispatchNextDriverService(booking._id).catch((err) =>
    console.warn(
      '[bookingTrip] redispatch failed for booking',
      String(booking._id),
      ':',
      err?.message,
    ),
  );

  return booking.toObject();
}

/**
 * Terminal cancellation: the booking is fully closed (status =
 * CANCELLED). Issues a refund (minus retained service charge) if the
 * user had already paid, debits the driver penalty, and broadcasts the
 * cancellation patch.
 */
async function terminateBookingByDriver(
  booking,
  driverId,
  policy,
  { reason, tripStarted, chance },
) {
  const {
    driverPenalty,
    refundAmount,
  } = computeDriverCancellation(booking, policy, chance);

  // Re-use the user-side breakdown for the refund ledger so the
  // cancellation fee field on the Refund document matches the customer
  // copy on the FE.
  const userBreakdown = computeUserCancellation(booking, policy);

  booking.status = BOOKING_STATUS.CANCELLED;
  booking.cancellation = {
    reason:
      reason ||
      (tripStarted ? 'cancelled_by_driver_after_start' : 'cancelled_by_driver'),
    cancelledBy: 'driver',
    feeCharged: driverPenalty,
    refundAmount,
  };
  booking.timeline.cancelledAt = new Date();
  if (booking.dispatch) {
    booking.dispatch.pendingOfferIds = [];
    booking.dispatch.currentExpiresAt = null;
  }
  // Driver-cancel termination — release the customer's reserved
  // waiting buffer back to spendable (it was never used).
  await releaseBookingBufferHold(booking);
  // Also sweep any pending extension intent so the driver banner /
  // customer modal don't outlive the booking.
  await clearPendingExtensionsOnTerminate(booking, 'driver_cancelled');
  booking.depopulate();
  await booking.save();

  cancelPaymentTimeout(booking._id);
  cancelNoShowSchedule(booking._id);
  cancelScheduledBookingJobs(booking._id).catch(() => {});
  await applyDriverPenalty(driverId, driverPenalty, booking);

  Driver.updateOne({ _id: driverId }, { $set: { isOnTrip: false } }).catch((err) =>
    console.warn(
      '[bookingTrip] failed to clear driver.isOnTrip on cancel:',
      err?.message,
    ),
  );
  updateDriverTripStatusLive(driverId, false).catch(() => {});

  // Record the refund request for whatever the user had paid. Status
  // stays `pending` until the admin processes it manually on Razorpay.
  let refundRecord = null;
  const wasPaid = booking.paymentStatus === BOOKING_PAYMENT_STATUS.PAID;
  if (wasPaid && refundAmount > 0) {
    refundRecord = await issueBookingRefundService(booking, {
      initiatedBy: REFUND_INITIATED_BY.DRIVER,
      reason: booking.cancellation.reason,
      breakdown: {
        amountRupees: refundAmount,
        cancellationFeeRupees: userBreakdown.feeCharged,
        grossPaidRupees: Number(booking.payment?.amountPaidRupees) || 0,
      },
    });
  }

  const payload = {
    ...buildUpdatePayload(booking, 'user'),
    paymentStatus: booking.paymentStatus,
    refund: refundRecord
      ? {
          status: refundRecord.status,
          amountRupees: refundRecord.amountRupees,
          cancellationFeeRupees: refundRecord.cancellationFeeRupees,
        }
      : null,
  };
  emitToUser(booking.userId, S2C_EVENTS.BOOKING_UPDATED, payload);
  emitToBooking(booking._id, S2C_EVENTS.BOOKING_UPDATED, payload);
  if (booking.driverId) {
    emitToDriver(
      booking.driverId,
      S2C_EVENTS.BOOKING_UPDATED,
      buildUpdatePayload(booking, 'driver'),
    );
  }
  emitToAdmins(S2C_EVENTS.BOOKING_UPDATED, payload);

  return booking.toObject();
}

/**
 * Outstation-only driver cancellation. Hourly bookings keep the
 * grace/chance/redispatch flow above; outstation runs on a separate
 * TIME-driven tier policy:
 *
 *   > driverFreeReassignHoursBeforePickup   → no penalty, drop driver,
 *                                              push booking to the
 *                                              emergency pool so an
 *                                              admin assigns another.
 *   between penalty & free-reassign hours   → mid-tier ₹ penalty, same
 *                                              emergency-pool path.
 *   ≤ driverPenaltyHoursBeforePickup        → full ₹ penalty + priority
 *                                              points debit + recent-
 *                                              events log; emergency-pool
 *                                              reassignment.
 *   tripStarted                              → terminate the booking
 *                                              (no reassignment) and
 *                                              charge full penalty.
 *
 * Daily `cancellationChances` are intentionally NOT decremented here —
 * that counter exists for the hourly grace flow, which doesn't apply
 * to scheduled outstation pickups.
 */
async function cancelOutstationByDriver(booking, driverId, reason = '') {
  const policy = await loadCancellationPolicy(booking.serviceType);
  const breakdown = computeDriverCancellation(booking, policy);
  const {
    driverPenalty,
    fullPenalty,
    tier,
    hoursUntilPickup,
    priorityPenaltyPoints,
    shouldReassign,
    trackRepeated,
    tripStarted,
  } = breakdown;

  // Pull the customer-side breakdown so a mid-ride terminate path can
  // reuse the refund logic. Outstation isn't expected to land here
  // (the user must contact support for a started-trip refund) but the
  // path stays consistent.
  const userBreakdown = computeUserCancellation(booking, policy);

  // ── Mid-ride terminate (driver bailed after STARTED) ──
  if (tripStarted || !shouldReassign) {
    booking.status = BOOKING_STATUS.CANCELLED;
    booking.cancellation = {
      reason: reason || 'cancelled_by_driver_after_start',
      cancelledBy: 'driver',
      feeCharged: driverPenalty,
      refundAmount: userBreakdown.refundAmount,
      tier: tier || '',
      hoursUntilPickup:
        typeof hoursUntilPickup === 'number' ? hoursUntilPickup : null,
    };
    booking.timeline.cancelledAt = new Date();
    if (booking.dispatch) {
      booking.dispatch.pendingOfferIds = [];
      booking.dispatch.currentExpiresAt = null;
    }
    await releaseBookingBufferHold(booking);
    await clearPendingExtensionsOnTerminate(booking, 'driver_cancelled');
    booking.depopulate();
    await booking.save();

    cancelPaymentTimeout(booking._id);
    cancelNoShowSchedule(booking._id);
    cancelScheduledBookingJobs(booking._id).catch(() => {});

    await applyDriverPenalty(driverId, driverPenalty, booking);
    await applyOutstationDriverCancellationStats(driverId, booking, {
      tier,
      penalty: driverPenalty,
      priorityPoints: priorityPenaltyPoints,
      hoursUntilPickup,
      trackRepeated,
    });

    Driver.updateOne({ _id: driverId }, { $set: { isOnTrip: false } }).catch(
      (err) =>
        console.warn(
          '[bookingTrip] failed to clear driver.isOnTrip on outstation cancel:',
          err?.message,
        ),
    );
    updateDriverTripStatusLive(driverId, false).catch(() => {});

    // No refund record is opened for the mid-ride path — refunds for
    // outstation mid-ride are handled by support per the policy spec.

    const payload = {
      ...buildUpdatePayload(booking, 'user'),
      paymentStatus: booking.paymentStatus,
    };
    emitToUser(booking.userId, S2C_EVENTS.BOOKING_UPDATED, payload);
    emitToBooking(booking._id, S2C_EVENTS.BOOKING_UPDATED, payload);
    emitToDriver(driverId, S2C_EVENTS.BOOKING_UPDATED, buildUpdatePayload(booking, 'driver'));
    emitToAdmins(S2C_EVENTS.BOOKING_UPDATED, payload);
    return booking.toObject();
  }

  // ── Re-dispatch path: send the booking back to the outstation queue ──
  //
  // Outstation has its own admin-managed assignment surface
  // (`/admin/bookings/outstation-assignments`) which only lists
  // `PENDING_ASSIGNMENT` bookings of `serviceType: outstation`. When a
  // driver bails before the pickup we want the booking to land back
  // there — NOT in the generic emergency pool used for hourly
  // re-broadcasts — so the same admin who originally assigned can
  // pick a replacement driver from the same screen they already use.
  //
  // We don't refund — the customer's wallet hold stays in place and
  // the next driver takes over the same booking. Withdraw the current
  // wave (best-effort) so no other driver gets paged on this booking
  // while it's parked.
  try {
    await withdrawCurrentOfferService(booking._id, 'driver_cancelled_outstation');
  } catch (err) {
    console.warn(
      '[bookingTrip] failed to withdraw offers on outstation driver cancel:',
      err?.message,
    );
  }

  // Stamp the cancelling driver's offer with CANCELLED so the audit
  // trail explains why the booking is back in the queue.
  if (booking.dispatch?.offers?.length) {
    const offer = booking.dispatch.offers.find(
      (o) => String(o.driverId) === String(driverId),
    );
    if (offer) {
      offer.response = DISPATCH_RESPONSE.CANCELLED;
      offer.respondedAt = new Date();
    }
  }
  if (booking.dispatch) {
    booking.dispatch.pendingOfferIds = [];
    booking.dispatch.currentExpiresAt = null;
    booking.dispatch.currentRadiusMeters = DISPATCH.SEARCH_RADIUS_START_METERS;
    booking.dispatch.attemptsCount = 0;
  }

  booking.status = BOOKING_STATUS.PENDING_ASSIGNMENT;
  booking.driverId = null;
  booking.timeline.driverAssignedAt = null;
  booking.timeline.paymentDeadlineAt = null;
  // Cancellation block is kept on the booking purely as audit info —
  // the outstation queue can surface a "previous driver bailed
  // <hoursUntilPickup>h before pickup" hint so the admin knows why
  // the booking re-appeared. Status above is what actually drives
  // routing.
  booking.cancellation = {
    reason: reason || 'outstation_driver_cancelled_reassigning',
    cancelledBy: 'driver',
    feeCharged: driverPenalty,
    refundAmount: 0,
    tier: tier || '',
    hoursUntilPickup:
      typeof hoursUntilPickup === 'number' ? hoursUntilPickup : null,
  };

  booking.depopulate();
  await booking.save();
  cancelPaymentTimeout(booking._id);
  cancelNoShowSchedule(booking._id);

  await applyDriverPenalty(driverId, driverPenalty, booking);
  await applyOutstationDriverCancellationStats(driverId, booking, {
    tier,
    penalty: driverPenalty,
    priorityPoints: priorityPenaltyPoints,
    hoursUntilPickup,
    trackRepeated,
  });

  Driver.updateOne({ _id: driverId }, { $set: { isOnTrip: false } }).catch(
    (err) =>
      console.warn(
        '[bookingTrip] failed to clear driver.isOnTrip on outstation reassign:',
        err?.message,
      ),
  );
  updateDriverTripStatusLive(driverId, false).catch(() => {});

  const payload = {
    bookingId: String(booking._id),
    status: booking.status,
    cancellation: booking.cancellation?.toObject?.() || booking.cancellation,
    scheduledStartAt: booking.outstation?.pickupAt || booking.outstation?.startDate || null,
  };
  emitToUser(booking.userId, S2C_EVENTS.BOOKING_DRIVER_REASSIGNING, {
    bookingId: String(booking._id),
    reason: 'outstation_driver_cancelled',
  });
  emitToUser(booking.userId, S2C_EVENTS.BOOKING_UPDATED, payload);
  emitToBooking(booking._id, S2C_EVENTS.BOOKING_UPDATED, payload);
  emitToDriver(driverId, S2C_EVENTS.BOOKING_UPDATED, payload);
  emitToAdmins(S2C_EVENTS.BOOKING_UPDATED, payload);
  emitToAdmins(S2C_EVENTS.ADMIN_ALERT, {
    kind: 'outstation_driver_cancelled',
    severity: penaltyAlertSeverity(driverPenalty, fullPenalty),
    message: `Outstation booking ${booking.bookingNumber || ''} needs a new driver`,
    data: {
      bookingId: String(booking._id),
      tier,
      hoursUntilPickup,
      driverId: String(driverId),
      penalty: driverPenalty,
    },
  });

  return booking.toObject();
}

function penaltyAlertSeverity(driverPenalty, fullPenalty) {
  if (driverPenalty <= 0) return 'info';
  if (driverPenalty >= fullPenalty) return 'warn';
  return 'info';
}

/**
 * Persist the long-running outstation cancellation tracking on the
 * driver:
 *   - increment lifetime counters
 *   - bump `priorityPenaltyPoints` (lowers dispatch priority on future
 *     outstation assignments)
 *   - push a bounded ring of recent events for the admin audit panel
 *
 * Best-effort — a failure here logs but does not roll back the
 * cancellation itself.
 */
async function applyOutstationDriverCancellationStats(
  driverId,
  booking,
  { tier, penalty, priorityPoints, hoursUntilPickup, trackRepeated },
) {
  if (!driverId) return;
  try {
    const event = {
      at: new Date(),
      bookingId: booking?._id || null,
      serviceType: booking?.serviceType || '',
      tier: tier || '',
      penalty: Number(penalty) || 0,
      priorityPoints: Number(priorityPoints) || 0,
      hoursUntilPickup:
        typeof hoursUntilPickup === 'number' ? hoursUntilPickup : null,
    };
    const inc = {
      'cancellationStats.outstationTotal': 1,
    };
    if (penalty > 0) inc['cancellationStats.outstationPenalised'] = 1;
    if (trackRepeated && priorityPoints > 0) {
      inc['cancellationStats.priorityPenaltyPoints'] = priorityPoints;
    }
    await Driver.updateOne(
      { _id: driverId },
      {
        $inc: inc,
        $set: { 'cancellationStats.lastCancelledAt': event.at },
        // Keep the recent ring bounded so it doesn't grow unbounded.
        $push: {
          'cancellationStats.recentEvents': {
            $each: [event],
            $slice: -20,
          },
        },
      },
    );
  } catch (err) {
    console.warn(
      '[bookingTrip] failed to persist outstation cancellation stats:',
      err?.message,
    );
  }
}

/**
 * * → cancelled  (driver-initiated)
 *
 * Mirror of `cancelBookingByUserService` for the driver — but with a
 * twist when the user has already paid:
 *
 *   - PAID + pre-STARTED → re-dispatch the booking to another driver
 *                          (the customer doesn't have to repay).
 *                          Driver penalty is still applied.
 *   - PAID + STARTED     → terminate the booking. Refund =
 *                          paid − serviceCharge. Driver penalty applied.
 *   - UNPAID + any state → terminate. No refund (nothing was charged).
 *                          Driver penalty applied per policy.
 */
export async function cancelBookingByDriverService(driverId, bookingId, reason = '') {
  const booking = await loadDriverBooking(driverId, bookingId);

  if (!ACTIVE_BOOKING_STATUSES.includes(booking.status)) {
    throw new ApiError(400, 'This booking is no longer cancellable');
  }
  if (!STATUSES_DRIVER_CAN_CANCEL.includes(booking.status)) {
    throw new ApiError(
      400,
      'Trip is already in progress — please contact support to cancel',
    );
  }

  // Outstation runs on its own time-based policy + emergency-pool
  // reassignment. Branch out so the hourly grace/chance accounting
  // never touches it (and vice-versa).
  if (booking.serviceType === SERVICE_TYPES.OUTSTATION) {
    return cancelOutstationByDriver(booking, driverId, reason);
  }

  const policy = await loadCancellationPolicy(booking.serviceType);
  const tripStarted = booking.status === BOOKING_STATUS.STARTED;
  const wasPaid = booking.paymentStatus === BOOKING_PAYMENT_STATUS.PAID;

  // Snapshot the driver's daily cancel budget BEFORE we mutate it so
  // the grace decision matches what the FE saw in its confirm prompt.
  const driverSnap = await Driver.findById(driverId)
    .select('cancellationChances')
    .lean();
  const chance = evaluateDriverCancelChance(driverSnap, booking, policy);

  let result;
  // Paid + pre-STARTED → re-dispatch so the customer's payment isn't
  // wasted on a driver who bailed. Mid-ride cancellations can't be
  // re-dispatched (the customer is in a car) so they terminate.
  if (wasPaid && !tripStarted) {
    result = await redispatchAfterDriverCancel(booking, driverId, policy, chance);
  } else {
    result = await terminateBookingByDriver(booking, driverId, policy, {
      reason,
      tripStarted,
      chance,
    });
  }

  // Always spend a chance — the counter tracks "I bailed on a job" and
  // is independent of whether the penalty was actually charged.
  await spendDriverCancelChance(driverId, chance.dateKey || todayKey());

  return result;
}
