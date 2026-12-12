import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import {
  ArrowLeft,
  Wallet as WalletIcon,
  MapPin,
  CircleDot,
  Calendar,
  Clock,
  Car,
  Plus,
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  Utensils,
  Moon,
  Pencil,
  X,
  CalendarClock,
  HandCoins,
  AlertCircle,
  CreditCard,
} from 'lucide-react';
import Card from '../../../../components/Card';
import Button from '../../../../components/Button';
import api from '../../../../utils/api';
import useBookingDraftStore from '../../../../store/user/useBookingDraftStore';
import useUserActiveBookingStore from '../../../../store/user/useUserActiveBookingStore';
import useUserWalletStore from '../../../../store/user/useUserWalletStore';
import { SERVICE_TYPES, SERVICE_TYPE_LABELS } from '../../../../constants/serviceTypes';
import {
  BOOKING_STATUS,
  TRIP_TYPE,
  mergeScheduledDispatchConfig,
} from '../../../../constants/bookingStatus';
import { formatPickupDateTime } from '../../../../utils/datetime';
import {
  computeOutstationDuration,
  computeOutstationOneWayDuration,
} from '../../../../utils/outstationSchedule';
import { getCarBrandName, getCarModelName } from '../../../../utils/vehicleCatalog';
import { isSameCity, getCityDisplayName } from '../../../../utils/cityValidation';
import FareCard from '../components/FareCard';
import OfflineTipSelector from '../components/OfflineTipSelector';
import useFareEstimate from '../hooks/useFareEstimate';
import TopupSheet from '../../wallet/components/TopupSheet';
import DateTimePickerField from '../../../../components/inputs/DateTimePickerField';
import { useCachedQuery } from '../../../../hooks/useCachedQuery';
import { buildCacheKey } from '../../../../store/lib/buildCacheKey';
import { useUserServicePricingsStore } from '../../../../store/user/useUserPricingStore';
import { useRazorpayCheckout } from '../../../../hooks/useRazorpayCheckout';

/**
 * Combined Review + Confirm & pay screen.
 *
 * Earlier the booking flow had two near-identical screens:
 *   /user/book/review   – trip summary + fare estimate + outstation
 *                         food/stay toggle.
 *   /user/book/confirm  – trip summary + fare estimate + wallet + pay CTA.
 *
 * They've been consolidated into this single page so the user only
 * sees one "review your trip" surface. For outstation that means the
 * food-and-stay toggle lives here (and re-runs the estimate live), and
 * the toll/parking acknowledgement is gated behind the pay CTA via a
 * confirmation dialog instead of an always-on inline banner.
 *
 *   1. Recompute the fare live via `useFareEstimate` whenever the
 *      relevant draft fields change (incl. the food/stay toggle).
 *   2. Show the wallet balance + the deficit (if any).
 *   3. Pay CTA:
 *        – Outstation: first surface the toll/parking ack popup.
 *          Customer must accept before we run step 4.
 *        – Hourly:     proceeds straight to step 4.
 *   4. POST /auth/bookings creates the booking and atomically debits
 *      the wallet.
 *   5. If the wallet is short, we open the TopupSheet pre-filled with
 *      the exact shortfall (rounded up), and on success we auto-retry
 *      the booking-create call.
 *
 * Header + footer are sticky so the running total + back button are
 * always visible while the user scrolls through the trip recap.
 */
