// Outstation partial-distance billing.   Run: npm run test:outstation
//
// The scenario under test, in the owner's words: a customer books an
// outstation trip Ahmedabad -> Delhi, but actually stops at Indore. They
// should be charged for Ahmedabad -> Indore, not Ahmedabad -> Delhi.
//
// This suite does not assume the feature works. It walks the real production
// services and records what they actually do, so each section is either a
// regression guard on behaviour that is correct, or a documented, reproducible
// demonstration of a gap. Sections whose names begin with "GAP" assert the
// *present, wrong* behaviour on purpose — when the gap is fixed, that check
// must be inverted, which is exactly the signal we want.
//
// Nothing is stubbed except the GPS fixes, which stand in for the driver's
// phone. Redis / Firebase / SMS / Razorpay are stripped from the environment
// so nothing outside this process is touched; pricing is copied read-only
// from the configured database so the fares are the real ones.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { MongoMemoryServer } from 'mongodb-memory-server';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(BACKEND, '.env') });
const REAL_URI = process.env.MONGO_URI;
const REAL_DB = process.env.DB_NAME;
for (const k of Object.keys(process.env)) {
  if (/^(REDIS|FIREBASE|SMS_|RAZORPAY|CLOUDINARY)/.test(k)) delete process.env[k];
}
const mongoose = (await import('mongoose')).default;
const imp = (p) => import(path.join(BACKEND, 'src', p));

let pass = 0, fail = 0;
const gaps = [];
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};
/** Asserts current (wrong) behaviour and records it as a gap to fix. */
const gap = (name, cond, note, extra = '') => {
  check(`GAP  ${name}`, cond, extra);
  if (cond) gaps.push(note);
};
const near = (a, b, tol = 0.02) => Math.abs(a - b) <= tol;
const money = (n) => `₹${Number(n).toFixed(2)}`;

const realConn = await mongoose.createConnection(REAL_URI, { dbName: REAL_DB }).asPromise();
const pricingDocs = await realConn.db.collection('servicepricings').find({}).toArray();
await realConn.close();

const mem = await MongoMemoryServer.create();
await mongoose.connect(mem.getUri(), { dbName: 'outstationdist' });
await mongoose.connection.db.collection('servicepricings').insertMany(pricingDocs);

const Booking = (await imp('models/booking.model.js')).default;
const User = (await imp('models/user.model.js')).default;
const { Driver } = await imp('models/driverModels/driver.model.js');
const {
  calculateOutstationFare,
  billedOutstationDays,
  calculateFinalTripFare,
} = await imp('services/pricing.service.js');
const {
  accumulateTripDistance,
  resetTripDistance,
  tripKm,
  haversineMeters,
} = await imp('services/tripDistance.service.js');
const { refundFareOverpayment, effectiveTotalForBooking, amountDueForBooking } =
  await imp('services/bookingExtension.service.js');
const trip = await imp('services/bookingTrip.service.js');
const dispatch = await imp('services/bookingDispatch.service.js');
const { creditWalletService } = await imp('services/wallet.service.js');

const outstationPricing = pricingDocs.find((p) => p.serviceType === 'outstation');
if (!outstationPricing) {
  console.error('No outstation pricing document in the configured database — cannot test.');
  process.exit(1);
}

// Real places, real road distances (Google Directions, Dec 2025).
const AHMEDABAD = { lat: 23.0225, lng: 72.5714 };
const INDORE = { lat: 22.7196, lng: 75.8577 };
const DELHI = { lat: 28.6139, lng: 77.2090 };
const KM_AHM_DELHI = 935;   // what the customer books
const KM_AHM_INDORE = 390;  // where they actually stop
const DAY = 24 * 60 * 60 * 1000;
const MIN = 60_000;

const o = outstationPricing.outstation || {};
console.log('\nLive outstation pricing in the configured database:');
console.log(`   dailyRate                 ₹${o.dailyRate ?? 0}/day`);
console.log(`   outstation.perKmRate      ₹${o.perKmRate ?? 0}/km   ${o.perKmRate ? '' : '  <-- not configured'}`);
console.log(`   oneWayCharge.perKmRate    ₹${outstationPricing.oneWayCharge?.perKmRate ?? 0}/km` +
  `  (enabled: ${!!outstationPricing.oneWayCharge?.enabled})`);
