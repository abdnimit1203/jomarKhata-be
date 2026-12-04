/**
 * Express app. Dependencies (token verifier, Telegram) are passed in so tests can run without
 * Firebase or the network.
 *
 * Routes (contract: jomarKhata-fe/docs/BACKEND_CONTRACT.md):
 *   GET  /health
 *   GET  /config                public values the app caches (WhatsApp, trial days, referral rate …)
 *   POST /auth/session          after Firebase sign-in: create the account on first login, return it
 *   GET  /me                    the signed-in user's account
 *   POST /me/referral           add a referral code ONCE (no referrer yet, within 7 days of sign-up)
 *   GET  /subscription          { status, expiresAt, serverTime }
 *   GET  /admin/me              super admin only (the /admin panel checks this)
 *   GET  /admin/settings        super admin: changeable values
 *   PUT  /admin/settings        super admin: update them (no env / code change needed)
 *   PUT/GET /me/backup          cloud copy of the khata — see routes/backup.ts
 *   POST/GET /me/changes        efficient sync: change pieces — see routes/backup.ts
 *   POST /reports               bug report from the app (signed in or guest)  — see routes/reports.ts
 */
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
// named import: works in both ESM and Vercel's CommonJS build (the default import did not)
import { rateLimit } from 'express-rate-limit';
import { securityHeaders } from './lib/securityHeaders.js';
import { z } from 'zod';
import { adminUrl, list, type Config } from './config.js';
import { newAccountId, newReferralCode, normalizeReferralCode } from './lib/ids.js';
import { contactRow, type Telegram } from './lib/telegram.js';
import { makeImageKit, type ImageKitApi } from './lib/imagekit.js';
import { getSettings, Settings, VIDEO_PLACES, type SettingsValue } from './models/Settings.js';
import { canAddReferral, publicUser, User, type UserDoc } from './models/User.js';
import { registerAdminRoutes } from './routes/admin.js';
import { subscriptionStatus } from './lib/subscription.js';
import { registerPaymentRoutes } from './routes/payments.js';
import { registerReportRoutes } from './routes/reports.js';
import { registerUploadRoutes } from './routes/uploads.js';
import { backupBodyParser, registerBackupRoutes } from './routes/backup.js';
import { registerCopyRoutes } from './routes/copies.js';
import { isNewDevice, parseDevice, recordDevice, type DeviceRow } from './lib/devices.js';

/** Result of verifying a Firebase ID token (firebase-admin in production, a fake in tests). */
export interface VerifiedToken {
  uid: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  phone_number?: string;
  /** Firebase: how this token was obtained ('google.com', 'password', …). */
  firebase?: { sign_in_provider?: string };
}
export type VerifyToken = (idToken: string) => Promise<VerifiedToken>;

interface Deps {
  config: Config;
  verifyToken: VerifyToken;
  telegram: Telegram;
  /** Tests pass a fake (no network). */
  imagekit?: ImageKitApi;
}

type AuthedRequest = Request & { token?: VerifiedToken; user?: UserDoc };

/** Retry an insert when a random unique value collides (MongoDB duplicate key 11000). */
async function withUniqueRetry<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const dup = (err as { code?: number }).code === 11000;
      const onUid = JSON.stringify((err as { keyPattern?: unknown }).keyPattern ?? {}).includes('firebaseUid');
      if (!dup || onUid || i >= tries - 1) throw err;
    }
  }
}

const providerName = (p: string) => (p === 'google.com' ? 'Google' : p === 'password' ? 'Email' : p || '—');
const TELEGRAM_CHAT_ID = /^-?\d{3,20}$/;
/** "Last opened the app" is written at most this often per user. */
const SEEN_EVERY_MS = 60 * 60_000;
const settingsInput = z
  .object({
    supportWhatsApp: z.string().trim().max(20),
    supportEmail: z.union([z.literal(''), z.string().trim().email('ইমেল ঠিকভাবে লিখুন').max(120)]),
    bugReportEnabled: z.boolean(),
    trialDays: z.number().int().min(0).max(365),
    referralRate: z.number().min(0).max(1),
    paymentNumbers: z.object({ bkash: z.string().max(40), nagad: z.string().max(40), bank: z.string().max(200) }).partial(),
    telegramChatIds: z.array(z.string().trim().regex(TELEGRAM_CHAT_ID, 'Telegram chat ID সংখ্যা হতে হবে')).max(10),
    tutorialVideos: z
      .array(
        z.object({
          title: z.string().trim().min(1).max(80),
          url: z.union([z.literal(''), z.string().trim().url().max(300)]),
          place: z.union([z.literal(''), z.enum(VIDEO_PLACES)]).optional(),
        }),
      )
      .max(20)
      // one video per page (the button opens exactly one)
      .refine((vs) => {
        const used = vs.map((v) => v.place).filter((p) => p && p !== 'list');
        return new Set(used).size === used.length;
      }, 'একটা পাতায় একটাই ভিডিও দেওয়া যায়।'),
    plans: z
      .array(
        z.object({
          key: z.string().trim().min(1).max(20),
          label: z.string().trim().min(1).max(40),
          days: z.number().int().min(1).max(3650),
          price: z.number().min(0).max(1_000_000),
          listPrice: z.number().min(0).max(1_000_000).optional(),
          badge: z.string().trim().max(30).optional(),
        }),
      )
      .min(1)
      .max(10),
  })
  .partial();

