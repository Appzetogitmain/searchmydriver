import ServicePricing from '../models/servicePricing.model.js';
import User from '../models/user.model.js';
import Zone from '../models/zone.model.js';
import Payment from '../models/payment.model.js';
import { Driver } from '../models/driverModels/driver.model.js';
import PlatformSettings from '../models/platformSettings.model.js';
import { ApiError } from '../utils/apiError.js';
import {
  createRazorpayOrder,
  getRazorpayKeyId,
  verifyRazorpayPaymentSignature,
} from '../utils/razorpay.js';
import {
  SERVICE_TYPES,
  SERVICE_TYPE_LIST,
} from '../constants/serviceTypes.js';
import {
  PAYMENT_PROVIDER,
  PAYMENT_PURPOSE,
} from '../constants/kitStatus.js';
import { SCHEDULED_BOOKING } from '../constants/bookingStatus.js';
import { hasOperationalStaffAccess } from '../constants/staffPermissions.js';
import {
  applyBuffer,
  getDriverConflictMap,
} from './driverConflict.service.js';
import {
  recordPlatformRevenue,
  PLATFORM_REVENUE_SOURCE,
} from './platformRevenue.service.js';
import { normaliseOutstationPolicy } from './bookingOutstationCancellation.service.js';
import { normaliseHourlyPolicy } from './bookingCancellation.service.js';

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// ─── Service pricing CRUD ─────────────────────────────────────────────────────

export const listServicePricingsService = async ({ onlyActive = false } = {}) => {
  const filter = onlyActive ? { isActive: true } : {};
  // Hide rows whose serviceType is no longer in the active enum (e.g. legacy point_to_point).
  filter.serviceType = { $in: SERVICE_TYPE_LIST };
  return ServicePricing.find(filter).sort({ sortOrder: 1, createdAt: 1 });
};

export const getServicePricingByTypeService = async (serviceType) => {
  if (!SERVICE_TYPE_LIST.includes(serviceType)) {
    throw new ApiError(400, 'Invalid service type');
  }
  return ServicePricing.findOne({ serviceType });
};

export const upsertServicePricingService = async (data, staffId) => {
  const { serviceType } = data || {};
  if (!SERVICE_TYPE_LIST.includes(serviceType)) {
    throw new ApiError(
      400,
      'serviceType is required and must be one of: ' + SERVICE_TYPE_LIST.join(', '),
    );
  }
  if (!data.name?.trim()) {
    throw new ApiError(400, 'name is required');
  }

  validatePricingForType(serviceType, data);

  const existing = await ServicePricing.findOne({ serviceType });
  if (existing) {
    existing.set({
      ...data,
      updatedBy: staffId || existing.updatedBy,
    });
    await existing.save();
    return existing;
  }
  return ServicePricing.create({
    ...data,
    createdBy: staffId || null,
  });
};

export const updateServicePricingService = async (id, data, staffId) => {
  // Service type cannot be changed once created (unique key).
  if (data.serviceType) delete data.serviceType;

  const existing = await ServicePricing.findById(id);
  if (!existing) throw new ApiError(404, 'Service pricing not found');

  validatePricingForType(existing.serviceType, { ...existing.toObject(), ...data });

  existing.set({ ...data, updatedBy: staffId || null });
  await existing.save();
  return existing;
};

export const deleteServicePricingService = async (id) => {
  const deleted = await ServicePricing.findByIdAndDelete(id);
  if (!deleted) throw new ApiError(404, 'Service pricing not found');
  return { id };
};

function validatePricingForType(serviceType, data) {
  // Waiting-charge / no-show buffer is a HOURLY-only concept: the
  // driver arrives → waits → bills the customer if they no-show. The
  // outstation flow is scheduled days in advance and has its own
  // time-based cancellation policy (see `cancellation.outstation`), so
  // we skip the cadence validation for it AND force-zero the
  // waitingCharge values so a stale form payload can't sneak a buffer
  // onto an outstation pricing doc.
  if (serviceType === SERVICE_TYPES.HOURLY) {
    validateWaitingCharge(data.waitingCharge);
    validateSlabs(data.slabs);
    validateCustomHours(data.customHours);
    validateHourlyFoodAllowance(data.foodAllowance);
    validateHourlyStayAllowance(data.stayAllowance);
  } else if (serviceType === SERVICE_TYPES.OUTSTATION) {
    data.waitingCharge = ZERO_WAITING_CHARGE();
    const o = data.outstation || {};
    if (o.dailyRate == null || o.dailyRate < 0) {
      throw new ApiError(400, 'Outstation: dailyRate must be a non-negative number');
    }
    if (o.foodAllowancePerDay != null && o.foodAllowancePerDay < 0) {
      throw new ApiError(
        400,
        'Outstation: foodAllowancePerDay must be a non-negative number',
      );
    }
    if (o.stayAllowancePerNight != null && o.stayAllowancePerNight < 0) {
      throw new ApiError(
        400,
        'Outstation: stayAllowancePerNight must be a non-negative number',
      );
    }
    if (o.allowancePerNight != null && o.allowancePerNight < 0) {
      throw new ApiError(
        400,
        'Outstation: allowancePerNight must be a non-negative number',
      );
    }
    if (o.minDays && o.maxDays && o.maxDays > 0 && o.maxDays < o.minDays) {
      throw new ApiError(400, 'Outstation: maxDays must be greater than minDays');
    }
  }
}

/**
 * Canonical "no waiting buffer" payload used to neutralise the
 * waitingCharge sub-doc for service types that don't have a driver-
 * arrival → wait → bill cycle (currently outstation). Returning a
 * fresh object on each call so callers can mutate freely.
 */
function ZERO_WAITING_CHARGE() {
  return {
    freeWaitingMinutes: 0,
    chargePerMinute: 0,
    noShowPromptMinutes: 0,
    noShowGraceMinutes: 0,
    maxNoShowPrompts: 0,
    maxBillableMinutes: 0,
  };
}

function validateSlabs(slabs) {
  if (!Array.isArray(slabs) || slabs.length === 0) {
    throw new ApiError(400, 'At least one slab is required for hourly pricing');
  }
  slabs.forEach((s, idx) => {
    if (s.minHours == null || s.maxHours == null) {
      throw new ApiError(400, `Slab #${idx + 1}: minHours and maxHours are required`);
    }
    if (s.maxHours <= s.minHours) {
      throw new ApiError(400, `Slab #${idx + 1}: maxHours must be greater than minHours`);
    }
    if (s.price == null || s.price < 0) {
      throw new ApiError(400, `Slab #${idx + 1}: price must be a non-negative number`);
    }
  });
}