console.log(`   foodAllowancePerDay       ₹${o.foodAllowancePerDay ?? 0}/day`);
console.log(`   stayAllowancePerNight     ₹${o.stayAllowancePerNight ?? 0}/night`);
console.log(`   serviceChargePercent      ${outstationPricing.serviceChargePercent ?? 0}%`);
console.log(`   gstPercent                ${outstationPricing.gstPercent ?? 0}%`);

/* ------------------------------------------------------------------ */
console.log('\n[A] Day proration — billedOutstationDays');
/* ------------------------------------------------------------------ */
check('5 booked days, wrapped up in 3 -> bills 3',
  billedOutstationDays({
    startedAt: new Date('2026-01-01T09:00:00Z'),
    endedAt: new Date('2026-01-03T14:00:00Z'),
    bookedDays: 5,
  }) === 3);
// Days are now DISTINCT CALENDAR DATES in APP_TIMEZONE, not rolling 24-hour
// blocks. 09:00Z is 14:30 IST, so 1 Jan -> 4 Jan touches four dates and bills
// four days. Under the old block rule this was 3: the customer was quoted on
// calendar dates at booking time and charged on blocks at the end, and the
// difference was always a free day. See `billedOutstationDays`.
check('72 h across four calendar dates is 4 days',
  billedOutstationDays({
    startedAt: new Date('2026-01-01T09:00:00Z'),
    endedAt: new Date('2026-01-04T09:00:00Z'),
    bookedDays: 5,
  }) === 4);
check('an extra minute inside the same date does not add a day',
  billedOutstationDays({
    startedAt: new Date('2026-01-01T09:00:00Z'),
    endedAt: new Date('2026-01-04T09:01:00Z'),
    bookedDays: 5,
  }) === 4);
check('a trip abandoned after 5 minutes still owes the 1-day minimum',
  billedOutstationDays({
    startedAt: new Date('2026-01-01T09:00:00Z'),
    endedAt: new Date('2026-01-01T09:05:00Z'),
    bookedDays: 5,
  }) === 1);
// Gap 5 below noted that extra DAYS were simply given away: the result was
// clamped to `bookedDays`, so a ride that ran long billed the days it booked
// and the rest were free. The clamp is gone — overrun days are billed and
// collected at completion by `settleFareUnderpayment`.
check('overruns are billed, not capped at the booked days',
  billedOutstationDays({
    startedAt: new Date('2026-01-01T09:00:00Z'),
    endedAt: new Date('2026-01-20T09:00:00Z'),
    bookedDays: 5,
  }) === 20);
check('a trip that never started bills the booked days untouched',
  billedOutstationDays({ bookedDays: 5 }) === 5);

/* ------------------------------------------------------------------ */
console.log('\n[B] What the LIVE config actually charges for distance');
/* ------------------------------------------------------------------ */
// This is the finding that decides whether the whole feature is even
// reachable in production today.
const quoteRound = calculateOutstationFare({
  pricing: outstationPricing,
  days: 3,
  tripType: 'round_trip',
  estimatedKm: KM_AHM_DELHI * 2,
  foodProvided: true,
  stayProvided: true,
});
console.log(`        round trip, 3 days, ${KM_AHM_DELHI * 2} km quoted:`);
console.log(`          dailyRateTotal ${money(quoteRound.dailyRateTotal)}` +
  `  distanceCharge ${money(quoteRound.distanceCharge)}` +
  `  oneWayCharge ${money(quoteRound.oneWayCharge)}` +
  `  total ${money(quoteRound.totalPayable)}`);

gap('a ROUND-TRIP outstation fare contains no distance component at all',
  quoteRound.distanceCharge === 0 && quoteRound.oneWayCharge === 0,
  'outstation.perKmRate is not set in the live pricing doc, and oneWayCharge ' +
  'only applies to one_way. A round-trip outstation fare is dailyRate x days ' +
  'and nothing else — so stopping at Indore instead of Delhi cannot change ' +
  'the distance charge, because there is none.',
  `(distanceCharge ${money(quoteRound.distanceCharge)}, oneWayCharge ${money(quoteRound.oneWayCharge)})`);

const quoteOneWay = calculateOutstationFare({
  pricing: outstationPricing,
  days: 1,
  tripType: 'one_way',
  estimatedKm: KM_AHM_DELHI,
  foodProvided: true,
  stayProvided: true,
});
console.log(`        one way, 1 day, ${KM_AHM_DELHI} km quoted:`);
console.log(`          dailyRateTotal ${money(quoteOneWay.dailyRateTotal)}` +
  `  oneWayCharge ${money(quoteOneWay.oneWayCharge)}` +
  `  total ${money(quoteOneWay.totalPayable)}`);