const ConfirmAndPayPage = () => {
  const navigate = useNavigate();
  const draft = useBookingDraftStore();
  const setFareEstimate = useBookingDraftStore((s) => s.setFareEstimate);
  const setOutstation = useBookingDraftStore((s) => s.setOutstation);
  const createBooking = useUserActiveBookingStore((s) => s.createBooking);
  const verifyPayment = useUserActiveBookingStore((s) => s.verifyPayment);
  
  const offlineTip = useBookingDraftStore((s) => s.offlineTip);
  const setOfflineTip = useBookingDraftStore((s) => s.setOfflineTip);

  const wallet = useUserWalletStore((s) => s.wallet);
  const fetchWallet = useUserWalletStore((s) => s.fetchWallet);

  const setCarId = useBookingDraftStore((s) => s.setCarId);

  const [selectedCar, setSelectedCar] = useState(null);
  const [allCars, setAllCars] = useState([]);
  const [submitting, setSubmitting] = useState(false);
  const [topupOpen, setTopupOpen] = useState(false);
  const [shortfall, setShortfall] = useState(0);
  const [carEditOpen, setCarEditOpen] = useState(false);
  const [pickupEditOpen, setPickupEditOpen] = useState(false);
  // Outstation has its own in-place edit dialog (a `DateTimePickerField`
  // popup) because dumping the customer onto the hourly type page —
  // which is where the hourly Edit confirm flow leads — would lose the
  // outstation context entirely. Hourly stays on the existing
  // navigate-back-to-type flow.
  const [outstationPickupEditOpen, setOutstationPickupEditOpen] = useState(false);
  const [conflictError, setConflictError] = useState(null); // { title, message, type: 'car'|'time' }
  const [tollAckOpen, setTollAckOpen] = useState(false);

  const { openCheckout } = useRazorpayCheckout();

  // Guard: bounce back to the start of the flow if state is incomplete.
  useEffect(() => {
    if (!draft.serviceType || !draft.pickup || !draft.carId) {
      navigate('/user/book/service', { replace: true });
    }
  }, [draft.serviceType, draft.pickup, draft.carId, navigate]);

  useEffect(() => {
    fetchWallet().catch(() => { });
  }, [fetchWallet]);

  // Fetch car list once — used both for the summary and the edit sheet.
  useEffect(() => {
    let cancelled = false;
    api
      .get('/auth/cars')
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.data?.data) ? res.data.data : [];
        setAllCars(list);
        setSelectedCar(list.find((c) => c._id === draft.carId) || null);
      })
      .catch(() => {
        if (!cancelled) setSelectedCar(null);
      });
    return () => {
      cancelled = true;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep selectedCar in sync when the draft carId changes (e.g. after edit).
  useEffect(() => {
    if (!allCars.length) return;
    setSelectedCar(allCars.find((c) => c._id === draft.carId) || null);
  }, [draft.carId, allCars]);

  // Live fare estimate — fully reuses the booking-flow hook so the wire
  // format stays in lockstep with the slab page.
  const estimatePayload = useMemo(() => {
    if (!draft.serviceType || !draft.pickup) return null;
    const base = { serviceType: draft.serviceType };
    if (draft.serviceType === SERVICE_TYPES.HOURLY) {
      base.slabId = draft.hourly.isCustomDuration ? null : draft.hourly.slabId;
      base.bookedHours = draft.hourly.durationHours;
      base.scheduledAt = draft.hourly.scheduledStartAt;
      base.tripType = draft.hourly?.tripType || TRIP_TYPE.ROUND_TRIP;
      base.estimatedKm = draft.hourly?.estimatedKm || 0;
      if (draft.hourly.foodProvided != null) base.foodProvided = !!draft.hourly.foodProvided;
      if (draft.hourly.stayProvided != null) base.stayProvided = !!draft.hourly.stayProvided;
    } else if (draft.serviceType === SERVICE_TYPES.OUTSTATION) {
      base.days = draft.outstation.days;
      base.tripType = draft.outstation?.tripType || TRIP_TYPE.ROUND_TRIP;
      base.estimatedKm = Number(draft.outstation?.estimatedKm) || 0;
      base.scheduledAt =
        draft.outstation.pickupAt || draft.outstation.startDate;
      base.foodProvided = draft.outstation.needsFood;
      base.stayProvided = draft.outstation.needsStay;
    } else if (draft.serviceType === SERVICE_TYPES.MONTHLY) {
      base.scheduledAt = draft.monthly.startDate;
    }
    return base;
  }, [draft]);

  const { estimate, loading: estimating, error: estimateError } = useFareEstimate(
    estimatePayload,
    { onResult: (data) => setFareEstimate(data) },
  );

  // `total` is the *full wallet requirement*: fare charged immediately
  // + the waiting reserve we hold against `wallet.heldRupees`. Even
  // though the buffer isn't debited, the user must have it in the
  // wallet for the booking to start.
  // total includes the optional tip
  const fareTotal = Number(estimate?.fareBreakdown?.totalPayable || 0);
  const tipTotal = Number(offlineTip || 0);
  const bufferRupees = Number(estimate?.waitingBuffer?.bufferRupees || 0);
  const total = Math.round((fareTotal + tipTotal + bufferRupees) * 100) / 100;
  // We compare against *available* balance (balance − heldRupees from
  // other active bookings) so a user with funds locked in another
  // booking's buffer can't accidentally over-book.
  const balance = Number(wallet.balance || 0);
  const heldElsewhere = Number(wallet.heldRupees || 0);
  const available = Math.max(0, Math.round((balance - heldElsewhere) * 100) / 100);
  const canPay = available >= total && total > 0;

  // Pull the service pricing for the active service type so we can
  // surface the admin-configured outstation lead time on the in-place
  // pickup edit dialog. The list is cached so this is essentially a
  // selector — no extra request when the customer arrives from the
  // duration page (already populated upstream).
  const { data: pricingList } = useCachedQuery(
    useUserServicePricingsStore,
    buildCacheKey('user-services-active'),
  );
  const servicePricing = useMemo(() => {
    const list = Array.isArray(pricingList) ? pricingList : [];
    return list.find((s) => s.serviceType === draft.serviceType) || null;
  }, [pricingList, draft.serviceType]);
  const dispatchConfig = useMemo(
    () => mergeScheduledDispatchConfig(servicePricing?.scheduledDispatch),
    [servicePricing?.scheduledDispatch],
  );
  const isOutstation = draft.serviceType === SERVICE_TYPES.OUTSTATION;
  // Round-trips need both stamps; one-way only needs pickup (its return
  // is pinned to pickup when the payload is built).
  const outstationScheduleMissing =
    isOutstation &&
    (!(draft.outstation?.pickupAt || draft.outstation?.startDate) ||
      (draft.outstation?.tripType !== 'one_way' &&
        !(draft.outstation?.expectedReturnAt || draft.outstation?.endDate)));
  const minLeadHours = isOutstation
    ? 0
    : Math.max(0, Number(dispatchConfig.MIN_SCHEDULED_LEAD_HOURS) || 0);
  // Lazy-snapshot the wall clock so the derived `minPickupDate` memo
  // stays pure (Date.now is impure under react-hooks/purity). Fine to
  // be stable for the lifetime of the page — the backend re-validates
  // against the live clock when the user hits Pay.
  const [nowAnchorMs] = useState(() => Date.now());
  const minPickupDate = useMemo(
    () => new Date(nowAnchorMs + minLeadHours * 60 * 60 * 1000),
    [nowAnchorMs, minLeadHours],
  );

  // Outstation trips must be to another city (e.g. Indore to Ujjain, not Indore to Indore).
  const dropPoint = useMemo(() => {
    if (draft.dropoff?.address) return draft.dropoff;
    if (draft.outstation?.destinationAddress) {
      return {
        address: draft.outstation.destinationAddress,
        city: draft.outstation.destinationCity || '',
        lat: draft.outstation.destinationLat,
        lng: draft.outstation.destinationLng,
      };
    }
    return null;
  }, [draft.dropoff, draft.outstation]);

  const isInCityOutstationBlocked = useMemo(() => {
    if (!isOutstation) return false;
    if (!draft.pickup?.address || !dropPoint?.address) return false;
    return isSameCity(draft.pickup, dropPoint);
  }, [isOutstation, draft.pickup, dropPoint]);

  const isHourly = draft.serviceType === SERVICE_TYPES.HOURLY;
  const isMonthly = draft.serviceType === SERVICE_TYPES.MONTHLY;

  const isOutOfCityHourlyBlocked = useMemo(() => {
    if (!isHourly) return false;
    if (draft.hourly?.tripType !== TRIP_TYPE.ONE_WAY) return false;
    if (!draft.pickup?.address || !draft.dropoff?.address) return false;
    return !isSameCity(draft.pickup, draft.dropoff);
  }, [isHourly, draft.hourly?.tripType, draft.pickup, draft.dropoff]);

  const pickupCityName = useMemo(() => {
    return getCityDisplayName(draft.pickup) || 'your pickup city';
  }, [draft.pickup]);

  // Mandatory food acknowledgement gate (hourly only). The slab page
  // is meant to capture this, but a direct landing on /confirm — or a
  // back-nav after toggling slabs — could leave the flag stale, so we
  // double-check at pay-time. Block the CTA until the customer has
  // confirmed they'll feed the driver.
  const foodRequired = !!estimate?.fareBreakdown?.foodRequired;
  const foodAcknowledged = !!draft.hourly?.foodAcknowledged;
  const foodGateUnmet = isHourly && foodRequired && !foodAcknowledged;
  const setHourly = useBookingDraftStore((s) => s.setHourly);

  // Outstation food + stay arrangement toggles — each flag is now
  // independent (was a single combined toggle before). The fare
  // engine waives the food allowance when `needsFood === true` and
  // the stay allowance when `needsStay === true`, so the customer
  // can opt into one without committing to both. For legacy pricing
  // docs that still use the deprecated combined `allowancePerNight`
  // the engine only waives the line when BOTH flags are true — the
  // card surfaces that constraint in copy when it applies.
  const foodProvided = isOutstation && draft.outstation?.needsFood === true;
  const stayProvided = isOutstation && draft.outstation?.needsStay === true;
  const handleFoodToggle = useCallback(
    (next) => {
      setOutstation({ needsFood: next });
    },
    [setOutstation],
  );
  const handleStayToggle = useCallback(
    (next) => {
      setOutstation({ needsStay: next });
    },
    [setOutstation],
  );

  // Edit pickup time. Hourly bookings re-enter the type/duration flow
  // (the existing confirm dialog) because changing the slab affects
  // the fare significantly. Outstation has a much simpler shape
  // (pickup + return only), so we open an in-place dialog that lets
  // the customer adjust the times without losing destination/car.
  const handleEditPickup = useCallback(() => {
    if (isOutstation) {
      setOutstationPickupEditOpen(true);
    } else {
      setPickupEditOpen(true);
    }
  }, [isOutstation]);

  // Save handler for the outstation in-place edit dialog. Mirrors the
  // patch the duration page applies on continue — both the new pair
  // (`pickupAt`/`expectedReturnAt`) and the legacy `startDate`/`endDate`
  // are written so the buildCreatePayload reads consistently. We also
  // refresh `days` / `nights` so the trip summary chip updates without
  // waiting on the next estimate round-trip.
  const handleOutstationPickupSave = useCallback(
    ({ pickupAt, expectedReturnAt: pickedReturnAt }) => {
      const isOneWayTrip = draft.outstation?.tripType === 'one_way';
      const durationMins = Number(draft.outstation?.estimatedDurationMinutes) || 0;
      // One-way has no return leg; derive expectedReturnAt from route
      // duration when available (or fall back to pickupAt).
      const expectedReturnAt = isOneWayTrip
        ? durationMins > 0
          ? new Date(new Date(pickupAt).getTime() + durationMins * 60_000).toISOString()
          : pickupAt
        : pickedReturnAt;
      const { days, nights } = isOneWayTrip
        ? computeOutstationOneWayDuration(durationMins, pickupAt)
        : computeOutstationDuration(pickupAt, expectedReturnAt);
      setOutstation({
        pickupAt,
        expectedReturnAt,
        startDate: pickupAt,
        endDate: expectedReturnAt,
        days,
        nights,
      });
      setOutstationPickupEditOpen(false);
    },
    [setOutstation, draft.outstation?.tripType, draft.outstation?.estimatedDurationMinutes],
  );

  // Allowance preview for the FoodStayCard subtitle. We pass the
  // split food/day + stay/night line items so each toggle can show
  // exactly "₹X × N (days|nights) = ₹Total" — the saving the user
  // gets by flipping just that one allowance. Legacy pricing docs
  // (combined per-night) fall back to the single deprecated line.
  const tripDays = Number(estimate?.fareBreakdown?.days) || 0;
  const tripNights = Number(estimate?.fareBreakdown?.nights) || 0;
  const foodAllowancePerDay =
    Number(estimate?.fareBreakdown?.foodAllowancePerDay) || 0;
  const stayAllowancePerNight =
    Number(estimate?.fareBreakdown?.stayAllowancePerNight) || 0;
  const legacyAllowancePerNight =
    Number(estimate?.fareBreakdown?.allowancePerNight) || 0;

  const [paymentMethod, setPaymentMethod] = useState('wallet');

  // Actual booking creation. Split out from `handlePay` so the
  // toll/parking acknowledgement dialog can call it after the customer
  // accepts.
  const submitBooking = useCallback(async () => {
    if (submitting || !total) return;

    setSubmitting(true);

    try {
      const payload = useBookingDraftStore.getState().buildCreatePayload();
      payload.paymentMethod = paymentMethod;
      const { booking, razorpayOrder } = await createBooking(payload);

      if (!booking) return;

      // --- Online / Wallet / Cash: immediate navigation ---
      fetchWallet().catch(() => {});
      if (booking.status === BOOKING_STATUS.PENDING_ASSIGNMENT) {
        navigate('/user/book/scheduled');
      } else {
        navigate('/user/book/searching');
      }
    } catch (err) {
      // The wallet service throws ApiError(402) with `{ shortBy, ... }`
      // when the balance moved between fetch and create (rare but real).
      // We intercept and re-open the TopupSheet pre-filled.
      const data = err?.response?.data?.data || {};
      if (err?.response?.status === 402 && Number(data.shortBy) > 0) {
        setShortfall(Number(data.shortBy));
        setTopupOpen(true);
        return;
      }
      // Per-car overlap: show a modal so the user has clear actions.
      if (
        err?.response?.status === 409 &&
        (data.code === 'CAR_TIME_CONFLICT' || data.code === 'CAR_HAS_ACTIVE_BOOKING')
      ) {
        setConflictError({
          title: 'Car already booked',
          message:
            err?.response?.data?.message ||
            'This car is already booked for an overlapping time. Pick a different car or change the pickup time.',
          type: 'car',
        });
        return;
      }
      // Location outside service zone: show a modal with clear action.
      if (data.code === 'OUT_OF_SERVICE_ZONE') {
        setConflictError({
          title: 'Location outside service area',
          message:
            err?.response?.data?.message ||
            'We currently only operate within active service zones (e.g., Indore). Please update your pickup location.',
          type: 'location',
        });
        return;
      }
      // Scheduled rides require enough lead time — show in a modal.
      if (err?.response?.status === 422) {
        setConflictError({
          title: 'Pickup time too soon',
          message:
            err?.response?.data?.message ||
            'We need more lead time for scheduled rides. Please pick a later pickup time.',
          type: 'time',
        });
        return;
      }
      toast.error(err?.response?.data?.message || err?.message || 'Could not place booking');
    } finally {
      setSubmitting(false);
    }
  }, [submitting, total, createBooking, verifyPayment, fetchWallet, navigate, paymentMethod, openCheckout]);


  // Pay CTA entry point. Hourly is straight-through; outstation must
  // first acknowledge the toll & parking disclosure (since those are
  // paid directly to the driver and aren't part of this fare).
  const handlePay = useCallback(() => {
    if (submitting || !total) return;
    if (isInCityOutstationBlocked) {
      toast.error(
        `In-city trips are not allowed for Outstation. Destination must be in another city (outside ${pickupCityName}).`,
        { id: 'outstation-same-city-pay' },
      );
      return;
    }
    if (isOutOfCityHourlyBlocked) {
      toast.error(
        `Hourly bookings are strictly for local travel within ${pickupCityName}. For travel to another city, please choose Outstation.`,
        { id: 'hourly-out-city-pay' },
      );
      return;
    }
    if (foodGateUnmet) {
      toast.error('Please confirm you\u2019ll arrange the driver\u2019s meal');
      return;
    }
    if (isMonthly && paymentMethod === 'cash') {
      toast.error('Cash payment is not available for Monthly bookings. Please pay via Wallet or Online.');
      return;
    }
    if (isOutstation && outstationScheduleMissing) {
      // The draft can lose its dates (e.g. "Switch to Outstation" or a
      // browser Back into this page). Ask for them here instead of
      // letting the create call bounce with a 400.
      toast.error('Please choose your pickup and return time', { id: 'outstation-schedule-missing' });
      setOutstationPickupEditOpen(true);
      return;
    }
    if (isOutstation) {
      setTollAckOpen(true);
      return;
    }
    submitBooking();
  }, [submitting, total, isInCityOutstationBlocked, isOutOfCityHourlyBlocked, pickupCityName, foodGateUnmet, isMonthly, paymentMethod, isOutstation, outstationScheduleMissing, submitBooking]);

  // Outstation toll/parking ack flow → user accepted, run the create.
  const handleTollAcknowledged = useCallback(() => {
    setTollAckOpen(false);
    submitBooking();
  }, [submitBooking]);

  // Auto-retry the booking creation after a successful top-up so the user
  // doesn't have to click "Pay" again.
  const handleTopupSuccess = useCallback(async () => {
    setTopupOpen(false);
    // Give Zustand a tick to apply the wallet patch before checking
    // again. We bypass `handlePay` (which would re-open the toll
    // dialog) and call submitBooking directly — the user already
    // acknowledged the disclosure that triggered the top-up.
    setTimeout(() => {
      submitBooking();
    }, 50);
  }, [submitBooking]);

  return (
    <div className="flex-1 flex flex-col bg-bg min-h-dvh">
      {/* Sticky header keeps Back + page title in view while the user
          scrolls through trip + fare + wallet sections. */}
      <div className="sticky top-0 z-30 bg-white px-4 pt-4 pb-4 shadow-sm">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="p-2 -ml-2 rounded-xl hover:bg-gray-100"
            aria-label="Back"
          >
            <ArrowLeft className="w-5 h-5 text-text" />
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="text-lg font-bold text-text">Review Trip Details</h1>
            <p className="text-xs text-text-muted">
              Review your trip details and estimated fare. Final payment is collected at the end of your ride.
            </p>
          </div>
        </div>
      </div>

      <div className="flex-1 p-4 space-y-4">
        {isInCityOutstationBlocked && (
          <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 space-y-3">
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
              <div className="flex-1 min-w-0">
                <h4 className="text-sm font-bold text-amber-900">
                  In-City Trip Not Allowed for Outstation
                </h4>
                <p className="text-xs text-amber-800 mt-1 leading-relaxed">
                  Both pickup and destination are within <span className="font-semibold">{pickupCityName}</span>. Outstation trips are strictly for travel to another city.
                </p>
                <p className="text-xs text-amber-800 mt-1 leading-relaxed">
                  For local travel within <span className="font-semibold">{pickupCityName}</span>, please book an <strong>Hourly</strong> ride instead.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-amber-200/60">
              <button
                type="button"
                onClick={() => navigate('/user/book/outstation/variants')}
                className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold shadow-sm transition"
              >
                Change destination
              </button>
              <button
                type="button"
                onClick={() => {
                  useBookingDraftStore.getState().setServiceType(SERVICE_TYPES.HOURLY);
                  navigate('/user/book/hourly/type');
                }}
                className="px-3 py-1.5 rounded-xl bg-white border border-amber-300 hover:bg-amber-100/50 text-amber-900 text-xs font-semibold transition"
              >
                Switch to Hourly
              </button>
            </div>
          </div>
        )}

        {isOutOfCityHourlyBlocked && (
          <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 space-y-3">
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
              <div className="flex-1 min-w-0">
                <h4 className="text-sm font-bold text-amber-900">
                  Out-of-City Dropoff Not Allowed for Hourly
                </h4>
                <p className="text-xs text-amber-800 mt-1 leading-relaxed">
                  Hourly bookings are strictly for local travel within <span className="font-semibold">{pickupCityName}</span>. The selected dropoff is in another city.
                </p>
                <p className="text-xs text-amber-800 mt-1 leading-relaxed">
                  For travel outside <span className="font-semibold">{pickupCityName}</span>, please book an <strong>Outstation</strong> ride instead.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-amber-200/60">
              <button
                type="button"
                onClick={() => {
                  // The type page sets the pickup time and trip type; the
                  // variants page can't continue without them.
                  navigate('/user/book/outstation/type');
                }}
                className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold shadow-sm transition"
              >
                Switch to Outstation
              </button>
              <button
                type="button"
                onClick={() => navigate('/user/book/hourly/details')}
                className="px-3 py-1.5 rounded-xl bg-white border border-amber-300 hover:bg-amber-100/50 text-amber-900 text-xs font-semibold transition"
              >
                Change Dropoff
              </button>
            </div>
          </div>
        )}

        <TripSummary
          draft={draft}
          car={selectedCar}
          onEditCar={() => setCarEditOpen(true)}
          onEditPickup={handleEditPickup}
        />
        {/*
          Outstation: two independent toggles for the driver's food
          and stay arrangements. Each one patches its own
          `needsFood` / `needsStay` flag on the draft, which is the
          exact key `useFareEstimate` keys off — so the next
          `/auth/bookings/estimate` call (debounced ~250 ms) reflects
          the new choice and the fare card + pay CTA both update.
        */}
        {isOutstation && (
          <FoodStayCard
            foodProvided={foodProvided}
            stayProvided={stayProvided}
            foodAllowancePerDay={foodAllowancePerDay}
            stayAllowancePerNight={stayAllowancePerNight}
            legacyAllowancePerNight={legacyAllowancePerNight}
            days={tripDays}
            nights={tripNights}
            onFoodChange={handleFoodToggle}
            onStayChange={handleStayToggle}
          />
        )}
        
        <OfflineTipSelector value={offlineTip} onChange={setOfflineTip} />

        <FareCard estimate={estimate} estimating={estimating} error={estimateError} extraTip={offlineTip} />
        <FareNotices estimate={estimate} />
        {isOutstation ? (
          <OutstationCancellationPolicySummary
            policy={estimate?.cancellationPolicy?.outstation}
            dailyRate={Number(estimate?.fareBreakdown?.dailyRate) || 0}
          />
        ) : isHourly ? (
          <HourlyCancellationPolicySummary
            policy={estimate?.cancellationPolicy?.hourly}
          />
        ) : null}
        {isHourly && foodRequired && (
          <FoodAcknowledgement
            thresholdHours={Number(
              estimate?.extrasConfig?.foodAllowance?.thresholdHours || 0,
            )}
            checked={foodAcknowledged}
            onChange={(v) => setHourly({ foodAcknowledged: v })}
          />
        )}
        <div className="rounded-3xl border border-border-light bg-white p-4 shadow-sm">
          <p className="text-sm font-bold text-text mb-3">Payment Method</p>
          <div className={`grid ${isMonthly ? 'grid-cols-2' : 'grid-cols-3'} gap-2`}>
            {[
              { id: 'wallet', label: 'Wallet', icon: WalletIcon },
              { id: 'cash', label: 'Cash', icon: HandCoins },
              { id: 'online', label: 'Online', icon: CreditCard },
            ]
              .filter(({ id }) => !(isMonthly && id === 'cash'))
              .map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setPaymentMethod(id)}
                className={`relative flex flex-col items-center justify-center p-3 rounded-2xl border transition-all ${
                  paymentMethod === id
                    ? 'border-primary bg-primary/5 text-primary'
                    : 'border-border bg-bg text-text-muted hover:border-primary/30 hover:bg-bg/50'
                }`}
              >
                <Icon className="w-5 h-5 mb-1.5" />
                <span className="text-xs font-semibold">{label}</span>
                {paymentMethod === id && (
                  <div className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-primary" />
                )}
              </button>
            ))}
          </div>
        </div>

        {paymentMethod === 'wallet' && (
          <WalletBalanceCard
            balance={balance}
            available={available}
            heldElsewhere={heldElsewhere}
            fareTotal={fareTotal}
            bufferRupees={bufferRupees}
            total={total}
            shortBy={Math.max(0, total - available)}
            loading={estimating}
            onAddMoney={() => {
              setShortfall(Math.max(0, total - available));
              setTopupOpen(true);
            }}
          />
        )}

        {paymentMethod === 'online' && (
          <div className="rounded-3xl border border-border-light bg-white p-5 shadow-sm space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-primary/10 flex items-center justify-center">
                <ShieldCheck className="w-5 h-5 text-primary" />
              </div>
              <div>
                <p className="text-sm font-bold text-text">Secure Online Payment</p>
                <p className="text-[11px] text-text-muted">Powered by Razorpay</p>
              </div>
            </div>
            <div className="space-y-2 text-xs text-text-muted">
              {[
                { icon: '📱', label: 'UPI', sub: 'Google Pay, PhonePe, Paytm & more' },
                { icon: '💳', label: 'Credit / Debit Card', sub: 'Visa, Mastercard, RuPay' },
                { icon: '🏦', label: 'Bank Account', sub: 'Netbanking, IMPS, NEFT' },
              ].map(({ icon, label, sub }) => (
                <div key={label} className="flex items-center gap-3 px-3 py-2.5 rounded-xl bg-slate-50 border border-border-light">
                  <span className="text-base">{icon}</span>
                  <div>
                    <p className="text-xs font-semibold text-text">{label}</p>
                    <p className="text-[10px] text-text-muted">{sub}</p>
                  </div>
                </div>
              ))}
            </div>
            <div className="flex items-center justify-center gap-2 text-[11px] text-emerald-600 font-medium border-t border-border-light pt-3">
              <ShieldCheck className="w-3.5 h-3.5" />
              256-bit SSL encrypted. Razorpay certified.
            </div>
          </div>
        )}

        {paymentMethod === 'wallet' && (
          <p className="text-[11px] text-text-muted text-center">
            The fare is held in your wallet. If no driver is found you get a
            full refund right back to your wallet.
          </p>
        )}
      </div>

      {/* Sticky footer — pay CTA (with the running total) is always
          reachable without scrolling. */}
      <div className="sticky bottom-0 z-30 bg-white border-t border-border-light px-4 py-3 shadow-[0_-4px_12px_-8px_rgba(0,0,0,0.15)] space-y-2">
        <div className="flex items-center justify-center gap-1.5 text-[11px] text-emerald-600 font-medium bg-emerald-50 py-1.5 px-3 rounded-xl border border-emerald-200">
          <ShieldCheck className="w-3.5 h-3.5" />
          No upfront payment required • Pay estimated ₹{total || 0} at end of trip
        </div>
        <Button
          fullWidth
          icon={CheckCircle2}
          loading={submitting}
          disabled={!estimate || estimating || total <= 0 || foodGateUnmet || isInCityOutstationBlocked || isOutOfCityHourlyBlocked}
          onClick={handlePay}
        >
          {isInCityOutstationBlocked
            ? 'Destination must be in another city'
            : isOutOfCityHourlyBlocked
              ? 'Dropoff must be within city'
              : !total
                ? 'Calculating fare\u2026'
                : foodGateUnmet
                  ? 'Confirm driver\u2019s meal to continue'
                  : 'Confirm Booking'}
        </Button>
      </div>

      <TopupSheet
        open={topupOpen}
        onClose={() => setTopupOpen(false)}
        suggestedAmount={shortfall}
        title="Top up to confirm booking"
        subtitle={
          shortfall > 0
            ? `You need ₹${Math.round(shortfall)} more to pay this booking.`
            : null
        }
        onSuccess={handleTopupSuccess}
      />

      {/* Edit car bottom-sheet */}
      <EditCarSheet
        open={carEditOpen}
        cars={allCars}
        selectedCarId={draft.carId}
        onClose={() => setCarEditOpen(false)}
        onSelect={(carId) => {
          setCarId(carId);
          setCarEditOpen(false);
        }}
      />

      {/* Pickup time / hours change confirmation — hourly only. */}
      <PickupTimeConfirmDialog
        open={pickupEditOpen}
        onClose={() => setPickupEditOpen(false)}
        onConfirm={() => {
          setPickupEditOpen(false);
          navigate('/user/book/hourly/type');
        }}
      />

      {/* Outstation in-place pickup time edit. Lets the customer
          adjust the pickup/return without bouncing back through the
          full flow — the scheduled-ride confirm dialog above would
          land them on the hourly type page, which doesn't make
          sense for outstation. */}
      <OutstationPickupEditDialog
        open={outstationPickupEditOpen}
        initialPickupAt={
          draft.outstation?.pickupAt || draft.outstation?.startDate || null
        }
        initialReturnAt={
          draft.outstation?.expectedReturnAt
            || draft.outstation?.endDate
            || null
        }
        minPickupDate={minPickupDate}
        minLeadHours={minLeadHours}
        tripType={draft.outstation?.tripType}
        estimatedDurationMinutes={draft.outstation?.estimatedDurationMinutes || 0}
        onClose={() => setOutstationPickupEditOpen(false)}
        onSave={handleOutstationPickupSave}
      />

      {/* Conflict / validation error modal */}
      <ConflictErrorDialog
        error={conflictError}
        onClose={() => setConflictError(null)}
        onChangeCar={() => {
          setConflictError(null);
          setCarEditOpen(true);
        }}
        onChangePickup={() => {
          setConflictError(null);
          if (isOutstation) {
            setOutstationPickupEditOpen(true);
          } else {
            setPickupEditOpen(true);
          }
        }}
      />

      {/* Outstation: toll & parking are paid by the customer directly
          to the driver during the trip — surfaced as an explicit
          acknowledgement before we kick off the booking creation. */}
      <TollParkingAckDialog
        open={tollAckOpen}
        submitting={submitting}
        onAccept={handleTollAcknowledged}
        onCancel={() => setTollAckOpen(false)}
      />
    </div>
  );
};

