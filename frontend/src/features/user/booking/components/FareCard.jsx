import { useMemo } from 'react';
import { Loader2 } from 'lucide-react';
import Card from '../../../../components/Card';
import { SERVICE_TYPES } from '../../../../constants/serviceTypes';

/**
 * Renders the line-by-line fare breakdown returned by `/auth/bookings/estimate`.
 *
 * Two row sets are derived from the breakdown — one for HOURLY, one for
 * OUTSTATION — so the customer sees the same per-multiplier detail the
 * admin sees in the live preview (Daily rate \u00d7 N days, Night halt
 * \u00d7 N nights, Driver food \u00d7 N days, etc.). Field names come
 * straight from `calculateHourlyFare` / `calculateOutstationFare`.
 *
 *   props:
 *     - estimate       full /estimate response (we read `estimate.fareBreakdown`)
 *     - estimating     boolean → shows a spinner next to the title
 *     - error          string → renders the error banner
 *     - dense          boolean → tighter spacing (used inline on slab page)
 *     - footnote       optional string under the total (e.g. "incl. food")
 */
function rupees(n) {
  const v = Number(n) || 0;
  const sign = v < 0 ? '-' : '';
  return `${sign}\u20B9${Math.abs(v)}`;
}

/** "1 h 30 min", "45 min" \u2014 for showing what the customer is actually billed for. */
function formatMinutes(mins) {
  const m = Math.max(0, Math.round(Number(mins) || 0));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h && rem) return `${h} h ${rem} min`;
  if (h) return `${h} h`;
  return `${rem} min`;
}

function buildHourlyRows(bd) {
  const kmLabel = bd.estimatedKm
    ? `One-way distance (${bd.estimatedKm} km${bd.oneWayPerKmRate ? ` \u00d7 \u20B9${bd.oneWayPerKmRate}/km` : ''})`
    : 'One-way distance charge';

  // Time is billed on the clock, not the booked window, so the base-fare row
  // has to say which minutes it covers \u2014 otherwise a customer who booked 2 h
  // and rode 30 min has no way to tell why the amount differs from the quote.
  //
  // When the minimum kicks in the row must say so explicitly. Rendering
  // "Time (2 h \u00d7 \u20B9150/h)" for a 30-minute ride reads as an arithmetic error
  // to the one person best placed to notice it.
  let timeLabel = 'Base fare';
  if (bd.billedMinutes != null && bd.hourlyRate) {
    timeLabel = bd.minimumApplied
      ? `Time (${formatMinutes(bd.minBillableMinutes)} minimum \u00d7 \u20B9${bd.hourlyRate}/h)`
      : `Time (${formatMinutes(bd.billedMinutes)} \u00d7 \u20B9${bd.hourlyRate}/h)`;
  }

  return [
    [timeLabel, bd.packagePrice || 0],
    [kmLabel, bd.oneWayCharge, !(Number(bd.oneWayCharge) > 0)],
    [`Extra hours (${bd.extraHours || 0})`, bd.extraHourCharge, !(bd.extraHours > 0)],
    ['Waiting', bd.waitingCharge],
    ['Night charge', bd.nightCharge],
    ['Stay allowance', bd.stayAllowance],
    ['Food allowance', bd.foodAllowance],
    ['Toll & parking', bd.tollParking],
  ];
}

function buildOutstationRows(bd) {
  const days = Number(bd.days) || 1;
  const nights = Number(bd.nights) || 0;
  const dailyRate = Number(bd.dailyRate) || 0;
  const perKmRate = Number(bd.perKmRate) || 0;
  const estimatedKm = Number(bd.estimatedKm) || 0;
  const distanceCharge = Number(bd.distanceCharge) || 0;
  const oneWayCharge = Number(bd.oneWayCharge) || 0;
  const foodPerDay = Number(bd.foodAllowancePerDay) || 0;
  const stayPerNight = Number(bd.stayAllowancePerNight) || 0;
  const foodTotal = Number(bd.foodAllowanceTotal) || 0;
  const stayTotal = Number(bd.stayAllowanceTotal) || 0;
  const legacyAllowancePerNight = Number(bd.allowancePerNight) || 0;
  const legacyAllowanceTotal = Number(bd.legacyAllowanceTotal) || 0;
  return [
    [
      `Daily rate ${rupees(dailyRate)} \u00d7 ${days} day${days === 1 ? '' : 's'}`,
      bd.dailyRateTotal,
    ],
    [
      `Distance (${estimatedKm} km${perKmRate > 0 ? ` \u00d7 ${rupees(perKmRate)}/km` : ''})`,
      distanceCharge,
      !(distanceCharge > 0),
    ],
    [
      `One-way distance (${estimatedKm} km)`,
      oneWayCharge,
      !(oneWayCharge > 0),
    ],
    // Per-day food (new model). Suppress when admin hasn't configured
    // it or the customer opted to feed the driver themselves.
    [
      `Driver food ${rupees(foodPerDay)} \u00d7 ${days} day${days === 1 ? '' : 's'}`,
      foodTotal,
      !(foodPerDay > 0 && foodTotal > 0),
    ],
    // Per-night stay (new model). Same suppression rules.
    [
      `Driver stay ${rupees(stayPerNight)} \u00d7 ${nights} night${nights === 1 ? '' : 's'}`,
      stayTotal,
      !(nights > 0 && stayPerNight > 0 && stayTotal > 0),
    ],
    // Legacy combined allowance — only renders when the pricing doc
    // hasn't migrated to the split fields (both new fields are 0).
    [
      `Driver allowance ${rupees(legacyAllowancePerNight)} \u00d7 ${nights} night${nights === 1 ? '' : 's'}`,
      legacyAllowanceTotal,
      !(
        nights > 0 &&
        legacyAllowancePerNight > 0 &&
        legacyAllowanceTotal > 0
      ),
    ],
  ];
}