function validateCustomHours(cfg) {
  if (!cfg?.enabled) return;
  if (!cfg.ratePerHour || cfg.ratePerHour <= 0) {
    throw new ApiError(400, 'Custom hours: ratePerHour must be greater than 0');
  }
  if (cfg.maxHours != null && cfg.maxHours < 0) {
    throw new ApiError(400, 'Custom hours: maxHours cannot be negative');
  }
}

function validateHourlyFoodAllowance(cfg) {
  if (!cfg?.enabled) return;
  // Hourly food allowance is no longer charged — only the threshold
  // matters (it controls when the "please provide driver's food"
  // notice fires on the customer UI).
  if (cfg.thresholdHours == null || cfg.thresholdHours <= 0) {
    throw new ApiError(
      400,
      'Food allowance: thresholdHours must be greater than 0',
    );
  }
}

function validateHourlyStayAllowance(cfg) {
  if (!cfg?.enabled) return;
  if (!cfg.amount || cfg.amount < 0) {
    throw new ApiError(400, 'Accommodation allowance: amount must be greater than 0');
  }
  if (cfg.thresholdHours == null || cfg.thresholdHours <= 0) {
    throw new ApiError(
      400,
      'Accommodation allowance: thresholdHours must be greater than 0',
    );
  }
}

/**
 * Enforce the buffer-vs-cadence invariant. The buffer collected at
 * booking creation must always cover the worst-case waiting window the
 * cadence can produce, otherwise the no-show flow could try to settle
 * more than what was pre-collected. The worst case is:
 *
 *   freeWait gone → (maxNoShowPrompts + 1) prompts × promptMinutes
 *                 + 1 final graceMinutes
 *
 * (`freeWaitingMinutes` is excluded because no minute inside it is
 * billable — the cap only has to cover the *billable* tail.)
 */
function validateWaitingCharge(cfg) {
  if (!cfg) return; // Mongoose default kicks in.
  const free = Math.max(0, Number(cfg.freeWaitingMinutes) || 0);
  const perMin = Math.max(0, Number(cfg.chargePerMinute) || 0);
  const promptMins = Math.max(0, Number(cfg.noShowPromptMinutes) || 0);
  const graceMins = Math.max(0, Number(cfg.noShowGraceMinutes) || 0);
  const maxPrompts = Math.max(0, Math.min(5, Number(cfg.maxNoShowPrompts) || 0));
  const maxBillable = Math.max(0, Number(cfg.maxBillableMinutes) || 0);

  if (perMin > 0 && maxBillable <= 0) {
    throw new ApiError(
      400,
      'Waiting charge: maxBillableMinutes must be greater than 0 when chargePerMinute is set',
    );
  }
  const worstCase = (maxPrompts + 1) * promptMins + graceMins;
  if (maxBillable > 0 && maxBillable < worstCase) {
    throw new ApiError(
      400,
      `Waiting charge: maxBillableMinutes (${maxBillable}) must be ≥ ${worstCase} ` +
        `(= (maxNoShowPrompts+1) × noShowPromptMinutes + noShowGraceMinutes) ` +
        'so the pre-collected buffer always covers the worst-case wait.',
    );
  }
  // Sanity: free wait shouldn't dwarf the whole cadence — that produces a
  // free ride that auto-completes without ever reaching the prompt path.
  if (free > 0 && perMin > 0 && maxBillable > 0 && free >= maxBillable + worstCase) {
    throw new ApiError(
      400,
      'Waiting charge: freeWaitingMinutes is larger than the entire billable window — adjust the cadence.',
    );
  }
}

// ─── Fare calculation helpers ─────────────────────────────────────────────────

export function findSlabForDuration(slabs = [], hours = 0) {
  if (!Array.isArray(slabs) || slabs.length === 0) return null;
  const sorted = [...slabs].sort((a, b) => a.minHours - b.minHours);
  const match = sorted.find((s) => hours > s.minHours && hours <= s.maxHours);
  if (match) return match;
  if (hours <= sorted[0].maxHours) return sorted[0];
  return sorted[sorted.length - 1];
}

export const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Asia/Kolkata';

export function minutesOfDay(date, timeZone = APP_TIMEZONE) {
  const at = date ? new Date(date) : new Date();
  if (Number.isNaN(at.getTime())) return 0;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(at);
    let hour = 0;
    let minute = 0;
    for (const part of parts) {
      if (part.type === 'hour') hour = parseInt(part.value, 10);
      if (part.type === 'minute') minute = parseInt(part.value, 10);
    }
    return (hour % 24) * 60 + minute;
  } catch {
    return at.getHours() * 60 + at.getMinutes();
  }
}

/**
 * The local (APP_TIMEZONE) calendar date of an instant, as a sortable
 * `YYYY-MM-DD` key.
 *
 * Day boundaries must be anchored to the timezone the business runs in,
 * never to the server's own clock. A deploy running in UTC would place a
 * 00:30 IST pickup on the PREVIOUS calendar date, silently shifting every
 * day boundary by 5h30m. `minutesOfDay` above already takes this care for
 * the night-charge window; day counting needs exactly the same treatment.
 */
export function calendarDateKey(date, timeZone = APP_TIMEZONE) {
  const at = date ? new Date(date) : new Date();
  if (Number.isNaN(at.getTime())) return null;
  try {
    // 'en-CA' formats as YYYY-MM-DD, which sorts and parses cleanly.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at);
  } catch {
    const pad = (n) => String(n).padStart(2, '0');
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  }
}

/**
 * How many DISTINCT local calendar dates the span [from, to] touches.
 *
 * A day ends at midnight (00:00) — the instant the clock rolls over, the
 * next day has begun. So a ride from 22:15 to 08:39 the next morning
 * spans two dates and counts as 2, even though it lasted ten hours.
 *
 *   15 Dec 22:15 → 16 Dec 08:39  ⇒ 2
 *   15 Dec 09:00 → 15 Dec 14:00  ⇒ 1
 *   15 Dec 23:59 → 16 Dec 00:01  ⇒ 2
 *   Mon 09:00    → Thu 09:00     ⇒ 4
 *
 * Returns 1 for missing, invalid or inverted inputs so caller math never
 * blows up on null dates.
 *
 * Shared by the booking-time estimate (`computeOutstationDuration`) and
 * the trip-end bill (`billedOutstationDays`) so a customer is never quoted
 * on one rule and charged on another.
 */
