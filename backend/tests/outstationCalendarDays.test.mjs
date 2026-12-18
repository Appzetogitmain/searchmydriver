// Outstation calendar-day billing.   Run: npm run test:days
//
// The rule, in the owner's words: "a day should be calculated from 12:00am".
// Book a ride at 10:45 pm and end it at 3:00 pm the next afternoon and that
// is TWO days — 10:45 pm→12:00 am, then 12:00 am→3:00 pm — not one.
//
// Before this suite existed, two different rules were live at once:
//   - booking time  counted distinct calendar dates (correct);
//   - trip end      counted rolling 24-hour blocks AND capped the result at
//                   the days booked, so the ride above billed exactly 1 day.
// A customer was therefore quoted on one rule and charged on another, and
// the gap was always in the customer's favour and against the driver.
//
// Pure unit test: no database, no network, no mocks. Only the real pricing
// functions and a literal pricing config.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.APP_TIMEZONE = process.env.APP_TIMEZONE || 'Asia/Kolkata';

const {
  calendarDaysBetween,
  billedOutstationDays,
  calculateOutstationFare,
} = await import(path.join(BACKEND, 'src/services/pricing.service.js'));

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};
const eq = (name, actual, expected) =>
  check(name, actual === expected, `(got ${actual}, want ${expected})`);

/** An IST wall-clock instant, written the way a human reads the invoice. */
const ist = (s) => new Date(`${s}+05:30`);

// ── 1. calendarDaysBetween ────────────────────────────────────────────────
console.log('\n--- calendarDaysBetween (IST calendar dates) ---');

// The exact trip from the bug report: booked for one day, started 15 Dec
// 10:15 pm, ended 16 Dec 8:39 am. Ten hours, but two calendar dates.
eq('22:15 → 08:39 next morning is 2 days',
  calendarDaysBetween(ist('2026-12-15T22:15:00'), ist('2026-12-16T08:39:00')), 2);
eq('owner\u2019s example: 22:45 → 15:00 next day is 2 days',
  calendarDaysBetween(ist('2026-12-15T22:45:00'), ist('2026-12-16T15:00:00')), 2);
eq('same-day 09:00 → 20:00 is 1 day',
  calendarDaysBetween(ist('2026-12-15T09:00:00'), ist('2026-12-15T20:00:00')), 1);
eq('two minutes spanning midnight is 2 days',
  calendarDaysBetween(ist('2026-12-15T23:59:00'), ist('2026-12-16T00:01:00')), 2);
eq('Mon 09:00 → Wed 14:00 is 3 days',
  calendarDaysBetween(ist('2026-12-14T09:00:00'), ist('2026-12-16T14:00:00')), 3);
// Deliberate change from the old 24-hour-block rule, which called this 3.
eq('Mon 09:00 → Thu 09:00 is 4 days (was 3 under 24h blocks)',
  calendarDaysBetween(ist('2026-12-14T09:00:00'), ist('2026-12-17T09:00:00')), 4);
eq('missing bound falls back to 1', calendarDaysBetween(null, new Date()), 1);
eq('inverted span falls back to 1',
  calendarDaysBetween(ist('2026-12-16T09:00:00'), ist('2026-12-15T09:00:00')), 1);

// The regression that made the old server-local `setHours(0,0,0,0)` unsafe:
// 00:30 IST on 16 Dec is 19:00 UTC on 15 Dec. A UTC-hosted server used to
// place these two instants on DIFFERENT dates and bill a 30-minute ride as
// two days. Anchoring to APP_TIMEZONE keeps both on 16 Dec.
eq('00:10 → 00:40 IST is 1 day even on a UTC server',
  calendarDaysBetween(ist('2026-12-16T00:10:00'), ist('2026-12-16T00:40:00')), 1);

// ── 2. billedOutstationDays ───────────────────────────────────────────────
console.log('\n--- billedOutstationDays (what the trip is charged on) ---');

eq('the bug report: 1 day booked, ran past midnight, bills 2',
  billedOutstationDays({
    startedAt: ist('2026-12-15T22:15:00'),
    endedAt: ist('2026-12-16T08:39:00'),
    bookedDays: 1,
  }), 2);
