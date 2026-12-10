import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import api from '../../../../utils/api';
import {
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  Car as CarIcon,
  CheckCircle2,
  Clock,
  Flag,
  Fuel,
  Loader2,
  MapPin,
  PlayCircle,
  Route,
  Settings2,
  XCircle,
  Zap,
  CreditCard,
  Banknote,
  Wallet as WalletIcon,
  Phone,
  Mail,
  ShieldCheck,
  Maximize2,
  Minimize2,
  MessageSquare,
  Navigation,
} from 'lucide-react';
import {
  BOOKING_TYPE,
  PAYMENT_POLICY,
  SCHEDULED_BOOKING,
} from '../../../../constants/bookingStatus';
import Card from '../../../../components/Card';
import Badge from '../../../../components/Badge';
import Button from '../../../../components/Button';
import Avatar from '../../../../components/Avatar';
import TripTrackingMap from '../../../../components/maps/TripTrackingMap';
import StartRideOtpSheet from '../components/StartRideOtpSheet';
import ConfirmDialog from '../../../../components/ConfirmDialog';
import { useSocket, useSocketEvent } from '../../../../hooks/useSocket';
import { useDriverLocation } from '../../../../hooks/useDriverLocation';
import useDriverActiveTripStore from '../../../../store/driver/useDriverActiveTripStore';
import useDriverIncomingOfferStore from '../../../../store/driver/useDriverIncomingOfferStore';
import useDriverAuthStore from '../../../../store/useDriverAuthStore';
import { S2C_EVENTS, C2S_EVENTS } from '../../../../constants/socketEvents';
import { BOOKING_STATUS } from '../../../../constants/bookingStatus';
import { SERVICE_TYPES, SERVICE_TYPE_LABELS } from '../../../../constants/serviceTypes';
import { formatDistance, haversineMeters } from '../../../../utils/geo';
import { previewDriverCancellation } from '../../../user/booking/utils/cancellationPreview';
import TripChatModal from '../../../../components/TripChatModal';
import { placeCall } from '../../../../utils/placeCall';
import MicPermissionBanner from '../../../../components/MicPermissionBanner';

/**
 * Driver-side counterpart of `DriverAssignedPage` — one screen that adapts
 * to every post-accept booking status (`driver_assigned` →
 * `awaiting_payment` → `en_route` → `arrived` → `started` → `completed`).
 *
 * The page hydrates once via REST (so deep links and refreshes work) and
 * then patches itself from the `BOOKING_UPDATED` socket event. The next-
 * step CTA is derived from `booking.status` so adding a new transition
 * only requires a new entry in `NEXT_ACTION_BY_STATUS`.
 */

/**
 * Maximum distance (metres) between the driver and the pickup at which
 * the "I have arrived" CTA is enabled. Mirrors `ARRIVAL_PROXIMITY_METERS`
 * on the backend (kept in sync by hand).
 */
const ARRIVAL_PROXIMITY_METERS = 1000;

/**
 * Per-status header + CTA. Drivers never see anything payment-related;
 * `AWAITING_PAYMENT` collapses to a neutral "customer is getting ready"
 * line so the driver can't deduce whether the customer is paying upfront
 * or after the ride.
 */
/** Open Google Maps turn-by-turn directions to a booking point. */
function openNavigation(location, address) {
  const c = location?.coordinates;
  const dest = Array.isArray(c) && c.length === 2 && (c[0] || c[1]) ? `${c[1]},${c[0]}` : address;
  if (!dest) return;
  window.open(
    `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&travelmode=driving`,
    '_blank',
    'noopener',
  );
}

const NEXT_ACTION_BY_STATUS = {
  [BOOKING_STATUS.DRIVER_ASSIGNED]: {
    title: 'Driver assigned',
    subtitle: 'Start when you\u2019re ready to head to the pickup.',
    cta: { label: 'Start to pickup', icon: Route, action: 'markEnRoute' },
    canCancel: true,
  },
  [BOOKING_STATUS.AWAITING_PAYMENT]: {
    title: 'Waiting on customer payment',
    subtitle:
      'The customer is completing payment. You\u2019ll be able to head out as soon as it lands.',
    cta: null,
    canCancel: true,
  },
  [BOOKING_STATUS.EN_ROUTE]: {
    title: 'Heading to pickup',
    subtitle: 'Mark arrival once you\u2019ve reached the pickup location.',
    cta: { label: "I've arrived", icon: Flag, action: 'markArrived' },
    canCancel: true,
  },
  [BOOKING_STATUS.ARRIVED]: {
    title: 'At pickup',
    subtitle: 'Ask the customer for their 4-digit ride code, then start the trip.',
    cta: { label: 'Enter Start PIN', icon: PlayCircle, action: 'startTrip' },
    canCancel: true,
  },
  [BOOKING_STATUS.STARTED]: {
    title: 'Trip in progress',
    subtitle: 'Drive safe. The customer will end the trip once they reach the drop.',
    cta: { label: 'Complete trip', icon: CheckCircle2, action: 'completeTrip' },
    // Driver-side cancel after STARTED is allowed but the admin-configured
    // penalty is debited from the driver's wallet (see backend
    // computeDriverCancellation). The handleCancel confirm-dialog spells
    // the deduction out so the driver knows before they commit.
    canCancel: true,
  },
};

const ACTIVE_STATUSES_ON_PAGE = Object.keys(NEXT_ACTION_BY_STATUS);

/** Statuses on which it makes sense to show the live tracking map. */
const STATUSES_WITH_MAP = [
  BOOKING_STATUS.DRIVER_ASSIGNED,
  BOOKING_STATUS.AWAITING_PAYMENT,
  BOOKING_STATUS.EN_ROUTE,
  BOOKING_STATUS.ARRIVED,
];

