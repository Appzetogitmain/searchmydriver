import Booking from '../models/booking.model.js';
import { ApiError } from '../utils/apiError.js';
import {
  createRazorpayOrder,
  getRazorpayKeyId,
  verifyRazorpayPaymentSignature,
} from '../utils/razorpay.js';
import {
  BOOKING_STATUS,
  PAYMENT_MODE,
  PAYMENT_POLICY,
  BOOKING_PAYMENT_STATUS,
} from '../constants/bookingStatus.js';
import { S2C_EVENTS } from '../constants/socketEvents.js';
import {
  emitToUser,
  emitToDriver,
  emitToBooking,
  emitToAdmins,
  emitNotification,
} from '../utils/socketEmitters.js';
import {
  effectiveTotalForBooking,
  amountDueForBooking,
} from './bookingExtension.service.js';
import {
  cancelPaymentTimeout,
  schedulePaymentTimeout,
} from './bookingPaymentTimeout.service.js';
import { dispatchNextDriverService } from './bookingDispatch.service.js';
import {
  recordPlatformRevenue,
  PLATFORM_REVENUE_SOURCE,
} from './platformRevenue.service.js';
import { debitWalletService } from './wallet.service.js';
import { buildDriverFareSnapshot } from './booking.service.js';
import { WALLET_TXN_SOURCE } from '../models/walletTransaction.model.js';

/**
 * Razorpay integration for bookings.
 *
 * The pre-pay flow happens AFTER the driver accepts (state: AWAITING_PAYMENT).
 * The post-pay flow happens AFTER the trip completes (Phase 5 calls these
 * same helpers). The service stays mode-agnostic — whoever calls it is
 * responsible for the surrounding state machine.
 *
 * Two ways to enter:
 *   1. user taps "Pay now" → controller calls `createBookingPaymentOrderService`
 *   2. checkout completes → controller calls `verifyBookingPaymentService`
 */

const toPaise = (rupees) => Math.round(rupees * 100);

/**
 * Create (or re-use) a Razorpay order for the booking. Idempotent on the
 * Razorpay side too: if we already have an open order we just return the
 * existing handle so the user can retry checkout without billing chaos.
 *
 * The charged amount is `amountDueForBooking(booking)` — i.e.
 *   effectiveTotal (base + extensions) − alreadyPaid
 *
 * Composes correctly across the upfront-pay → extend → settle lifecycle:
 * every order charges only what's still outstanding.
 */
export async function createBookingPaymentOrderService(userId, bookingId) {
  const booking = await Booking.findOne({ _id: bookingId, userId, isDeleted: false });
  if (!booking) throw new ApiError(404, 'Booking not found');

  // Valid windows to charge:
  //   1. Pre-pay during AWAITING_PAYMENT (initial Pay Now flow).
  //   2. Post-pay after COMPLETED (settle the bill).
  //   3. Mid-ride extension delta if the user has already pre-paid the base.
  //   4. Online upfront payment for a SEARCHING booking (paymentMethod=online, paymentStatus=pending).
  const isOnlineUpfront =
    booking.paymentMethod === 'online' &&
    booking.paymentStatus === BOOKING_PAYMENT_STATUS.PENDING &&
    booking.status === BOOKING_STATUS.SEARCHING;
  const isPrePayWindow =
    isOnlineUpfront ||
    (booking.paymentMode === PAYMENT_MODE.PRE_RIDE &&
      booking.status === BOOKING_STATUS.AWAITING_PAYMENT);
  const isPostPayWindow =
    booking.status === BOOKING_STATUS.COMPLETED ||
    (booking.status === BOOKING_STATUS.STARTED &&
      booking.paymentStatus === BOOKING_PAYMENT_STATUS.PENDING);
  if (!isPrePayWindow && !isPostPayWindow) {
    throw new ApiError(400, 'Payment is not due at this stage');
  }

  const chargeable = amountDueForBooking(booking);
  if (chargeable <= 0) {
    // Nothing to collect — make sure paymentStatus reflects that and bail.
    if (booking.paymentStatus !== BOOKING_PAYMENT_STATUS.PAID) {
      booking.paymentStatus = BOOKING_PAYMENT_STATUS.PAID;
      await booking.save();
    }
    throw new ApiError(400, 'Nothing left to pay for this booking');
  }
  const amountPaise = toPaise(chargeable);
  let orderId = booking.razorpay?.orderId;

  if (!orderId || booking.razorpay?.amountPaise !== amountPaise) {
    const order = await createRazorpayOrder({
      amountPaise,
      receipt: `bk_${booking._id.toString().slice(-12)}_${Date.now().toString(36).slice(-4)}`,
      notes: { bookingId: String(booking._id), bookingNumber: booking.bookingNumber },
    });
    orderId = order.id;
    booking.razorpay = {
      ...(booking.razorpay?.toObject?.() || booking.razorpay || {}),
      orderId,
      amountPaise,
      paymentId: null,
      signature: null,
    };
    booking.paymentStatus = BOOKING_PAYMENT_STATUS.PENDING;
  }

  // Bump the attempt counter + reset the pay-first deadline on every Pay
  // Now click. If the customer is mid-payment when the original deadline
  // expires (e.g. first attempt failed and they retry with 3s left), we
  // give them a fresh PAYMENT_DEADLINE_SECONDS so they can finish.
  // Post-COMPLETED post-pay attempts don't have a hard deadline so we
  // only refresh it inside the pre-pay window.
  if (isPrePayWindow) {
    const ledger = booking.payment?.toObject?.() || booking.payment || {};
    booking.payment = {
      ...ledger,
      attempts: (ledger.attempts || 0) + 1,
    };
    const refreshedDeadline = new Date(
      Date.now() + PAYMENT_POLICY.PAYMENT_DEADLINE_SECONDS * 1000,
    );
    booking.timeline.paymentDeadlineAt = refreshedDeadline;
    await booking.save();
    schedulePaymentTimeout(booking._id);

    emitPaymentDeadlineRefreshed(booking);
  } else {
    await booking.save();
  }

  return {
    keyId: getRazorpayKeyId(),
    orderId,
    amount: amountPaise,
    currency: 'INR',
    name: 'SearchMyDriver',
    description: `Booking ${booking.bookingNumber}`,
    bookingId: String(booking._id),
    effectiveTotal: effectiveTotalForBooking(booking),
    paymentDeadlineAt: booking.timeline?.paymentDeadlineAt || null,
  };
}