eq('stays inside the booked day → bills 1',
  billedOutstationDays({
    startedAt: ist('2026-12-15T09:00:00'),
    endedAt: ist('2026-12-15T19:00:00'),
    bookedDays: 1,
  }), 1);
eq('finished early: 5 booked, used 3 → bills 3',
  billedOutstationDays({
    startedAt: ist('2026-12-14T09:00:00'),
    endedAt: ist('2026-12-16T14:00:00'),
    bookedDays: 5,
  }), 3);
eq('abandoned after five minutes still owes the 1-day floor',
  billedOutstationDays({
    startedAt: ist('2026-12-15T09:00:00'),
    endedAt: ist('2026-12-15T09:05:00'),
    bookedDays: 3,
  }), 1);
eq('never started → booked days untouched',
  billedOutstationDays({ startedAt: null, endedAt: null, bookedDays: 4 }), 4);

// ── 3. calculateOutstationFare ────────────────────────────────────────────
console.log('\n--- calculateOutstationFare (money) ---');

const pricing = {
  outstation: {
    dailyRate: 1100,
    perKmRate: 0,
    foodAllowancePerDay: 300,
    stayAllowancePerNight: 500,
    oneWayCharge: { perKmRate: 6 },
  },
  gstPercent: 18,
  serviceChargePercent: 5,
  platformCommissionPercent: 10,
};

// Booked 1 day, ran into a 2nd. The daily rate must double and the trip
// must now carry one night of stay allowance it did not have before.
const overrun = calculateOutstationFare({
  pricing,
  days: 1,
  billedDays: 2,
  actualKm: 21,
  foodProvided: true,
  stayProvided: true,
  tripType: 'one_way',
  estimatedKm: 21,
});
eq('overrun: charged on 2 days', overrun.days, 2);
eq('overrun: bookedDays preserved for the invoice', overrun.bookedDays, 1);
eq('overrun: reports 1 extra day', overrun.overrunDays, 1);
eq('overrun: no proration claimed', overrun.proratedDays, 0);
eq('overrun: nights follows days', overrun.nights, 1);
eq('overrun: daily rate doubles', overrun.dailyRateTotal, 2200);

// The clamp this change removed. Under the old code `billedDays` above was
// silently reduced to `bookedDays`, which is the second day given away free.
check('overrun: 2nd day is no longer free',
  overrun.dailyRateTotal > calculateOutstationFare({
    pricing, days: 1, billedDays: 1, actualKm: 21,
    foodProvided: true, stayProvided: true, tripType: 'one_way', estimatedKm: 21,
  }).dailyRateTotal);

// Early finish must keep working exactly as before — this change is not
// allowed to turn a refund into a charge.
const early = calculateOutstationFare({
  pricing,
  days: 5,
  billedDays: 3,
  actualKm: 400,
  foodProvided: false,
  stayProvided: false,
  tripType: 'round_trip',
  estimatedKm: 400,
});
eq('early finish: charged on 3 days', early.days, 3);
eq('early finish: reports 2 unused days', early.proratedDays, 2);
eq('early finish: no overrun claimed', early.overrunDays, 0);
eq('early finish: food scales with days', early.foodAllowanceTotal, 900);
eq('early finish: stay scales with nights', early.stayAllowanceTotal, 1000);

// Quote time passes no `billedDays` at all; nothing may shift.
const quote = calculateOutstationFare({
  pricing, days: 2, actualKm: 300,
  foodProvided: false, stayProvided: false,
  tripType: 'round_trip', estimatedKm: 300,
});
eq('quote: billed on the booked days', quote.days, 2);
eq('quote: no overrun', quote.overrunDays, 0);
eq('quote: no proration', quote.proratedDays, 0);

// Driver earnings are derived from the subtotal, so the extra day must
// reach the driver rather than being absorbed by the platform.
check('overrun: driver earns more than on a single day',
  overrun.driverEarning > calculateOutstationFare({
    pricing, days: 1, billedDays: 1, actualKm: 21,
    foodProvided: true, stayProvided: true, tripType: 'one_way', estimatedKm: 21,
  }).driverEarning);

console.log(`\n${fail === 0 ? 'OK' : 'FAILED'}  ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