const DriverActiveTripPage = () => {
  const { id: routeId } = useParams();
  const navigate = useNavigate();
  const { emit, isConnected } = useSocket();

  const booking = useDriverActiveTripStore((s) => s.booking);
  const loading = useDriverActiveTripStore((s) => s.loading);
  const busy = useDriverActiveTripStore((s) => s.busy);
  const error = useDriverActiveTripStore((s) => s.error);
  const fetchById = useDriverActiveTripStore((s) => s.fetchById);
  const fetchActive = useDriverActiveTripStore((s) => s.fetchActive);
  const applyUpdate = useDriverActiveTripStore((s) => s.applyUpdate);
  const clear = useDriverActiveTripStore((s) => s.clear);
  const dismissExtension = useDriverActiveTripStore((s) => s.dismissExtension);
  
  const driver = useDriverAuthStore((s) => s.driver);

  // When the trip completes/cancels, also clear the incoming-offer store's
  // `activeBooking` mirror so the rest of the driver app sees a clean slate.
  const clearOfferStoreActive = useDriverIncomingOfferStore(
    (s) => s.clearActiveBooking,
  );

  const [chatOpen, setChatOpen] = useState(false);

  const handleCallClick = () => {
    const customer = typeof booking?.userId === 'object' ? booking.userId : null;
    const name = customer?.name || customer?.fullName || 'Customer';
    const photo = customer?.profilePicture || customer?.avatar || null;
    placeCall({
      bookingId: booking?._id,
      name,
      photo,
      phone: customer?.phone_no || customer?.phone || null,
    });
  };

  // Hydrate: prefer the route id (so refreshes and deep links work) and
  // fall back to "the driver's currently active booking" if the route id
  // is missing or stale.
  useEffect(() => {
    if (routeId) {
      fetchById(routeId).catch(() => {
        // Maybe the id is wrong or the trip is already over — try /active.
        fetchActive().catch(() => { });
      });
    } else {
      fetchActive().catch(() => { });
    }
  }, [routeId, fetchById, fetchActive]);

  // Join booking socket room so WebRTC signaling & real-time updates reach the driver
  useEffect(() => {
    if (!booking?._id || !isConnected) return undefined;
    emit(C2S_EVENTS.BOOKING_JOIN, { bookingId: booking._id });
    return () => emit(C2S_EVENTS.BOOKING_LEAVE, { bookingId: booking._id });
  }, [booking?._id, isConnected, emit]);

  // Live patches.
  useSocketEvent(S2C_EVENTS.BOOKING_UPDATED, (payload) => {
    applyUpdate(payload);
  });

  // Extension OTP banner — the customer hit "extend" in their app. We
  // show them the 4-digit code so they can read it back to the customer
  // (mirrors the ride-start OTP flow). Local state because this is
  // ephemeral, transient UI that fades when the customer pays.
  const [extensionOtpBanner, setExtensionOtpBanner] = useState(null);
  useSocketEvent(S2C_EVENTS.BOOKING_EXTENSION_OTP, (payload) => {
    if (!payload?.otp) return;
    setExtensionOtpBanner({
      bookingId: payload.bookingId,
      extensionId: payload.extensionId,
      otp: String(payload.otp),
      additionalHours: payload.additionalHours,
      additionalDays: Number(payload.additionalDays) || 0,
      serviceType: payload.serviceType || null,
      driverEarning: Number(payload.driverEarning) || 0,
      expiresAt: payload.expiresAt
        ? new Date(payload.expiresAt).getTime()
        : Date.now() + 5 * 60 * 1000,
      stage: 'otp', // 'otp' → 'verified' → 'paid'
    });
  });

  // Lifecycle updates for an in-flight extension:
  //   - 'otp_verified' → customer typed the code; flip banner to amber
  //     "waiting for payment".
  //   - 'cancelled'    → customer abandoned the extension (closed the
  //     modal + chose "Change hours" or the OTP window expired). We
  //     drop the banner immediately so the driver isn't stuck reading
  //     a stale code that no longer works.
  useSocketEvent(S2C_EVENTS.BOOKING_EXTENSION_RESOLVED, (payload) => {
    if (!payload) return;
    if (payload.stage === 'otp_verified') {
      setExtensionOtpBanner((b) =>
        b && String(b.extensionId) === String(payload.extensionId)
          ? { ...b, stage: 'verified' }
          : b,
      );
      return;
    }
    if (payload.stage === 'cancelled' || payload.stage === 'dismissed_by_driver') {
      // 'cancelled'           → customer abandoned via "Change hours".
      // 'dismissed_by_driver' → this driver (possibly on another
      //                          device) hit Dismiss; echo clears
      //                          the banner everywhere.
      setExtensionOtpBanner((b) =>
        b && String(b.extensionId) === String(payload.extensionId) ? null : b,
      );
    }
  });

  // Customer paid → mark banner as paid then drop it after a beat.
  useSocketEvent(S2C_EVENTS.BOOKING_EXTENSION_PAID, (payload) => {
    setExtensionOtpBanner((b) => {
      if (!b || String(b.extensionId) !== String(payload?.extension?._id || '')) return b;
      return { ...b, stage: 'paid' };
    });
    // Re-fetch booking so the driver UI gets the longer trip clock.
    if (payload?.bookingId) {
      fetchById(payload.bookingId).catch(() => { });
    }
    setTimeout(() => setExtensionOtpBanner(null), 2500);
  });

  // Auto-dismiss expired banners so a stale OTP doesn't linger.
  useEffect(() => {
    if (!extensionOtpBanner?.expiresAt) return undefined;
    // A banner that is already expired is dropped on the next tick rather
    // than during this effect, which would cascade an extra render.
    const ms = Math.max(0, extensionOtpBanner.expiresAt - Date.now());
    const t = setTimeout(() => setExtensionOtpBanner(null), ms);
    return () => clearTimeout(t);
  }, [extensionOtpBanner?.expiresAt]);

  // Join the booking room — same pattern as the user side. The driver
  // receives the same room broadcasts as the user, which is useful for
  // Phase 5 (ETA, location, chat).
  useEffect(() => {
    const id = booking?._id;
    if (!id || !isConnected) return undefined;
    emit(C2S_EVENTS.BOOKING_JOIN, { bookingId: id });
    return () => emit(C2S_EVENTS.BOOKING_LEAVE, { bookingId: id });
  }, [booking?._id, isConnected, emit]);

  // When the booking reaches a terminal state, leave the page so the
  // driver lands back on the dashboard for their next offer.
  const status = booking?.status;
  const cancellationReason = booking?.cancellation?.reason;
  const isCashBooking = booking?.paymentMethod === 'cash';
  const cashDueRupees = Number(booking?.cashDueRupees || 0);

  // Previous status, for detecting transitions. A ref, not state: nothing
  // renders it, and keeping it in state meant setting state from an effect.
  const lastStatusRef = useRef(booking?.status || null);

  useEffect(() => {
    if (!status) return;
    const previous = lastStatusRef.current;
    lastStatusRef.current = status;
    // First status we have seen: nothing to compare against yet.
    if (previous && status !== previous) {
      if (status === BOOKING_STATUS.COMPLETED) {
        toast.success('Trip completed');
        // Route to the post-trip rating screen rather than the dashboard
        // so the driver is nudged to rate the customer. We intentionally
        // DO NOT `clear()` the active trip here — the rating page reads
        // the booking from the store and clears it after submit / skip.
        clearOfferStoreActive();
        navigate('/driver/trip/rate', { replace: true });
      } else if (
        status === BOOKING_STATUS.CANCELLED ||
        status === BOOKING_STATUS.NO_DRIVERS_FOUND ||
        status === BOOKING_STATUS.SEARCHING
      ) {
        // Pick the right toast for why this booking ended. The reason
        // string is stamped onto `booking.cancellation` by the backend.
        if (cancellationReason === 'payment_timeout') {
          toast.error(
            'Booking cancelled — customer did not complete payment in time.',
            { duration: 6000 },
          );
        } else if (
          cancellationReason === 'cancelled_by_user' ||
          cancellationReason === 'cancelled_before_payment'
        ) {
          toast('Customer cancelled the ride.', { icon: 'ℹ️', duration: 5000 });
        } else if (cancellationReason === 'cancelled_by_user_after_start') {
          toast('Customer cancelled mid-ride. Cancellation fee applied.', {
            icon: 'ℹ️',
            duration: 6000,
          });
        }
        clear();
        clearOfferStoreActive();
        navigate('/driver/home', { replace: true });
      }
    }
  }, [status, cancellationReason, clear, clearOfferStoreActive, navigate]);

  const [otpOpen, setOtpOpen] = useState(false);
  const [fullscreenMapOpen, setFullscreenMapOpen] = useState(false);
  const [settlementModalOpen, setSettlementModalOpen] = useState(false);

  // The customer can end the trip from their app — bring up the fare and
  // payment confirmation for the driver as soon as that lands.
  const tripEndedAt = booking?.timeline?.tripEndedAt;
  const tripEndedBy = booking?.timeline?.tripEndedBy;
  const [settlementDismissedFor, setSettlementDismissedFor] = useState(null);
  const settlementOpen =
    settlementModalOpen ||
    (status === BOOKING_STATUS.STARTED && Boolean(tripEndedAt) && settlementDismissedFor !== tripEndedAt);
  const closeSettlement = () => {
    closeSettlement();
    setSettlementDismissedFor(tripEndedAt || null);
  };
  useEffect(() => {
    if (status === BOOKING_STATUS.STARTED && tripEndedAt && tripEndedBy === 'user') {
      toast('Customer ended the trip. Confirm the payment to complete it.', { id: 'trip-ended', icon: '🏁' });
    }
  }, [status, tripEndedAt, tripEndedBy]);
  const [collectCashConfirmOpen, setCollectCashConfirmOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  // The driver's live location for the trip map. `useDriverLocation` streams
  // GPS updates to Socket.IO + updates the local map state.
  const { coords: driverCoords } = useDriverLocation({ enabled: true });
  const driverPoint = useMemo(
    () => (driverCoords ? { lat: driverCoords.lat, lng: driverCoords.lng } : null),
    [driverCoords],
  );
  // Pickup coordinates from the booking — derived above the early returns
  // so the `useMemo` ordering stays stable on every render. The page's
  // first render has `booking == null`, but the hook still has to fire.
  const pickupCoords = useMemo(() => {
    const c = booking?.pickup?.location?.coordinates;
    if (!Array.isArray(c) || c.length !== 2) return null;
    return { lat: c[1], lng: c[0] };
  }, [booking?.pickup]);

  const dropoffCoords = useMemo(() => {
    const c = booking?.dropoff?.location?.coordinates;
    if (!Array.isArray(c) || c.length !== 2) return null;
    return { lat: c[1], lng: c[0] };
  }, [booking?.dropoff]);

  const routeDestination = useMemo(() => {
    if (status === BOOKING_STATUS.STARTED && dropoffCoords) {
      return dropoffCoords;
    }
    return pickupCoords;
  }, [status, dropoffCoords, pickupCoords]);

  // Resolve the next-action descriptor every render so it tracks the
  // current status without us juggling an effect.
  const config = useMemo(() => {
    if (!status) return null;
    const base = NEXT_ACTION_BY_STATUS[status];
    // Only the customer ends the trip. Until they do, the driver has no
    // action; afterwards the CTA re-opens the fare / payment confirmation.
    if (status === BOOKING_STATUS.STARTED) {
      return tripEndedAt
        ? {
            ...base,
            title: 'Trip ended',
            subtitle: 'Collect or confirm the payment to complete the trip.',
            cta: { label: 'Confirm payment', icon: CheckCircle2, action: 'completeTrip' },
          }
        : { ...base, cta: null };
    }
    return base;
  }, [status, tripEndedAt]);

  // Distance from the driver's live position to the pickup. Used to
  // gate the "I've arrived" CTA — both as a UX hint and to feed the
  // server's proximity guard with fresh coords on every request.
  const distanceToPickup = useMemo(() => {
    if (!driverPoint || !pickupCoords) return null;
    return haversineMeters(driverPoint, pickupCoords);
  }, [driverPoint, pickupCoords]);

  const isEnRoute = status === BOOKING_STATUS.EN_ROUTE;
  const arrivalReady =
    isEnRoute &&
    distanceToPickup != null &&
    distanceToPickup <= ARRIVAL_PROXIMITY_METERS;

  // Tick a heartbeat once a second so the cancel preview's grace-window
  // recompute (in `previewDriverCancellation`) reflects the live wall
  // clock. Without this the preview is frozen at mount time and the
  // dialog would happily say "no penalty" 30 seconds after the grace
  // window actually expired.
  // The same heartbeat doubles as the source-of-truth re-render trigger
  // for the scheduled "Start to pickup" countdown below.
  // Holding the clock in state (rather than reading Date.now() while
  // rendering) keeps render pure and still re-renders once a second.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!booking?._id) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [booking?._id]);

  // Time gate on every pre-trip CTA (Start to pickup, I have arrived,
  // Start ride). Mirrors `assertWithinScheduledLead` on the backend.
  //
  // The gate is keyed off `hourly.scheduledStartAt` ONLY — not off
  // `bookingType`. That field has historically been the gate's
  // weakest link: any row where it was missing/mistagged turned the
  // guard off and the driver could fire transitions for a ride
  // scheduled tomorrow. By gating on the time itself we close that
  // hole — instant bookings store `scheduledStartAt = now` so they
  // sail through naturally.
  //
  // The driver app doesn't have the per-service pricing override
  // handy here, so we use the platform default. The backend still
  // enforces any stricter admin override; a too-early tap would
  // surface a clean 409 toast.
  const scheduledStartMs = booking?.hourly?.scheduledStartAt
    ? new Date(booking.hourly.scheduledStartAt).getTime()
    : NaN;
  const enRouteUnlockMinutes = SCHEDULED_BOOKING.RIDE_BUFFER_MINUTES;
  const minutesUntilPickup = Number.isFinite(scheduledStartMs)
    ? Math.ceil((scheduledStartMs - now) / 60_000)
    : null;
  // The gate fires whenever pickup is meaningfully in the future, on
  // every pre-trip status (DRIVER_ASSIGNED → ARRIVED). Once the trip
  // is STARTED the gate is moot — we don't want to retroactively
  // block anything mid-ride.
  const isPreTrip =
    status === BOOKING_STATUS.DRIVER_ASSIGNED ||
    status === BOOKING_STATUS.EN_ROUTE ||
    status === BOOKING_STATUS.ARRIVED;
  const enRouteTooEarly = Boolean(
    isPreTrip &&
    Number.isFinite(scheduledStartMs) &&
    minutesUntilPickup > enRouteUnlockMinutes,
  );

  const handleAdvance = useCallback(async () => {
    if (!config?.cta) return;
    const action = config.cta.action;
    // Single bail for all pre-trip actions when the scheduled-time
    // gate is still closed — saves duplicating the same toast across
    // every branch below.
    if (enRouteTooEarly) {
      const verb =
        action === 'markEnRoute'
          ? 'head out'
          : action === 'markArrived'
            ? 'mark arrival'
            : 'start the ride';
      toast.error(
        `Pickup is still ${minutesUntilPickup} min away — you can ${verb} within ${enRouteUnlockMinutes} min of the scheduled time.`,
      );
      return;
    }
    // ARRIVED → opens the PIN entry sheet instead of calling startTrip
    // directly. The sheet itself drives the POST once the driver enters
    // the code the customer reads out.
    if (action === 'startTrip') {
      setOtpOpen(true);
      return;
    }

    if (action === 'completeTrip') {
      setSettlementModalOpen(true);
      useDriverActiveTripStore.getState().requestPayment().catch((err) => {
        console.warn('requestPayment err:', err?.message || err);
      });
      return;
    }
    if (action === 'markArrived') {
      if (!driverPoint) {
        toast.error('We need your location to confirm arrival. Enable GPS and try again.');
        return;
      }
      if (distanceToPickup == null || distanceToPickup > ARRIVAL_PROXIMITY_METERS) {
        toast.error(
          `You're too far from the pickup (${formatDistance(distanceToPickup || 0)}). Move within ${ARRIVAL_PROXIMITY_METERS / 1000} km to mark arrival.`,
        );
        return;
      }
      try {
        await useDriverActiveTripStore.getState().markArrived(driverPoint);
      } catch (err) {
        toast.error(err?.response?.data?.message || err?.message || 'Could not mark arrival');
      }
      return;
    }
    try {
      await useDriverActiveTripStore.getState()[action]();
    } catch (err) {
      toast.error(err?.response?.data?.message || err?.message || 'Something went wrong');
    }
  }, [
    config,
    driverPoint,
    distanceToPickup,
    enRouteTooEarly,
    minutesUntilPickup,
    enRouteUnlockMinutes,
  ]);

  const handleStartWithOtp = useCallback(
    async (otp) => {
      await useDriverActiveTripStore.getState().startTrip(otp);
    },
    [],
  );

  const handleCancel = useCallback(() => {
    if (!config?.canCancel) return;
    setCancelOpen(true);
  }, [config]);

  // Live cancellation preview — recomputes every render (cheap pure
  // function) so the wall-clock heartbeat above drives the copy.
  const cancelPreview = previewDriverCancellation(booking);

  const handleCancelConfirm = useCallback(async () => {
    setCancelling(true);
    const penalty = Number(cancelPreview.driverPenalty) || 0;
    const chancesBefore = Number(cancelPreview.chance?.chancesLeft) || 0;
    try {
      await useDriverActiveTripStore.getState().cancelTrip('cancelled_by_driver');
      if (penalty > 0) {
        toast(`\u20B9${penalty} deducted from your wallet.`, { icon: '\u26A0\uFE0F' });
      } else {
        const left = Math.max(0, chancesBefore - 1);
        toast.success(
          left > 0
            ? `Trip cancelled \u00B7 ${left} free cancel${left === 1 ? '' : 's'} left today`
            : 'Trip cancelled \u00B7 no free cancels left today',
        );
      }
      setCancelOpen(false);
    } catch (err) {
      toast.error(err?.response?.data?.message || err?.message || 'Could not cancel');
    } finally {
      setCancelling(false);
    }
  }, [cancelPreview]);

  if (loading && !booking) {
    return (
      <div className="flex-1 flex items-center justify-center bg-bg min-h-dvh">
        <Loader2 className="w-6 h-6 animate-spin text-text-muted" />
      </div>
    );
  }

  if (!booking) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center bg-bg min-h-dvh px-6 text-center gap-3">
        <XCircle className="w-10 h-10 text-text-muted" />
        <h2 className="text-base font-bold text-text">No active trip</h2>
        <p className="text-sm text-text-muted max-w-xs">
          {error || 'You don\u2019t have a booking in progress right now. New offers will appear here.'}
        </p>
        <Button variant="secondary" onClick={() => navigate('/driver/home')}>
          Back to dashboard
        </Button>
      </div>
    );
  }

  // Trip already completed/cancelled — render the invoice details instead of active map.
  if (!ACTIVE_STATUSES_ON_PAGE.includes(booking.status)) {
    if (booking.status === BOOKING_STATUS.COMPLETED || booking.status === BOOKING_STATUS.CANCELLED) {
      return (
        <DriverTripInvoiceDetails
          booking={booking}
          onBack={() => navigate(-1)}
        />
      );
    }
    return null;
  }

  const customer = typeof booking.userId === 'object' ? booking.userId : null;
  const customerName = customer?.name || null;
  // Server populates the user's primary contact field as `phone_no`.
  // Older builds returned `phone`; we honour both so the call CTA keeps
  // working on bookings created before the rename.
  const customerPhone = customer?.phone_no || customer?.phone || null;
  const customerPhoto = customer?.profilePicture || null;
  const customerEmail = customer?.email || null;
  const customerSince = customer?.createdAt
    ? new Date(customer.createdAt).toLocaleDateString('en-IN', {
      month: 'short',
      year: 'numeric',
    })
    : null;

  // The driver-safe fareSnapshot only carries `driverEarning` — the
  // customer's gross fare and the platform commission are stripped on
  // the backend. This is intentional: the driver sees what they make,
  // not what the customer pays.
  const driverEarning = booking.fareSnapshot?.driverEarning || 0;
  // An outstation trip that wraps up before its booked days are over is
  // billed — and paid — on the days actually used. Say so next to the
  // earning so a smaller number than the offer isn't a mystery.
  const earlyFinishDays = (() => {
    const billed = Number(booking.fareSnapshot?.billedDays) || 0;
    const booked = Number(booking.fareSnapshot?.bookedDays) || 0;
    if (!booking.timeline?.tripEndedAt) return null;
    if (billed <= 0 || booked <= 0 || billed >= booked) return null;
    return { billed, booked };
  })();
  const offlineTip = booking.fareSnapshot?.offlineTip || 0;
  // What the customer pays / still owes, for the settlement sheet.
  const settlementTotal = Number(booking.fareSnapshot?.customerTotal) || 0;
  const settlementDue = Number(booking.fareSnapshot?.customerDue) || 0;
  // `paymentStatus` is stripped from the driver's REST view, so after a
  // reload only the socket patch would set it. Nothing left to collect
  // means the customer has paid.
  const isSettled =
    booking.paymentStatus === 'paid' || (settlementTotal > 0 && settlementDue <= 0);
  // The only thing that "blocks" the driver's En-Route CTA today is the
  // AWAITING_PAYMENT status. Treating it as a neutral "customer is getting
  // ready" hint keeps the payment-mode private (per spec).
  const paymentBlocker = booking.status === BOOKING_STATUS.AWAITING_PAYMENT;

  const titleLine =
    booking.serviceType === SERVICE_TYPES.OUTSTATION
      ? `${booking.outstation?.days || 1}-day Outstation`
      : `${booking.hourly?.durationHours || ''}h ${SERVICE_TYPE_LABELS.hourly || 'Hourly'}`;

  // Booking-type chip. Three types exist: instant, scheduled (hourly), outstation.
  // Outstation bookings are now stamped with bookingType = 'outstation' at
  // creation time, so a simple check here covers all cases cleanly.
  const isScheduled =
    booking.bookingType === BOOKING_TYPE.SCHEDULED ||
    booking.bookingType === BOOKING_TYPE.OUTSTATION;
  const scheduledStartAt =
    booking.hourly?.scheduledStartAt ||
    booking.outstation?.pickupAt ||
    booking.outstation?.startDate ||
    null;
  const scheduledStartLabel = scheduledStartAt
    ? new Date(scheduledStartAt).toLocaleString([], {
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
    })
    : null;

  // Vehicle (populated by getBookingByIdService / getActiveBookingForDriverService
  // when the request is driver-side).
  const car = typeof booking.carId === 'object' && booking.carId ? booking.carId : null;
  const carBrand = car?.brandId?.name || null;
  const carModel = car?.modelId?.name || null;
  const carType = car?.carTypeId?.name || null;
  const carFuel = car?.fuelTypeId?.name || null;
  const carTransmission = car?.transmission || null;
  const carPlate = car?.vehicleNumber || null;
  const carImage = car?.image || null;
  const carHeadline = [carBrand, carModel].filter(Boolean).join(' ') || carType || 'Vehicle';

  const showMap = STATUSES_WITH_MAP.includes(booking.status) && pickupCoords;

  return (
    <div className="flex-1 flex flex-col bg-bg min-h-dvh">
      {/* Warning if no kit purchased */}
      {!driver?.activeKitOrderId && booking.status !== BOOKING_STATUS.STARTED && (
        <div className="bg-rose-50 border border-rose-200 p-3 rounded-2xl flex gap-3 shadow-sm mx-4 mt-4">
          <XCircle className="w-5 h-5 text-rose-500 shrink-0 mt-0.5" />
          <p className="text-sm text-rose-700 leading-snug">
            <strong>Missing Driver Kit.</strong> A penalty will be deducted from your wallet at the end of this trip. Please{' '}
            <button
              onClick={() => navigate('/driver/kit')}
              className="underline font-semibold hover:text-rose-900 focus:outline-none"
            >
              purchase a driver kit
            </button>{' '}
            to avoid this.
          </p>
        </div>
      )}

      {/* Sticky header — pinned so the driver always knows what status
          they're on no matter how far they scroll into the trip card.
          `top-0` + `z-30` keeps it above sheets/overlays. */}
      <div className="sticky top-0 z-30 bg-white/95 backdrop-blur border-b border-border-light px-4 py-3 flex items-center gap-3 shadow-sm">
        <button
          type="button"
          onClick={() => navigate('/driver/trips?tab=ongoing')}
          className="w-10 h-10 rounded-full hover:bg-gray-100 flex items-center justify-center active:scale-90 transition"
          aria-label="Back to my trips"
        >
          <ArrowLeft className="w-5 h-5 text-text" />
        </button>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] uppercase tracking-wide text-text-muted font-semibold">
            {config.title}
          </p>
          <div className="flex items-center gap-2 mt-0.5 min-w-0">
            <p className="text-sm font-bold text-text truncate">{titleLine}</p>
            <Badge
              variant={isScheduled ? 'info' : 'primary'}
              className="!text-[10px] gap-1 shrink-0"
            >
              {isScheduled ? (
                <CalendarClock className="w-3 h-3" />
              ) : (
                <Zap className="w-3 h-3 fill-current" />
              )}
              {isScheduled ? 'Scheduled' : 'Instant'}
            </Badge>
          </div>
          {isScheduled && scheduledStartLabel && (
            <p className="text-[11px] text-text-muted mt-0.5">
              Pickup {scheduledStartLabel}
            </p>
          )}
        </div>
        <span className="ml-auto text-[11px] text-text-muted font-mono shrink-0 self-start">
          {booking.bookingNumber}
        </span>
      </div>

      <div className="flex-1 p-4 space-y-4">
        {/* Only visible when the mic is blocked / not yet granted. */}
        <MicPermissionBanner />

        {/* Live map: driver + pickup/dropoff, emphasising the pickup pin */}
        {showMap && (
          <div className="relative">
            <TripTrackingMap
              driver={driverPoint}
              pickup={pickupCoords}
              dropoff={dropoffCoords}
              destination={routeDestination}
              emphasis={status === BOOKING_STATUS.STARTED ? 'driver' : 'pickup'}
              height={240}
              showRoute={booking.status !== BOOKING_STATUS.ARRIVED}
              followDriver={status === BOOKING_STATUS.STARTED}
            />
            <button
              type="button"
              onClick={() => setFullscreenMapOpen(true)}
              className="absolute top-3 right-3 z-20 inline-flex items-center justify-center rounded-full bg-white/90 shadow-lg p-2 border border-slate-200 text-text-muted hover:bg-white"
              aria-label="Open full screen map"
            >
              <Maximize2 className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Status banner */}
        <Card>
          <p className="text-sm text-text-secondary leading-snug">{config.subtitle}</p>
        </Card>

        {/* Customer hero card — surfaces every detail the driver might
            want at a glance (name, phone, email, tenure) and gives the
            call CTA the most prominent affordance on the page. Replaces
            the generic PersonContactCard because the driver's primary
            action on this screen is "phone the customer". */}
        <CustomerHeroCard
          photo={customerPhoto}
          name={customerName}
          phone={customerPhone}
          email={customerEmail}
          since={customerSince}
          onCallClick={handleCallClick}
          onMessageClick={() => setChatOpen(true)}
        />

        {/* Vehicle — image + brand/model + plate. Driver needs to spot
            the car at the pickup; we render the customer's vehicle in
            the same hierarchy as the customer card. */}
        {car && (
          <VehicleCard
            image={carImage}
            headline={carHeadline}
            carType={carType}
            plate={carPlate}
            fuel={carFuel}
            transmission={carTransmission}
          />
        )}

        {/* Waiting timer — only at ARRIVED. Ticks once a second and
            flips colour the moment the free wait expires so the
            driver can see when the meter starts. */}
        {booking.status === BOOKING_STATUS.ARRIVED && (
          <WaitingTimerCard
            arrivedAt={booking.timeline?.arrivedAt}
            freeMinutes={booking.waiting?.freeMinutes}
            perMinuteRupees={booking.waiting?.perMinuteRupees}
            maxBillableMinutes={booking.waiting?.maxBillableMinutes}
            bufferRupees={booking.waiting?.bufferRupees}
          />
        )}

        {/* Customer said "not coming" on the reminder. The trip does NOT
            start, end or cancel by itself — the driver either waits for
            the OTP or cancels from this screen. */}
        {booking.status === BOOKING_STATUS.ARRIVED &&
          booking.noShow?.customerResponse === 'not_coming' && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3">
              <p className="text-sm font-semibold text-amber-800">
                Customer says they are not coming
              </p>
              <p className="mt-0.5 text-xs leading-snug text-amber-700">
                The trip stays open. Start it only with the customer&apos;s OTP, or cancel the ride if they don&apos;t show up.
              </p>
            </div>
          )}

        {/* Extension OTP banner — pushed via socket when the customer
            taps "extend" in their app. The driver reads the 4-digit
            code out loud, the customer types it in, then pays. We keep
            the banner small but visually prominent because the
            customer is literally waiting for the driver to read it. */}
        {extensionOtpBanner && (
          <ExtensionOtpBanner
            banner={extensionOtpBanner}
            onDismiss={async () => {
              // For 'otp' and 'verified' stages there's a live row on
              // the booking that needs to be torn down server-side —
              // otherwise the customer's app keeps thinking the
              // extension is in progress. The 'paid' banner is
              // ephemeral UI only (no open intent) so we just close
              // the card locally.
              const stage = extensionOtpBanner.stage;
              if (
                (stage === 'otp' || stage === 'verified') &&
                extensionOtpBanner.extensionId
              ) {
                try {
                  await dismissExtension(extensionOtpBanner.extensionId);
                  toast.success('Extension dismissed');
                } catch (err) {
                  toast.error(
                    err?.response?.data?.message ||
                    err?.message ||
                    'Could not dismiss extension',
                  );
                  return; // keep the banner so the driver can retry
                }
              }
              setExtensionOtpBanner(null);
            }}
          />
        )}

        {/* Trip details */}
        <Card>
          <h3 className="text-xs font-semibold text-text-muted mb-3 uppercase tracking-wide">
            Trip
          </h3>
          <div className="flex items-start gap-3">
            <MapPin className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <p className="text-[11px] text-text-muted">Pickup</p>
              <p className="text-sm font-medium text-text break-words">
                {booking.pickup?.address}
              </p>
              {[BOOKING_STATUS.DRIVER_ASSIGNED, BOOKING_STATUS.EN_ROUTE, BOOKING_STATUS.ARRIVED].includes(status) && (
                <button
                  type="button"
                  onClick={() => openNavigation(booking.pickup?.location, booking.pickup?.address)}
                  className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold"
                >
                  <Navigation className="w-3.5 h-3.5" />
                  Navigate to pickup
                </button>
              )}
            </div>
          </div>
          {((booking.dropoff?.address && booking.dropoff.address !== booking.pickup?.address) || booking.outstation?.destinationAddress) && (
            <div className="flex items-start gap-3 mt-3 border-t border-slate-100 pt-3">
              <MapPin className="w-4 h-4 text-rose-500 mt-0.5 shrink-0" />
              <div className="min-w-0">
                <p className="text-[11px] text-text-muted">Dropoff</p>
                <p className="text-sm font-medium text-text break-words">
                  {booking.dropoff?.address || booking.outstation?.destinationAddress}
                </p>
                {status === BOOKING_STATUS.STARTED && (
                  <button
                    type="button"
                    onClick={() =>
                      openNavigation(
                        booking.dropoff?.address ? booking.dropoff?.location : null,
                        booking.dropoff?.address || booking.outstation?.destinationAddress,
                      )
                    }
                    className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-bold"
                  >
                    <Navigation className="w-3.5 h-3.5" />
                    Navigate to drop
                  </button>
                )}
              </div>
            </div>
          )}
        </Card>

        {/* Driver earning — we deliberately don't show the customer's
            gross fare or the platform commission on this screen. The
            number the driver cares about is what lands in their wallet
            after this trip closes out. */}
        <Card>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-emerald-50 text-emerald-700 flex items-center justify-center">
                <WalletIcon className="w-5 h-5" />
              </div>
              <div>
                <p className="text-[11px] text-text-muted">Your earning</p>
                {booking.serviceType === SERVICE_TYPES.MONTHLY ? (
                  <p className="text-base font-bold text-text">Negotiated</p>
                ) : (
                  <p className="text-base font-bold text-text">
                    {'\u20B9'}{driverEarning}
                  </p>
                )}
                {offlineTip > 0 && (
                  <p className="text-[11px] font-bold text-emerald-700 mt-0.5">
                    + {'\u20B9'}{offlineTip} extra offline tip
                  </p>
                )}
                {earlyFinishDays && (
                  <p className="text-[11px] text-text-muted mt-0.5">
                    Billed for {earlyFinishDays.billed} of{' '}
                    {earlyFinishDays.booked} booked days — the trip ended early
                  </p>
                )}
              </div>
            </div>
            {booking.hourly?.durationHours && (
              <span className="text-[10px] font-bold uppercase px-2 py-1 rounded-full bg-primary/15 text-primary-dark">
                {booking.hourly.durationHours}h
              </span>
            )}
          </div>
          {booking.serviceType === SERVICE_TYPES.MONTHLY ? (
            <p className="text-[11px] text-text-muted mt-2 leading-snug">
              Directly negotiated and paid by the customer.
            </p>
          ) : (
            <p className="text-[11px] text-text-muted mt-2 leading-snug">
              Net amount after platform commission. Credited to your wallet
              once the trip is completed.
            </p>
          )}
        </Card>

        {/* Paid extensions only. We deliberately skip pending_otp /
            pending_payment / declined / expired rows: those are the
            customer's in-flight intents, not money on the books, and
            showing them here was misleading drivers into thinking
            they'd been credited for an extension the customer never
            actually paid for. The live OTP banner above covers the
            "extension in progress" state separately. */}
        {(() => {
          const accepted = (booking.extensions || []).filter(
            (ext) => ext?.status === 'accepted',
          );
          if (!accepted.length) return null;
          return (
            <Card>
              <p className="text-[11px] text-text-muted uppercase tracking-wide font-semibold">
                Extensions
              </p>
              <p className="text-[10px] text-text-muted mt-0.5">
                Your earnings from the customer&rsquo;s ride extensions.
              </p>
              <div className="mt-2 space-y-1">
                {accepted.map((ext) => {
                  const days = Number(ext.additionalDays) || 0;
                  const amountLabel = days > 0
                    ? `+${days}d`
                    : `+${ext.additionalHours}h`;
                  return (
                    <p key={String(ext._id || ext.requestedAt)} className="text-xs text-text-secondary">
                      {amountLabel} · &#8377;{ext.driverEarning ?? 0}
                      <span className="text-text-muted">
                        {' '}
                        ·{' '}
                        {new Date(ext.paidAt || ext.respondedAt || ext.requestedAt).toLocaleTimeString()}
                      </span>
                    </p>
                  );
                })}
              </div>
            </Card>
          );
        })()}

        {driverPoint && pickupCoords && booking.status !== BOOKING_STATUS.STARTED && (
          <p className="text-[11px] text-text-muted text-center">
            About {formatDistance(distanceToPickup ?? 0)} to the pickup
          </p>
        )}

        {status === BOOKING_STATUS.STARTED && ((isCashBooking && cashDueRupees > 0) || (booking?.fareSnapshot?.offlineTip > 0)) && (
          <Card className="border border-amber-200 bg-amber-50">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                <WalletIcon className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-amber-900">
                  Collect cash before confirming payment
                </p>
                <p className="text-[12px] text-amber-800 mt-1 leading-snug">
                  Please collect ₹{((isCashBooking ? cashDueRupees : 0) + (booking?.fareSnapshot?.offlineTip || 0)).toLocaleString('en-IN')} from the customer before tapping Confirm payment.
                </p>
              </div>
            </div>
          </Card>
        )}

        {isEnRoute && (
          <div
            className={`rounded-2xl border p-3 flex items-start gap-3 ${arrivalReady
                ? 'border-emerald-200 bg-emerald-50'
                : 'border-amber-200 bg-amber-50'
              }`}
          >
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${arrivalReady ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'
                }`}
            >
              <MapPin className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <p className={`text-sm font-bold ${arrivalReady ? 'text-emerald-900' : 'text-amber-900'}`}>
                {arrivalReady
                  ? 'You are at the pickup'
                  : driverPoint
                    ? 'Get closer to mark arrival'
                    : 'Waiting for your location'}
              </p>
              <p className={`text-[12px] leading-snug mt-0.5 ${arrivalReady ? 'text-emerald-800' : 'text-amber-800'}`}>
                {arrivalReady
                  ? `Tap "I have arrived" to start the trip with the customer.`
                  : driverPoint
                    ? `You need to be within ${ARRIVAL_PROXIMITY_METERS / 1000} km of the pickup before you can mark arrival.`
                    : 'Enable GPS so we can confirm you have reached the pickup.'}
              </p>
            </div>
          </div>
        )}

        {/* Scheduled-pickup countdown banner. Surfaces on every pre-trip
            status while the gate is still closed — so the driver
            understands why "Start to pickup" / "I have arrived" /
            "Start ride" is greyed out instead of seeing a mysterious
            409 toast. Until the window opens the driver stays free
            to receive other (non-overlapping) offers. */}
        {enRouteTooEarly && (
          <div className="rounded-2xl border border-indigo-200 bg-indigo-50 p-3 flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-indigo-100 text-indigo-700">
              <CalendarClock className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-bold text-indigo-900">
                Pickup {formatScheduledLead(minutesUntilPickup)} away
                {Number.isFinite(scheduledStartMs) && (
                  <span className="block text-[11px] font-normal text-indigo-700/90 mt-0.5">
                    {new Date(scheduledStartMs).toLocaleString([], {
                      weekday: 'short',
                      day: 'numeric',
                      month: 'short',
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </span>
                )}
              </p>
              <p className="text-[12px] leading-snug mt-1 text-indigo-800">
                The trip CTA unlocks within{' '}
                <span className="font-semibold">{enRouteUnlockMinutes} min</span>{' '}
                of the scheduled time. Until then you stay available
                for other rides.
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Pay-first overlay: while the customer is settling the fare we lock
          the driver behind a non-dismissible "user is making payment" sheet.
          If the customer doesn't pay in time the server auto-cancels and
          the booking transitions to CANCELLED (handled by the effect above). */}
      <CustomerPaymentOverlay
        open={paymentBlocker}
        paymentDeadlineAt={booking.timeline?.paymentDeadlineAt}
        driverAssignedAt={booking.timeline?.driverAssignedAt}
      />

      <StartRideOtpSheet
        open={otpOpen}
        onClose={() => setOtpOpen(false)}
        onSubmit={handleStartWithOtp}
        busy={busy === 'start'}
      />

      {fullscreenMapOpen && (
        <div className="fixed inset-0 z-[70] bg-black/80 p-4 flex flex-col">
          <div className="flex items-center justify-between gap-3 mb-3">
            <div>
              <p className="text-sm font-semibold text-white">Live tracking</p>
              <p className="text-xs text-slate-200">Driver location and route updated in real time</p>
            </div>
            <button
              type="button"
              onClick={() => setFullscreenMapOpen(false)}
              className="inline-flex items-center gap-2 rounded-2xl bg-white px-3 py-2 text-sm font-semibold text-slate-900 shadow-lg"
            >
              <Minimize2 className="w-4 h-4" />
              Close
            </button>
          </div>
          <div className="flex-1 rounded-[2rem] overflow-hidden bg-white shadow-2xl">
            <TripTrackingMap
              driver={driverPoint}
              pickup={pickupCoords}
              dropoff={dropoffCoords}
              destination={routeDestination}
              emphasis={status === BOOKING_STATUS.STARTED ? 'driver' : 'pickup'}
              height="100%"
              showRoute={booking.status !== BOOKING_STATUS.ARRIVED}
              followDriver={status === BOOKING_STATUS.STARTED}
            />
          </div>
        </div>
      )}

      {/* Sticky action bar */}
      <div className="sticky bottom-0 bg-white border-t border-border-light px-4 py-3 space-y-2 z-10">
        {config.cta && (
          <Button
            fullWidth
            variant="driver"
            disabled={
              paymentBlocker ||
              busy === 'cancel' ||
              (config.cta.action === 'markArrived' && !arrivalReady) ||
              // The scheduled-time gate applies to every pre-trip
              // action (en-route, arrived, start) — not just
              // `markEnRoute`. `enRouteTooEarly` is already
              // status-aware (DRIVER_ASSIGNED → ARRIVED), so this
              // line transparently blocks all three.
              enRouteTooEarly
            }
            loading={busy === config.cta.action}
            icon={config.cta.icon}
            onClick={handleAdvance}
          >
            {config.cta.label}
          </Button>
        )}
        {config.canCancel && (
          <button
            type="button"
            disabled={!!busy && busy !== 'cancel'}
            onClick={handleCancel}
            className="w-full inline-flex items-center justify-center gap-2 rounded-2xl border border-red-200 bg-red-50 text-red-600 font-semibold py-3 text-sm disabled:opacity-60 hover:bg-red-100 transition"
          >
            <XCircle className="w-4 h-4" />
            Cancel trip
          </button>
        )}
      </div>

      {/* Settlement & Post-Ride Payment Modal */}
      {settlementOpen && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/70 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-lg bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
            {/* Header */}
            <div className="bg-gradient-to-r from-emerald-600 via-teal-600 to-teal-700 px-6 py-4 text-white flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <CheckCircle2 className="w-6 h-6 text-emerald-200" />
                <div>
                  <h2 className="text-base font-bold">Trip Settlement</h2>
                  <p className="text-[11px] text-emerald-100 font-mono">ID: {booking?.bookingNumber}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeSettlement}
                className="p-1 rounded-full hover:bg-white/10 text-white/80 hover:text-white"
              >
                <XCircle className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-6 space-y-5 overflow-y-auto">
              {/* Fare Summary Box — only what the customer owes. The
                  fare breakdown and platform commission stay server-side;
                  the driver-safe snapshot doesn't carry them. */}
              <div className="bg-gray-50 border border-gray-100 rounded-2xl p-4 space-y-2">
                {settlementTotal > settlementDue && (
                  <>
                    <div className="flex items-center justify-between text-xs text-gray-500 font-medium">
                      <span>Total Trip Fare</span>
                      <span className="text-gray-700">₹{settlementTotal.toLocaleString('en-IN')}</span>
                    </div>
                    <div className="flex items-center justify-between text-xs text-emerald-600 font-medium">
                      <span>Already Paid</span>
                      <span>-₹{(settlementTotal - settlementDue).toLocaleString('en-IN')}</span>
                    </div>
                  </>
                )}
                <div className={`flex items-center justify-between ${settlementTotal > settlementDue ? 'pt-2 border-t border-gray-200' : ''}`}>
                  <span className="text-sm font-bold text-gray-900">
                    {settlementTotal > settlementDue ? 'Amount Due' : 'Total Trip Fare'}
                  </span>
                  <span className="text-2xl font-black text-gray-900 font-mono">
                    ₹{settlementDue.toLocaleString('en-IN')}
                  </span>
                </div>
              </div>

              {/* Payment Status Live Card */}
              {isSettled ? (
                <div className="bg-emerald-50 border-2 border-emerald-500 rounded-2xl p-4 flex items-start gap-3">
                  <div className="w-10 h-10 rounded-full bg-emerald-500 flex items-center justify-center shrink-0 shadow-md">
                    <CheckCircle2 className="w-6 h-6 text-white" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <h4 className="text-base font-bold text-emerald-950">Payment Received!</h4>
                      <span className="text-[10px] font-bold bg-emerald-200 text-emerald-800 px-2 py-0.5 rounded-full uppercase">
                        {booking?.paymentMethod || 'Online'}
                      </span>
                    </div>
                    <p className="text-xs text-emerald-700 mt-0.5">
                      ₹{settlementTotal.toLocaleString('en-IN')} has been settled successfully. You can now complete the trip.
                    </p>
                  </div>
                </div>
              ) : (
                <div className="bg-amber-50 border-2 border-amber-300 rounded-2xl p-4 space-y-2">
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
                      <Loader2 className="w-4 h-4 text-amber-600 animate-spin" />
                    </div>
                    <div>
                      <h4 className="text-sm font-bold text-amber-900">Waiting for customer online payment...</h4>
                      <p className="text-xs text-amber-700">Customer has received the payment screen.</p>
                    </div>
                  </div>
                  <p className="text-[11px] text-amber-700/90 bg-white/70 rounded-xl p-2.5 border border-amber-200/60">
                    This screen updates in real-time the moment the customer pays online via UPI / Cards / Wallet.
                  </p>
                </div>
              )}

              {/* Actions */}
              <div className="space-y-3 pt-2">
                {isSettled ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    disabled={busy === 'complete'}
                    onClick={async () => {
                      try {
                        await useDriverActiveTripStore.getState().completeTrip();
                        closeSettlement();
                      } catch (err) {
                        toast.error(err?.response?.data?.message || err?.message || 'Could not complete trip');
                      }
                    }}
                    className="w-full py-4 text-base font-bold bg-emerald-600 hover:bg-emerald-700 text-white rounded-2xl shadow-lg shadow-emerald-600/20"
                  >
                    {busy === 'complete' ? (
                      <Loader2 className="w-5 h-5 animate-spin mx-auto" />
                    ) : (
                      'Confirm & Complete Trip'
                    )}
                  </Button>
                ) : Number(driver?.wallet?.balance || 0) < 0 ? (
                  <div className="rounded-2xl border border-red-200 bg-red-50/95 p-3.5 text-left shadow-sm">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                      <div>
                        <p className="text-xs font-bold text-red-900">
                          Cash Collection Unavailable
                        </p>
                        <p className="text-[11px] text-red-700 leading-relaxed mt-0.5">
                          Your wallet balance is in negative (₹{Number(driver?.wallet?.balance || 0).toLocaleString('en-IN')}). Cash payment collection is disabled. Please ask customer to complete payment online using the QR code or link above.
                        </p>
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      size="lg"
                      disabled={busy === 'complete'}
                      onClick={() => setCollectCashConfirmOpen(true)}
                      className="w-full py-3.5 text-sm font-bold text-amber-900 border-2 border-amber-300 bg-amber-50 hover:bg-amber-100 rounded-2xl flex items-center justify-center gap-2"
                    >
                      <Banknote className="w-4 h-4 text-amber-700" />
                      Collect Cash (₹{settlementDue.toLocaleString('en-IN')})
                    </Button>
                    <p className="text-center text-[11px] text-gray-400">
                      Tap above if the customer paid you in cash.
                    </p>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={collectCashConfirmOpen}
        onClose={() => setCollectCashConfirmOpen(false)}
        onConfirm={async () => {
          setCollectCashConfirmOpen(false);
          if (Number(driver?.wallet?.balance || 0) < 0) {
            toast.error('Cannot collect cash while wallet balance is negative. Please ask the customer to pay online.');
            return;
          }
          try {
            await useDriverActiveTripStore.getState().completeTrip({ paymentMethod: 'cash' });
            closeSettlement();
          } catch (err) {
            toast.error(err?.response?.data?.message || err?.message || 'Could not record cash payment');
          }
        }}
        title="Confirm Cash Collection"
        description={`Did you receive ₹${settlementDue.toLocaleString('en-IN')} in cash from the customer?`}
        confirmLabel="Yes, Cash Collected"
        cancelLabel="Wait for Online Payment"
        variant="warning"
        loading={busy === 'complete'}
      />
      <ConfirmDialog
        open={cancelOpen}
        onClose={() => !cancelling && setCancelOpen(false)}
        onConfirm={handleCancelConfirm}
        title={cancelPreview.tripStarted ? 'Cancel this active trip?' : 'Cancel this trip?'}
        description={buildCancelDialogCopy(cancelPreview, booking)}
        confirmLabel="Cancel trip"
        cancelLabel="Keep trip"
        variant="danger"
        loading={cancelling}
      />
      <TripChatModal
        open={chatOpen}
        onClose={() => setChatOpen(false)}
        bookingId={booking._id}
        recipientName={customerName}
        recipientPhone={customerPhone}
        recipientPhotoUrl={customerPhoto}
        recipientModel="User"
      />
    </div>
  );
};

/* ------------------------------------------------------------------ */

/**
 * Pick the right description for the cancel confirm dialog. Three
 * cases the driver needs to disambiguate before tapping Cancel:
 *
 *   1. Free cancel available — within the grace window AND chances left.
 *   2. Penalty applies — past the grace window OR chances exhausted.
 *   3. Mid-trip cancel — penalty applies regardless (customer in car).
 *
 * Copy is intentionally explicit about chances remaining so drivers
 * can budget their daily allowance.
 */
function buildCancelDialogCopy(preview, booking) {
  const penalty = Number(preview?.driverPenalty) || 0;
  const fullPenalty = Number(preview?.fullPenalty) || 0;
  const chance = preview?.chance || null;
  const chancesLeft = Math.max(0, Number(chance?.chancesLeft) || 0);
  const dailyLimit = Math.max(0, Number(chance?.dailyLimit) || 0);
  const grace = Math.max(0, Number(chance?.graceMinutes) || 0);
  const remainingMinutes = Number(chance?.remainingMinutes) || 0;
  const status = booking?.status;

  // ── Mid-trip cancel ──────────────────────────────────────────────
  if (preview?.tripStarted) {
    if (penalty > 0) {
      return `The trip is in progress with the customer. Cancelling now will deduct \u20B9${penalty} from your wallet as a mid-trip penalty. The customer will be refunded.`;
    }
    return 'The trip is in progress with the customer. Cancelling now may affect your rating.';
  }

  // ── Grace-window waiver (pre-trip) ───────────────────────────────
  if (preview?.penaltyWaived) {
    const remainingAfter = Math.max(0, chancesLeft - 1);
    const countdown = formatGraceRemaining(remainingMinutes);
    const window = `${countdown} left in the ${grace}-min grace window`;

    // Context line based on current status
    let context = '';
    if (status === BOOKING_STATUS.ARRIVED) {
      context = 'You are at the pickup location. ';
    } else if (status === BOOKING_STATUS.EN_ROUTE) {
      context = 'You are on the way to pickup. ';
    } else if (status === BOOKING_STATUS.AWAITING_PAYMENT) {
      context = 'The customer is still making payment. ';
    }

    return remainingAfter > 0
      ? `${context}No penalty \u2014 ${window}. ${remainingAfter} of ${dailyLimit} free cancel${remainingAfter === 1 ? '' : 's'} will remain today.`
      : `${context}No penalty \u2014 ${window}. This is your last free cancellation today; after this, each cancel will cost \u20B9${fullPenalty}.`;
  }

  // ── Penalty applies (pre-trip) ───────────────────────────────────
  if (penalty > 0) {
    let statusLine = '';
    if (status === BOOKING_STATUS.ARRIVED) {
      statusLine = 'You have arrived at the pickup. ';
    } else if (status === BOOKING_STATUS.EN_ROUTE) {
      statusLine = 'You are heading to the pickup. ';
    } else if (status === BOOKING_STATUS.AWAITING_PAYMENT) {
      statusLine = 'The customer is completing payment. ';
    } else if (status === BOOKING_STATUS.DRIVER_ASSIGNED) {
      statusLine = 'You have been assigned to this trip. ';
    }

    if (chancesLeft <= 0 && dailyLimit > 0) {
      return `${statusLine}Your ${dailyLimit} free daily cancel${dailyLimit === 1 ? '' : 's'} ${dailyLimit === 1 ? 'has' : 'have'} been used. \u20B9${penalty} will be deducted from your wallet.`;
    }
    if (grace > 0) {
      return `${statusLine}The ${grace}-minute grace window has passed. \u20B9${penalty} will be deducted from your wallet.`;
    }
    return `${statusLine}\u20B9${penalty} will be deducted from your wallet as a cancellation penalty.`;
  }

  // ── No penalty, no grace info (fallback) ─────────────────────────
  if (status === BOOKING_STATUS.AWAITING_PAYMENT) {
    return 'The customer hasn\u2019t paid yet. You can cancel without a penalty, but repeated cancellations may affect your rating.';
  }
  return 'No penalty will be charged, but repeated cancellations may affect your rating.';
}

/**
 * Render a `remainingMinutes` float (e.g. 1.42) as a human countdown
 * the driver can read at a glance: "1m 25s" or "12s". Negative or
 * non-numeric → "0s".
 */
function formatGraceRemaining(minutes) {
  const total = Math.max(0, Math.floor((Number(minutes) || 0) * 60));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m === 0) return `${s}s`;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

/**
 * Live waiting-timer tile shown on the driver's Active Trip screen
 * once the booking hits ARRIVED. Ticks the wait every second and
 * flips colour as the wait crosses three thresholds:
 *
 *   green  →  inside `freeMinutes`     (no charge accruing)
 *   amber  →  past free, inside cap    (charge accruing, buffer covering)
 *   red    →  at/past `maxBillableMinutes` (charge capped, buffer fully used)
 *
 * The "Buffer remaining" line lets the driver see how much head-room
 * is left on the customer's pre-collected buffer — pure transparency
 * for the driver, not a UI affordance for any action.
 *
 * Props:
 *   arrivedAt           ISO timestamp the driver hit "I've arrived".
 *   freeMinutes         Admin-configured free wait window (minutes).
 *   perMinuteRupees     Admin-configured per-minute charge.
 *   maxBillableMinutes  Hard cap on billable wait. After this point the
 *                       customer's bill stops climbing (the buffer is
 *                       sized to cover exactly this many minutes).
 *   bufferRupees        Total buffer collected upfront, for display.
 */
/**
 * Banner the driver sees while the customer is mid-way through the
 * extension handshake. Renders the OTP code prominently so it can be
 * read aloud, and updates as the customer verifies + pays.
 *
 *   stage 'otp'       → big code, "Read this out to the customer"
 *   stage 'verified'  → "Customer entered code, waiting for payment…"
 *   stage 'paid'      → "Extended by Xh — keep going!"
 */
function ExtensionOtpBanner({ banner, onDismiss }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const expiresInSec = Math.max(
    0,
    Math.ceil((banner.expiresAt - now) / 1000),
  );
  const mm = Math.floor(expiresInSec / 60)
    .toString()
    .padStart(1, '0');
  const ss = (expiresInSec % 60).toString().padStart(2, '0');

  const days = Number(banner.additionalDays) || 0;
  const amountLabel = days > 0
    ? `+${days}d`
    : `+${banner.additionalHours}h`;

  if (banner.stage === 'paid') {
    return (
      <Card className="bg-emerald-50 border border-emerald-200">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-emerald-500 text-white flex items-center justify-center shrink-0">
            <CheckCircle2 className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-bold text-emerald-900">
              Extension paid &middot; {amountLabel}
            </p>
            <p className="text-[12px] text-emerald-800">
              You&rsquo;ll earn ₹{banner.driverEarning ?? 0} extra. Trip just got{' '}
              {amountLabel.replace('+', '')} longer.
            </p>
          </div>
        </div>
      </Card>
    );
  }

  if (banner.stage === 'verified') {
    return (
      <Card className="bg-amber-50 border border-amber-200">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-amber-500 text-white flex items-center justify-center shrink-0">
            <Clock className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-bold text-amber-900">
              Waiting for customer payment…
            </p>
            <p className="text-[12px] text-amber-800">
              Code accepted. You&rsquo;ll earn ₹{banner.driverEarning ?? 0}{' '}
              extra for {amountLabel}.
            </p>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <Card className="bg-gradient-to-br from-indigo-600 to-indigo-700 text-white border border-indigo-700/30">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="min-w-0">
          <p className="text-[10px] uppercase tracking-wide text-white/70">
            Customer wants to extend
          </p>
          <p className="text-sm font-bold mt-0.5">
            {amountLabel} &middot; you&rsquo;ll earn ₹
            {banner.driverEarning ?? 0}
          </p>
        </div>
        <span className="text-[11px] font-medium text-white/80 bg-white/15 rounded-full px-2 py-0.5">
          {mm}:{ss}
        </span>
      </div>
      <div className="bg-white/10 rounded-2xl p-3 text-center">
        <p className="text-[10px] uppercase tracking-wide text-white/70">
          Read this code to the customer
        </p>
        <p className="text-3xl font-extrabold tracking-[0.4em] mt-1 select-all">
          {banner.otp}
        </p>
      </div>
      <p className="text-[11px] text-white/80 mt-2 leading-snug">
        They&rsquo;ll type this in their app. Once verified, they pay from their wallet and your trip clock extends automatically.
      </p>
      <button
        type="button"
        onClick={onDismiss}
        className="mt-2 w-full h-9 rounded-xl bg-white/10 hover:bg-white/15 text-white text-xs font-semibold"
      >
        Dismiss
      </button>
    </Card>
  );
}

function WaitingTimerCard({
  arrivedAt,
  freeMinutes,
  perMinuteRupees,
  maxBillableMinutes,
  bufferRupees,
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  if (!arrivedAt) return null;

  const free = Math.max(0, Number(freeMinutes) || 0);
  const perMin = Math.max(0, Number(perMinuteRupees) || 0);
  const maxBillable = Math.max(0, Number(maxBillableMinutes) || 0);
  const buffer = Math.max(0, Number(bufferRupees) || 0);
  const waitedMs = Math.max(0, now - new Date(arrivedAt).getTime());
  const waitedSec = Math.floor(waitedMs / 1000);
  const waitedMin = waitedMs / 60_000;
  let billableMin = Math.max(0, Math.ceil(waitedMin - free));
  if (maxBillable > 0) billableMin = Math.min(billableMin, maxBillable);
  const chargedRupees = Math.round(billableMin * perMin * 100) / 100;
  const inFreeWindow = waitedMin <= free;
  const atCap = maxBillable > 0 && billableMin >= maxBillable;
  const bufferLeft = Math.max(0, Math.round((buffer - chargedRupees) * 100) / 100);

  const m = Math.floor(waitedSec / 60);
  const s = waitedSec % 60;
  const display = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  const remainingFreeSec = Math.max(0, Math.floor(free * 60 - waitedSec));
  const remM = Math.floor(remainingFreeSec / 60);
  const remS = remainingFreeSec % 60;
  const remainingFree = `${remM}m ${String(remS).padStart(2, '0')}s`;

  let tone;
  let headlineTone;
  if (inFreeWindow) {
    tone = 'border-l-emerald-500 bg-emerald-50/40';
    headlineTone = 'text-emerald-700';
  } else if (atCap) {
    tone = 'border-l-red-500 bg-red-50/60';
    headlineTone = 'text-red-700';
  } else {
    tone = 'border-l-amber-500 bg-amber-50/60';
    headlineTone = 'text-amber-700';
  }

  return (
    <Card className={`border-l-4 ${tone}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] uppercase tracking-wide text-text-muted font-semibold">
            Waiting at pickup
          </p>
          <p className={`text-2xl font-bold mt-1 tabular-nums ${headlineTone}`}>
            {display}
          </p>
          {free > 0 && (
            <p className="text-[11px] text-text-muted mt-0.5">
              {inFreeWindow
                ? `Free wait \u00B7 ${remainingFree} until charges start`
                : atCap
                  ? `Past cap of ${maxBillable} min \u00B7 no further charge`
                  : `Past free wait of ${free} min`}
            </p>
          )}
        </div>
        <div className="text-right shrink-0">
          <p className="text-[11px] uppercase tracking-wide text-text-muted font-semibold">
            Charge so far
          </p>
          <p
            className={`text-base font-bold mt-1 ${chargedRupees > 0 ? headlineTone : 'text-text-muted'
              }`}
          >
            {'\u20B9'}
            {chargedRupees}
          </p>
          {perMin > 0 && (
            <p className="text-[10px] text-text-muted mt-0.5">
              {'\u20B9'}
              {perMin}/min after free
            </p>
          )}
        </div>
      </div>
      {/* Pre-collected buffer hint — purely informational, lets the
          driver see they're protected up to the cap. */}
      {buffer > 0 && (
        <div className="mt-3 pt-3 border-t border-border-light flex items-center justify-between">
          <span className="text-[11px] text-text-muted">
            Reserved for waiting
          </span>
          <span
            className={`text-[11px] font-semibold ${bufferLeft === 0 ? 'text-red-600' : 'text-text'
              }`}
          >
            {'\u20B9'}
            {bufferLeft} left of {'\u20B9'}
            {buffer}
          </span>
        </div>
      )}
    </Card>
  );
}

