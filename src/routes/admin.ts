/**
 * Super-admin routes (all behind requireToken → requireUser → requireSuperAdmin):
 *   GET  /admin/stats                         counts + subscriptions ending within 7 days
 *   GET  /admin/users?q=&filter=&page=        search by account ID, email, phone, shop, referral code;
 *                                             filter all|trial|paid|expired|blocked|ending7|ending30
 *   GET  /admin/users/:accountId              one user + referrals + subscription history
 *   POST /admin/users/:accountId/subscription extend by days / set an end date / expire now (logged)
 *   POST /admin/users/:accountId/status       { status: 'active' | 'blocked' }
 */
import type { Express, RequestHandler } from 'express';
import { z } from 'zod';
import { searchRegex } from '../lib/search.js';
import { contactRow, type Telegram } from '../lib/telegram.js';
import { SubscriptionLog } from '../models/SubscriptionLog.js';
import { DAY, ddmmyyyy, dhakaDayStart, expireNow, grantDays, revenueByMonth, setEndDay, subscriptionStatus } from '../lib/subscription.js';
import { User, type UserDoc } from '../models/User.js';

const PAGE = 30;

function row(u: UserDoc) {
  const left = Math.ceil((u.subscription.expiresAt.getTime() - Date.now()) / DAY);
  return {
    accountId: u.accountId,
    email: u.email,
    phone: u.phone,
    shopName: u.shopName,
    ownerName: (u as unknown as { ownerName?: string }).ownerName ?? '',
    signInProvider: (u as unknown as { signInProvider?: string }).signInProvider ?? '',
    displayName: u.displayName,
    role: u.role,
    status: u.status,
    referralCode: u.referralCode,
    referrerType: u.referrerType,
    createdAt: (u as unknown as { createdAt: Date }).createdAt,
    lastSeenAt: u.lastSeenAt,
    subscription: { status: subscriptionStatus(u), plan: u.subscription.plan, expiresAt: u.subscription.expiresAt, daysLeft: left },
  };
}

const subscriptionInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('extend'), days: z.number().int().min(1).max(3650), plan: z.string().max(40).default('paid') }),
  z.object({ action: z.literal('set_date'), expiresAt: z.coerce.date(), plan: z.string().max(40).default('paid') }),
  z.object({ action: z.literal('expire') }),
]);
const paymentInput = z.object({
  amount: z.number().min(0).max(1_000_000).default(0),
  method: z.string().max(20).default(''),
  trxId: z.string().max(60).default(''),
  note: z.string().max(300).default(''),
});

/**
 * List order (owner, 01/12/2026): subscribers whose time runs out first come first, so the
 * owner can remind them; expired = most recently expired first; everyone else newest first.
 */
function sortFor(filter: string): Record<string, 1 | -1> {
  if (['trial', 'paid', 'ending7', 'ending30'].includes(filter)) return { 'subscription.expiresAt': 1 };
  if (filter === 'expired') return { 'subscription.expiresAt': -1 };
  return { createdAt: -1 };
}

/** Latest money-in per user (plan, ৳, method, when) for one page of the list: one query. */
async function lastPayments(ids: unknown[]) {
  if (!ids.length) return new Map<string, { amount: number; method: string; plan: string; at: Date }>();
  const rows = (await SubscriptionLog.aggregate([
    { $match: { userId: { $in: ids }, action: 'extend', amount: { $gt: 0 } } },
    { $sort: { createdAt: -1 } },
    { $group: { _id: '$userId', amount: { $first: '$amount' }, method: { $first: '$method' }, plan: { $first: '$plan' }, at: { $first: '$createdAt' } } },
  ])) as { _id: unknown; amount: number; method: string; plan: string; at: Date }[];
  return new Map(rows.map(({ _id, ...r }) => [String(_id), r]));
}