export function createApp({ config, verifyToken, telegram, imagekit = makeImageKit(config) }: Deps) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(securityHeaders);
  app.use(cors({ origin: list(config.CORS_ORIGINS), credentials: false }));
  app.use('/me/backup', backupBodyParser); // the khata copy may be a few MB
  app.use(express.json({ limit: '1mb' }));
  app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false, skip: () => config.NODE_ENV === 'test' }));

  const ADMIN = adminUrl(config); // for one-tap links in Telegram alerts
  const superAdmins = new Set(list(config.SUPER_ADMIN_EMAILS).map((e) => e.toLowerCase()));
  // env values only seed the settings until the owner edits them in the dashboard
  const settings = () => getSettings({ trialDays: config.TRIAL_DAYS, telegramChatIds: list(config.TELEGRAM_ADMIN_CHAT_ID) });

  /** Verifies "Authorization: Bearer <Firebase ID token>". */
  const requireToken = async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const header = req.get('authorization') ?? '';
    const idToken = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!idToken) return res.status(401).json({ error: 'unauthenticated', message: 'লগইন করুন।' });
    try {
      req.token = await verifyToken(idToken);
      next();
    } catch {
      res.status(401).json({ error: 'invalid_token', message: 'লগইনের মেয়াদ শেষ। আবার লগইন করুন।' });
    }
  };

  /** Token + an existing, non-blocked account. */
  const adminUserCache = new Map<string, { user: UserDoc; at: number }>();
  const requireUser = async (req: AuthedRequest, res: Response, next: NextFunction) => {
    const uid = req.token!.uid;
    const useCache = req.path.startsWith('/admin');
    const hit = useCache ? adminUserCache.get(uid) : undefined;
    const user = hit && Date.now() - hit.at < 30_000 ? hit.user : ((await User.findOne({ firebaseUid: uid })) as UserDoc | null);
    if (useCache && user && !hit) adminUserCache.set(uid, { user, at: Date.now() });
    if (hit && Date.now() - hit.at >= 30_000) adminUserCache.delete(uid);
    if (!user) return res.status(404).json({ error: 'no_account', message: 'অ্যাকাউন্ট পাওয়া যায়নি। আবার লগইন করুন।' });
    if (user.status === 'blocked') return res.status(403).json({ error: 'blocked', message: 'এই অ্যাকাউন্ট বন্ধ আছে। সাহায্যের জন্য যোগাযোগ করুন।' });
    req.user = user;
    next();
  };

  /** Signed-in users AND guests may send a bug report: a valid token attaches the account, none is fine. */
  const optionalUser = async (req: AuthedRequest, _res: Response, next: NextFunction) => {
    const header = req.get('authorization') ?? '';
    if (header.startsWith('Bearer ')) {
      try {
        req.token = await verifyToken(header.slice(7));
        req.user = ((await User.findOne({ firebaseUid: req.token.uid })) as UserDoc | null) ?? undefined;
      } catch {
        /* expired token: report anyway, just without the account */
      }
    }
    next();
  };

  const requireSuperAdmin = (req: AuthedRequest, res: Response, next: NextFunction) => {
    const u = req.user!;
    // role AND the env list: taking an email out of SUPER_ADMIN_EMAILS closes the panel at once
    if (u.role !== 'super_admin' || !superAdmins.has(u.email) || !req.token!.email_verified) return res.status(403).json({ error: 'forbidden' });
    next();
  };

  const referredCount = (u: UserDoc) => User.countDocuments({ referredBy: u._id });

  app.get('/health', (_req, res) => {
    res.json({ ok: true, serverTime: new Date().toISOString() });
  });

  /** Public values the app and landing page show (the app caches them for offline use). */
  app.get('/config', async (_req, res) => {
    const s = await settings();
    res.set('cache-control', 'public, max-age=300');
    res.json({
      supportWhatsApp: s.supportWhatsApp,
      supportEmail: s.supportEmail,
      bugReportEnabled: s.bugReportEnabled,
      trialDays: s.trialDays, referral: { rate: s.referralRate }, paymentNumbers: s.paymentNumbers,
      paymentQr: s.paymentQr,
      plans: s.plans,
      tutorialVideos: s.tutorialVideos.filter((v) => v.url),
    });
  });

  app.post('/auth/session', requireToken, async (req: AuthedRequest, res) => {
    const t = req.token!;
    let user = (await User.findOne({ firebaseUid: t.uid })) as UserDoc | null;
    let created = false;
    let referralAccepted: boolean | null = null;

    if (!user) {
      // Accounts are email-based (owner rule): no email → no account.
      if (!t.email) return res.status(400).json({ error: 'email_required', message: 'অ্যাকাউন্ট খুলতে ইমেইল লাগবে।' });

      let referredBy = null;
      const code = normalizeReferralCode((req.body as { referralCode?: unknown } | undefined)?.referralCode);
      if (code) {
        const ref = (await User.findOne({ referralCode: code })) as UserDoc | null;
        referralAccepted = Boolean(ref && ref.email !== t.email.toLowerCase());
        if (referralAccepted) referredBy = ref!._id;
      }

      const email = t.email.toLowerCase();
      const s = await settings();
      user = (await withUniqueRetry(() =>
        User.create({
          firebaseUid: t.uid,
          accountId: newAccountId(),
          referralCode: newReferralCode(),
          email,
          emailVerified: Boolean(t.email_verified),
          displayName: t.name ?? '',
          signInProvider: t.firebase?.sign_in_provider ?? '',
          phone: t.phone_number ?? '',
          role: superAdmins.has(email) && t.email_verified ? 'super_admin' : 'user',
          referredBy,
          subscription: { status: 'trial', plan: 'trial', expiresAt: new Date(Date.now() + s.trialDays * 86_400_000) },
        }),
      )) as unknown as UserDoc;
      created = true;
      await telegram.notify(
        {
          title: '👤 NEW USER',
          tone: 'primary',
          rows: [
            ['Name', user.displayName || '—'],
            ['User ID', user.accountId],
            contactRow(user),
            ['Login', providerName(user.signInProvider)],
            ['Referral code', referredBy ? code : ''],
            ['Trial', `${s.trialDays} days`],
          ],
          button: ADMIN ? { text: 'View user', url: `${ADMIN}/users/${user.accountId}` } : undefined,
        },
        s.telegramChatIds,
      );
    } else {
      if (user.status === 'blocked') return res.status(403).json({ error: 'blocked', message: 'এই অ্যাকাউন্ট বন্ধ আছে।' });
      user.lastSeenAt = new Date();
      if (t.firebase?.sign_in_provider) user.signInProvider = t.firebase.sign_in_provider;
      if (t.email_verified) user.emailVerified = true;
      if (superAdmins.has(user.email) && t.email_verified && user.role !== 'super_admin') user.role = 'super_admin';
      // removed from SUPER_ADMIN_EMAILS → no longer an admin (the env list is the only source)
      if (user.role === 'super_admin' && !superAdmins.has(user.email)) user.role = 'user';
      await (user as unknown as { save(): Promise<unknown> }).save();
    }

    res.status(created ? 201 : 200).json({
      created,
      referralAccepted,
      user: publicUser(user, { referredUsers: await referredCount(user) }),
      serverTime: new Date().toISOString(),
    });
  });

  /**
   * The app calls this every time it opens (online). It also records "last opened the app" for the
   * admin (owner, 2026-12-02), at most once an hour per user so opening the app often costs no writes.
   */
  app.get('/me', requireToken, requireUser, async (req: AuthedRequest, res) => {
    const u = req.user!;
    const now = new Date();
    // Device (owner, 2026-12-03): written with the hourly "last seen", or at once for a new device.
    const device = parseDevice(req.query.device);
    const devices = ((u as unknown as { devices?: DeviceRow[] }).devices ?? []) as DeviceRow[];
    const due = !u.lastSeenAt || now.getTime() - new Date(u.lastSeenAt).getTime() > SEEN_EVERY_MS;
    if (due || (device && isNewDevice(devices, device))) {
      const set: Record<string, unknown> = { lastSeenAt: now };
      if (device) set.devices = recordDevice(devices, device, now);
      u.lastSeenAt = now;
      await User.updateOne({ _id: u._id }, { $set: set });
    }
    res.json({ user: publicUser(req.user!, { referredUsers: await referredCount(req.user!) }), serverTime: new Date().toISOString() });
  });

  /** One-time: link a referrer after sign-up (e.g. someone who signed in with Google and skipped it). */
  app.post('/me/referral', requireToken, requireUser, async (req: AuthedRequest, res) => {
    const user = req.user!;
    if (user.referredBy) return res.status(409).json({ error: 'already_set', message: 'রেফারেল কোড আগেই যোগ করা হয়েছে।' });
    if (!canAddReferral(user)) return res.status(410).json({ error: 'too_late', message: 'রেফারেল কোড শুধু অ্যাকাউন্ট খোলার প্রথম ৭ দিনে দেওয়া যায়।' });
    const code = normalizeReferralCode((req.body as { referralCode?: unknown } | undefined)?.referralCode);
    if (!code) return res.status(400).json({ error: 'invalid_code', message: 'রেফারেল কোডটি ঠিক নেই।' });
    const ref = (await User.findOne({ referralCode: code })) as UserDoc | null;
    if (!ref) return res.status(404).json({ error: 'unknown_code', message: 'এই রেফারেল কোড পাওয়া যায়নি।' });
    if (String(ref._id) === String(user._id)) return res.status(400).json({ error: 'own_code', message: 'নিজের কোড দেওয়া যাবে না।' });
    // set once, atomically (a second request can't overwrite it)
    const updated = (await User.findOneAndUpdate({ _id: user._id, referredBy: null }, { $set: { referredBy: ref._id } }, { returnDocument: 'after' })) as UserDoc | null;
    if (!updated) return res.status(409).json({ error: 'already_set', message: 'রেফারেল কোড আগেই যোগ করা হয়েছে।' });
    const s = await settings();
    await telegram.notify(
      {
        title: '🎁 REFERRAL ADDED',
        tone: 'primary',
        rows: [
          ['Name', updated.shopName || updated.displayName || '—'],
          ['User ID', updated.accountId],
          contactRow(updated),
          ['Referred by', `${ref.shopName || ref.displayName || ref.email} (${ref.accountId})`],
          ['Code', code],
        ],
        button: ADMIN ? { text: 'View user', url: `${ADMIN}/users/${updated.accountId}` } : undefined,
      },
      s.telegramChatIds,
    );
    res.json({ user: publicUser(updated, { referredUsers: await referredCount(updated) }), serverTime: new Date().toISOString() });
  });

  /** The shop's identity (name, owner, phone) from the app, so the admin can find the shop. */
  app.put('/me/profile', requireToken, requireUser, async (req: AuthedRequest, res) => {
    const parsed = z
      .object({ shopName: z.string().trim().max(80), ownerName: z.string().trim().max(80), phone: z.string().trim().max(20) })
      .partial()
      .safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid' });
    await User.updateOne({ _id: req.user!._id }, { $set: parsed.data });
    res.json({ ok: true });
  });

  app.get('/subscription', requireToken, requireUser, (req: AuthedRequest, res) => {
    const s = req.user!.subscription;
    res.json({ status: subscriptionStatus(req.user!), expiresAt: s.expiresAt.toISOString(), serverTime: new Date().toISOString() });
  });

  app.get('/admin/me', requireToken, requireUser, requireSuperAdmin, (req: AuthedRequest, res) => {
    res.json({ role: 'super_admin', email: req.user!.email });
  });

  app.get('/admin/settings', requireToken, requireUser, requireSuperAdmin, async (_req, res) => {
    res.json({ settings: await settings(), telegramBotConfigured: telegram.enabled });
  });

  app.put('/admin/settings', requireToken, requireUser, requireSuperAdmin, async (req: AuthedRequest, res) => {
    const parsed = settingsInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid', message: parsed.error.issues[0]?.message ?? 'তথ্য ঠিক নেই।' });
    const current = await settings();
    const next: SettingsValue = {
      ...current,
      ...parsed.data,
      paymentNumbers: { ...current.paymentNumbers, ...(parsed.data.paymentNumbers ?? {}) },
    };
    await Settings.updateOne({ _id: 'global' }, { $set: { ...next, updatedBy: req.user!.email } }, { upsert: true });
    res.json({ settings: next });
  });

  registerPaymentRoutes(app, [requireToken, requireUser] as never, [requireToken, requireUser, requireSuperAdmin] as never, {
    telegram,
    settings,
    adminUrl: ADMIN,
  });

  registerBackupRoutes(app, [requireToken, requireUser] as never);
  registerCopyRoutes(app, [requireToken, requireUser] as never);

  registerUploadRoutes(app, [requireToken, requireUser] as never, requireSuperAdmin as never, { imagekit, settings });

  registerReportRoutes(app, optionalUser as never, [requireToken, requireUser, requireSuperAdmin] as never, {
    telegram,
    settings,
    adminUrl: ADMIN,
  });

  registerAdminRoutes(app, [requireToken, requireUser, requireSuperAdmin] as never, {
    telegram,
    chatIds: async () => (await settings()).telegramChatIds,
    adminUrl: ADMIN,
  });

  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[error]', err);
    res.status(500).json({ error: 'server_error', message: 'সার্ভারে সমস্যা হয়েছে। একটু পরে আবার চেষ্টা করুন।' });
  });

  return app;
}