/* ------------------------------------------------------------------ */

/**
 * Rich wallet balance card with a live "balance vs fare" progress bar
 * so the customer can see at a glance whether they're funded for this
 * booking. Switches between two visual states:
 *
 *   funded     gradient slate card · big checkmark · "Ready to pay"
 *   short      cream/amber card    · clear shortfall callout · CTA
 */
function WalletBalanceCard({
  balance,
  available,
  heldElsewhere,
  fareTotal,
  bufferRupees,
  total,
  shortBy,
  loading,
  onAddMoney,
}) {
  const enough = total > 0 && available >= total;
  const pct =
    total > 0 ? Math.min(100, Math.round((available / total) * 100)) : 0;
  const fmt = (n) =>
    `\u20B9${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

  if (enough) {
    return (
      <div className="rounded-3xl overflow-hidden bg-gradient-to-br from-slate-900 to-slate-800 text-white p-4 shadow-sm">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] uppercase tracking-wide text-white/60">
              Wallet balance
            </p>
            <p className="text-2xl font-bold mt-1">{fmt(balance)}</p>
            {heldElsewhere > 0 && (
              <p className="text-[10px] text-white/60 mt-0.5">
                {fmt(heldElsewhere)} locked in active bookings · {fmt(available)} available
              </p>
            )}
          </div>
          <div className="w-10 h-10 rounded-2xl bg-emerald-400/20 text-emerald-300 flex items-center justify-center shrink-0">
            <CheckCircle2 className="w-5 h-5" />
          </div>
        </div>
        <div className="mt-4 space-y-1 text-[12px] text-white/80">
          <div className="flex items-center justify-between">
            <span>Charged from wallet</span>
            <strong className="text-white">{fmt(fareTotal)}</strong>
          </div>
          {bufferRupees > 0 && (
            <div className="flex items-center justify-between">
              <span>Reserved for waiting (refundable)</span>
              <strong className="text-white">{fmt(bufferRupees)}</strong>
            </div>
          )}
          <div className="pt-1 flex items-center justify-between border-t border-white/10 mt-2">
            <span className="font-semibold text-white">Wallet needed</span>
            <span className="inline-flex items-center gap-1 text-emerald-300 font-semibold">
              <ShieldCheck className="w-3.5 h-3.5" /> {fmt(total)}
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-3xl overflow-hidden border border-amber-200 bg-gradient-to-br from-amber-50 to-white p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] uppercase tracking-wide text-amber-800/80">
            Wallet balance
          </p>
          <p className="text-2xl font-bold text-text mt-1">{fmt(balance)}</p>
          <p className="text-[11px] text-text-muted mt-0.5">
            {heldElsewhere > 0
              ? `${fmt(heldElsewhere)} locked elsewhere \u00B7 ${fmt(available)} available`
              : `You need ${fmt(total)} to book this ride`}{' '}
            {loading ? <span className="text-text-muted">…</span> : null}
          </p>
        </div>
        <div className="w-10 h-10 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
          <WalletIcon className="w-5 h-5" />
        </div>
      </div>

      {total > 0 && bufferRupees > 0 && (
        <div className="mt-3 rounded-2xl bg-white/60 border border-amber-200 px-3 py-2 text-[11px] text-text-secondary space-y-0.5">
          <div className="flex items-center justify-between">
            <span>Fare (charged now)</span>
            <strong className="text-text">{fmt(fareTotal)}</strong>
          </div>
          <div className="flex items-center justify-between">
            <span>Waiting reserve (held in wallet)</span>
            <strong className="text-text">{fmt(bufferRupees)}</strong>
          </div>
        </div>
      )}

      {total > 0 && (
        <div className="mt-3">
          <div className="h-1.5 rounded-full bg-amber-100 overflow-hidden">
            <div
              className="h-full bg-amber-500 transition-[width] duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="mt-1 flex justify-between text-[10px] text-amber-800/80 font-medium">
            <span>{pct}% covered</span>
            <span>100%</span>
          </div>
        </div>
      )}

      {total > 0 && (
        <div className="mt-3 rounded-2xl bg-white border border-amber-200 p-3 flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
            <AlertTriangle className="w-4 h-4" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-bold text-text">
              You need {fmt(shortBy)} more in your wallet
            </p>
            <p className="text-[11px] text-text-muted">
              Top up now &mdash; we&apos;ll retry your booking automatically.
            </p>
          </div>
          <button
            type="button"
            onClick={onAddMoney}
            className="inline-flex items-center gap-1 px-3 h-9 rounded-xl bg-primary text-white text-xs font-semibold shadow-sm hover:bg-primary-dark transition shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Add {fmt(Math.round(shortBy))}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Informational chips rendered between the fare and wallet cards.
 *
 * Food acknowledgement for hourly bookings is rendered as a separate
 * mandatory checkbox (see {@link FoodAcknowledgement}) — it can't be a
 * passive notice because the customer has to opt in. The chip here is
 * only used for outstation, where the food allowance is billed and the
 * customer just needs a heads-up that a charge is included.
 *
 *   - "Driver food allowance included" (outstation only)
 *   - "Night charge included" when the ride hours overlap the configured
 *     night window OR cross the night-charge duration threshold.
 */
function FareNotices({ estimate }) {
  const bd = estimate?.fareBreakdown || {};
  const serviceType = estimate?.serviceType;
  const isOutstationFood =
    serviceType === SERVICE_TYPES.OUTSTATION && Number(bd.foodAllowance) > 0;
  const nightTriggered = !!bd.nightChargeTriggered && Number(bd.nightCharge) > 0;
  if (!isOutstationFood && !nightTriggered) return null;

  return (
    <div className="space-y-2">
      {isOutstationFood && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3 flex items-start gap-3">
          <div className="w-9 h-9 rounded-xl bg-amber-100 flex items-center justify-center shrink-0">
            <Utensils className="w-4 h-4 text-amber-700" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-bold text-amber-900">
              {`Driver food allowance included (\u20B9${bd.foodAllowance})`}
            </p>
            <p className="text-[12px] text-amber-800 leading-snug mt-0.5">
              Toggle &ldquo;I&apos;ll arrange the driver&apos;s meals&rdquo;
              above to remove this from the fare.
            </p>
          </div>
        </div>
      )}
      {nightTriggered && (
        <div className="rounded-2xl border border-indigo-200 bg-indigo-50 p-3 flex items-start gap-3">
          <div className="w-9 h-9 rounded-xl bg-indigo-100 flex items-center justify-center shrink-0">
            <Moon className="w-4 h-4 text-indigo-700" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-bold text-indigo-900">
              {`Night charge applied (\u20B9${bd.nightCharge})`}
            </p>
            <p className="text-[12px] text-indigo-800 leading-snug mt-0.5">
              Your booking covers night hours. The night charge is already
              included in the fare above.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Mandatory acknowledgement for hourly bookings that cross the food
 * threshold. Mirrors the slab-page checkbox so the customer can also
 * tick it here if they jumped straight in. Blocks the Pay CTA until
 * checked — see `foodGateUnmet` in the parent.
 */
function FoodAcknowledgement({ thresholdHours, checked, onChange }) {
  return (
    <label
      className={`rounded-2xl border p-3 flex items-start gap-3 cursor-pointer transition ${checked
          ? 'border-emerald-200 bg-emerald-50'
          : 'border-amber-300 bg-amber-50'
        }`}
    >
      <div
        className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${checked
            ? 'bg-emerald-100 text-emerald-700'
            : 'bg-amber-100 text-amber-700'
          }`}
      >
        <Utensils className="w-4 h-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p
            className={`text-sm font-bold ${checked ? 'text-emerald-900' : 'text-amber-900'
              }`}
          >
            I&apos;ll arrange the driver&apos;s meal
          </p>
          {!checked && (
            <span className="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-amber-200 text-amber-900">
              Required
            </span>
          )}
        </div>
        <p
          className={`text-[12px] leading-snug mt-0.5 ${checked ? 'text-emerald-800' : 'text-amber-800'
            }`}
        >
          Bookings of {thresholdHours || 'this length'} hours or more cross
          meal time. We don&apos;t add a food charge to your fare &mdash;
          please confirm you&apos;ll feed the driver during the trip.
        </p>
      </div>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(!!e.target.checked)}
        className="mt-1 w-4 h-4 accent-emerald-600 shrink-0"
        aria-label="Confirm you will arrange the driver's meal"
      />
    </label>
  );
}