export function registerAdminRoutes(
  app: Express,
  guard: RequestHandler[],
  deps: { telegram: Telegram; chatIds: () => Promise<string[]>; adminUrl: string },
) {
  app.get('/admin/stats', ...guard, async (_req, res) => {
    const now = new Date();
    const soon = new Date(Date.now() + 7 * DAY);
    const [total, trial, paid, expired, blocked, endingSoon] = await Promise.all([
      // counts leave blocked accounts out (they have their own number)
      User.countDocuments({ status: { $ne: 'blocked' } }),
      User.countDocuments({ status: { $ne: 'blocked' }, 'subscription.status': 'trial', 'subscription.expiresAt': { $gte: now } }),
      User.countDocuments({ status: { $ne: 'blocked' }, 'subscription.status': 'active', 'subscription.expiresAt': { $gte: now } }),
      User.countDocuments({ status: { $ne: 'blocked' }, 'subscription.expiresAt': { $lt: now } }),
      User.countDocuments({ status: 'blocked' }),
      User.find({ status: { $ne: 'blocked' }, 'subscription.expiresAt': { $gte: now, $lte: soon } }).sort({ 'subscription.expiresAt': 1 }).limit(50),
    ]);
    // charts: new users per day (30 days) and money per month (6 months, from the subscription log,
    // so approved requests AND manual extensions with an amount both count)
    const since30 = dhakaDayStart(new Date(Date.now() - 29 * DAY));
    const tz = 'Asia/Dhaka';
    const [signups, revenue] = await Promise.all([
      User.aggregate([
        { $match: { createdAt: { $gte: since30 } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: tz } }, n: { $sum: 1 } } },
      ]),
      revenueByMonth(6),
    ]);
    const dayKey = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d); // yyyy-mm-dd
    const byDay = new Map(signups.map((x: { _id: string; n: number }) => [x._id, x.n]));
    const signupsByDay = Array.from({ length: 30 }, (_, i) => {
      const k = dayKey(new Date(since30.getTime() + i * DAY));
      return { day: k, users: byDay.get(k) ?? 0 };
    });
    res.json({ total, trial, paid, expired, blocked, endingSoon: (endingSoon as UserDoc[]).map(row), signupsByDay, revenueByMonth: revenue });
  });

  app.get('/admin/users', ...guard, async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    const filter = String(req.query.filter ?? 'all');
    const page = Math.max(1, Number(req.query.page) || 1);
    const now = new Date();
    const where: Record<string, unknown> = {};
    if (q) {
      const rx = searchRegex(q); // English or Bangla digits both match
      where.$or = [{ accountId: rx }, { email: rx }, { phone: rx }, { shopName: rx }, { ownerName: rx }, { displayName: rx }, { referralCode: rx }];
    }
    if (filter === 'trial') Object.assign(where, { 'subscription.status': 'trial', 'subscription.expiresAt': { $gte: now } });
    if (filter === 'paid') Object.assign(where, { 'subscription.status': 'active', 'subscription.expiresAt': { $gte: now } });
    if (filter === 'expired') Object.assign(where, { 'subscription.expiresAt': { $lt: now } });
    // "ending soon" (owner, 01/12/2026): trial or paid, still running, ends within 7 / 30 days
    if (filter === 'ending7' || filter === 'ending30')
      Object.assign(where, { 'subscription.expiresAt': { $gte: now, $lte: new Date(now.getTime() + (filter === 'ending7' ? 7 : 30) * DAY) } });
    // blocked accounts live only in their own tab (owner: keep them aside, out of the main lists)
    if (filter === 'blocked') Object.assign(where, { status: 'blocked' });
    else Object.assign(where, { status: { $ne: 'blocked' } });
    const [total, users] = await Promise.all([
      User.countDocuments(where),
      User.find(where).sort(sortFor(filter)).skip((page - 1) * PAGE).limit(PAGE),
    ]);
    const paid = await lastPayments((users as UserDoc[]).map((u) => u._id));
    res.json({
      total,
      page,
      pageSize: PAGE,
      users: (users as UserDoc[]).map((u) => ({ ...row(u), lastPayment: paid.get(String(u._id)) ?? null })),
    });
  });

  app.get('/admin/users/:accountId', ...guard, async (req, res) => {
    const u = (await User.findOne({ accountId: req.params.accountId })) as UserDoc | null;
    if (!u) return res.status(404).json({ error: 'not_found', message: 'ইউজার পাওয়া যায়নি।' });
    const [referrer, referred, history] = await Promise.all([
      u.referredBy ? User.findById(u.referredBy) : null,
      User.find({ referredBy: u._id }).sort({ createdAt: -1 }).limit(200),
      SubscriptionLog.find({ userId: u._id }).sort({ createdAt: -1 }).limit(100).lean(),
    ]);
    res.json({
      user: row(u),
      referredBy: referrer ? { accountId: (referrer as UserDoc).accountId, email: (referrer as UserDoc).email, referralCode: (referrer as UserDoc).referralCode } : null,
      referred: (referred as UserDoc[]).map(row),
      history,
    });
  });

  app.post('/admin/users/:accountId/subscription', ...guard, async (req, res) => {
    const action = subscriptionInput.safeParse(req.body);
    const pay = paymentInput.safeParse(req.body ?? {});
    if (!action.success || !pay.success) return res.status(400).json({ error: 'invalid', message: 'তথ্য ঠিক নেই।' });
    const u = (await User.findOne({ accountId: req.params.accountId })) as UserDoc | null;
    if (!u) return res.status(404).json({ error: 'not_found', message: 'ইউজার পাওয়া যায়নি।' });

    const adminEmail = (req as unknown as { user: UserDoc }).user.email;
    const a = action.data;
    if (a.action === 'extend') {
      const r = await grantDays(u._id, a.days, a.plan, adminEmail, pay.data);
      if (!r) return res.status(404).json({ error: 'not_found', message: 'ইউজার পাওয়া যায়নি।' });
      await deps.telegram.notify(
        {
          title: '💎 SUBSCRIPTION GIVEN',
          tone: 'success',
          rows: [
            ['Name', u.shopName || u.displayName || '—'],
            ['User ID', u.accountId],
            contactRow(u),
            ['Added', `${a.days} days`],
            ['Valid until', ddmmyyyy(r.after)],
            ['Amount', pay.data.amount ? `৳${pay.data.amount}${pay.data.method ? ` (${pay.data.method})` : ''}` : ''],
            ['By', adminEmail],
          ],
          button: deps.adminUrl ? { text: 'View user', url: `${deps.adminUrl}/users/${u.accountId}` } : undefined,
        },
        await deps.chatIds(),
      );
    } else if (a.action === 'set_date') {
      await setEndDay(u._id, a.expiresAt, a.plan, adminEmail, pay.data);
    } else {
      await expireNow(u._id, adminEmail, pay.data);
    }
    res.json({ user: row((await User.findById(u._id)) as UserDoc) });
  });

  /** Referral role: promoter (cash commission) or regular (free months). */
  app.post('/admin/users/:accountId/referrer-type', ...guard, async (req, res) => {
    const parsed = z.object({ referrerType: z.enum(['regular', 'promoter']) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid' });
    const u = (await User.findOneAndUpdate({ accountId: req.params.accountId }, { $set: { referrerType: parsed.data.referrerType } }, { returnDocument: 'after' })) as UserDoc | null;
    if (!u) return res.status(404).json({ error: 'not_found' });
    res.json({ user: row(u) });
  });

  app.post('/admin/users/:accountId/status', ...guard, async (req, res) => {
    const parsed = z.object({ status: z.enum(['active', 'blocked']) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid' });
    const u = (await User.findOne({ accountId: req.params.accountId })) as UserDoc | null;
    if (!u) return res.status(404).json({ error: 'not_found' });
    if (u.role === 'super_admin') return res.status(400).json({ error: 'protected', message: 'সুপার অ্যাডমিনকে বন্ধ করা যায় না।' });
    await User.updateOne({ _id: u._id }, { $set: { status: parsed.data.status } });
    res.json({ user: row((await User.findById(u._id)) as UserDoc) });
  });
}