/**
 * Broadcast a minimal `BOOKING_UPDATED` patch carrying the new deadline.
 * The user UI and the driver overlay both key their countdown off
 * `timeline.paymentDeadlineAt`, so a refresh on retry has to be advertised
 * over the wire — otherwise the countdown would freeze at the original
 * deadline even though the server has extended the clock.
 */
function emitPaymentDeadlineRefreshed(booking) {
  const payload = {
    bookingId: String(booking._id),
    status: booking.status,
    timeline: booking.timeline?.toObject?.() || booking.timeline,
  };
  emitToUser(booking.userId, S2C_EVENTS.BOOKING_UPDATED, payload);
  emitToBooking(booking._id, S2C_EVENTS.BOOKING_UPDATED, payload);
  if (booking.driverId) {
    emitToDriver(booking.driverId, S2C_EVENTS.BOOKING_UPDATED, payload);
  }
}

/**
 * Verify the Razorpay signature returned by the checkout modal. On success
 * we credit the booking's payment ledger and flip the booking into the
 * appropriate next state.
 *
 * The ledger update is what makes the prepay-discount-then-extend flow
 * compose: the first successful pre-pay locks in the discount; later
 * extension payments charge only the delta the ledger says is outstanding.
 */
/** Push "customer paid" / "collect cash" to the assigned driver (amount stays customer-side). */
function notifyDriverPaymentReceived(booking, via) {
  const isCash = via === 'cash';
  emitNotification({ driverId: booking.driverId }, {
    title: isCash ? 'Collect cash payment' : 'Payment received',
    body: isCash
      ? `The customer chose to pay cash for booking ${booking.bookingNumber}. Please collect the fare.`
      : `The customer paid for booking ${booking.bookingNumber} via ${via === 'wallet' ? 'wallet' : 'online payment'}.`,
    severity: 'success',
    data: { type: 'PAYMENT_RECEIVED', bookingId: String(booking._id), url: `/driver/trip/${booking._id}` },
  }).catch(() => {});
}

export async function verifyBookingPaymentService(userId, bookingId, { orderId, paymentId, signature }) {
  if (!orderId || !paymentId || !signature) {
    throw new ApiError(400, 'orderId, paymentId and signature are required');
  }

  const booking = await Booking.findOne({ _id: bookingId, userId, isDeleted: false });
  if (!booking) throw new ApiError(404, 'Booking not found');

  if (booking.razorpay?.orderId !== orderId) {
    throw new ApiError(400, 'Order ID mismatch');
  }

  const ok = verifyRazorpayPaymentSignature({ orderId, paymentId, signature });
  if (!ok) {
    booking.paymentStatus = BOOKING_PAYMENT_STATUS.FAILED;
    await booking.save();
    throw new ApiError(400, 'Payment signature verification failed');
  }

  return applyCapturedBookingPayment(booking, {
    paymentId,
    signature,
    chargedRupees: (booking.razorpay?.amountPaise || 0) / 100,
  });
}

