/**
 * Paid time (architecture review 01/12/2026, candidate 1): the ONE place that changes a shop's
 * subscription end date and the one place that adds up the money for it. Admin routes and payment
 * routes only call these; they never $set the date themselves.
 *
 * Rules kept here:
 *  - Every date change is compare-and-set on the end date read just before (two approvals at the
 *    same moment can no longer overwrite each other's days); it retries a few times.
 *  - Days are counted on top of the time left (nobody loses paid days).
 *  - "Until <day>" means the end of that day in Dhaka (Asia/Dhaka is always UTC+6, no DST).
 *  - Every change is logged in SubscriptionLog; a revoke is money going OUT in the revenue chart.
 */
import { SubscriptionLog } from '../models/SubscriptionLog.js';
import { User, type UserDoc } from '../models/User.js';

export const DAY = 86_400_000;
const TZ = 'Asia/Dhaka';
const OFFSET = '+06:00';
const TRIES = 5;

type Status = 'trial' | 'active' | 'expired';
type Extra = { amount?: number; method?: string; trxId?: string; note?: string };

/** Effective status right now (an expired date wins over the stored status). */
export function subscriptionStatus(u: { subscription: { status: string; expiresAt: Date } }): Status {
  return u.subscription.expiresAt.getTime() < Date.now() ? 'expired' : (u.subscription.status as Status);
}

/** dd/MM/yyyy (owner's date rule), Dhaka time. */
export const ddmmyyyy = (d: Date) => d.toLocaleDateString('en-GB', { timeZone: TZ });

/** yyyy-mm-dd of `d` on a Dhaka calendar. */
export const dhakaDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
/** Dhaka midnight that starts the day `d` falls on. */
export const dhakaDayStart = (d: Date) => new Date(`${dhakaDay(d)}T00:00:00.000${OFFSET}`);
/** Last millisecond of the Dhaka day `d` falls on ("valid until 31/12" = all of the 31st in Dhaka). */
export const dhakaDayEnd = (d: Date) => new Date(`${dhakaDay(d)}T23:59:59.999${OFFSET}`);
/** Dhaka midnight on the 1st of the month `d` falls in, moved by `add` months. */
export function dhakaMonthStart(d: Date, add = 0): Date {
  const [y, m] = dhakaDay(d).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + add, 1));
  return new Date(`${t.toISOString().slice(0, 10)}T00:00:00.000${OFFSET}`);
}

export class SubscriptionBusy extends Error {
  constructor() {
    super('subscription changed too many times at once');
  }
}

/**
 * Read → work out the new end date → write only if nobody changed it meanwhile (else retry).
 * `next` returns null to change nothing.
 */
async function change(
  userId: unknown,
  next: (u: UserDoc) => { expiresAt: Date; status: Status; plan: string } | null,
): Promise<{ user: UserDoc; before: Date; after: Date; plan: string; status: Status } | null> {
  for (let i = 0; i < TRIES; i++) {
    const u = (await User.findById(userId)) as UserDoc | null;
    if (!u) return null;
    const n = next(u);
    const before = u.subscription.expiresAt;
    if (!n) return { user: u, before, after: before, plan: u.subscription.plan, status: u.subscription.status as Status };
    const done = await User.updateOne(
      { _id: u._id, 'subscription.expiresAt': before },
      { $set: { 'subscription.expiresAt': n.expiresAt, 'subscription.status': n.status, 'subscription.plan': n.plan } },
    );
    if (done.matchedCount === 1) return { user: u, before, after: n.expiresAt, plan: n.plan, status: n.status };
  }
  throw new SubscriptionBusy();
}

async function log(entry: Record<string, unknown>) {
  try {
    await SubscriptionLog.create(entry);
  } catch (err) {
    // the date already changed; a lost log line must not undo it or fail the request
    console.error('[subscription-log] not saved', entry, err);
  }
}