/**
 * Hero card for the customer on the driver-side active trip page.
 * Designed to put every piece of contact info the driver might need
 * one tap away — large photo, name, primary CTA = Call, with phone +
 * email + customer-since pinned beneath as secondary chips. The
 * accent gradient + verified chip mirror the visual hierarchy we use
 * on the user-side driver card so both audiences feel parallel.
 */
function CustomerHeroCard({ photo, name, phone, email, since, onCallClick, onMessageClick }) {
  return (
    <Card className="!p-0 overflow-hidden">
      <div className="bg-gradient-to-br from-primary/10 via-primary/5 to-transparent px-5 pt-5 pb-4 flex items-start gap-4">
        <Avatar
          src={photo}
          name={name || 'Customer'}
          size="xl"
        />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-0.5">
            <p className="text-[11px] uppercase tracking-wider text-primary-dark font-bold">
              Customer
            </p>
            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded-full">
              <ShieldCheck className="w-2.5 h-2.5" />
              Verified
            </span>
          </div>
          <h3 className="text-lg font-extrabold text-text truncate">
            {name || 'Customer'}
          </h3>
          {since && (
            <p className="text-[11px] text-text-muted mt-0.5">
              Member since {since}
            </p>
          )}
        </div>
      </div>

      <div className="px-5 pt-3 pb-4 border-t border-border-light bg-white space-y-2">
        {phone && (
          <ContactRow
            icon={Phone}
            label="Phone"
            value={phone}
            iconClass="text-emerald-600 bg-emerald-50"
            href={`tel:${String(phone).replace(/\D/g, '').length === 10 ? '+91' + String(phone).replace(/\D/g, '') : phone}`}
          />
        )}
        {email && (
          <ContactRow
            icon={Mail}
            label="Email"
            value={email}
            iconClass="text-sky-600 bg-sky-50"
            mono={false}
          />
        )}

        <div className="mt-3 flex items-center gap-3">
          {onCallClick && (
            <button
              onClick={onCallClick}
              className="flex-1 inline-flex items-center justify-center gap-2 rounded-2xl bg-emerald-50 text-emerald-700 font-semibold py-3 text-sm shadow-sm hover:bg-emerald-100 active:scale-[0.98] transition border border-emerald-100"
              aria-label="Call customer"
            >
              <Phone className="w-4 h-4" />
              Call
            </button>
          )}
          {onMessageClick && (
            <button
              type="button"
              onClick={onMessageClick}
              className="flex-1 inline-flex items-center justify-center gap-2 rounded-2xl bg-blue-50 text-blue-700 font-semibold py-3 text-sm shadow-sm hover:bg-blue-100 active:scale-[0.98] transition border border-blue-100"
              aria-label="Message customer"
            >
              <MessageSquare className="w-4 h-4" />
              Message
            </button>
          )}
        </div>
      </div>
    </Card>
  );
}