export function calendarDaysBetween(from, to, timeZone = APP_TIMEZONE) {
  if (!from || !to) return 1;
  const startKey = calendarDateKey(from, timeZone);
  const endKey = calendarDateKey(to, timeZone);
  if (!startKey || !endKey) return 1;
  // Parse the keys back as UTC midnights: the diff is then an exact whole
  // number of days, immune to DST shifts in the source timezone.
  const startMs = Date.parse(`${startKey}T00:00:00Z`);
  const endMs = Date.parse(`${endKey}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 1;
  const span = Math.round((endMs - startMs) / 86_400_000);
  return Math.max(1, span + 1);
}

export function parseHHmm(s, fallback = '22:00') {
  if (!s && !fallback) return 0;
  const str = String(s || fallback).trim().toLowerCase();
  const match = str.match(/(\d{1,2}):(\d{2})(?:\s*(am|pm))?/);
  if (match) {
    let h = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    const meridian = match[3];
    if (meridian === 'pm' && h < 12) h += 12;
    if (meridian === 'am' && h === 12) h = 0;
    return (h % 24) * 60 + m;
  }
  const [h, m] = (s || fallback).split(':').map(Number);
  return (Number(h) || 0) * 60 + (Number(m) || 0);
}

/**
 * Returns true when the given timestamp falls inside the night window.
 * Handles wrap-around (e.g. 22:00 → 06:00) by splitting the window
 * around midnight.
 */
export function isNightRideAt(date, nightConfig) {
  if (!nightConfig?.enabled) return false;
  const start = parseHHmm(nightConfig.startTime, '22:00');
  const end = parseHHmm(nightConfig.endTime, '06:00');
  if (start === end) return false;
  const cur = minutesOfDay(date);
  return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

/**
 * Does any part of a ride that starts at `startAt` and lasts `durationHours`
 * cross the night window? Lets a 6-hour booking that starts at 18:00 still
 * trigger the night charge because the last few hours dip into the night.
 *
 * Implementation: walk hour-by-hour across the booking, returning true the
 * moment any minute hits the window. Cheap (max ~24 iterations) and avoids
 * the corner-case-laden arithmetic of overlapping two wrap-around ranges.
 */
export function rideCoversNightWindow(startAt, durationHours, nightConfig) {
  if (!nightConfig?.enabled) return false;
  const duration = Math.max(0, Math.ceil(Number(durationHours) || 0));
  if (!duration) return isNightRideAt(startAt, nightConfig);
  const startMs = startAt ? new Date(startAt).getTime() : Date.now();
  // Sample every 15 minutes so we never miss a short window (e.g. 23:50–00:10).
  const stepMs = 15 * 60 * 1000;
  const totalMs = duration * 60 * 60 * 1000;
  for (let t = 0; t <= totalMs; t += stepMs) {
    if (isNightRideAt(new Date(startMs + t), nightConfig)) return true;
  }
  return false;
}

/**
 * Does this booking qualify for a night charge purely on the basis of
 * its booked duration? Admin sets `nightCharge.thresholdHours` (0 to
 * disable). Independent of `isNightRideAt` — either trigger fires the
 * charge.
 */
export function isLongDurationNight(bookedHours, nightConfig) {
  if (!nightConfig?.enabled) return false;
  const threshold = Number(nightConfig.thresholdHours) || 0;
  if (threshold <= 0) return false;
  return Number(bookedHours) >= threshold;
}


/**
 * Apply the customer-facing layers (service charge, GST, subscription
 * discount) and split the booked subtotal into platform commission +
 * driver earning.
 *
 * `allowancePassThrough` is the portion of `subtotal` we treat as a
 * pure driver allowance (food + stay): the platform doesn't take any
 * commission on it — the rupees flow 1:1 to the driver to offset
 * their out-of-pocket food / lodging on the trip. Commission applies
 * only to `commissionableSubtotal = subtotal − allowancePassThrough`
 * (the daily-rate / slab-price portion the platform actually brokered).
 *
 * Service charge + GST are still computed on the full `subtotal` —
 * those are customer-facing fees, not platform-vs-driver math.
 *
 * Defaults to 0 so callers that don't carry an allowance (extensions,
 * waiting buffer reservations, etc.) keep the original "commission on
 * full subtotal" behaviour.
 */
function applyPlatformLayers(subtotal, pricing, allowancePassThrough = 0) {
  const serviceChargePercent = pricing.serviceChargePercent || 0;
  const gstPercent = pricing.gstPercent != null && pricing.gstPercent > 0 ? pricing.gstPercent : 18;
  const serviceCharge = (subtotal * serviceChargePercent) / 100;
  const gstAmount = (subtotal * gstPercent) / 100;
  const totalPayable = Math.max(0, subtotal + gstAmount);

  const platformCommissionPercent = pricing.platformCommissionPercent || 0;
  // Allowance is pass-through to the driver — never commissionable.
  const passThrough = Math.max(0, Math.min(Number(allowancePassThrough) || 0, subtotal));
  const commissionableSubtotal = Math.max(0, subtotal - passThrough);
  // Platform commission is the service-charge rate applied to the
  // COMMISSIONABLE subtotal only — never to the food / stay allowance.
  //
  // This used to read `platformCommission = serviceCharge`, which quietly
  // undid the pass-through above: `serviceCharge` is computed on the full
  // subtotal, so a booking where the customer declined to provide food and
  // stay had the platform taking its cut of those allowances too, and the
  // driver received the allowance minus commission instead of in full.
  // `serviceCharge` itself stays on the full subtotal — it is the
  // customer-facing figure and is unrelated to the platform-vs-driver
  // split (it is not added to `totalPayable`).
  const platformCommission = (commissionableSubtotal * serviceChargePercent) / 100;


  const driverFareEarning = Math.max(
    0,
    commissionableSubtotal - platformCommission,
  );
  const driverAllowanceEarning = passThrough;
  const driverEarning = Math.max(0, driverFareEarning + driverAllowanceEarning);

  return {
    serviceCharge: round2(serviceCharge),
    serviceChargePercent,
    gstAmount: round2(gstAmount),
    gstPercent,
    subscriptionDiscount: 0,
    totalPayable: round2(totalPayable),
    platformCommission: round2(platformCommission),
    platformCommissionPercent,
    commissionableSubtotal: round2(commissionableSubtotal),
    allowancePassThrough: round2(passThrough),
    driverFareEarning: round2(driverFareEarning),
    driverAllowanceEarning: round2(driverAllowanceEarning),
    driverEarning: round2(driverEarning),
  };
}

// ─── HOURLY fare ──────────────────────────────────────────────────────────────

export function calculateHourlyFare({
  pricing,
  slab = null,
  isCustomDuration = false,
  actualDurationMin = null,
  bookedHours = null,
  isNightRide = false,
  waitingMinutes = 0,
  tollParking = 0,
  /**
   * User overrides for the long-booking driver allowances. Default to
   * `true` so a missing flag means "the user IS providing it" and we
   * don't accidentally charge extra. Only takes effect once the
   * configured `thresholdHours` is crossed AND `userOptOut` is on.
   */
  foodProvided = true,
  stayProvided = true,
  tripType = 'round_trip',
  estimatedKm = 0,
} = {}) {
  if (!pricing) throw new ApiError(400, 'Service pricing is required for fare calculation');

  /**
   * Time is billed on what the ride actually took, not on the window the
   * customer booked.
   *
   * This used to be a package model: a 2h slab charged its full ₹300 whether
   * the ride ran 30 minutes or the full two hours, and only overflow beyond
   * the window added anything. Customers were paying for time nobody used.
   *
   * Now the booked package sets the *rate*, and the clock sets the amount:
   *
   *   hourlyRate = slab.price / slab.maxHours   (or customHours.ratePerHour)
   *   within     = min(actual, bookedWindow) at hourlyRate, pro-rated
   *   overflow   = anything beyond bookedWindow at extraHourCharge
   *
   * A full-length ride therefore costs exactly what it did before
   * (2h × ₹150 = the ₹300 slab), and overtime is unchanged. Only the
   * under-used ride gets cheaper — which is the whole point.
   *
   * `quotedPackagePrice` is retained in the breakdown so the invoice can show
   * the customer what they were quoted next to what they were charged.
   *
   * When `actualDurationMin` is null we are quoting, not billing, so the full
   * booked window is used — the estimate must still show the booked price.
   */
  let hourlyRate = 0;
  let bookedWindowHours = 0;
  let quotedPackagePrice = 0;
  if (isCustomDuration) {
    hourlyRate = pricing.customHours?.ratePerHour || 0;
    bookedWindowHours = Math.max(1, Math.ceil(bookedHours || 0));
    quotedPackagePrice = hourlyRate * bookedWindowHours;
  } else {
    quotedPackagePrice = slab?.price ?? 0;
    bookedWindowHours = slab?.maxHours ?? bookedHours ?? 0;
    // The slab's implied hourly rate. Falls back to the custom rate when a
    // slab has no usable window, so a misconfigured slab can't bill ₹0/h.
    hourlyRate =
      bookedWindowHours > 0
        ? quotedPackagePrice / bookedWindowHours
        : pricing.customHours?.ratePerHour || 0;
  }

  /**
   * Minimum billable duration — what the driver is guaranteed for committing
   * the slot, regardless of how little of it the customer uses.
   *
   * The floor has to raise the *window* as well as the minutes. Flooring only
   * the minutes creates overtime that never happened: on a 1h booking with a
   * 2h floor, 20 minutes of driving would floor to 120 min, overflow the
   * 60-min window by an hour, and bill an extra hour at the overtime rate.
   * Raising both keeps the floored time inside the window where it belongs.
   */
  const minBillableMin = Math.max(0, Number(pricing.minBillableHours) || 0) * 60;

  const isQuote = actualDurationMin == null;
  const actualMinutes = isQuote
    ? bookedWindowHours * 60
    : Math.max(0, Math.round(actualDurationMin));
  const billedMinutes = Math.max(actualMinutes, minBillableMin);
  const effectiveWindowMin = Math.max(bookedWindowHours * 60, minBillableMin);
  const withinWindowMin = Math.min(billedMinutes, effectiveWindowMin);
  const overflowMin = Math.max(0, billedMinutes - effectiveWindowMin);
  const minimumApplied = !isQuote && billedMinutes > actualMinutes;

  // Pro-rated per minute: 30 minutes of a ₹150/h package is ₹75.
  const packagePrice = round2((withinWindowMin / 60) * hourlyRate);

  // Overflow still bills in whole hours at the dedicated overtime rate —
  // that rate is defined per hour and is a deterrent, not a meter.
  const extraHours = Math.ceil(overflowMin / 60);
  const extraHourCharge = extraHours * (pricing.extraHourCharge || 0);

  const freeWait = pricing.waitingCharge?.freeWaitingMinutes ?? 0;
  const perMin = pricing.waitingCharge?.chargePerMinute ?? 0;
  const billableWait = Math.max(0, (waitingMinutes || 0) - freeWait);
  const waitingCharge = billableWait * perMin;

  // Night charge: time-of-day window OR long-duration threshold (both
  // are admin-configurable). Either trigger applies the charge once.
  let nightCharge = 0;
  let nightChargeTriggered = false;
  if (pricing.nightCharge?.enabled) {
    const longRide = isLongDurationNight(bookedHours, pricing.nightCharge);
    if (isNightRide || longRide) {
      nightChargeTriggered = true;
      nightCharge =
        pricing.nightCharge.type === 'percentage'
          ? (packagePrice * (pricing.nightCharge.amount || 0)) / 100
          : pricing.nightCharge.amount || 0;
    }
  }

  // Food allowance for HOURLY is no longer billed — the threshold acts
  // purely as a "your booking is long enough that the driver will need a
  // meal, please arrange food yourself" notice. We surface
  // `foodRequired` / `foodThresholdHours` so the UI can render the
  // warning; the customer is never charged an allowance for hourly.
  const foodAllowance = 0;
  const foodCfg = pricing.foodAllowance;
  const foodThresholdHours = foodCfg?.thresholdHours || 0;
  const foodRequired =
    !!foodCfg?.enabled &&
    bookedHours != null &&
    foodThresholdHours > 0 &&
    Number(bookedHours) >= foodThresholdHours;
  // Kept `foodEligible` in the response shape for back-compat with
  // any older clients that read it — always equal to foodRequired now.
  const foodEligible = foodRequired;

  // Driver accommodation allowance for very long hourly bookings
  // (overnight). Mirrors the food allowance shape so the UI can treat
  // the two identically.
  let stayAllowance = 0;
  const stayCfg = pricing.stayAllowance;
  const stayThresholdHours = stayCfg?.thresholdHours || 0;
  const stayEligible =
    !!stayCfg?.enabled &&
    bookedHours != null &&
    stayThresholdHours > 0 &&
    Number(bookedHours) >= stayThresholdHours;
  const stayOptedOut = stayCfg?.userOptOut && stayProvided === true;
  if (stayEligible && !stayOptedOut) {
    stayAllowance = stayCfg.amount || 0;
  }

  // One-way per-km charge
  let oneWayCharge = 0;
  if (tripType === 'one_way' && pricing.oneWayCharge?.enabled) {
    const rate = pricing.oneWayCharge.perKmRate || 0;
    oneWayCharge = rate * Math.max(0, estimatedKm || 0);
  }

  const toll = pricing.tollParkingEnabled ? Math.max(0, tollParking || 0) : 0;

  const subtotal =
    packagePrice +
    extraHourCharge +
    waitingCharge +
    nightCharge +
    foodAllowance +
    stayAllowance +
    oneWayCharge +
    toll;
  // Hourly long-booking food + stay allowances follow the same
  // pass-through rule as outstation: the driver keeps them in full,
  // the platform commissions only the slab / extra-hour / night /
  // waiting / toll layers. Toll stays commissionable here (it's
  // already part of the platform-brokered fare in hourly), unlike
  // outstation where toll is paid directly to the driver and
  // omitted from subtotal entirely.
  const layers = applyPlatformLayers(
    subtotal,
    pricing,
    foodAllowance + stayAllowance,
  );

  return {
    serviceType: SERVICE_TYPES.HOURLY,
    isCustomDuration: !!isCustomDuration,
    bookedHours: bookedHours || 0,
    packagePrice: round2(packagePrice),
    /**
     * Billing transparency — what the invoice needs to show the customer
     * why the final amount differs from the quote.
     *
     *   quotedPackagePrice : what the booked window would have cost
     *   billedMinutes      : what the ride actually took
     *   billedHours        : the same, in hours, for display
     *   hourlyRate         : the rate the package implies
     *   isProRated         : true when they were charged less than the quote
     */
    quotedPackagePrice: round2(quotedPackagePrice),
    bookedWindowMinutes: bookedWindowHours * 60,
    /** What the clock actually read, before any minimum was applied. */
    actualMinutes,
    /** What was charged for — `actualMinutes` raised to the minimum. */
    billedMinutes,
    billedHours: Math.round((billedMinutes / 60) * 100) / 100,
    hourlyRate: round2(hourlyRate),
    minBillableMinutes: minBillableMin,
    /** True when the ride was shorter than the minimum and got rounded up. */
    minimumApplied,
    isProRated: !isQuote && billedMinutes < bookedWindowHours * 60,
    extraHours,
    extraHourCharge: round2(extraHourCharge),
    waitingMinutes: waitingMinutes || 0,
    waitingCharge: round2(waitingCharge),
    nightCharge: round2(nightCharge),
    nightChargeTriggered,
    nightChargeThresholdHours: pricing.nightCharge?.thresholdHours || 0,
    foodAllowance: round2(foodAllowance),
    foodThresholdHours,
    foodEligible,
    /**
     * Notice flag for the customer UI: "your booking is long enough
     * that the driver needs a meal — please arrange food yourself".
     * No charge is added to the fare when this is true.
     */
    foodRequired,
    foodProvided: true,
    foodOptOutAvailable: false,
    stayAllowance: round2(stayAllowance),
    stayThresholdHours,
    stayEligible,
    stayProvided: !!stayProvided,
    stayOptOutAvailable: !!(stayCfg?.userOptOut && stayEligible),
    tripType,
    estimatedKm: Math.max(0, Number(estimatedKm) || 0),
    oneWayPerKmRate: pricing.oneWayCharge?.perKmRate || 0,
    oneWayCharge: round2(oneWayCharge),
    tollParking: round2(toll),
    subtotal: round2(subtotal),
    ...layers,
  };
}

// ─── OUTSTATION fare ──────────────────────────────────────────────────────────

/**
 * How many days an outstation trip is actually billed for.
 *
 * Counted as DISTINCT local calendar dates between the moment the ride
 * started and the moment it ended. A day ends at midnight (00:00) — the
 * instant the clock rolls over, the next day has begun:
 *
 *   started 15 Dec 22:15 → ended 16 Dec 08:39  ⇒ 2 days
 *   started 15 Dec 09:00 → ended 15 Dec 20:00  ⇒ 1 day
 *   started 09:00 Mon    → ended 14:00 Wed     ⇒ 3 days
 *   started 09:00 Mon    → ended 09:00 Thu     ⇒ 4 days
 *
 * Calendar dates, NOT rolling 24-hour blocks. This is the same rule the
 * customer was quoted on at booking time (`computeOutstationDuration`),
 * and it is how the driver experiences the job: a ride that runs past
 * midnight has cost them a second day regardless of the hours on the
 * clock. Everything is anchored to APP_TIMEZONE, so the server's own
 * timezone can never move a day boundary (see `calendarDaysBetween`).
 *
 * One clamp remains:
 *   - floor of 1 day — a trip abandoned after five minutes still owes
 *     the minimum base of one day.
 *
 * There is deliberately NO ceiling at `bookedDays`. A trip that runs
 * long genuinely costs more days of daily rate, food and stay, and
 * capping it silently handed the customer those days for free. The
 * excess is reported as `overrunDays` and settled at completion by
 * `settleFareUnderpayment`; the separate driver-initiated extension
 * flow (`booking.extension.additionalDays`) still exists for overruns
 * agreed DURING the ride, and anything already paid through it is
 * credited against the final bill via the payment ledger.
 *
 * Returns `bookedDays` untouched when the ride never started, so the
 * cancellation paths keep their existing behaviour.
 */
export function billedOutstationDays({ startedAt, endedAt, bookedDays } = {}) {
  const booked = Math.max(1, Math.ceil(Number(bookedDays) || 1));
  if (!startedAt || !endedAt) return booked;
  const startMs = new Date(startedAt).getTime();
  const endMs = new Date(endedAt).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return booked;
  if (endMs <= startMs) return 1;
  return Math.max(1, calendarDaysBetween(startedAt, endedAt));
}

/**
 * Outstation pricing model — split food (per day) and stay (per night)
 * allowances so admins can tune the two costs independently:
 *
 *   subtotal = dailyRate × days
 *            + perKmRate × distanceKm
 *            + (foodProvided ? 0 : foodAllowancePerDay   × days)
 *            + (stayProvided ? 0 : stayAllowancePerNight × nights)
 *
 * The customer UI today still exposes a single all-or-nothing toggle
 * that flips both `foodProvided` and `stayProvided` together, so both
 * allowances waive in lockstep from the customer's point of view. The
 * fields remain independent in the data model so the toggles can be
 * split in the future without another schema change.
 *
 * Back-compat: when both split fields are 0 we fall back to the
 * legacy `outstation.allowancePerNight × nights` (waived only when
 * BOTH provided flags are true) — that keeps older saved pricing docs
 * producing the same fare without a manual migration.
 *
 * Toll & parking are NEVER added to the outstation fare. The customer
 * pays those directly to the driver during the trip; the booking flow
 * surfaces a notice but no rupee is added here.
 */
export function calculateOutstationFare({
  pricing,
  days = 1,
  billedDays = null,
  actualKm = 0,
  foodProvided = true,
  stayProvided = true,
  tollParking: _tollParking = 0, // eslint-disable-line no-unused-vars
  subscription = null,
  tripType = 'round_trip',
  estimatedKm = 0,
} = {}) {
  if (!pricing) throw new ApiError(400, 'Service pricing is required for fare calculation');
  const o = pricing.outstation || {};

  // `days` is what the customer booked and paid for upfront. `billedDays`
  // is what they actually used (see `billedOutstationDays`) and is what the
  // duration-scaled components are charged on. At quote time the two are
  // identical; they diverge whenever the trip ends early OR runs long.
  //
  // `billedDays` is NOT clamped to `bookedDays`: a ride that crosses
  // midnight has genuinely consumed another day of the driver's time,
  // daily rate, food and stay, and clamping handed those away for free.
  // The excess surfaces as `overrunDays` and is collected at completion.
  const bookedDays = Math.max(1, Math.ceil(days));
  const tripDays = billedDays == null
    ? bookedDays
    : Math.max(1, Math.ceil(billedDays));
  const nights = Math.max(0, tripDays - 1);

  const dailyRate = Number(o.dailyRate) || 0;
  const perKmRate = Math.max(0, Number(o.perKmRate) || 0);
  const distanceKm = Math.max(0, Number(estimatedKm) || Number(actualKm) || 0);
  const distanceCharge = round2(perKmRate * distanceKm);
  const foodAllowancePerDay = Number(o.foodAllowancePerDay) || 0;
  const stayAllowancePerNight = Number(o.stayAllowancePerNight) || 0;
  const legacyAllowancePerNight = Number(o.allowancePerNight) || 0;
  // If the admin hasn't migrated to the split fields yet, treat the
  // legacy combined `allowancePerNight` as the per-night charge —
  // waived only when BOTH provided flags are true so the legacy
  // behaviour is preserved exactly.
  const useLegacyAllowance =
    foodAllowancePerDay <= 0 &&
    stayAllowancePerNight <= 0 &&
    legacyAllowancePerNight > 0;

  // Convention:
  //   foodProvided/stayProvided === true   → that need is taken care
  //                                          of by the customer → no
  //                                          allowance charged for it
  //   foodProvided/stayProvided === false  → that need is NOT taken
  //                                          care of → allowance must
  //                                          be charged
  // Booking-create defaults upstream remain `?? true` so legacy
  // clients omitting the flags keep their "no extra charge" behaviour.
  const dailyRateTotal = dailyRate * tripDays;
  let foodAllowanceTotal = 0;
  let stayAllowanceTotal = 0;
  let legacyAllowanceTotal = 0;
  if (useLegacyAllowance) {
    const bothProvided = foodProvided === true && stayProvided === true;
    legacyAllowanceTotal = bothProvided ? 0 : legacyAllowancePerNight * nights;
  } else {
    foodAllowanceTotal = foodProvided === true ? 0 : foodAllowancePerDay * tripDays;
    stayAllowanceTotal = stayProvided === true ? 0 : stayAllowancePerNight * nights;
  }
  const allowanceTotal =
    foodAllowanceTotal + stayAllowanceTotal + legacyAllowanceTotal;

  const customerArrangesAll = foodProvided === true && stayProvided === true;

  // One-way per-km charge
  let oneWayCharge = 0;
  if (tripType === 'one_way' && pricing.oneWayCharge?.enabled) {
    const rate = pricing.oneWayCharge.perKmRate || 0;
    oneWayCharge = rate * Math.max(0, estimatedKm || 0);
  }

  const subtotal = dailyRateTotal + distanceCharge + allowanceTotal + oneWayCharge;
  // Outstation: the food + stay (and any legacy combined) allowance
  // is pass-through to the driver — no platform commission on it.
  // Daily-rate and distance charges are commissionable.
  const layers = applyPlatformLayers(
    subtotal,
    pricing,
    allowanceTotal,
  );

  return {
    serviceType: SERVICE_TYPES.OUTSTATION,
    // `days` stays the number every duration-scaled line was charged on, so
    // existing readers keep rendering a consistent breakdown. `bookedDays`,
    // `proratedDays` (finished early) and `overrunDays` (ran past midnight
    // into extra days) let completed-trip screens explain the difference.
    days: tripDays,
    bookedDays,
    proratedDays: Math.max(0, bookedDays - tripDays),
    overrunDays: Math.max(0, tripDays - bookedDays),
    nights,
    // ── New shape ──
    dailyRate: round2(dailyRate),
    dailyRateTotal: round2(dailyRateTotal),
    perKmRate: round2(perKmRate),
    estimatedKm: round2(distanceKm),
    distanceCharge: round2(distanceCharge),
    foodAllowancePerDay: round2(foodAllowancePerDay),
    foodAllowanceTotal: round2(foodAllowanceTotal),
    stayAllowancePerNight: round2(stayAllowancePerNight),
    stayAllowanceTotal: round2(stayAllowanceTotal),
    // Combined total — surfaced for back-compat with clients that read
    // a single `allowanceTotal` line (sums food + stay + legacy
    // fallback).
    allowanceTotal: round2(allowanceTotal),
    // Legacy combined per-night number — only non-zero when the
    // pricing doc hasn't been migrated to the split fields. Clients
    // should prefer the split fields above and fall back to this only
    // when both are zero.
    allowancePerNight: round2(legacyAllowancePerNight),
    legacyAllowanceTotal: round2(legacyAllowanceTotal),
    customerArrangesAll,
    foodProvided: foodProvided === true,
    stayProvided: stayProvided === true,
    oneWayCharge: round2(oneWayCharge),
    subtotal: round2(subtotal),
    ...layers,
  };
}

/**
 * Universal estimate — branches on serviceType.
 */
export const estimateFareService = async ({
  serviceType,
  // hourly fields
  slabId,
  bookedHours,
  waitingMinutes = 0,
  // outstation fields
  days,
  actualKm = 0,
  stayProvided = true,
  // shared fields
  scheduledAt,
  tollParking = 0,
  foodProvided = true,
  userId = null,
  tripType = 'round_trip',
  estimatedKm = 0,
}) => {
  let pricing = null;
  if (serviceType !== SERVICE_TYPES.MONTHLY) {
    pricing = await getServicePricingByTypeService(serviceType);
    if (!pricing || !pricing.isActive) {
      throw new ApiError(404, 'Pricing for this service type is not available');
    }
  }

  const subscription = null;

  if (serviceType === SERVICE_TYPES.HOURLY) {
    let slab = null;
    let isCustom = false;
    if (slabId) {
      slab = pricing.slabs.id(slabId);
      if (!slab) throw new ApiError(400, 'Selected slab not found in pricing config');
    } else if (bookedHours != null) {
      // No slab chosen — try to fit a slab first, otherwise fall back to the
      // custom-hours rate if enabled.
      const fitted = findSlabForDuration(pricing.slabs, bookedHours);
      const maxSlabHours = (pricing.slabs || []).reduce(
        (max, s) => Math.max(max, s.maxHours || 0),
        0,
      );
      if (pricing.customHours?.enabled && bookedHours > maxSlabHours) {
        isCustom = true;
      } else {
        slab = fitted;
      }
    }

    if (isCustom) {
      if (!pricing.customHours?.enabled) {
        throw new ApiError(400, 'Custom-duration bookings are disabled for this service');
      }
      const maxCustom = pricing.customHours.maxHours || 0;
      if (maxCustom > 0 && bookedHours > maxCustom) {
        throw new ApiError(400, `Custom duration cannot exceed ${maxCustom} hours`);
      }
      if (!pricing.customHours.ratePerHour || pricing.customHours.ratePerHour <= 0) {
        throw new ApiError(400, 'Custom hourly rate is not configured');
      }
    }

    const effectiveBookedHours = Number(bookedHours) || slab?.maxHours || 1;
    // Hourly checks the whole booked window so a ride that dips into 22:00-06:00 triggers night charge.
    const isNight = rideCoversNightWindow(
      scheduledAt || new Date(),
      effectiveBookedHours,
      pricing.nightCharge,
    );

    const breakdown = calculateHourlyFare({
      pricing,
      slab,
      isCustomDuration: isCustom,
      bookedHours: effectiveBookedHours,
      isNightRide: isNight,
      waitingMinutes,
      tollParking,
      foodProvided,
      stayProvided,
      tripType,
      estimatedKm,
    });

    const waitingBuffer = buildWaitingBufferPreview(pricing);

    return {
      pricingId: pricing._id,
      serviceType: pricing.serviceType,
      serviceName: pricing.name,
      waitingBuffer,
      selectedSlab: slab
        ? {
            _id: slab._id,
            label: slab.label,
            minHours: slab.minHours,
            maxHours: slab.maxHours,
            price: slab.price,
          }
        : null,
      customHours: pricing.customHours?.enabled
        ? {
            enabled: true,
            maxHours: pricing.customHours.maxHours || 0,
            ratePerHour: pricing.customHours.ratePerHour || 0,
            label: pricing.customHours.label || 'Custom duration',
          }
        : { enabled: false },
      isCustomDuration: isCustom,
      isNightRide: isNight,
      // Surface the admin extras config so the FE can decide whether to
      // render the food / stay toggles without re-fetching the pricing
      // doc separately.
      extrasConfig: {
        foodAllowance: {
          enabled: !!pricing.foodAllowance?.enabled,
          // Amount is intentionally 0 for hourly — we no longer
          // charge a food allowance, only display the "please provide
          // driver's food" notice when threshold is crossed.
          amount: 0,
          thresholdHours: pricing.foodAllowance?.thresholdHours || 0,
          userOptOut: false,
        },
        stayAllowance: {
          enabled: !!pricing.stayAllowance?.enabled,
          amount: pricing.stayAllowance?.amount || 0,
          thresholdHours: pricing.stayAllowance?.thresholdHours || 0,
          userOptOut: !!pricing.stayAllowance?.userOptOut,
        },
        nightCharge: {
          enabled: !!pricing.nightCharge?.enabled,
          startTime: pricing.nightCharge?.startTime || '22:00',
          endTime: pricing.nightCharge?.endTime || '06:00',
          type: pricing.nightCharge?.type || 'flat',
          amount: pricing.nightCharge?.amount || 0,
          thresholdHours: pricing.nightCharge?.thresholdHours || 0,
        },
      },
      fareBreakdown: breakdown,
      // Hourly cancellation snapshot — status-driven (searching is free,
      // pre-arrival flat ₹, post-arrival flat ₹ or %). Surfaced so the
      // review/confirm page can render a "Cancellation policy" summary
      // without an extra round-trip.
      cancellationPolicy: {
        hourly: normaliseHourlyPolicy(pricing.cancellation),
      },
    };
  }

  if (serviceType === SERVICE_TYPES.OUTSTATION) {
    if (!days || days < 1) {
      throw new ApiError(400, 'Outstation: days must be at least 1');
    }

    const isNight = isNightRideAt(scheduledAt || new Date(), pricing.nightCharge);

    const breakdown = calculateOutstationFare({
      pricing,
      days,
      actualKm, // unused in outstation fare model
      foodProvided,
      stayProvided,
      subscription,
      tripType,
      estimatedKm,
    });

    return {
      pricingId: pricing._id,
      serviceType: pricing.serviceType,
      serviceName: pricing.name,
      // Outstation has no pickup-side waiting policy — the driver
      // travels with the customer for the entire round trip, so there's
      // no "free wait → per-min ticker" moment to bill for. We
      // return an empty buffer descriptor so the customer-facing
      // FareCard hides the "Waiting reserve" line and the wallet check
      // doesn't pre-hold money that will never be used.
      waitingBuffer: {
        bufferRupees: 0,
        freeWaitingMinutes: 0,
        chargePerMinute: 0,
        maxBillableMinutes: 0,
        maxNoShowPrompts: 0,
        noShowPromptMinutes: 0,
        noShowGraceMinutes: 0,
      },
      isNightRide: isNight,
      fareBreakdown: breakdown,
      subscription: serializeSubscriptionForUser(subscription),
      // Outstation cancellation policy snapshot — surfaced so the
      // review/confirm page can render a "Cancellation policy"
      // summary without a separate fetch. Mirrors the
      // `cancellation.outstation` sub-doc on `ServicePricing`.
      cancellationPolicy: {
        outstation: normaliseOutstationPolicy(pricing.cancellation?.outstation),
      },
    };
  }

  if (serviceType === SERVICE_TYPES.MONTHLY) {
    const settings = await PlatformSettings.findOne();
    const fee = settings?.monthlyRideRegistrationFee || 2000;
    const total = round2(Number(fee));

    return {
      serviceType: SERVICE_TYPES.MONTHLY,
      serviceName: 'Monthly Ride',
      waitingBuffer: {
        bufferRupees: 0,
        freeWaitingMinutes: 0,
        chargePerMinute: 0,
        maxBillableMinutes: 0,
        maxNoShowPrompts: 0,
        noShowPromptMinutes: 0,
        noShowGraceMinutes: 0,
      },
      isNightRide: false,
      fareBreakdown: {
        serviceType: SERVICE_TYPES.MONTHLY,
        totalPayable: total,
        platformCommission: total, // 100% of the registration fee goes to the platform
        platformCommissionPercent: 100,
        driverEarning: 0, // The actual monthly fare is negotiated directly with the driver
        driverFareEarning: 0,
        driverAllowanceEarning: 0,
        serviceCharge: 0,
        serviceChargePercent: 0,
        gstAmount: 0,
        gstPercent: 0,
        commissionableSubtotal: total,
        allowancePassThrough: 0,
        subtotal: total,
      },
      cancellationPolicy: {},
    };
  }

  throw new ApiError(400, 'Unknown service type');
};

/**
 * Normalize a subscription document for user-facing responses.
 * Safe to call with null/undefined.
 */
function serializeSubscriptionForUser(subscription) {
  if (!subscription) return null;
  return {
    id: subscription._id || subscription.id || null,
    name: subscription.name || null,
    // expiry key may vary across models
    validUntil: subscription.validUntil || subscription.expiresAt || null,
    // discount shape may vary; default to 0
    discountPercent: Number(subscription.discountPercent || subscription.discount || 0),
  };
}

/**
 * Compact preview of the waiting-buffer policy for the customer UI.
 * Surfaces what we'll pre-collect at booking creation, why, and how
 * the unused portion is refunded — used by `FareCard` to render the
 * "Waiting buffer (refundable)" line.
 */
function buildWaitingBufferPreview(pricing) {
  const wc = pricing?.waitingCharge || {};
  const perMin = Math.max(0, Number(wc.chargePerMinute) || 0);
  const maxBillable = Math.max(0, Number(wc.maxBillableMinutes) || 0);
  return {
    bufferRupees: 0,
    freeWaitingMinutes: Math.max(0, Number(wc.freeWaitingMinutes) || 0),
    chargePerMinute: perMin,
    maxBillableMinutes: maxBillable,
    maxNoShowPrompts: Math.max(0, Number(wc.maxNoShowPrompts) || 0),
    noShowPromptMinutes: Math.max(0, Number(wc.noShowPromptMinutes) || 0),
    noShowGraceMinutes: Math.max(0, Number(wc.noShowGraceMinutes) || 0),
  };
}

/**
 * Calculate final trip fare at completion time.
 * One-Way Trip (Hourly & Outstation): (Time + Distance/KM)
 * Round Trip (Hourly & Outstation): Hours base (admin configured)
 */
export async function calculateFinalTripFare({
  booking,
  actualDurationMin = 0,
  actualKm = 0,
}) {
  if (!booking) throw new ApiError(400, 'Booking object is required');
  const pricing = await getServicePricingByTypeService(booking.serviceType);
  if (!pricing) throw new ApiError(404, 'Service pricing configuration not found');

  const isHourly = booking.serviceType === SERVICE_TYPES.HOURLY;
  const isOutstation = booking.serviceType === SERVICE_TYPES.OUTSTATION;

  const tripType = isHourly
    ? booking.hourly?.tripType || 'round_trip'
    : isOutstation
      ? booking.outstation?.tripType || 'round_trip'
      : 'round_trip';

  const durationMin = Math.max(0, Number(actualDurationMin) || 0);
  const kmDistance = Math.max(
    0,
    Number(actualKm) ||
      Number(booking.hourly?.estimatedKm) ||
      Number(booking.outstation?.estimatedKm) ||
      0,
  );

  let fareBreakdown = null;

  if (isHourly) {
    let slab = null;
    if (booking.hourly?.slabId) {
      slab = pricing.slabs.id(booking.hourly.slabId);
    }
    const isCustom = !!booking.hourly?.isCustomDuration;
    const bookedHours = booking.hourly?.durationHours || 1;

    // Retain night charge if already triggered at booking time, or if actual ride crossed night window
    const wasNightTriggered = Boolean(
      booking.fareSnapshot?.breakdown?.nightChargeTriggered ||
        (Number(booking.fareSnapshot?.breakdown?.nightCharge) > 0),
    );
    const coversNight = rideCoversNightWindow(
      booking.timeline?.startedAt || booking.hourly?.scheduledStartAt || new Date(),
      Math.ceil(durationMin / 60) || bookedHours,
      pricing.nightCharge,
    );
    const isNight = wasNightTriggered || coversNight;

    fareBreakdown = calculateHourlyFare({
      pricing,
      slab,
      isCustomDuration: isCustom,
      actualDurationMin: durationMin,
      bookedHours,
      isNightRide: isNight,
      waitingMinutes: booking.waiting?.waitedMinutes || 0,
      tollParking: 0,
      foodProvided: true,
      stayProvided: true,
      tripType,
      estimatedKm: kmDistance,
    });
  } else if (isOutstation) {
    const days = Number(booking.outstation?.days) || 1;
    // Charge for the days actually used, floored at one and capped at the
    // days booked. `tripEndedAt` is frozen on the first End-trip tap, so
    // this is stable across end-trip → driver-confirms → complete and
    // across repeat taps.
    const billedDays = billedOutstationDays({
      startedAt: booking.timeline?.startedAt,
      endedAt: booking.timeline?.tripEndedAt,
      bookedDays: days,
    });
    const wasNightTriggered = Boolean(
      booking.fareSnapshot?.breakdown?.nightChargeTriggered ||
        (Number(booking.fareSnapshot?.breakdown?.nightCharge) > 0),
    );
    const coversNight = isNightRideAt(
      booking.timeline?.startedAt || booking.outstation?.pickupAt || new Date(),
      pricing.nightCharge,
    );
    const isNight = wasNightTriggered || coversNight;

    fareBreakdown = calculateOutstationFare({
      pricing,
      days,
      billedDays,
      actualKm: kmDistance,
      foodProvided: booking.outstation?.needsFood ?? true,
      stayProvided: booking.outstation?.needsStay ?? true,
      tripType,
      estimatedKm: kmDistance,
    });
  } else {
    fareBreakdown = booking.fareSnapshot?.breakdown || {};
  }

  return {
    pricingId: pricing._id,
    serviceType: booking.serviceType,
    fareBreakdown,
  };
}