check('a ONE-WAY outstation fare does charge per km (via oneWayCharge)',
  quoteOneWay.oneWayCharge > 0,
  `(${money(quoteOneWay.oneWayCharge)})`);
check('…at the configured one-way rate × the quoted km',
  near(quoteOneWay.oneWayCharge,
    (outstationPricing.oneWayCharge?.perKmRate || 0) * KM_AHM_DELHI, 0.02),
  `(${money(quoteOneWay.oneWayCharge)})`);

/* ------------------------------------------------------------------ */
console.log('\n[C] calculateOutstationFare distance input precedence');
/* ------------------------------------------------------------------ */
// `distanceKm = estimatedKm || actualKm` — estimatedKm wins. Harmless only
// because calculateFinalTripFare sets BOTH to the measured number. Any future
// caller that passes the booked estimate plus a real actualKm silently bills
// the estimate.
const withKmRate = { ...outstationPricing, outstation: { ...o, perKmRate: 10 } };
const precedence = calculateOutstationFare({
  pricing: withKmRate,
  days: 1,
  tripType: 'round_trip',
  estimatedKm: KM_AHM_DELHI,
  actualKm: KM_AHM_INDORE,
});
gap('estimatedKm silently overrides actualKm when both are supplied',
  near(precedence.estimatedKm, KM_AHM_DELHI, 0.02),
  'calculateOutstationFare resolves distance as `estimatedKm || actualKm`. ' +
  'It is only safe today because calculateFinalTripFare passes the measured ' +
  'km as BOTH arguments. A caller that passes the booked estimate alongside a ' +
  'real measured distance bills the estimate with no warning.',
  `(used ${precedence.estimatedKm} km, actual was ${KM_AHM_INDORE} km)`);