function ContactRow({ icon: Icon, label, value, iconClass = '', mono = true, href = null }) {
  const content = (
    <div className="flex items-center gap-3">
      <div
        className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${iconClass || 'text-text-muted bg-gray-100'
          }`}
      >
        <Icon className="w-4 h-4" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-[10px] uppercase tracking-wider text-text-muted font-semibold">
          {label}
        </p>
        <p
          className={`text-sm font-semibold text-text truncate ${mono ? 'font-mono tracking-tight' : ''
            }`}
        >
          {value}
        </p>
      </div>
    </div>
  );

  if (href) {
    return (
      <a href={href} className="block hover:opacity-80 transition">
        {content}
      </a>
    );
  }

  return content;
}

/**
 * Vehicle tile shown on the driver's active trip — the customer's
 * registered car the driver will be driving. Mirrors the layout of
 * `PersonContactCard` (image / headline / chips) so the trip detail
 * page reads as a sequence of "who + what" cards.
 *
 * Props:
 *   image          car photo URL (falls back to a styled icon tile)
 *   headline       "Honda · City" style brand+model line
 *   carType        e.g. "Sedan"
 *   plate          vehicle number (rendered in mono so the driver can
 *                  read it from a distance)
 *   fuel           "Petrol" | "Diesel" | "EV" | ...
 *   transmission   "manual" | "automatic"
 */
function VehicleCard({
  image,
  headline,
  carType,
  plate,
  fuel,
  transmission,
}) {
  const chips = [];
  if (carType) chips.push({ icon: CarIcon, label: carType });
  if (fuel) chips.push({ icon: Fuel, label: fuel });
  if (transmission) {
    chips.push({
      icon: Settings2,
      label: transmission.charAt(0).toUpperCase() + transmission.slice(1),
    });
  }

  return (
    <Card>
      <div className="flex items-start gap-3">
        {image ? (
          <img
            src={image}
            alt={headline}
            className="w-20 h-20 rounded-xl object-cover bg-gray-100 shrink-0"
            loading="lazy"
          />
        ) : (
          <div className="w-20 h-20 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <CarIcon className="w-7 h-7" />
          </div>
        )}
        <div className="flex-1 min-w-0">
          <p className="text-[11px] text-text-muted">Vehicle</p>
          <p className="text-sm font-bold text-text truncate">{headline}</p>
          {plate && (
            <p className="text-[12px] font-mono font-semibold tracking-wider text-text mt-0.5">
              {plate}
            </p>
          )}
          {chips.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mt-2">
              {chips.map(({ icon: ChipIcon, label }) => (
                <span
                  key={label}
                  className="inline-flex items-center gap-1 text-[11px] text-text-secondary bg-gray-100 px-2 py-0.5 rounded-full"
                >
                  <ChipIcon className="w-3 h-3" />
                  {label}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}

/**
 * Full-screen overlay that locks the driver while the customer settles
 * the fare. The 1-minute countdown is informational only — the actual
 * timer lives server-side. When it fires the booking transitions to
 * CANCELLED (and the page-level effect above redirects the driver home).
 */
function CustomerPaymentOverlay({ open, paymentDeadlineAt, driverAssignedAt }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [open]);

  // Prefer the explicit deadline (refreshed on every customer retry).
  // Fall back to the legacy assignedAt-based math so pre-migration
  // bookings still show a sane countdown.
  const remainingSec = useMemo(() => {
    const deadlineMs = paymentDeadlineAt
      ? new Date(paymentDeadlineAt).getTime()
      : driverAssignedAt
        ? new Date(driverAssignedAt).getTime() +
        PAYMENT_POLICY.PAYMENT_DEADLINE_SECONDS * 1000
        : null;
    if (!deadlineMs) return PAYMENT_POLICY.PAYMENT_DEADLINE_SECONDS;
    return Math.max(0, Math.ceil((deadlineMs - now) / 1000));
  }, [paymentDeadlineAt, driverAssignedAt, now]);

  if (!open) return null;

  const minutes = Math.floor(remainingSec / 60);
  const seconds = String(remainingSec % 60).padStart(2, '0');
  const countdown = `${minutes}:${seconds}`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center px-6">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" />
      <div className="relative w-full max-w-sm rounded-3xl bg-white shadow-2xl p-6 text-center">
        <div className="relative mx-auto w-16 h-16 rounded-full bg-amber-100 flex items-center justify-center mb-4">
          <CreditCard className="w-7 h-7 text-amber-700" />
          <span className="absolute -bottom-1 -right-1 w-7 h-7 rounded-full bg-white border-2 border-amber-100 flex items-center justify-center">
            <Loader2 className="w-4 h-4 animate-spin text-amber-700" />
          </span>
        </div>
        <h3 className="text-base font-bold text-text">User is making payment</h3>
        <p className="mt-1.5 text-sm text-text-muted leading-snug">
          Please hold &mdash; the customer is completing payment. You&rsquo;ll
          be able to head out as soon as it lands.
        </p>
        <div className="mt-4 inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[12px] font-semibold">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          Auto-cancels in {countdown}
        </div>
        <p className="mt-4 text-[11px] text-text-muted leading-snug">
          If the customer doesn&rsquo;t pay in time the booking is cancelled
          automatically and you&rsquo;ll be released to take new offers.
        </p>
      </div>
    </div>
  );
}

/**
 * Friendly "X away" label for the scheduled-pickup countdown.
 * Falls back to "less than a minute" when the lead is sub-minute, which
 * lines up with the moment the en-route gate flips open.
 */
function formatScheduledLead(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return 'less than a minute';
  if (minutes < 60) return `${minutes} min`;
  const hrs = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hrs < 24) return mins ? `${hrs}h ${mins}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return remHrs ? `${days}d ${remHrs}h` : `${days}d`;
}

const DriverTripInvoiceDetails = ({ booking, onBack }) => {
  const [downloading, setDownloading] = useState(false);
  const driverEarning = booking.fareSnapshot?.driverEarning || 0;
  const offlineTip = booking.fareSnapshot?.offlineTip || 0;
  const isCompleted = booking.status === 'completed';

  const handleDownloadPdf = async () => {
    setDownloading(true);
    try {
      const res = await api.get(`/driver/bookings/${booking._id}/invoice`, {
        responseType: 'blob',
      });
      const filename = `Invoice-${booking.invoiceNumber || booking.bookingNumber}.pdf`;
      const blob = new Blob([res.data], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast.success('Invoice PDF downloaded');
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Could not download invoice');
    } finally {
      setDownloading(false);
    }
  };

  const formattedDate = booking.createdAt
    ? new Date(booking.createdAt).toLocaleString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—';

  return (
    <div className="flex-1 flex flex-col bg-bg min-h-dvh">
      {/* Header */}
      <div className="sticky top-0 z-30 bg-white/95 backdrop-blur border-b border-border-light px-4 py-3 flex items-center gap-3 shadow-sm">
        <button
          type="button"
          onClick={onBack}
          className="w-10 h-10 rounded-full hover:bg-gray-100 flex items-center justify-center active:scale-90 transition"
        >
          <ArrowLeft className="w-5 h-5 text-text" />
        </button>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] uppercase tracking-wide text-text-muted font-semibold">
            Trip Details
          </p>
          <p className="text-sm font-bold text-text truncate">
            {booking.bookingNumber}
          </p>
        </div>
        <span
          className={`text-xs font-bold px-2.5 py-1 rounded-full ${
            isCompleted ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
          }`}
        >
          {isCompleted ? 'Completed' : 'Cancelled'}
        </span>
      </div>

      <div className="flex-1 p-4 space-y-4 pb-24">
        {/* Earnings Card */}
        <Card className="text-center py-6 border-emerald-100 bg-emerald-50/20">
          <p className="text-xs text-text-muted font-semibold uppercase tracking-wider">
            Your Earnings
          </p>
          {booking.serviceType === SERVICE_TYPES.MONTHLY ? (
            <>
              <p className="text-2xl font-extrabold text-emerald-700 mt-2">
                Negotiated
              </p>
              <p className="text-[11px] text-text-muted mt-2">
                Directly negotiated and paid by the customer.
              </p>
            </>
          ) : (
            <>
              <p className="text-3xl font-extrabold text-emerald-700 mt-2">
                ₹{driverEarning}
              </p>
              {offlineTip > 0 && (
                <p className="text-sm font-bold text-emerald-800 mt-1">
                  + ₹{offlineTip} tip
                </p>
              )}
              <p className="text-[11px] text-text-muted mt-2">
                {isCompleted
                  ? 'Net earning credited to your wallet.'
                  : 'Trip was cancelled. Any applicable cancellation payout is shown above.'}
              </p>
            </>
          )}
        </Card>

        {/* Invoice Info */}
        <Card className="space-y-3">
          <div className="flex justify-between text-xs border-b border-slate-100 pb-2">
            <span className="text-text-muted">Invoice No:</span>
            <span className="font-semibold text-text">{booking.invoiceNumber || '—'}</span>
          </div>
          <div className="flex justify-between text-xs border-b border-slate-100 pb-2">
            <span className="text-text-muted">Booking No:</span>
            <span className="font-semibold text-text">{booking.bookingNumber}</span>
          </div>
          <div className="flex justify-between text-xs border-b border-slate-100 pb-2">
            <span className="text-text-muted">Date & Time:</span>
            <span className="font-semibold text-text">{formattedDate}</span>
          </div>
          <div className="flex justify-between text-xs pb-1">
            <span className="text-text-muted">Service Type:</span>
            <span className="font-semibold text-text capitalize">
              {booking.serviceType}
            </span>
          </div>
        </Card>

        {/* Addresses */}
        <Card className="space-y-4">
          <div className="flex items-start gap-3">
            <MapPin className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <p className="text-[11px] text-text-muted">Pickup Address</p>
              <p className="text-sm font-medium text-text break-words">
                {booking.pickup?.address}
              </p>
            </div>
          </div>
          {((booking.dropoff?.address && booking.dropoff.address !== booking.pickup?.address) || booking.outstation?.destinationAddress) && (
            <div className="flex items-start gap-3 border-t border-slate-100 pt-3">
              <MapPin className="w-4 h-4 text-rose-500 mt-0.5 shrink-0" />
              <div className="min-w-0">
                <p className="text-[11px] text-text-muted">Dropoff Address</p>
                <p className="text-sm font-medium text-text break-words">
                  {booking.dropoff?.address || booking.outstation?.destinationAddress}
                </p>
              </div>
            </div>
          )}
        </Card>

        {/* Vehicle Info */}
        {booking.carId && (
          <Card className="flex items-center gap-3">
            <CarIcon className="w-5 h-5 text-text-muted" />
            <div className="min-w-0 flex-1">
              <p className="text-[11px] text-text-muted">Vehicle driven</p>
              <p className="text-sm font-semibold text-text truncate">
                {booking.carId.brandId?.name || booking.carId.carTypeId?.name} {booking.carId.modelId?.name}
              </p>
              <p className="text-[11px] text-text-secondary">
                {booking.carId.vehicleNumber}
              </p>
            </div>
          </Card>
        )}
      </div>

      {/* Sticky Bottom Actions */}
      <div className="fixed bottom-0 left-0 right-0 max-w-md mx-auto bg-white border-t border-border-light px-4 py-3 z-10">
        <Button
          fullWidth
          variant="driver"
          loading={downloading}
          onClick={handleDownloadPdf}
        >
          Download Invoice PDF
        </Button>
      </div>
    </div>
  );
};

export default DriverActiveTripPage;