/**
 * Credit a captured Razorpay payment onto the booking and advance the state
 * machine. Shared by two callers with different notions of authority:
 *
 *   - `verifyBookingPaymentService` — the checkout callback, authorised by the
 *     client-supplied HMAC signature.
 *   - the reconciler (`paymentReconciliation.service.js`) — authorised by
 *     Razorpay's own API, fetched server-side, so there is no signature.
 *
 * Both must settle identically, which is why this lives in one place: a
 * divergence here would mean a reconciled payment leaves the booking in a
 * different shape than a normally-paid one.
 *
 * Idempotent on `razorpay.paymentId`: re-applying the same capture returns the
 * booking untouched, so a webhook and a sweep racing on the same payment is safe.
 */
export async function applyCapturedBookingPayment(
  booking,
  { paymentId, signature = null, chargedRupees },
) {
  if (paymentId && booking.razorpay?.paymentId === paymentId) {
    return booking.toObject();
  }

  const wasPrePay =
    booking.paymentMode === PAYMENT_MODE.PRE_RIDE &&
    booking.status === BOOKING_STATUS.AWAITING_PAYMENT;

  // `razorpay` is always present on the checkout path (the order-id match
  // above proves it), but this is a shared entry point now — the reconciler
  // can reach a booking whose sub-document was never initialised.
  if (!booking.razorpay) booking.razorpay = {};
  booking.razorpay.paymentId = paymentId;
  booking.razorpay.signature = signature;
  booking.paymentMethod = 'online';
  booking.timeline.paymentReceivedAt = new Date();

  // Credit the ledger before recomputing dueness.
  const ledger = booking.payment?.toObject?.() || booking.payment || {};
  booking.payment = {
    ...ledger,
    amountPaidRupees: Number(((ledger.amountPaidRupees || 0) + chargedRupees).toFixed(2)),
  };

  // Did this payment clear the booking?
  const remaining = amountDueForBooking(booking);
  booking.paymentStatus =
    remaining <= 0 ? BOOKING_PAYMENT_STATUS.PAID : BOOKING_PAYMENT_STATUS.PENDING;

  // Pre-pay window: AWAITING_PAYMENT → DRIVER_ASSIGNED once fully cleared.
  // Online upfront: SEARCHING → keep SEARCHING; dispatch will start after save.
  if (wasPrePay && remaining <= 0) {
    if (booking.paymentMethod === 'online' && wasPrePay &&
        booking.status === BOOKING_STATUS.SEARCHING) {
      // Do nothing to status — dispatch will be triggered below.
    } else {
      booking.status = BOOKING_STATUS.DRIVER_ASSIGNED;
      // Settled within the deadline — kill the auto-cancel timer.
      cancelPaymentTimeout(booking._id);
    }
  }

  // Record platform revenue for Monthly rides immediately after payment is verified.
  if (booking.serviceType === 'monthly' && remaining <= 0 && booking.paymentStatus === BOOKING_PAYMENT_STATUS.PAID) {
    // Fire-and-forget: we don't want a ledger hiccup to wedge the payment callback
    recordPlatformRevenue({
      source: PLATFORM_REVENUE_SOURCE.MONTHLY_REGISTRATION,
      amountRupees: chargedRupees,
      bookingId: booking._id,
      bookingNumber: booking.bookingNumber || '',
      serviceType: booking.serviceType,
      userId: booking.userId,
    }).catch((err) => {
      console.warn('[bookingPayment] Failed to record Monthly revenue:', err.message);
    });
  }

  await booking.save();

  // If this was an online upfront payment, now start searching for a driver.
  if (
    booking.paymentMethod === 'online' &&
    remaining <= 0 &&
    booking.status === BOOKING_STATUS.SEARCHING
  ) {
    dispatchNextDriverService(booking._id).catch((err) => {
      console.warn('[booking] online payment: initial dispatch failed:', err.message);
    });
  }

  const userPayload = {
    bookingId: String(booking._id),
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    paymentMode: booking.paymentMode,
    paymentMethod: booking.paymentMethod,
    fareSnapshot: booking.fareSnapshot,
  };
  const roomPayload = {
    bookingId: String(booking._id),
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    paymentMode: booking.paymentMode,
    paymentMethod: booking.paymentMethod,
    fareSnapshot: booking.fareSnapshot,
  };
  emitToUser(booking.userId, S2C_EVENTS.BOOKING_UPDATED, userPayload);
  emitToBooking(booking._id, S2C_EVENTS.BOOKING_UPDATED, roomPayload);
  if (booking.driverId) {
    emitToDriver(booking.driverId, S2C_EVENTS.BOOKING_UPDATED, {
      ...roomPayload,
      paymentMode: undefined,
      fareSnapshot: buildDriverFareSnapshot(booking),
    });
    notifyDriverPaymentReceived(booking, 'online');
  }
  emitToAdmins(S2C_EVENTS.BOOKING_UPDATED, userPayload);

  return booking.toObject();
}

