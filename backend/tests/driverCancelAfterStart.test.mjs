// Driver cancellation guard test.   Run: npm run test:drivercancel
//
// Locks in the rule: a driver may cancel while the ride is still pre-pickup
// (DRIVER_ASSIGNED / AWAITING_PAYMENT / EN_ROUTE / ARRIVED) but NOT once the
// trip is STARTED — the customer is already in the car at that point, so the
// "Cancel trip" button is hidden in the driver app and the service rejects
// the request outright (hourly and outstation alike).
//
// Runs against a throwaway in-memory MongoDB. Redis / Firebase / SMS /
// payments are disabled so nothing outside this process is touched.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { MongoMemoryServer } from 'mongodb-memory-server';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(BACKEND, '.env') });
for (const k of Object.keys(process.env)) {
  if (/^(REDIS|FIREBASE|SMS_|RAZORPAY|CLOUDINARY)/.test(k)) delete process.env[k];
}
const mongoose = (await import('mongoose')).default;
const imp = (p) => import(path.join(BACKEND, 'src', p));

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};
const expectReject = async (name, fn, re) => {
  try { await fn(); check(name, false, '(no error thrown)'); }
  catch (e) { check(name, re.test(e.message), `(got: ${e.message})`); }
};

const mem = await MongoMemoryServer.create();
await mongoose.connect(mem.getUri(), { dbName: 'drivercanceltest' });

const Booking = (await imp('models/booking.model.js')).default;
const User = (await imp('models/user.model.js')).default;
const { Driver } = await imp('models/driverModels/driver.model.js');
const trip = await imp('services/bookingTrip.service.js');

const user = await User.create({ name: 'Cancel Test User', email: `u${Date.now()}@t.local`, role: 'user' });
const driver = await Driver.create({
  name: 'Cancel Test Driver', phone: '9000000002', email: `d${Date.now()}@t.local`,
  approvalStatus: 'approved', city: 'Indore', isOnline: true, isOnTrip: true,
  wallet: { balance: 5000 },
});

const PICKUP = { address: 'Pickup', city: 'Indore', location: { type: 'Point', coordinates: [75.85, 22.72] } };
const HOUR = 3600_000;
let seq = 0;
const mkBooking = (over = {}) => Booking.create({
  bookingNumber: `C${Date.now()}${seq++}`,
  userId: user._id,
  serviceType: 'hourly',
  bookingType: 'instant',
  city: 'Indore',
  pickup: PICKUP,
  dropoff: { address: 'Drop', city: 'Indore', location: { type: 'Point', coordinates: [75.9, 22.75] } },
  hourly: { scheduledStartAt: new Date(), durationHours: 3, isCustomDuration: true, tripType: 'round_trip' },
  fareSnapshot: { baseFare: 900, total: 900 },
  paymentMode: 'post_ride',
  paymentMethod: 'cash',
  paymentStatus: 'not_due_yet',
  driverId: driver._id,
  timeline: { driverAssignedAt: new Date(Date.now() - 2 * HOUR) },
  ...over,
});

console.log('\n[A] Pre-pickup statuses stay cancellable');
for (const status of ['driver_assigned', 'awaiting_payment', 'en_route', 'arrived']) {
  const b = await mkBooking({ status });
  const res = await trip.cancelBookingByDriverService(driver._id, b._id, '');
  check(`driver can cancel at ${status}`, res.status === 'cancelled', `(got ${res.status})`);
}

console.log('\n[B] STARTED is not cancellable by the driver (hourly)');
// The [A] cancellations each spent a penalty and freed the driver, so take a
// fresh snapshot (and put the driver back on a trip) before the mid-ride case.
await Driver.updateOne({ _id: driver._id }, { $set: { isOnTrip: true } });
const balanceBefore = (await Driver.findById(driver._id).lean()).wallet?.balance ?? 0;
const started = await mkBooking({
  status: 'started',
  timeline: { driverAssignedAt: new Date(Date.now() - 2 * HOUR), startedAt: new Date(Date.now() - HOUR) },
});
await expectReject('driver cancel refused mid-ride', () =>
  trip.cancelBookingByDriverService(driver._id, started._id, ''), /in progress/i);
const afterStarted = await Booking.findById(started._id).lean();
check('booking stays STARTED, no cancellation stamped after refused cancel',
  afterStarted.status === 'started' && !afterStarted.cancellation?.reason && !afterStarted.timeline?.cancelledAt,
  `(status ${afterStarted.status}, reason ${afterStarted.cancellation?.reason})`);
const driverAfter = await Driver.findById(driver._id).lean();
check('no penalty debited on refused cancel', (driverAfter.wallet?.balance ?? 0) === balanceBefore,
  `(balance ${driverAfter.wallet?.balance} vs ${balanceBefore})`);
check('driver not freed on refused cancel', driverAfter.isOnTrip === true, String(driverAfter.isOnTrip));

console.log('\n[C] STARTED is not cancellable by the driver (outstation)');
const outstation = await mkBooking({
  serviceType: 'outstation',
  bookingType: 'scheduled',
  status: 'started',
  outstation: {
    destinationAddress: 'Bhopal',
    pickupAt: new Date(Date.now() - HOUR),
    expectedReturnAt: new Date(Date.now() + 2 * HOUR),
    startDate: new Date(Date.now() - HOUR),
    endDate: new Date(Date.now() + 2 * HOUR),
    days: 1,
    tripType: 'one_way',
  },
  timeline: { driverAssignedAt: new Date(Date.now() - 3 * HOUR), startedAt: new Date(Date.now() - HOUR) },
});
await expectReject('outstation driver cancel refused mid-ride', () =>
  trip.cancelBookingByDriverService(driver._id, outstation._id, ''), /in progress/i);
const outAfter = await Booking.findById(outstation._id).lean();
check('outstation booking stays STARTED, no cancellation stamped',
  outAfter.status === 'started' && !outAfter.cancellation?.reason && !outAfter.timeline?.cancelledAt,
  `(status ${outAfter.status}, reason ${outAfter.cancellation?.reason})`);

console.log('\n[D] Completed trips are rejected as not cancellable at all');
const completed = await mkBooking({
  status: 'completed',
  timeline: { driverAssignedAt: new Date(Date.now() - 4 * HOUR), startedAt: new Date(Date.now() - 3 * HOUR), completedAt: new Date() },
});
await expectReject('completed booking not cancellable', () =>
  trip.cancelBookingByDriverService(driver._id, completed._id, ''), /no longer cancellable/i);

await new Promise((r) => setTimeout(r, 1500)); // let fire-and-forget writes finish
console.log(`\n${pass} passed, ${fail} failed`);
await mongoose.disconnect();
await mem.stop();
process.exit(fail ? 1 : 0);