function TripSummary({ draft, car, onEditCar, onEditPickup }) {
  const isHourly = draft.serviceType === SERVICE_TYPES.HOURLY;
  const isMonthly = draft.serviceType === SERVICE_TYPES.MONTHLY;
  const schedule = isHourly
    ? draft.hourly?.scheduledStartAt
    : isMonthly
      ? draft.monthly?.startDate
      : draft.outstation?.pickupAt || draft.outstation?.startDate;
  const expectedReturn =
    draft.outstation?.expectedReturnAt || draft.outstation?.endDate || draft.monthly?.endDate;
  const dropAddress = draft.dropoff?.address || draft.outstation?.destinationAddress;

  return (
    <Card>
      <div className="space-y-4">
        {/* Pickup address */}
        <div className="flex gap-3">
          <div className="flex flex-col items-center gap-1 pt-1">
            <CircleDot className="w-4 h-4 text-success" />
            {((!isHourly && dropAddress) || (isHourly && draft.hourly?.tripType === TRIP_TYPE.ONE_WAY && draft.dropoff?.address)) && (
              <>
                <div className="w-0.5 h-8 bg-gray-200" />
                <MapPin className="w-4 h-4 text-danger" />
              </>
            )}
          </div>
          <div className="flex-1 min-w-0">
            <div>
              <p className="text-xs text-text-muted">Pickup</p>
              <p className="text-sm font-medium text-text break-words">
                {draft.pickup?.address}
              </p>
            </div>
            {((!isHourly && !isMonthly && dropAddress) || (isHourly && draft.hourly?.tripType === TRIP_TYPE.ONE_WAY && draft.dropoff?.address)) && (
              <div className="mt-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-text-muted">Destination</p>
                  {isHourly && draft.hourly?.estimatedKm > 0 && (
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-gray-100 text-text shrink-0">
                      ~{draft.hourly.estimatedKm} km
                    </span>
                  )}
                  {!isHourly && !isMonthly && draft.outstation?.estimatedKm > 0 && (
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-gray-100 text-text shrink-0">
                      ~{draft.outstation.estimatedKm} km
                    </span>
                  )}
                </div>
                <p className="text-sm font-medium text-text break-words">
                  {isHourly ? draft.dropoff?.address : dropAddress}
                </p>
                {!isHourly && !isMonthly && (
                  <p className="text-[11px] text-text-muted mt-0.5">
                    {draft.outstation?.tripType === TRIP_TYPE.ONE_WAY
                      ? 'One way trip — drop at destination.'
                      : 'Round trip — we drop you back at the pickup.'}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Car row — with edit button */}
        {car && (
          <>
            <div className="h-px bg-border-light" />
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-xl bg-gray-100 overflow-hidden flex items-center justify-center shrink-0">
                {car.image ? (
                  <img src={car.image} alt="" className="w-full h-full object-cover" />
                ) : (
                  <Car className="w-5 h-5 text-text-muted" />
                )}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-xs text-text-muted">Your car</p>
                <p className="text-sm font-semibold text-text truncate">
                  {getCarBrandName(car)} · {getCarModelName(car)}
                </p>
                <p className="text-[11px] font-mono text-text-secondary">
                  {car.vehicleNumber}
                </p>
              </div>
              {onEditCar && (
                <button
                  type="button"
                  onClick={onEditCar}
                  className="flex-shrink-0 inline-flex items-center gap-1.5 px-3 h-8 rounded-xl border border-border bg-gray-50 hover:bg-primary/5 hover:border-primary/30 text-text-muted hover:text-primary text-[11px] font-semibold transition"
                >
                  <Pencil className="w-3 h-3" />
                  Edit
                </button>
              )}
            </div>
          </>
        )}

        <div className="h-px bg-border-light" />

        {/* Schedule / duration grid — with edit button for hourly */}
        <div className="flex items-start gap-2">
          <div className="flex-1 grid grid-cols-2 gap-3">
            <FactRow
              icon={Calendar}
              label={isHourly ? 'Pickup time' : isMonthly ? 'Start Date' : 'Pickup'}
              value={formatPickupDateTime(schedule)}
            />
            {!isHourly && (
              <FactRow
                icon={Calendar}
                label={
                  isMonthly
                    ? 'End Date'
                    : draft.outstation?.tripType === TRIP_TYPE.ONE_WAY
                      ? 'Estimated arrival'
                      : 'Expected return'
                }
                value={formatPickupDateTime(expectedReturn)}
              />
            )}
            <FactRow
              icon={Clock}
              label={isHourly ? 'Duration' : isMonthly ? 'Daily hours' : 'Days \u00b7 nights'}
              value={
                isHourly
                  ? `${draft.hourly?.durationHours || 0} h`
                  : isMonthly
                  ? `${draft.monthly?.workingHoursPerDay || 0} hrs/day`
                  : `${draft.outstation?.days || 1} day${(draft.outstation?.days || 1) === 1 ? '' : 's'} \u00b7 ${draft.outstation?.nights || 0} night${(draft.outstation?.nights || 0) === 1 ? '' : 's'}`
              }
            />
            <FactRow icon={Car} label="Service" value={SERVICE_TYPE_LABELS[draft.serviceType]} />
            {!isHourly && !isMonthly && (
              <FactRow
                icon={HandCoins}
                label="Driver food & stay"
                value={
                  draft.outstation?.needsFood === true
                    && draft.outstation?.needsStay === true
                    ? 'Arranged by customer (no allowance)'
                    : 'Allowance billed per night'
                }
              />
            )}
            {isMonthly && (
              <FactRow
                icon={Utensils}
                label="Driver lunch"
                value={draft.monthly?.includeLunch ? 'Included' : 'Not included'}
              />
            )}
          </div>
          {onEditPickup && (
            <button
              type="button"
              onClick={onEditPickup}
              className="flex-shrink-0 mt-0.5 inline-flex items-center gap-1.5 px-3 h-8 rounded-xl border border-border bg-gray-50 hover:bg-primary/5 hover:border-primary/30 text-text-muted hover:text-primary text-[11px] font-semibold transition"
            >
              <Pencil className="w-3 h-3" />
              Edit
            </button>
          )}
        </div>
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* Edit Car Sheet                                                       */
/* ------------------------------------------------------------------ */

function EditCarSheet({ open, cars, selectedCarId, onClose, onSelect }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end justify-center">
      <div
        className="bg-white w-full max-w-lg rounded-t-3xl shadow-2xl animate-fade-in-up max-h-[80dvh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 pt-5 pb-3 border-b border-border-light">
          <div>
            <p className="text-base font-bold text-text">Select a car</p>
            <p className="text-xs text-text-muted mt-0.5">Choose which car the driver will manage</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-xl bg-gray-100 hover:bg-gray-200 flex items-center justify-center transition"
          >
            <X className="w-4 h-4 text-text-muted" />
          </button>
        </div>

        {/* Car list */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2">
          {cars.length === 0 && (
            <p className="text-sm text-text-muted text-center py-8">No cars found.</p>
          )}
          {cars.map((c) => {
            const isActive = c._id === selectedCarId;
            return (
              <button
                key={c._id}
                type="button"
                onClick={() => onSelect(c._id)}
                className={`w-full flex items-center gap-3 rounded-2xl border p-3 text-left transition ${
                  isActive
                    ? 'border-primary bg-primary/5'
                    : 'border-border bg-white hover:bg-gray-50'
                }`}
              >
                {/* Car thumbnail */}
                <div className="w-12 h-12 rounded-xl bg-gray-100 overflow-hidden flex items-center justify-center shrink-0">
                  {c.image ? (
                    <img src={c.image} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <Car className="w-5 h-5 text-text-muted" />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold text-text truncate">
                    {getCarBrandName(c)} · {getCarModelName(c)}
                  </p>
                  <p className="text-[11px] font-mono text-text-secondary">{c.vehicleNumber}</p>
                </div>
                {/* Active check */}
                <div
                  className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 transition ${
                    isActive ? 'border-primary bg-primary' : 'border-gray-300'
                  }`}
                >
                  {isActive && <CheckCircle2 className="w-3 h-3 text-white" />}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Pickup Time Confirm Dialog                                           */
/* ------------------------------------------------------------------ */

function PickupTimeConfirmDialog({ open, onClose, onConfirm }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-4">
      <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl animate-fade-in-up">
        <div className="flex items-start gap-3 mb-4">
          <div className="w-11 h-11 rounded-2xl bg-amber-100 flex items-center justify-center shrink-0">
            <CalendarClock className="w-5 h-5 text-amber-700" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-base font-bold text-text">Change pickup time or hours?</p>
            <p className="text-sm text-text-secondary mt-1 leading-snug">
              You'll be taken back to select a new booking type, pickup time, and duration. Your
              current pickup location and car will be kept.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-xl hover:bg-gray-100 text-text-muted shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="space-y-2 mt-2">
          <button
            type="button"
            onClick={onConfirm}
            className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-primary text-white font-semibold py-3 text-sm hover:bg-primary-dark transition"
          >
            <CalendarClock className="w-4 h-4" />
            Yes, change it
          </button>
          <button
            type="button"
            onClick={onClose}
            className="w-full inline-flex items-center justify-center rounded-2xl border border-border bg-white text-text font-semibold py-3 text-sm hover:bg-gray-50 transition"
          >
            Keep current time
          </button>
        </div>
      </div>
    </div>
  );
}

function FactRow({ icon: Icon, label, value }) {
  return (
    <div className="flex items-start gap-2 min-w-0">
      <Icon className="w-4 h-4 text-text-muted shrink-0 mt-0.5" />
      <div className="min-w-0">
        <p className="text-[10px] text-text-muted">{label}</p>
        <p className="text-xs font-medium text-text truncate">{value}</p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Outstation pickup edit dialog                                        */
/* ------------------------------------------------------------------ */

/**
 * In-place editor for the outstation pickup + expected-return times.
 * Uses the shared `DateTimePickerField` so the popup matches the look
 * of the original picker on the duration/variant pages, and enforces
 * the same admin-configured lead-time floor (`minPickupDate`) so the
 * backend's 422 check is never hit from this flow.
 *
 * Local state is reset every time the dialog opens (`open` key)
 * because the customer might cancel and reopen — we don't want stale
 * half-edits to leak across opens. Save is disabled until both fields
 * are populated and `return > pickup`.
 */
function OutstationPickupEditDialog({
  open,
  initialPickupAt,
  initialReturnAt,
  minPickupDate,
  minLeadHours,
  tripType,
  estimatedDurationMinutes = 0,
  onClose,
  onSave,
}) {
  if (!open) return null;
  return (
    <OutstationPickupEditDialogBody
      initialPickupAt={initialPickupAt}
      initialReturnAt={initialReturnAt}
      minPickupDate={minPickupDate}
      minLeadHours={minLeadHours}
      tripType={tripType}
      estimatedDurationMinutes={estimatedDurationMinutes}
      onClose={onClose}
      onSave={onSave}
    />
  );
}

function OutstationPickupEditDialogBody({
  initialPickupAt,
  initialReturnAt,
  minPickupDate,
  minLeadHours,
  tripType,
  estimatedDurationMinutes = 0,
  onClose,
  onSave,
}) {
  // Seed once per mount via lazy initialisers — the wrapper unmounts
  // this body on close so re-opening starts fresh from the latest
  // draft values. Keeps `useEffect` + setState off the hot path.
  const [pickupAt, setPickupAt] = useState(() =>
    sanitisePickup(initialPickupAt, minPickupDate),
  );
  const [expectedReturnAt, setExpectedReturnAt] = useState(() => {
    if (tripType === 'one_way') return null;
    const safePickup = sanitisePickup(initialPickupAt, minPickupDate);
    return sanitiseReturn(initialReturnAt, safePickup);
  });

  // Derive the return floor from the picked pickup so the return
  // picker never lets the customer choose a same-or-earlier moment.
  // Add a 30-min buffer so the floor matches what the backend treats
  // as a "real" outstation booking (anything shorter rounds to the
  // same calendar day → 1 day, 0 night).
  const minReturnDate = useMemo(() => {
    if (!pickupAt) return minPickupDate;
    const base = new Date(pickupAt);
    if (Number.isNaN(base.getTime())) return minPickupDate;
    return new Date(base.getTime() + 30 * 60 * 1000);
  }, [pickupAt, minPickupDate]);

  // Trip preview to give the customer a sense of what the change does
  // before they commit. Mirrors the formula used downstream on save.
  const previewDuration = useMemo(() => {
    if (tripType === 'one_way') {
      return computeOutstationOneWayDuration(estimatedDurationMinutes, pickupAt);
    }
    return computeOutstationDuration(pickupAt, expectedReturnAt);
  }, [pickupAt, expectedReturnAt, tripType, estimatedDurationMinutes]);

  const handlePickupChange = (iso) => {
    setPickupAt(iso);
    // If the existing return is now earlier than (or equal to) the new
    // pickup, clear it so the customer has to re-pick — keeps us out
    // of an invalid state on save.
    if (iso && expectedReturnAt) {
      const newPickupMs = new Date(iso).getTime();
      const currentReturnMs = new Date(expectedReturnAt).getTime();
      if (
        Number.isFinite(newPickupMs)
        && Number.isFinite(currentReturnMs)
        && currentReturnMs <= newPickupMs
      ) {
        setExpectedReturnAt(null);
      }
    }
  };

  const canSave =
    !!pickupAt &&
    (tripType === 'one_way' ? true : !!expectedReturnAt) &&
    previewDuration.days >= 1;

  // Lead-time banner: surfaces the EXACT earliest pickup the admin's
  // `MIN_SCHEDULED_LEAD_HOURS` allows, so the customer doesn't have to
  // mentally translate "2 hours from now" into a clock time. Hidden
  // when lead time is zero (no useful floor to show).
  const earliestPickupLabel = useMemo(() => {
    if (!minPickupDate || !(minPickupDate instanceof Date)) return null;
    if (Number.isNaN(minPickupDate.getTime())) return null;
    return formatPickupDateTime(minPickupDate);
  }, [minPickupDate]);

  return (
    // Mobile: full-width bottom sheet anchored to the bottom of the
    // viewport. Desktop (≥ sm): centered floating card with a wider
    // safety margin. The `flex` + `items-end sm:items-center` pair
    // does the heavy lifting; we drop the outer padding entirely on
    // mobile so the sheet stretches edge-to-edge.
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4">
      <div className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl shadow-2xl animate-fade-in-up max-h-[92dvh] sm:max-h-[90dvh] flex flex-col">
        {/* Drag-handle: a thin pill that hints "swipe-down to dismiss"
            on mobile. Hidden on desktop where the floating card
            already reads as a modal. */}
        <div className="flex justify-center pt-3 pb-1 sm:hidden">
          <div className="w-10 h-1 rounded-full bg-gray-300" />
        </div>

        {/* Header — stays pinned to the top of the sheet so the title
            is always visible while the body scrolls on short
            viewports. */}
        <div className="flex items-start gap-3 px-5 sm:px-6 pt-2 sm:pt-6 pb-4 border-b border-border-light shrink-0">
          <div className="w-11 h-11 rounded-2xl bg-amber-100 flex items-center justify-center shrink-0">
            <CalendarClock className="w-5 h-5 text-amber-700" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-base font-bold text-text">
              Change pickup &amp; return
            </p>
            <p className="text-xs sm:text-sm text-text-secondary mt-1 leading-snug">
              Pick a new pickup time and the day you&rsquo;d like to be
              dropped back. Your pickup location and car stay the same.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-xl hover:bg-gray-100 text-text-muted shrink-0"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable body so day chips, time slots, and the new-trip
            preview never push the action buttons off-screen on short
            phones. */}
        <div className="flex-1 overflow-y-auto px-5 sm:px-6 py-4 space-y-3">
          {/* Lead-time floor banner — shows the EXACT earliest pickup
              moment so the customer doesn't have to compute
              "now + N hours" themselves. The picker below independently
              enforces the same floor by disabling any day/slot earlier
              than this moment. */}
          {minLeadHours > 0 && earliestPickupLabel && (
            <div className="rounded-xl bg-amber-50 border border-amber-200 px-3 py-2 flex items-start gap-2">
              <Clock className="w-4 h-4 text-amber-700 mt-0.5 shrink-0" />
              <p className="text-[12px] leading-snug text-amber-900">
                <strong className="font-semibold">
                  Earliest pickup: {earliestPickupLabel}.
                </strong>{' '}
                We need at least {formatLeadHours(minLeadHours)} between
                booking and pickup so a driver can be assigned.
              </p>
            </div>
          )}

          <DateTimePickerField
            label="Pickup date & time"
            icon={CalendarClock}
            value={pickupAt}
            onChange={handlePickupChange}
            minDate={minPickupDate}
            placeholder="Tap to choose pickup"
            sheetTitle="Pickup date & time"
          />

          {tripType !== 'one_way' && (
            <DateTimePickerField
              label="Expected return"
              icon={CalendarClock}
              value={expectedReturnAt}
              onChange={setExpectedReturnAt}
              minDate={minReturnDate}
              disabled={!pickupAt}
              placeholder={
                pickupAt ? 'Tap to choose return' : 'Pick a pickup first'
              }
              helper={
                pickupAt
                  ? 'Round trip \u2014 the driver brings you back here on this date.'
                  : undefined
              }
              sheetTitle="Expected return"
            />
          )}

          {pickupAt && (tripType === 'one_way' || expectedReturnAt) && (
            <div className="rounded-xl bg-bg px-3 py-2 flex items-center justify-between">
              <span className="text-xs text-text-muted">New trip length</span>
              <span className="text-sm font-bold text-text">
                {previewDuration.days} day
                {previewDuration.days === 1 ? '' : 's'} {'\u00b7'}{' '}
                {previewDuration.nights} night
                {previewDuration.nights === 1 ? '' : 's'}
              </span>
            </div>
          )}
        </div>

        {/* Sticky footer keeps the Save/Cancel buttons in reach on
            small phones regardless of body scroll position. */}
        <div className="px-5 sm:px-6 pt-3 pb-5 sm:pb-6 border-t border-border-light shrink-0 space-y-2 bg-white">
          <Button
            fullWidth
            disabled={!canSave}
            onClick={() => onSave({ pickupAt, expectedReturnAt })}
          >
            Save new time
          </Button>
          <button
            type="button"
            onClick={onClose}
            className="w-full inline-flex items-center justify-center rounded-2xl border border-border bg-white text-text font-semibold py-3 text-sm hover:bg-gray-50 transition"
          >
            Keep current time
          </button>
        </div>
      </div>
    </div>
  );
}

function sanitisePickup(raw, minDate) {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  if (minDate && d.getTime() < minDate.getTime()) return null;
  return d.toISOString();
}

function sanitiseReturn(raw, pickupIso) {
  if (!raw || !pickupIso) return null;
  const r = new Date(raw);
  const p = new Date(pickupIso);
  if (Number.isNaN(r.getTime()) || Number.isNaN(p.getTime())) return null;
  if (r.getTime() <= p.getTime()) return null;
  return r.toISOString();
}

/**
 * Mirror of the `formatLeadHours` helper used on the variant / duration
 * pages — whole hours stay plain ("2 hours"); fractional ones drop to
 * minutes ("90 minutes") so the customer doesn't see "1.5 hours" which
 * reads awkwardly in this tight dialog.
 */
function formatLeadHours(hours) {
  const safe = Math.max(0, Number(hours) || 0);
  if (safe === 0) return 'a moment';
  if (Number.isInteger(safe)) {
    return `${safe} hour${safe === 1 ? '' : 's'}`;
  }
  const totalMinutes = Math.round(safe * 60);
  if (totalMinutes < 60) return `${totalMinutes} minutes`;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m === 0 ? `${h} hours` : `${h}h ${m}m`;
}

/* ------------------------------------------------------------------ */
/* Conflict Error Dialog                                                */
/* ------------------------------------------------------------------ */

/**
 * Shown when the server rejects the booking due to a car time-conflict
 * (409) or insufficient lead time (422). Surfaces a clear title,
 * the server's exact message, and two context-aware action buttons so
 * the user can fix the issue without hunting around the UI.
 *
 * `type === 'car'`  → primary CTA opens the car-picker sheet.
 * `type === 'time'` → primary CTA opens the pickup-time confirm dialog.
 */
function ConflictErrorDialog({ error, onClose, onChangeCar, onChangePickup }) {
  if (!error) return null;
  const isCar = error.type === 'car';
  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-4">
      <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl animate-fade-in-up">
        {/* Icon + title row */}
        <div className="flex items-start gap-3 mb-1">
          <div className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 ${isCar ? 'bg-red-100' : 'bg-amber-100'}`}>
            <AlertTriangle className={`w-5 h-5 ${isCar ? 'text-red-600' : 'text-amber-700'}`} />
          </div>
          <div className="flex-1 min-w-0 pt-0.5">
            <p className="text-base font-bold text-text">{error.title}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-xl hover:bg-gray-100 text-text-muted shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Message */}
        <p className="text-sm text-text-secondary leading-snug mb-5 pl-14">
          {error.message}
        </p>

        {/* Actions */}
        <div className="space-y-2">
          {isCar ? (
            <>
              <button
                type="button"
                onClick={onChangeCar}
                className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-primary text-white font-semibold py-3 text-sm hover:bg-primary-dark transition"
              >
                <Car className="w-4 h-4" />
                Change car
              </button>
              <button
                type="button"
                onClick={onChangePickup}
                className="w-full inline-flex items-center justify-center gap-2 rounded-2xl border border-border bg-white text-text font-semibold py-3 text-sm hover:bg-gray-50 transition"
              >
                <CalendarClock className="w-4 h-4" />
                Change pickup time instead
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onChangePickup}
                className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-primary text-white font-semibold py-3 text-sm hover:bg-primary-dark transition"
              >
                <CalendarClock className="w-4 h-4" />
                Change pickup time
              </button>
              <button
                type="button"
                onClick={onClose}
                className="w-full inline-flex items-center justify-center rounded-2xl border border-border bg-white text-text font-semibold py-3 text-sm hover:bg-gray-50 transition"
              >
                Stay on this page
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* FoodStayCard — outstation food + stay arrangement toggle             */
/* ------------------------------------------------------------------ */

/**
 * Two independent toggles — one for the driver's food (waived per
 * day) and one for the driver's stay (waived per night). Each row
 * shows the exact ₹X × N saving the customer gets by flipping it,
 * and the running summary line at the bottom totals what the
 * platform is currently adding to the fare.
 *
 * Legacy pricing docs that still use the combined `allowancePerNight`
 * waive the line only when BOTH flags are on — we still render two
 * toggles in that case but tell the customer they need both before
 * the allowance drops off.
 */
function FoodStayCard({
  foodProvided,
  stayProvided,
  foodAllowancePerDay = 0,
  stayAllowancePerNight = 0,
  legacyAllowancePerNight = 0,
  days = 0,
  nights = 0,
  onFoodChange,
  onStayChange,
}) {
  const hasSplit = foodAllowancePerDay > 0 || stayAllowancePerNight > 0;
  const useLegacy =
    !hasSplit && legacyAllowancePerNight > 0 && nights > 0;

  // Per-row charged amounts. In split mode each toggle independently
  // waives its own line; in legacy mode both toggles must be on or
  // the full combined allowance still applies.
  const foodChargedAmount = hasSplit
    ? (foodProvided ? 0 : foodAllowancePerDay * days)
    : 0;
  const stayChargedAmount = hasSplit
    ? (stayProvided ? 0 : stayAllowancePerNight * nights)
    : 0;
  const legacyChargedAmount = useLegacy
    ? ((foodProvided && stayProvided) ? 0 : legacyAllowancePerNight * nights)
    : 0;
  const totalAllowanceCharged =
    foodChargedAmount + stayChargedAmount + legacyChargedAmount;

  // Summary copy at the bottom — shows the net allowance left on the
  // fare so the customer always knows how their choices affect the
  // total.
  let summary;
  if (foodProvided && stayProvided) {
    summary =
      'No driver allowance charged \u2014 you take care of meals and stay directly.';
  } else if (totalAllowanceCharged <= 0) {
    summary = 'No driver allowance applies on this trip.';
  } else {
    summary = `Driver allowance currently added: \u20B9${totalAllowanceCharged}. Toggle either row on to remove that part of the charge.`;
  }

  return (
    <Card>
      <div className="space-y-3">
        {/* ── Food row ─────────────────────────────────────────── */}
        <ToggleRow
          icon={Utensils}
          label="I will arrange the driver's food"
          description={describeFoodRow({
            foodProvided,
            hasSplit,
            useLegacy,
            foodAllowancePerDay,
            days,
          })}
          checked={foodProvided}
          onChange={onFoodChange}
          ariaLabel="I will arrange the driver's food"
        />

        {/* ── Stay row ─────────────────────────────────────────── */}
        <ToggleRow
          icon={Moon}
          label="I will arrange the driver's stay"
          description={describeStayRow({
            stayProvided,
            hasSplit,
            useLegacy,
            stayAllowancePerNight,
            legacyAllowancePerNight,
            nights,
          })}
          checked={stayProvided}
          onChange={onStayChange}
          ariaLabel="I will arrange the driver's stay"
        />
      </div>

      <p className="text-[11px] text-text-muted mt-3 pt-3 border-t border-border-light">
        {summary}
        {useLegacy && !(foodProvided && stayProvided) && (
          <>
            {' '}
            <strong className="text-amber-700">
              {'This trip uses a combined per-night allowance \u2014 both toggles must be on for it to be waived.'}
            </strong>
          </>
        )}
      </p>
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* FoodStayCard internals                                              */
/* ------------------------------------------------------------------ */

function ToggleRow({ icon: Icon, label, description, checked, onChange, ariaLabel }) {
  return (
    <div className="flex items-start gap-3">
      <div className="w-9 h-9 rounded-xl bg-bg flex items-center justify-center shrink-0">
        <Icon className="w-4 h-4 text-text-muted" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-semibold text-text">{label}</p>
        <p className="text-xs text-text-muted mt-0.5">{description}</p>
      </div>
      <button
        type="button"
        onClick={() => onChange(!checked)}
        className={`shrink-0 w-10 h-6 rounded-full transition-colors ${checked ? 'bg-primary' : 'bg-gray-300'} relative`}
        aria-pressed={checked}
        aria-label={ariaLabel}
      >
        <span
          className={`absolute top-0.5 ${checked ? 'left-[18px]' : 'left-0.5'} w-5 h-5 bg-white rounded-full shadow transition-all`}
        />
      </button>
    </div>
  );
}

function describeFoodRow({
  foodProvided,
  hasSplit,
  useLegacy,
  foodAllowancePerDay,
  days,
}) {
  if (foodProvided) {
    return 'No food allowance charged \u2014 you\u2019ll feed the driver directly.';
  }
  if (hasSplit && foodAllowancePerDay > 0 && days > 0) {
    const total = foodAllowancePerDay * days;
    return `We add \u20B9${foodAllowancePerDay} \u00d7 ${days} day${days === 1 ? '' : 's'} = \u20B9${total} as the driver\u2019s food allowance.`;
  }
  if (useLegacy) {
    return 'Food is bundled into this trip\u2019s combined per-night allowance.';
  }
  return 'No separate food allowance is configured for this trip.';
}

function describeStayRow({
  stayProvided,
  hasSplit,
  useLegacy,
  stayAllowancePerNight,
  legacyAllowancePerNight,
  nights,
}) {
  if (nights === 0) {
    return 'Same-day trip \u2014 no overnight stay needed.';
  }
  if (stayProvided) {
    return 'No stay allowance charged \u2014 you\u2019ll host the driver overnight.';
  }
  if (hasSplit && stayAllowancePerNight > 0) {
    const total = stayAllowancePerNight * nights;
    return `We add \u20B9${stayAllowancePerNight} \u00d7 ${nights} night${nights === 1 ? '' : 's'} = \u20B9${total} as the driver\u2019s stay allowance.`;
  }
  if (useLegacy) {
    const total = legacyAllowancePerNight * nights;
    return `We add \u20B9${legacyAllowancePerNight} \u00d7 ${nights} night${nights === 1 ? '' : 's'} = \u20B9${total} as the driver\u2019s combined food + stay allowance.`;
  }
  return 'No stay allowance is configured for this trip.';
}

/* ------------------------------------------------------------------ */
/* TollParkingAckDialog — outstation toll & parking acknowledgement     */
/* ------------------------------------------------------------------ */

/**
 * Outstation-only confirmation surfaced when the customer taps the
 * Pay CTA. Toll, parking and other route-specific incidentals are
 * paid by the customer directly to the driver as per actuals — they
 * are not part of this booking fare. Customer must explicitly
 * acknowledge before we create the booking.
 */
function TollParkingAckDialog({ open, submitting, onAccept, onCancel }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-4">
      <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl animate-fade-in-up">
        <div className="flex items-start gap-3 mb-4">
          <div className="w-11 h-11 rounded-2xl bg-amber-100 flex items-center justify-center shrink-0">
            <AlertCircle className="w-5 h-5 text-amber-700" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-base font-bold text-text">
              Toll &amp; parking are paid by you
            </p>
            <p className="text-sm text-text-secondary mt-1 leading-snug">
              Any tolls, parking, state-entry charges or other
              route-specific costs are <strong>not</strong> included in
              this fare. You&rsquo;ll pay them directly to the driver
              along the route as per actuals.
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1.5 rounded-xl hover:bg-gray-100 text-text-muted shrink-0"
            aria-label="Cancel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="space-y-2 mt-2">
          <button
            type="button"
            onClick={onAccept}
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-primary text-white font-semibold py-3 text-sm hover:bg-primary-dark transition disabled:opacity-60"
          >
            <ShieldCheck className="w-4 h-4" />
            I understand &mdash; continue to pay
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="w-full inline-flex items-center justify-center rounded-2xl border border-border bg-white text-text font-semibold py-3 text-sm hover:bg-gray-50 transition"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* OutstationCancellationPolicySummary                                  */
/* ------------------------------------------------------------------ */

/**
 * Compact, customer-facing summary of the outstation cancellation
 * policy. Renders on the review/confirm page so the customer knows
 * what they're committing to BEFORE they pay. Driven entirely off the
 * `cancellationPolicy.outstation` snapshot the estimate hands back —
 * no extra round-trip needed.
 */
function OutstationCancellationPolicySummary({ policy, dailyRate }) {
  const cfg = policy || {};
  const freeHours = Number(cfg.freeCancellationHoursBeforePickup ?? 24);
  const arrivedFeeMinDays = Math.max(0, Number(cfg.arrivedFeeMinDays ?? 1));
  const arrivedFloor = arrivedFeeMinDays * (Number(dailyRate) || 0);

  const describeFee = (type, amount, zeroLabel) => {
    const value = Number(amount) || 0;
    if (value <= 0) return zeroLabel;
    return type === 'percentage'
      ? `${value}% of the fare`
      : `\u20B9${value}`;
  };
  const beforeFee = describeFee(
    cfg.beforeWindowFeeType,
    cfg.beforeWindowFeeAmount,
    'no fee',
  );
  const preFee = describeFee(
    cfg.preArrivalFeeType,
    cfg.preArrivalFeeAmount,
    'no fee',
  );
  const arrivedFee = describeFee(
    cfg.arrivedFeeType,
    cfg.arrivedFeeAmount,
    'no fee',
  );

  return (
    <div className="rounded-3xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-2xl bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
          <ShieldCheck className="w-5 h-5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-text">Cancellation policy</p>
          <p className="text-[11px] text-text-muted mt-0.5">
            Calculated from your pickup time. Refunds go straight back to
            your wallet.
          </p>
        </div>
      </div>

      <ul className="mt-3 space-y-2 text-[12px] text-text-secondary">
        <li className="flex gap-2">
          <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
          <span>
            <strong className="text-text">More than {freeHours}h before pickup</strong>
            {' '}— {beforeFee === 'no fee'
              ? 'full refund, no cancellation fee.'
              : `${beforeFee} is deducted, the rest refunded.`}
          </span>
        </li>
        <li className="flex gap-2">
          <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
          <span>
            <strong className="text-text">Within {freeHours}h, driver not yet arrived</strong>
            {' '}— {preFee === 'no fee'
              ? 'no cancellation fee.'
              : `${preFee} is deducted, the rest refunded.`}
          </span>
        </li>
        <li className="flex gap-2">
          <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0" />
          <span>
            <strong className="text-text">After the driver reaches pickup</strong>
            {' '}— {arrivedFee}
            {arrivedFloor > 0 ? (
              <>
                {' '}or <strong className="text-text">₹{Math.round(arrivedFloor)}</strong>{' '}
                ({arrivedFeeMinDays === 1
                  ? "one day\u2019s fare"
                  : `${arrivedFeeMinDays} days\u2019 fare`}), whichever is higher.
              </>
            ) : (
              <>.</>
            )}
          </span>
        </li>
      </ul>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* HourlyCancellationPolicySummary                                       */
/* ------------------------------------------------------------------ */

/**
 * Customer-facing summary of the hourly cancellation policy. Hourly
 * uses a STATUS-driven model (not time-driven like outstation) — the
 * fee depends on how far the booking has progressed:
 *
 *   searching                          no fee, full wallet refund
 *   driver assigned → en route         flat ₹ `flatFeeAfterAssignment`
 *   arrived / started                  `arrivedFeeType` decides:
 *                                        'flat'       → ₹ `arrivedFeeAmount`
 *                                        'percentage' → % of paid fare
 *
 * Driven entirely off `cancellationPolicy.hourly` from the estimate so
 * admin changes show up without redeploying the FE.
 */
function HourlyCancellationPolicySummary({ policy }) {
  const cfg = policy || {};
  const flatFee = Math.max(0, Number(cfg.flatFeeAfterAssignment) || 0);
  const arrivedAmount = Math.max(0, Number(cfg.arrivedFeeAmount) || 0);
  const isPct = cfg.arrivedFeeType === 'percentage';
  const arrivedLabel = arrivedAmount > 0
    ? isPct
      ? `${arrivedAmount}% of the paid fare`
      : `\u20B9${arrivedAmount}`
    : 'no fee';

  return (
    <div className="rounded-3xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-2xl bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
          <ShieldCheck className="w-5 h-5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold text-text">Cancellation policy</p>
          <p className="text-[11px] text-text-muted mt-0.5">
            Depends on the booking stage when you cancel. Refunds go
            straight back to your wallet.
          </p>
        </div>
      </div>

      <ul className="mt-3 space-y-2 text-[12px] text-text-secondary">
        <li className="flex gap-2">
          <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
          <span>
            <strong className="text-text">Before a driver is assigned</strong>
            {' '}&mdash; full refund, no cancellation fee.
          </span>
        </li>
        <li className="flex gap-2">
          <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
          <span>
            <strong className="text-text">Driver assigned, not yet arrived</strong>
            {' '}&mdash;{' '}
            {flatFee > 0 ? (
              <>flat <strong className="text-text">&#8377;{flatFee}</strong> mobilisation fee, the rest refunded.</>
            ) : (
              'no cancellation fee.'
            )}
          </span>
        </li>
        <li className="flex gap-2">
          <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0" />
          <span>
            <strong className="text-text">After the driver reaches pickup</strong>
            {' '}&mdash; {arrivedLabel}
            {arrivedAmount > 0 ? ' is deducted, the rest refunded.' : '.'}
          </span>
        </li>
      </ul>
    </div>
  );
}

export default ConfirmAndPayPage;