/**
 * Settle a post-trip payment using wallet balance.
 */
export async function payBookingWithWalletService(userId, bookingId) {
  const booking = await Booking.findOne({ _id: bookingId, userId, isDeleted: false });
  if (!booking) throw new ApiError(404, 'Booking not found');

  const isPayable =
    booking.status === BOOKING_STATUS.COMPLETED ||
    (booking.status === BOOKING_STATUS.STARTED &&
      booking.paymentStatus === BOOKING_PAYMENT_STATUS.PENDING);
  if (!isPayable) {
    throw new ApiError(400, 'Payment is not due for this booking');
  }

  const remaining = amountDueForBooking(booking);
  if (remaining <= 0) {
    booking.paymentStatus = BOOKING_PAYMENT_STATUS.PAID;
    await booking.save();
    return booking.toObject();
  }

  const walletTx = await debitWalletService({
    userId,
    amount: remaining,
    source: WALLET_TXN_SOURCE.BOOKING_PAYMENT,
    description: `Trip completion payment — booking ${booking.bookingNumber}`,
    refType: 'Booking',
    refId: String(booking._id),
  });

  const ledger = booking.payment?.toObject?.() || booking.payment || {};
  booking.payment = {
    ...ledger,
    amountPaidRupees: Number(((ledger.amountPaidRupees || 0) + remaining).toFixed(2)),
    walletTxId: walletTx ? walletTx._id : ledger.walletTxId,
  };
  booking.paymentStatus = BOOKING_PAYMENT_STATUS.PAID;
  booking.paymentMethod = 'wallet';
  booking.timeline.paymentReceivedAt = new Date();

  await booking.save();

  const userPayload = {
    bookingId: String(booking._id),
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    paymentMode: booking.paymentMode,
    paymentMethod: booking.paymentMethod,
    fareSnapshot: booking.fareSnapshot,
  };
  emitToUser(booking.userId, S2C_EVENTS.BOOKING_UPDATED, userPayload);
  emitToBooking(booking._id, S2C_EVENTS.BOOKING_UPDATED, userPayload);
  if (booking.driverId) {
    emitToDriver(booking.driverId, S2C_EVENTS.BOOKING_UPDATED, {
      ...userPayload,
      paymentMode: undefined,
      fareSnapshot: buildDriverFareSnapshot(booking),
    });
    notifyDriverPaymentReceived(booking, 'wallet');
  }
  emitToAdmins(S2C_EVENTS.BOOKING_UPDATED, userPayload);

  return booking.toObject();
}

/**
 * Settle a post-trip payment using cash.
 */
export async function payBookingWithCashService(userId, bookingId) {
  const booking = await Booking.findOne({ _id: bookingId, userId, isDeleted: false });
  if (!booking) throw new ApiError(404, 'Booking not found');

  const remaining = amountDueForBooking(booking);
  booking.paymentStatus = BOOKING_PAYMENT_STATUS.PAID;
  booking.paymentMethod = 'cash';
  booking.payment = {
    ...(booking.payment?.toObject?.() || booking.payment || {}),
    amountPaidRupees: Number(((booking.payment?.amountPaidRupees || 0) + remaining).toFixed(2)),
  };
  booking.timeline.paymentReceivedAt = new Date();

  await booking.save();

  const userPayload = {
    bookingId: String(booking._id),
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    paymentMode: booking.paymentMode,
  };
  emitToUser(booking.userId, S2C_EVENTS.BOOKING_UPDATED, userPayload);
  emitToBooking(booking._id, S2C_EVENTS.BOOKING_UPDATED, userPayload);
  if (booking.driverId) {
    emitToDriver(booking.driverId, S2C_EVENTS.BOOKING_UPDATED, {
      ...userPayload,
      paymentMode: undefined,
      fareSnapshot: buildDriverFareSnapshot(booking),
    });
    notifyDriverPaymentReceived(booking, 'cash');
  }

  return booking.toObject();
}