/* ------------------------------------------------------------------ */
console.log('\n[D] calculateFinalTripFare rebills on the measured distance');
/* ------------------------------------------------------------------ */
const user = await User.create({
  name: 'Outstation User', email: `os${Date.now()}@t.local`, role: 'user',
});
const mkBooking = (over = {}) => Booking.create({
  bookingNumber: `OS${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
  userId: user._id,
  serviceType: 'outstation',
  bookingType: 'outstation',
  city: 'Ahmedabad',
  pickup: {
    address: 'Ahmedabad', city: 'Ahmedabad',
    location: { type: 'Point', coordinates: [AHMEDABAD.lng, AHMEDABAD.lat] },
  },
  dropoff: {
    address: 'Delhi', city: 'Delhi',
    location: { type: 'Point', coordinates: [DELHI.lng, DELHI.lat] },
  },
  outstation: {
    destinationAddress: 'Delhi',
    pickupAt: new Date(), expectedReturnAt: new Date(Date.now() + DAY),
    startDate: new Date(), endDate: new Date(Date.now() + DAY),
    days: 1, nights: 0,
    needsFood: true, needsStay: true,
    tripType: 'one_way',
    estimatedKm: KM_AHM_DELHI,
  },
  fareSnapshot: { baseFare: 1100, total: quoteOneWay.totalPayable },
  ...over,
});

const bookedBooking = await mkBooking({
  status: 'started',
  timeline: {
    startedAt: new Date(Date.now() - 6 * 60 * MIN),
    tripEndedAt: new Date(),
  },
});

const asQuoted = await calculateFinalTripFare({
  booking: bookedBooking.toObject(), actualDurationMin: 360, actualKm: 0,
});
check('with no measured distance it falls back to the booked estimate',
  near(asQuoted.fareBreakdown.estimatedKm, KM_AHM_DELHI, 0.02),
  `(${asQuoted.fareBreakdown.estimatedKm} km)`);

const asDriven = await calculateFinalTripFare({
  booking: bookedBooking.toObject(), actualDurationMin: 360, actualKm: KM_AHM_INDORE,
});
check('a measured distance overrides the booked estimate',
  near(asDriven.fareBreakdown.estimatedKm, KM_AHM_INDORE, 0.02),
  `(${asDriven.fareBreakdown.estimatedKm} km)`);
check('…and the per-km charge drops to Ahmedabad -> Indore',
  near(asDriven.fareBreakdown.oneWayCharge,
    (outstationPricing.oneWayCharge?.perKmRate || 0) * KM_AHM_INDORE, 0.02),
  `(${money(asDriven.fareBreakdown.oneWayCharge)})`);
check('…so the customer owes materially less than the Delhi quote',
  asDriven.fareBreakdown.totalPayable < asQuoted.fareBreakdown.totalPayable,
  `(${money(asDriven.fareBreakdown.totalPayable)} vs ${money(asQuoted.fareBreakdown.totalPayable)})`);
console.log(`        Delhi quote ${money(asQuoted.fareBreakdown.totalPayable)}` +
  ` -> Indore actual ${money(asDriven.fareBreakdown.totalPayable)}` +
  `  (saves ${money(asQuoted.fareBreakdown.totalPayable - asDriven.fareBreakdown.totalPayable)})`);

/* ------------------------------------------------------------------ */
console.log('\n[E] GAP — can the GPS meter actually measure 390 km?');
/* ------------------------------------------------------------------ */
// The rebill in [D] is only as good as the number feeding it. The meter sums
// haversine chords between consecutive fixes and DISCARDS any leg over 2 km
// as an implausible jump. That is right for a 20-minute city ride. On a
// 6-hour highway run it depends entirely on the driver's phone never pausing
// its emits.
const MAX_LEG_M = 2000;
const HIGHWAY_MPS = 90_000 / 3600; // 90 km/h
console.log(`        meter discards any leg over ${MAX_LEG_M} m.`);
console.log(`        at 90 km/h that is any emit gap longer than ` +
  `${(MAX_LEG_M / HIGHWAY_MPS).toFixed(0)} s.`);

// A straight 12.5 km of highway, walked three different ways.
const STRETCH_KM = 12.5;
const degPerKm = 1 / 111.32; // along a meridian
const driveStretch = async (driverId, legs) => {
  await resetTripDistance(driverId ? undefined : undefined); // no-op guard
  const stepDeg = (STRETCH_KM / legs) * degPerKm;
  for (let i = 0; i <= legs; i += 1) {
    await accumulateTripDistance(driverId, {
      lat: AHMEDABAD.lat + stepDeg * i,
      lng: AHMEDABAD.lng,
      accuracy: 8,
    });
  }
};

const mkMeterRig = async (phone) => {
  const d = await Driver.create({
    name: `Meter ${phone}`, phone, email: `m${phone}@t.local`,
    approvalStatus: 'approved', city: 'Ahmedabad', isOnline: true,
  });
  const b = await mkBooking({
    driverId: d._id, status: 'started', timeline: { startedAt: new Date() },
  });
  await resetTripDistance(b._id);
  return { d, b };
};

// 1. Phone emitting every 5 s as designed: 100 legs of 125 m.
const rigDense = await mkMeterRig('9000090001');
await driveStretch(rigDense.d._id, 100);
const denseKm = tripKm(await Booking.findById(rigDense.b._id).lean());
check(`a clean 5 s GPS stream measures the full ${STRETCH_KM} km`,
  near(denseKm, STRETCH_KM, 0.05), `(${denseKm.toFixed(2)} km)`);

// 2. Same road, same car, but the app only emitted every 5 minutes
//    (backgrounded / dozing / signal poor). Every leg is now 2.5 km.
const rigSparse = await mkMeterRig('9000090002');
await driveStretch(rigSparse.d._id, 5);
const sparseKm = tripKm(await Booking.findById(rigSparse.b._id).lean());
gap(`the same ${STRETCH_KM} km measures ${sparseKm.toFixed(2)} km when emits are 5 min apart`,
  sparseKm === 0,
  `Every leg over ${MAX_LEG_M} m is discarded as an implausible jump, so an ` +
  'emit gap longer than ~80 s at highway speed contributes ZERO billable ' +
  'distance. On a multi-hour outstation run (app backgrounded, screen off, ' +
  'tunnel, overnight halt) this silently erases whole segments. There is no ' +
  'floor and no cross-check against the routed distance, so the fare can ' +
  'collapse far below what was actually driven — and the driver absorbs it.',
  `(${sparseKm.toFixed(2)} km measured vs ${STRETCH_KM} km driven)`);

// 3. Realistic: mostly clean, with one 6-minute background gap in the middle.
const rigMixed = await mkMeterRig('9000090003');
const stepDeg = (STRETCH_KM / 100) * degPerKm;
for (let i = 0; i <= 40; i += 1) {
  await accumulateTripDistance(rigMixed.d._id, {
    lat: AHMEDABAD.lat + stepDeg * i, lng: AHMEDABAD.lng, accuracy: 8,
  });
}
// App stops emitting for 6 min; car covers legs 40 -> 64 (3 km) unseen.
for (let i = 64; i <= 100; i += 1) {
  await accumulateTripDistance(rigMixed.d._id, {
    lat: AHMEDABAD.lat + stepDeg * i, lng: AHMEDABAD.lng, accuracy: 8,
  });
}
const mixedKm = tripKm(await Booking.findById(rigMixed.b._id).lean());
const lostKm = STRETCH_KM - mixedKm;
gap(`one 6-minute emit gap loses ${lostKm.toFixed(2)} km of ${STRETCH_KM} km`,
  lostKm > 2.5,
  `A single backgrounded stretch is billed as zero distance. On the ` +
  `Ahmedabad -> Indore run this scales: the lost fraction here is ` +
  `${((lostKm / STRETCH_KM) * 100).toFixed(0)}%.`,
  `(measured ${mixedKm.toFixed(2)} km)`);
console.log(`        extrapolated to ${KM_AHM_INDORE} km at the same loss rate: ` +
  `would bill ~${(KM_AHM_INDORE * (mixedKm / STRETCH_KM)).toFixed(0)} km ` +
  `= ${money((outstationPricing.oneWayCharge?.perKmRate || 0) * KM_AHM_INDORE * (mixedKm / STRETCH_KM))}` +
  ` instead of ${money((outstationPricing.oneWayCharge?.perKmRate || 0) * KM_AHM_INDORE)}`);

// Chord summing itself is accurate when fixes are dense: section [E].1 above
// measured a straight 12.5 km to within 50 m. The figure below is context for
// the end-to-end section, which "drives" the great circle rather than the
// real highway — so it measures the chord, not the road.
const chordKm = haversineMeters(AHMEDABAD, INDORE) / 1000;
console.log(`        for reference: straight-line Ahmedabad -> Indore is ${chordKm.toFixed(0)} km,` +
  ` the road is ${KM_AHM_INDORE} km (${(((KM_AHM_INDORE - chordKm) / KM_AHM_INDORE) * 100).toFixed(0)}% longer).`);
check('dense chord summing is accurate — error under 0.5% on a clean stream',
  Math.abs(denseKm - STRETCH_KM) / STRETCH_KM < 0.005,
  `(${((Math.abs(denseKm - STRETCH_KM) / STRETCH_KM) * 100).toFixed(2)}% off)`);

/* ------------------------------------------------------------------ */
console.log('\n[F] GAP — nothing caps the distance at what was quoted');
/* ------------------------------------------------------------------ */
// Neither days nor distance is capped at what was quoted any more. Days at
// least announce themselves: an overrun is stamped on `fareProration` and
// shown to the customer and the driver as "ran past midnight". Distance has
// no equivalent — it is silently added.
const detoured = await calculateFinalTripFare({
  booking: bookedBooking.toObject(),
  actualDurationMin: 360,
  actualKm: KM_AHM_DELHI + 300, // scenic route
});
gap('a measured distance above the quote is billed in full, with no consent step',
  detoured.fareBreakdown.totalPayable > asQuoted.fareBreakdown.totalPayable,
  'Extra KM are added to the final fare with no consent step and no record ' +
  'of why. A detour — or GPS noise — bills the customer above the quote, and ' +
  'amountDueForBooking asks them for the difference. Overrun DAYS now bill ' +
  'too, but they are at least stamped on fareProration and explained on the ' +
  'trip screens; distance has no such trail.',
  `(quoted ${money(asQuoted.fareBreakdown.totalPayable)}, billed ${money(detoured.fareBreakdown.totalPayable)})`);

/* ------------------------------------------------------------------ */
console.log('\n[G] GAP — one-way outstation can double-charge distance');
/* ------------------------------------------------------------------ */
// calculateOutstationFare adds outstation.perKmRate x km for EVERY trip type,
// and then oneWayCharge.perKmRate x km again on top for one_way. Both are
// admin-editable on the same pricing screen.
const bothRates = {
  ...outstationPricing,
  outstation: { ...o, perKmRate: 8 },
  oneWayCharge: { enabled: true, perKmRate: 6 },
};
const doubled = calculateOutstationFare({
  pricing: bothRates, days: 1, tripType: 'one_way', estimatedKm: 100,
});
gap('both per-km rates apply at once on a one-way trip',
  doubled.distanceCharge === 800 && doubled.oneWayCharge === 600,
  'outstation.perKmRate and oneWayCharge.perKmRate are independently ' +
  'editable in ManagePricing and BOTH land on a one_way outstation fare. ' +
  'Setting the outstation per-km rate — which is what you would do to make ' +
  'the partial-distance rebill work on round trips — instantly double-charges ' +
  'every one-way trip.',
  `(distanceCharge ${money(doubled.distanceCharge)} + oneWayCharge ${money(doubled.oneWayCharge)} on 100 km)`);

/* ------------------------------------------------------------------ */
console.log('\n[H] The refund path for an unused prepaid slice');
/* ------------------------------------------------------------------ */
// Outstation prepays from the wallet at creation, so a cheaper recomputed fare
// leaves the ledger holding too much. refundFareOverpayment credits it back.
await creditWalletService({
  userId: user._id, amount: 20_000, source: 'topup', description: 'test funding',
});
const walletBefore = (await User.findById(user._id).lean()).wallet.balance;

const prepaid = await mkBooking({
  status: 'started',
  paymentStatus: 'paid',
  payment: { amountPaidRupees: quoteOneWay.totalPayable },
  // Same single day as booked — ONLY the distance shrank.
  timeline: {
    startedAt: new Date(Date.now() - 6 * 60 * MIN),
    tripEndedAt: new Date(),
  },
  fareSnapshot: {
    baseFare: asDriven.fareBreakdown.dailyRateTotal,
    total: asDriven.fareBreakdown.totalPayable,
    breakdown: asDriven.fareBreakdown,
  },
});

const overpaid = quoteOneWay.totalPayable - asDriven.fareBreakdown.totalPayable;
check('before refund, the ledger holds more than the booking is worth',
  near(effectiveTotalForBooking(prepaid), asDriven.fareBreakdown.totalPayable, 0.02) &&
    prepaid.payment.amountPaidRupees > effectiveTotalForBooking(prepaid),
  `(paid ${money(prepaid.payment.amountPaidRupees)}, worth ${money(effectiveTotalForBooking(prepaid))})`);
check('amountDueForBooking floors at zero and would keep the difference',
  amountDueForBooking(prepaid) === 0, `(${money(amountDueForBooking(prepaid))})`);

const refunded = await refundFareOverpayment(prepaid);
await prepaid.save();
check('the distance-only overpayment IS refunded',
  near(refunded, overpaid, 0.02), `(refunded ${money(refunded)}, expected ${money(overpaid)})`);
const walletAfter = (await User.findById(user._id).lean()).wallet.balance;
check('…and the money actually reaches the customer wallet',
  near(walletAfter - walletBefore, overpaid, 0.02),
  `(wallet moved ${money(walletAfter - walletBefore)})`);

const prorationRow = (await Booking.findById(prepaid._id).lean()).fareProration;
check('refund is idempotent — a retried completion does not pay twice',
  (await refundFareOverpayment(await Booking.findById(prepaid._id))) === 0);

gap('the refund is recorded and explained purely in DAYS',
  Number(prorationRow.billedDays) === Number(prorationRow.bookedDays) &&
    Number(prorationRow.refundRupees) > 0,
  'fareProration stores only bookedDays / billedDays / refundRupees — no km ' +
  'fields at all — and the credit description reads "billed for X of Y booked ' +
  'days". TripCompletedPage only shows the notice when billedDays < bookedDays, ' +
  'so a same-day Ahmedabad -> Indore trip produces a silent wallet credit with ' +
  'nothing on screen explaining it.',
  `(billedDays ${prorationRow.billedDays} === bookedDays ${prorationRow.bookedDays}, ` +
  `refund ${money(prorationRow.refundRupees)})`);

// The condition TripCompletedPage.jsx:121 gates its notice on.
const uiWouldExplain =
  Number(prorationRow.refundRupees) > 0 &&
  Number(prorationRow.billedDays) > 0 &&
  Number(prorationRow.billedDays) < Number(prorationRow.bookedDays);
gap('the customer-facing screen would show nothing for this refund',
  uiWouldExplain === false,
  'TripCompletedPage gates the early-finish notice on billedDays < bookedDays, ' +
  'which is false for a distance-only reduction.',
  `(uiWouldExplain ${uiWouldExplain})`);

/* ------------------------------------------------------------------ */
console.log('\n[I] End to end — booked to Delhi, stopped at Indore');
/* ------------------------------------------------------------------ */
// Every transition below is the production service, in the order the apps
// call them.
const e2eDriver = await Driver.create({
  name: 'E2E Driver', phone: '9000090010', email: 'e2e@t.local',
  approvalStatus: 'approved', city: 'Ahmedabad', isOnline: true,
  wallet: { balance: 5000 },
});
const e2e = await mkBooking({
  status: 'searching',
  paymentMethod: 'wallet',
  paymentMode: 'pre_ride',
  paymentStatus: 'paid',
  payment: { amountPaidRupees: quoteOneWay.totalPayable },
  fareSnapshot: {
    baseFare: quoteOneWay.dailyRateTotal,
    total: quoteOneWay.totalPayable,
    breakdown: quoteOneWay,
  },
  dispatch: {
    pendingOfferIds: [e2eDriver._id],
    offers: [{ driverId: e2eDriver._id, offeredAt: new Date() }],
  },
});
const reload = () => Booking.findById(e2e._id).lean();

await dispatch.acceptBookingService(e2e._id, e2eDriver._id);
await trip.markDriverEnRouteService(e2eDriver._id, e2e._id);
await trip.markDriverArrivedService(e2eDriver._id, e2e._id, { driverCoords: AHMEDABAD });
let b = await reload();
check('driver arrived at the Ahmedabad pickup', b.status === 'arrived', b.status);

await trip.startTripService(e2eDriver._id, e2e._id, { otp: b.rideStartOtp.code });
b = await reload();
check('trip started and the meter is zeroed',
  b.status === 'started' && (b.trip?.actualKm || 0) === 0, `(${b.trip?.actualKm} km)`);

// Drive Ahmedabad -> Indore. The simulated path is the great circle, so a
// perfect stream measures the 338 km chord rather than the 390 km road — the
// road would measure higher. 1200 legs keeps every leg under the 2 km ceiling.
const DRIVE_LEGS = 1200;
const indoreBearingLat = (INDORE.lat - AHMEDABAD.lat) / DRIVE_LEGS;
const indoreBearingLng = (INDORE.lng - AHMEDABAD.lng) / DRIVE_LEGS;
for (let i = 0; i <= DRIVE_LEGS; i += 1) {
  await accumulateTripDistance(e2eDriver._id, {
    lat: AHMEDABAD.lat + indoreBearingLat * i,
    lng: AHMEDABAD.lng + indoreBearingLng * i,
    accuracy: 8,
  });
}
b = await reload();
const drivenKm = b.trip.actualKm;
console.log(`        meter recorded ${drivenKm.toFixed(1)} km over ${b.trip.pingCount} accepted fixes`);
check('the meter tracked the whole simulated drive to Indore',
  near(drivenKm, chordKm, 1),
  `(${drivenKm.toFixed(1)} km measured, simulated path is the ${chordKm.toFixed(0)} km great circle)`);
check('every one of the 1200 fixes was accepted — none hit the 2 km ceiling',
  b.trip.pingCount === DRIVE_LEGS, `(${b.trip.pingCount} of ${DRIVE_LEGS})`);

// The customer stops at Indore and ends the trip ~6 h in.
await Booking.updateOne(
  { _id: e2e._id },
  { $set: { 'timeline.startedAt': new Date(Date.now() - 360 * MIN) } },
);
await trip.userEndTripService(user._id, e2e._id);
b = await reload();
const ebd = b.fareSnapshot.breakdown;
check('trip ended, booking still started pending settlement',
  b.status === 'started' && !!b.timeline.tripEndedAt, b.status);
check('the final fare used the MEASURED distance, not the 935 km quote',
  near(ebd.estimatedKm, drivenKm, 1), `(fare used ${ebd.estimatedKm} km, meter said ${drivenKm.toFixed(1)})`);
check('…so the per-km charge is well below the Delhi quote',
  ebd.oneWayCharge < quoteOneWay.oneWayCharge,
  `(${money(ebd.oneWayCharge)} vs ${money(quoteOneWay.oneWayCharge)})`);
check('still billed the 1-day minimum for the day used',
  ebd.days === 1 && ebd.bookedDays === 1, `(days ${ebd.days}/${ebd.bookedDays})`);
check('nothing further is owed — the prepayment covers the lower fare',
  b.paymentStatus === 'paid', b.paymentStatus);
console.log(`        quoted ${money(quoteOneWay.totalPayable)} -> billed ${money(b.fareSnapshot.total)}`);

const walletPreComplete = (await User.findById(user._id).lean()).wallet.balance;
await trip.completeTripService(e2eDriver._id, e2e._id, {});
b = await reload();
check('booking completed', b.status === 'completed', b.status);
const walletPostComplete = (await User.findById(user._id).lean()).wallet.balance;
const e2eRefund = walletPostComplete - walletPreComplete;
check('the unused Indore-to-Delhi slice was refunded to the wallet',
  e2eRefund > 0, `(refunded ${money(e2eRefund)})`);
check('…and it equals quote minus recomputed fare',
  near(e2eRefund, quoteOneWay.totalPayable - b.fareSnapshot.total, 0.05),
  `(refund ${money(e2eRefund)}, expected ${money(quoteOneWay.totalPayable - b.fareSnapshot.total)})`);
console.log(`        refunded ${money(e2eRefund)} of the ${money(quoteOneWay.totalPayable)} prepaid`);

/* ------------------------------------------------------------------ */
console.log('\n[J] GAP — where the trip actually ended is never recorded');
/* ------------------------------------------------------------------ */
const final = await reload();
gap('the booking still says the destination is Delhi',
  final.outstation.destinationAddress === 'Delhi' &&
    final.dropoff.address === 'Delhi',
  'There is no flow for the customer to declare a new destination mid-trip ' +
  '(no changeDestination / updateDropoff endpoint exists anywhere), and the ' +
  'booking is never amended. The invoice and trip history read ' +
  '"Ahmedabad -> Delhi" while billing the Indore distance.',
  `(destinationAddress "${final.outstation.destinationAddress}")`);
gap('there is no dedicated record of where the trip actually finished',
  !('tripEndedCoords' in final.timeline) && !('actualDropoff' in final),
  'timeline stores tripEndedAt but no tripEndedCoords, and there is no ' +
  'actualDropoff field on the booking. Support has no authoritative answer ' +
  'to "where did this trip end".',
  `(timeline keys: ${Object.keys(final.timeline).join(', ')})`);

// Good news worth pinning down: the metering cursor freezes at trip end
// (accumulateTripDistance filters on `timeline.tripEndedAt: null`), so the
// last in-trip fix survives and IS a usable proxy for the drop point. That
// makes recording the actual drop a cheap change rather than a new pipeline.
const cursor = final.trip.lastPingCoords;
check('the last in-trip GPS fix survives on the booking',
  Array.isArray(cursor) && cursor.length === 2, JSON.stringify(cursor));
const cursorOffBy = cursor
  ? haversineMeters({ lng: cursor[0], lat: cursor[1] }, INDORE) / 1000
  : Infinity;
check('…and it points at Indore, where the trip really ended',
  cursorOffBy < 1, `(${cursorOffBy.toFixed(2)} km from Indore)`);

// Prove it is frozen, not a live cursor: drive 50 km past the drop.
await accumulateTripDistance(e2eDriver._id, {
  lat: INDORE.lat + 0.45, lng: INDORE.lng, accuracy: 8,
});
const afterDriveAway = await reload();
check('driving away after the trip does NOT move that fix',
  JSON.stringify(afterDriveAway.trip.lastPingCoords) === JSON.stringify(cursor),
  JSON.stringify(afterDriveAway.trip.lastPingCoords));
console.log(`        trip.lastPingCoords = ${JSON.stringify(cursor)}` +
  `  (Indore is [${INDORE.lng}, ${INDORE.lat}]) — frozen and reusable`);

/* ------------------------------------------------------------------ */
await new Promise((r) => setTimeout(r, 1500)); // let fire-and-forget writes finish
console.log(`\n${pass} passed, ${fail} failed`);
if (gaps.length) {
  console.log(`\n${gaps.length} gap(s) reproduced:\n`);
  gaps.forEach((g, i) => console.log(`  ${i + 1}. ${g}\n`));
}
await mongoose.disconnect();
await mem.stop();
process.exit(fail ? 1 : 0);