function buildMonthlyRows(bd) {
  return [
    ['Registration Fee (To Platform)', bd.totalPayable],
  ];
}

const FareCard = ({ estimate, estimating = false, error = null, dense = false, footnote = null, title = 'Fare estimate', extraTip = 0 }) => {
  // `breakdown` is wrapped in useMemo so the identity is stable
  // whenever the estimate hasn't changed — otherwise the
  // `useMemo(detailRows)` below would re-fire every render
  // because the `|| {}` fallback returns a fresh object each time.
  const breakdown = useMemo(
    () => estimate?.fareBreakdown || {},
    [estimate],
  );
  const buffer = estimate?.waitingBuffer || null;
  const bufferRupees = Number(buffer?.bufferRupees || 0);
  const isOutstation =
    (estimate?.serviceType || breakdown.serviceType) === SERVICE_TYPES.OUTSTATION;
  const isMonthly =
    (estimate?.serviceType || breakdown.serviceType) === SERVICE_TYPES.MONTHLY;

  const detailRows = useMemo(() => {
    const base = isOutstation
      ? buildOutstationRows(breakdown)
      : isMonthly
        ? buildMonthlyRows(breakdown)
        : buildHourlyRows(breakdown);

    if (extraTip > 0) {
      base.push(['Extra Tip (Paid directly to driver)', extraTip]);
    }

    return base
      .filter(([, value, suppress]) => !suppress && Number(value || 0) !== 0)
      .map(([label, value]) => [label, Number(value) || 0]);
  }, [breakdown, isOutstation, isMonthly, extraTip]);

  const subtotal = Number(breakdown.subtotal) || 0;
  const serviceCharge = Number(breakdown.serviceCharge) || 0;
  const gst = Number(breakdown.gstAmount) || 0;
  const subscriptionDiscount = Number(breakdown.subscriptionDiscount) || 0;
  const fareTotal = (breakdown.totalPayable || 0) + (extraTip || 0);
  const grandTotal = Math.round((fareTotal + bufferRupees) * 100) / 100;

  return (
    <Card>
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-semibold text-text">{title}</h3>
        {estimating && <Loader2 className="w-4 h-4 animate-spin text-text-muted" />}
      </div>

      {error && (
        <div className="text-xs text-danger bg-danger/10 rounded-xl px-3 py-2">{error}</div>
      )}

      {!error && (
        <div className={dense ? 'space-y-1.5' : 'space-y-2.5'}>
          {isMonthly && (
            <div className="bg-blue-50 text-blue-800 text-[11px] p-3 rounded-xl mb-3 border border-blue-100 leading-snug">
              <strong className="block mb-1 text-xs">Platform Registration Only</strong>
              The ₹{fareTotal} fee is paid to the platform to confirm your monthly booking. 
              <strong> You will negotiate the driver's actual monthly salary directly with them</strong> once they accept your request.
            </div>
          )}
          {/* The ride used less than the window it reserved, so it was billed
              on the clock instead of the package. Said plainly and up front \u2014
              a final amount lower than the quote is otherwise just as
              confusing as one that's higher. */}
          {/* The ride was shorter than the minimum billable duration, so it
              was rounded up. Stated plainly: a customer who rode 20 minutes
              and sees a 2-hour charge will otherwise assume a bug. */}
          {breakdown.minimumApplied && (
            <div className="bg-amber-50 text-amber-800 text-[11px] p-3 rounded-xl mb-3 border border-amber-100 leading-snug">
              <strong className="block mb-0.5 text-xs">
                Minimum {formatMinutes(breakdown.minBillableMinutes)} charge applies
              </strong>
              Your ride took {formatMinutes(breakdown.actualMinutes)}. Every booking is
              billed for at least {formatMinutes(breakdown.minBillableMinutes)}, since the
              driver reserved that time for you.
            </div>
          )}
          {/* The ride used less than the window it reserved, so it was billed
              on the clock instead of the package. A final amount lower than
              the quote is otherwise just as confusing as one that's higher. */}
          {breakdown.isProRated && breakdown.quotedPackagePrice > breakdown.packagePrice && (
            <div className="bg-success/10 text-success text-[11px] p-3 rounded-xl mb-3 border border-success/20 leading-snug">
              <strong className="block mb-0.5 text-xs">You only paid for the time you used</strong>
              You booked {formatMinutes(breakdown.bookedWindowMinutes)} (\u20b9{breakdown.quotedPackagePrice})
              {' '}and were billed for {formatMinutes(breakdown.billedMinutes)} \u2014 saving{' '}
              {rupees(breakdown.quotedPackagePrice - breakdown.packagePrice)}.
            </div>
          )}
          {/* Per-line breakdown with explicit multipliers (\u00d7 days,
              \u00d7 nights, etc.) so the customer can audit every rupee. */}
          {detailRows.map(([label, amount]) => (
            <div key={label} className="flex items-center justify-between">
              <span className="text-sm text-text-secondary">{label}</span>
              <span className={`text-sm ${amount < 0 ? 'text-success' : 'text-text'}`}>
                {rupees(amount)}
              </span>
            </div>
          ))}
          {detailRows.length > 0 && (
            <div className="h-px bg-border-light my-1" />
          )}
          {/* Pre-platform subtotal — the boundary between trip costs and
              platform-side charges. Highlighted on outstation where the
              detail is rich enough to be worth a separator. */}
          {subtotal > 0 && !isMonthly && (
            <div className="flex items-center justify-between">
              <span className="text-sm text-text-secondary">Subtotal</span>
              <span className="text-sm text-text">{rupees(subtotal)}</span>
            </div>
          )}
          {/* Platform fee row hidden from user UI per configuration */}
          {/* {serviceCharge > 0 && (
            <div className="flex items-center justify-between">
              <span className="text-sm text-text-secondary">
                Platform fee
                {breakdown.serviceChargePercent > 0 && (
                  <span className="ml-1 text-[10px] text-text-muted">
                    ({breakdown.serviceChargePercent}%)
                  </span>
                )}
              </span>
              <span className="text-sm text-text">{rupees(serviceCharge)}</span>
            </div>
          )} */}
          {gst > 0 && (
            <div className="flex items-center justify-between">
              <span className="text-sm text-text-secondary">
                GST
                {breakdown.gstPercent > 0 && (
                  <span className="ml-1 text-[10px] text-text-muted">
                    ({breakdown.gstPercent}%)
                  </span>
                )}
              </span>
              <span className="text-sm text-text">{rupees(gst)}</span>
            </div>
          )}
          {subscriptionDiscount > 0 && (
            <div className="flex items-center justify-between">
              <span className="text-sm text-text-secondary">
                Subscription discount
              </span>
              <span className="text-sm text-success">
                {rupees(-subscriptionDiscount)}
              </span>
            </div>
          )}
          <div className="h-px bg-border-light my-1" />
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-text">Fare total</span>
            <span className="text-base font-semibold text-text">{rupees(fareTotal)}</span>
          </div>
          {/*
            Pre-collected waiting buffer. Shown as a separate row so the
            user understands the difference between the fare and the
            refundable hold. Unused portion is auto-credited to the
            wallet after the trip ends (settleWaitingBuffer in the
            backend).
          */}
          {bufferRupees > 0 && (
            <>
              <div className="flex items-center justify-between">
                <span className="text-sm text-text-secondary">
                  Waiting reserve
                  <span className="ml-1 text-[10px] uppercase tracking-wide text-emerald-600 font-semibold">
                    Held, not charged
                  </span>
                </span>
                <span className="text-sm text-text">₹{bufferRupees}</span>
              </div>
              <p className="text-[11px] text-text-muted -mt-1">
                ₹{bufferRupees} stays in your wallet and can&rsquo;t be
                spent elsewhere — used only if the driver waits beyond{' '}
                {buffer?.freeWaitingMinutes || 0} min at pickup
                (₹{buffer?.chargePerMinute || 0}/min, up to{' '}
                {buffer?.maxBillableMinutes || 0} min). Anything not used
                is unlocked after the trip.
              </p>
              <div className="h-px bg-border-light my-1" />
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-text">
                  Wallet needed
                </span>
                <span className="text-base font-bold text-text">₹{grandTotal}</span>
              </div>
              <p className="text-[11px] text-text-muted -mt-1">
                Charged now: ₹{fareTotal}. Reserved: ₹{bufferRupees}.
              </p>
            </>
          )}
          {bufferRupees <= 0 && (
            <div className="flex items-center justify-between mt-3 pt-3 border-t border-border/80">
              <p className="font-bold text-text">Total payable</p>
              <div className="text-right">
                <p className="text-xl font-black tracking-tight text-text">
                  {rupees(fareTotal)}
                </p>
              </div>
            </div>
          )}
          {/*
            Outstation toll/parking is intentionally NOT shown here
            anymore — it's surfaced as a confirmation popup the
            customer must acknowledge when tapping the Pay CTA on
            the review screen, instead of a passive footnote that's
            easy to miss.
          */}
          {footnote && <p className="text-[11px] text-text-muted">{footnote}</p>}
        </div>
      )}
    </Card>
  );
};

export default FareCard;
