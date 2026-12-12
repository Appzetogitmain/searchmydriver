/**
 * Shared outstation duration math used by the variant + duration pages
 * and the review/confirm displays. Keep this in lockstep with the
 * backend's `computeOutstationDuration` in `booking.service.js` —
 * server is the source of truth, but the UI re-derives the same
 * numbers locally so the provisional fare matches what the server
 * will return.
 *
 *   Days  = number of DISTINCT calendar dates the trip spans
 *           (local time). A day ends at midnight (00:00), so crossing
 *           00:00 starts a new day. Same-day = 1, overnight = 2, etc.
 *   Nights = days − 1 (one less night than days, since the customer
 *           is back home on the final day).
 *
 * Returns `{ days: 1, nights: 0 }` for missing / invalid / inverted
 * inputs so caller math never blows up.
 */
export function computeOutstationDuration(pickupAt, expectedReturnAt) {
  if (!pickupAt || !expectedReturnAt) return { days: 1, nights: 0 };
  const start = new Date(pickupAt);
  const end = new Date(expectedReturnAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return { days: 1, nights: 0 };
  }
  if (end.getTime() <= start.getTime()) return { days: 1, nights: 0 };

  const startMidnight = new Date(start);
  startMidnight.setHours(0, 0, 0, 0);
  const endMidnight = new Date(end);
  endMidnight.setHours(0, 0, 0, 0);
  const calendarSpan = Math.round(
    (endMidnight.getTime() - startMidnight.getTime()) / 86_400_000,
  );
  const days = Math.max(1, calendarSpan + 1);
  return { days, nights: Math.max(0, days - 1) };
}

/**
 * One-way outstation duration derived from the Google Directions route
 * travel time in minutes.
 *
 * A day ends at midnight (00:00) — once the clock rolls over, the next
 * day has begun. So days = number of DISTINCT calendar dates the drive
 * spans, from pickup to the projected arrival (pickup + route minutes),
 * the same rule round trips use:
 *   e.g. pickup Mon 09:00 + 300 min  -> arrives Mon 14:00 => 1 day, 0 nights
 *   e.g. pickup Mon 22:00 + 300 min  -> arrives Tue 03:00 => 2 days, 1 night
 *   e.g. pickup Mon 06:00 + 1807 min -> arrives Tue 12:07 => 2 days, 1 night
 *
 * Without a `pickupAt` anchor the drive can't be placed on a calendar,
 * so we fall back to whole 24-hour blocks rounded up.
 *
 * Falls back to `{ days: 1, nights: 0 }` when minutes are missing or <= 0.
 */
export function computeOutstationOneWayDuration(routeMinutes, pickupAt) {
  const mins = Number(routeMinutes);
  if (!Number.isFinite(mins) || mins <= 0) return { days: 1, nights: 0 };

  const start = pickupAt ? new Date(pickupAt) : null;
  if (!start || Number.isNaN(start.getTime())) {
    const days = Math.max(1, Math.ceil(mins / 1440));
    return { days, nights: Math.max(0, days - 1) };
  }

  const arrival = new Date(start.getTime() + mins * 60_000);
  return computeOutstationDuration(start, arrival);
}

/**
 * Format route travel minutes into a readable label with days/hours/minutes.
 *   - < 60 min:    "45 min"
 *   - < 1440 min:  "5h 30m"
 *   - >= 1440 min: "1d 6h 7m"
 */
export function formatRouteDuration(minutes) {
  const mins = Number(minutes);
  if (!Number.isFinite(mins) || mins < 0) return '';
  const total = Math.round(mins);
  if (total < 60) return `${total} min`;
  const days = Math.floor(total / 1440);
  const rem = total % 1440;
  const hours = Math.floor(rem / 60);
  const m = rem % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (m > 0) parts.push(`${m}m`);
  return parts.join(' ');
}

/**
 * Pad a number with a leading zero — used to build values accepted
 * by `<input type="datetime-local">` (YYYY-MM-DDTHH:mm).
 */
function pad(n) {
  return String(n).padStart(2, '0');
}

/**
 * Convert an ISO string / Date to the format `<input type="datetime-local">`
 * expects (no timezone suffix, local time). Returns null when the
 * input can't be parsed.
 */
export function toDateTimeInputValue(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatLocalDateTimeInput(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Earliest pickup the customer is allowed to pick, given the
 * admin-configured outstation lead time (`scheduledDispatch
 * .MIN_SCHEDULED_LEAD_HOURS` on the outstation `ServicePricing` doc).
 * The backend enforces the same lower bound on create — keeping the
 * input's `min` attribute in lockstep avoids a confusing "pick a later
 * time" 422 after the user already submitted.
 *
 * Returns a value formatted for `<input type="datetime-local">` (local
 * time, no timezone suffix).
 */
export function minPickupInputValue(leadHours = 0) {
  const safeLead = Math.max(0, Number(leadHours) || 0);
  const d = new Date(Date.now() + safeLead * 60 * 60 * 1000);
  return formatLocalDateTimeInput(d);
}

/**
 * Default pickup datetime — `leadHours` from now, rounded to the
 * next whole hour. Falls back to "now" when lead is
 * unspecified so the picker still lands on a usable value before the
 * pricing payload arrives.
 */
export function defaultPickupInputValue(leadHours = 0) {
  const safeLead = Math.max(0, Number(leadHours) || 0);
  const d = new Date(Date.now() + safeLead * 60 * 60 * 1000);
  // Round UP to the next whole hour so the picker doesn't show a stale
  // minute value (matters when `lead` is fractional, e.g. 1.5h).
  if (d.getMinutes() > 0 || d.getSeconds() > 0 || d.getMilliseconds() > 0) {
    d.setHours(d.getHours() + 1, 0, 0, 0);
  } else {
    d.setMinutes(0, 0, 0);
  }
  return formatLocalDateTimeInput(d);
}

/**
 * Default return datetime — same time, next day. Sensible "1-day
 * overnight" starting point that the user can adjust either way.
 */
export function defaultReturnInputValue(pickupInputValue) {
  const base = pickupInputValue
    ? new Date(pickupInputValue)
    : new Date(Date.now() + 60 * 60 * 1000);
  if (Number.isNaN(base.getTime())) return defaultPickupInputValue();
  const d = new Date(base.getTime() + 24 * 60 * 60 * 1000);
  return formatLocalDateTimeInput(d);
}