/** Add `days` on top of the time left (or from now if already over). Payment approval + admin "দিন বাড়ান". */
export async function grantDays(userId: unknown, days: number, plan: string, by: string, extra: Extra = {}) {
  const r = await change(userId, (u) => ({
    expiresAt: new Date(Math.max(Date.now(), u.subscription.expiresAt.getTime()) + days * DAY),
    status: 'active',
    plan,
  }));
  if (!r) return null;
  await log({ userId: r.user._id, accountId: r.user.accountId, action: 'extend', plan, days, before: r.before, after: r.after, ...extra, by });
  return r;
}

/** Admin "তারিখ ঠিক করুন": valid through the whole of that Dhaka day. */
export async function setEndDay(userId: unknown, day: Date, plan: string, by: string, extra: Extra = {}) {
  const r = await change(userId, () => ({ expiresAt: dhakaDayEnd(day), status: 'active', plan }));
  if (!r) return null;
  await log({ userId: r.user._id, accountId: r.user.accountId, action: 'set_date', plan, days: 0, before: r.before, after: r.after, ...extra, by });
  return r;
}

/** Admin "এখনই শেষ করুন". */
export async function expireNow(userId: unknown, by: string, extra: Extra = {}) {
  const r = await change(userId, (u) => ({ expiresAt: new Date(Date.now() - 1000), status: 'expired', plan: u.subscription.plan }));
  if (!r) return null;
  await log({ userId: r.user._id, accountId: r.user.accountId, action: 'expire', plan: r.plan, days: 0, before: r.before, after: r.after, ...extra, by });
  return r;
}

/**
 * Undo an approved payment. Nothing changed since the approval → back exactly to how it was;
 * otherwise take the paid days off whatever the date is now.
 */
export async function takeBackPayment(
  userId: unknown,
  pr: { _id: unknown; days: number; amount: number; method: string; trxId: string; expiresAtAfter?: Date | null; subscriptionBefore?: { status?: string | null; plan?: string | null; expiresAt?: Date | null } | null },
  reason: string,
  by: string,
) {
  const r = await change(userId, (u) => {
    const now = u.subscription.expiresAt;
    const prev = pr.subscriptionBefore;
    const untouched = pr.expiresAtAfter && prev?.expiresAt && now.getTime() === new Date(pr.expiresAtAfter).getTime();
    if (untouched) return { expiresAt: new Date(prev!.expiresAt!), status: (prev!.status as Status) ?? 'trial', plan: prev!.plan ?? u.subscription.plan };
    const after = new Date(now.getTime() - pr.days * DAY);
    return { expiresAt: after, status: after.getTime() < Date.now() ? 'expired' : (u.subscription.status as Status), plan: u.subscription.plan };
  });
  if (!r) return null;
  await log({
    userId: r.user._id,
    accountId: r.user.accountId,
    action: 'revoke',
    plan: r.plan,
    days: -pr.days,
    before: r.before,
    after: r.after,
    amount: pr.amount, // stored as the amount returned; counted as minus in revenue
    method: pr.method,
    trxId: pr.trxId,
    note: `revoked payment ${String(pr._id)}: ${reason}`,
    by,
  });
  return r;
}

/**
 * Money per Dhaka month for the last `months` months (oldest first). A revoke counts as minus
 * (it was counted as plus when approved), so a wrong click nets to zero instead of doubling.
 */
export async function revenueByMonth(months = 6, now = new Date()) {
  const since = dhakaMonthStart(now, -(months - 1));
  const rows = (await SubscriptionLog.aggregate([
    { $match: { createdAt: { $gte: since }, amount: { $ne: 0 } } },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: TZ } },
        taka: { $sum: { $cond: [{ $eq: ['$action', 'revoke'] }, { $multiply: [-1, { $abs: '$amount' }] }, '$amount'] } },
        n: { $sum: { $cond: [{ $eq: ['$action', 'revoke'] }, -1, 1] } },
      },
    },
  ])) as { _id: string; taka: number; n: number }[];
  const byMonth = new Map(rows.map((x) => [x._id, x]));
  return Array.from({ length: months }, (_, i) => {
    const k = dhakaDay(dhakaMonthStart(now, i - (months - 1))).slice(0, 7);
    const m = byMonth.get(k);
    return { month: k, taka: m?.taka ?? 0, orders: Math.max(0, m?.n ?? 0) };
  });
}
