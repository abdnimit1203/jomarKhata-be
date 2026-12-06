/**
 * API tests against an in-memory MongoDB and a fake Firebase token verifier (no network).
 * Token format in tests: "uid|email" (verified), "bad" → rejected.
 */
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type VerifyToken } from '../src/createApp.js';
import { loadConfig } from '../src/config.js';
import { newAccountId, newReferralCode, normalizeReferralCode } from '../src/lib/ids.js';
import { User } from '../src/models/User.js';
import { renderAlert, type Alert } from '../src/lib/telegram.js';

let mongo: MongoMemoryServer;
const sent: string[] = [];
const verifyToken: VerifyToken = async (t) => {
  if (t === 'bad') throw new Error('invalid');
  const [uid, email, provider, verified] = t.split('|');
  return { uid, email: email || undefined, email_verified: verified !== 'unverified', firebase: { sign_in_provider: provider || 'password' } };
};
const config = loadConfig({
  NODE_ENV: 'test',
  MONGODB_URI: 'unused',
  FIREBASE_PROJECT_ID: 'x',
  FIREBASE_CLIENT_EMAIL: 'x',
  FIREBASE_PRIVATE_KEY: 'x',
  SUPER_ADMIN_EMAILS: 'owner@example.com',
  TRIAL_DAYS: '30',
  TELEGRAM_ADMIN_CHAT_ID: '12345',
} as NodeJS.ProcessEnv);
const deleted: string[] = [];
const EP = 'https://ik.imagekit.io/test';
const imagekit = {
  enabled: true,
  authParams: () => ({ token: 't', expire: 1, signature: 's', publicKey: 'pk' }),
  isOurFile: (url: string, folder: string) => url.startsWith(`${EP}/jomarkhata${folder}/`),
  deleteFile: async (id: string | null | undefined) => void (id && deleted.push(id)),
};
const app = createApp({ config, verifyToken, telegram: { enabled: true, notify: async (a: Alert) => void sent.push(renderAlert(a).text) }, imagekit });
const login = (token: string, body: object = {}) => request(app).post('/auth/session').set('authorization', `Bearer ${token}`).send(body);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await User.syncIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});
beforeEach(async () => {
  await User.deleteMany({});
  await mongoose.connection.collection('cloudbackups').deleteMany({});
  await mongoose.connection.collection('khatachanges').deleteMany({});
  await mongoose.connection.collection('khatacopies').deleteMany({});
  sent.length = 0;
});

describe('ids', () => {
  it('account ID and referral code formats; referral normalisation', () => {
    expect(newAccountId()).toMatch(/^JK-\d{4}-\d{4}$/);
    for (let i = 0; i < 2000; i++) expect(newAccountId().startsWith('JK-0')).toBe(false); // JK-0000-… is reserved for staff
    expect(newReferralCode()).toMatch(/^JK[A-HJ-NP-Z2-9]{6}$/);
    expect(normalizeReferralCode(' jk7q-4m2x ')).toBe('JK7Q4M2X');
    expect(normalizeReferralCode('x!')).toBeNull();
  });
});

describe('auth', () => {
  it('rejects missing and invalid tokens', async () => {
    expect((await request(app).get('/me')).status).toBe(401);
    expect((await request(app).get('/me').set('authorization', 'Bearer bad')).status).toBe(401);
  });

  it('first login creates the account: unique IDs, 30-day trial, Telegram alert; second login reuses it', async () => {
    const r1 = await login('u1|shop@example.com');
    expect(r1.status).toBe(201);
    expect(r1.body.created).toBe(true);
    expect(r1.body.user.accountId).toMatch(/^JK-\d{4}-\d{4}$/);
    expect(r1.body.user.referralCode).toMatch(/^JK/);
    const days = (Date.parse(r1.body.user.subscription.expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(sent[0]).toContain('NEW USER');
    expect(sent[0]).toContain(r1.body.user.accountId);

    const r2 = await login('u1|shop@example.com');
    expect(r2.status).toBe(200);
    expect(r2.body.user.accountId).toBe(r1.body.user.accountId);
    expect(await User.countDocuments()).toBe(1);
  });

  it('no email → no account', async () => {
    const r = await login('u2|');
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('email_required');
  });

  it('referral: a valid code links the new user; unknown code is ignored; counts show on /me', async () => {
    const a = await login('ua|a@example.com');
    const b = await login('ub|b@example.com', { referralCode: a.body.user.referralCode.toLowerCase() });
    expect(b.body.referralAccepted).toBe(true);
    const c = await login('uc|c@example.com', { referralCode: 'JKZZZZZZ' });
    expect(c.status).toBe(201);
    expect(c.body.referralAccepted).toBe(false);
    const me = await request(app).get('/me').set('authorization', 'Bearer ua|a@example.com');
    expect(me.body.user.referralStats.referredUsers).toBe(1);
  });

  it('devices: /me?device= is remembered for the admin, newest first, max 5, junk ignored', async () => {
    await login('own|owner@example.com');
    const a = await login('dv|dev@example.com');
    const open = (d: unknown) =>
      request(app).get('/me').query({ device: typeof d === 'string' ? d : JSON.stringify(d) }).set('authorization', 'Bearer dv|dev@example.com');
    const phone = { platform: 'Android', osVersion: '14', model: 'RMX3830', browser: 'Chrome', installed: true };
    expect((await open(phone)).status).toBe(200);
    expect((await open({ platform: 'Windows', browser: 'Chrome' })).status).toBe(200); // new device → written at once
    expect((await open('not json{')).status).toBe(200); // junk never breaks /me
    for (let i = 0; i < 6; i++) await open({ platform: 'Android', model: `M${i}`, browser: 'Chrome' });
    const detail = await request(app).get(`/admin/users/${a.body.user.accountId}`).set('authorization', 'Bearer own|owner@example.com');
    const devices = detail.body.user.devices as Array<{ model: string; platform: string }>;
    expect(devices).toHaveLength(5);
    expect(devices[0].model).toBe('M5'); // newest first
    expect(devices.some((d) => d.model === 'RMX3830')).toBe(false); // oldest dropped
    expect(Object.keys(devices[0])).not.toContain('key');
  });

  it('super admin by email; others get 403 on /admin/me; blocked users are refused', async () => {
    await login('own|owner@example.com');
    expect((await request(app).get('/admin/me').set('authorization', 'Bearer own|owner@example.com')).status).toBe(200);
    await login('u9|user@example.com');
    expect((await request(app).get('/admin/me').set('authorization', 'Bearer u9|user@example.com')).status).toBe(403);
    await User.updateOne({ firebaseUid: 'u9' }, { status: 'blocked' });
    expect((await request(app).get('/me').set('authorization', 'Bearer u9|user@example.com')).status).toBe(403);
  });

  it('/subscription returns status, expiry and server time', async () => {
    await login('u5|s@example.com');
    const r = await request(app).get('/subscription').set('authorization', 'Bearer u5|s@example.com');
    expect(r.body.status).toBe('trial');
    expect(typeof r.body.serverTime).toBe('string');
  });
});

describe('settings (changeable from the dashboard, not env)', () => {
  beforeEach(async () => {
    await mongoose.connection.collection('settings').deleteMany({});
  });

  it('public /config has defaults; only the super admin can read/update settings', async () => {
    const c = await request(app).get('/config');
    expect(c.body).toMatchObject({ trialDays: 30, referral: { rate: 0.2 }, supportWhatsApp: '' });

    await login('own|owner@example.com');
    await login('u7|user@example.com');
    expect((await request(app).put('/admin/settings').set('authorization', 'Bearer u7|user@example.com').send({ trialDays: 9 })).status).toBe(403);

    const put = await request(app)
      .put('/admin/settings')
      .set('authorization', 'Bearer own|owner@example.com')
      .send({ supportWhatsApp: '01712345678', trialDays: 15, referralRate: 0.1, paymentNumbers: { bkash: '01700000000' }, telegramChatIds: ['987654321'] });
    expect(put.status).toBe(200);

    const after = await request(app).get('/config');
    expect(after.body).toMatchObject({ supportWhatsApp: '01712345678', trialDays: 15, referral: { rate: 0.1 }, paymentNumbers: { bkash: '01700000000' } });
    expect(after.body.telegramChatIds).toBeUndefined(); // never public
  });

  it('a new account uses the dashboard trial days; bad values are rejected', async () => {
    await login('own|owner@example.com');
    await request(app).put('/admin/settings').set('authorization', 'Bearer own|owner@example.com').send({ trialDays: 15 });
    const r = await login('n1|new@example.com');
    const days = (Date.parse(r.body.user.subscription.expiresAt) - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(15);
    const bad = await request(app).put('/admin/settings').set('authorization', 'Bearer own|owner@example.com').send({ telegramChatIds: ['abc'] });
    expect(bad.status).toBe(400);
  });
});

describe('one-time referral after sign-up (e.g. Google users)', () => {
  it('adds once, rejects own code / unknown / second time; canAddReferral flips to false', async () => {
    const a = await login('ra|ref@example.com');
    const b = await login('rb|new@example.com'); // signed up without a code
    expect(b.body.user.canAddReferral).toBe(true);
    const auth = { authorization: 'Bearer rb|new@example.com' };
    expect((await request(app).post('/me/referral').set(auth).send({ referralCode: b.body.user.referralCode })).body.error).toBe('own_code');
    expect((await request(app).post('/me/referral').set(auth).send({ referralCode: 'JKZZZZZZ' })).status).toBe(404);
    const ok = await request(app).post('/me/referral').set(auth).send({ referralCode: a.body.user.referralCode });
    expect(ok.status).toBe(200);
    expect(ok.body.user.canAddReferral).toBe(false);
    expect((await request(app).post('/me/referral').set(auth).send({ referralCode: a.body.user.referralCode })).status).toBe(409);
    const me = await request(app).get('/me').set('authorization', 'Bearer ra|ref@example.com');
    expect(me.body.user.referralStats.referredUsers).toBe(1);
  });

  it('closed after 7 days', async () => {
    await login('old|old@example.com');
    await User.collection.updateOne({ firebaseUid: 'old' }, { $set: { createdAt: new Date(Date.now() - 8 * 86_400_000) } });
    const r = await request(app).post('/me/referral').set('authorization', 'Bearer old|old@example.com').send({ referralCode: 'JKABCDEF' });
    expect(r.status).toBe(410);
  });
});

describe('admin: users & subscriptions', () => {
  const admin = { authorization: 'Bearer own|owner@example.com' };
  beforeEach(async () => {
    await mongoose.connection.collection('subscriptionlogs').deleteMany({});
  });

  it('only the super admin; stats and search', async () => {
    await login('own|owner@example.com');
    const u = await login('s1|shop1@example.com');
    expect((await request(app).get('/admin/stats').set('authorization', 'Bearer s1|shop1@example.com')).status).toBe(403);
    const stats = await request(app).get('/admin/stats').set(admin);
    expect(stats.body).toMatchObject({ total: 2, trial: 2, paid: 0, expired: 0 });
    expect(stats.body.signupsByDay).toHaveLength(30);
    expect(stats.body.signupsByDay.at(-1).users).toBe(2);
    expect(stats.body.revenueByMonth).toHaveLength(6);
    const found = await request(app).get('/admin/users').query({ q: u.body.user.accountId }).set(admin);
    expect(found.body.users).toHaveLength(1);
    expect(found.body.users[0].subscription.daysLeft).toBeGreaterThan(0);
  });

  it('extend adds on top of the remaining time, is logged, and the user sees it', async () => {
    await login('own|owner@example.com');
    const u = await login('s2|shop2@example.com');
    const id = u.body.user.accountId;
    const before = Date.parse(u.body.user.subscription.expiresAt);
    const r = await request(app)
      .post(`/admin/users/${id}/subscription`)
      .set(admin)
      .send({ action: 'extend', days: 180, plan: '6m', amount: 999, method: 'bkash', trxId: 'ABC123' });
    expect(r.status).toBe(200);
    expect(Math.round((Date.parse(r.body.user.subscription.expiresAt) - before) / 86_400_000)).toBe(180); // trial days kept
    expect(r.body.user.subscription.status).toBe('active');
    const detail = await request(app).get(`/admin/users/${id}`).set(admin);
    expect(detail.body.history[0]).toMatchObject({ action: 'extend', days: 180, amount: 999, trxId: 'ABC123', by: 'owner@example.com' });
    const sub = await request(app).get('/subscription').set('authorization', 'Bearer s2|shop2@example.com');
    expect(sub.body.status).toBe('active');
  });

  it('activity (2026-12-02): opening the app updates "last seen" at most hourly; online copy info; 7-day inactive filter', async () => {
    await login('own|owner@example.com');
    const u = await login('act|act@example.com');
    const id = u.body.user.accountId;
    const auth = { authorization: 'Bearer act|act@example.com' };
    const users = mongoose.connection.collection('users');
    const old = new Date(Date.now() - 10 * 86_400_000);
    await users.updateOne({ email: 'act@example.com' }, { $set: { lastSeenAt: old } });

    // gone quiet for 10 days → in the inactive filter
    const quiet = await request(app).get('/admin/users').query({ filter: 'inactive7' }).set(admin);
    expect(quiet.body.users.map((x: { accountId: string }) => x.accountId)).toEqual([id]);

    // opens the app → last seen now; a second open within the hour does not write again
    await request(app).get('/me').set(auth);
    const seen = (await users.findOne({ email: 'act@example.com' }))?.lastSeenAt as Date;
    expect(Date.now() - seen.getTime()).toBeLessThan(60_000);
    const recent = new Date(Date.now() - 30 * 60_000);
    await users.updateOne({ email: 'act@example.com' }, { $set: { lastSeenAt: recent } });
    await request(app).get('/me').set(auth);
    expect(((await users.findOne({ email: 'act@example.com' }))?.lastSeenAt as Date).getTime()).toBe(recent.getTime());
    expect((await request(app).get('/admin/users').query({ filter: 'inactive7' }).set(admin)).body.users).toHaveLength(0);

    // online copy → entries, last change and last save show in the list and the detail
    expect((await request(app).get(`/admin/users/${id}`).set(admin)).body.user.activity).toBeNull();
    const saved = await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"khata":1}', size: 11, baseRevision: null, entries: 12, dataAt: '2026-12-02T09:00:00.000Z' });
    expect(saved.status).toBe(200);
    const list = await request(app).get('/admin/users').query({ q: id }).set(admin);
    expect(list.body.users[0].activity).toMatchObject({ entries: 12, dataAt: '2026-12-02T09:00:00.000Z' });
    expect(list.body.users[0].activity.savedAt).toBeTruthy();
    expect(list.body.users[0].activity.payload).toBeUndefined();
    expect((await request(app).get(`/admin/users/${id}`).set(admin)).body.user.activity).toMatchObject({ entries: 12 });
  });

  it('expire now → user sees expired; block/unblock; super admin cannot be blocked', async () => {
    const own = await login('own|owner@example.com');
    const u = await login('s3|shop3@example.com');
    const id = u.body.user.accountId;
    await request(app).post(`/admin/users/${id}/subscription`).set(admin).send({ action: 'expire' });
    const sub = await request(app).get('/subscription').set('authorization', 'Bearer s3|shop3@example.com');
    expect(sub.body.status).toBe('expired');
    expect((await request(app).post(`/admin/users/${id}/status`).set(admin).send({ status: 'blocked' })).body.user.status).toBe('blocked');
    expect((await request(app).post(`/admin/users/${own.body.user.accountId}/status`).set(admin).send({ status: 'blocked' })).status).toBe(400);
  });
});

describe('payments: request → approve / reject', () => {
  const admin = { authorization: 'Bearer own|owner@example.com' };
  beforeEach(async () => {
    await mongoose.connection.collection('paymentrequests').deleteMany({});
    await mongoose.connection.collection('settings').deleteMany({});
  });

  it('user submits (price from server plans), duplicate TrxID refused, admin approves once → +days, Telegram', async () => {
    await login('own|owner@example.com');
    const u = await login('p1|pay@example.com');
    const auth = { authorization: 'Bearer p1|pay@example.com' };
    const cfg = await request(app).get('/config');
    expect(cfg.body.plans.map((p: { key: string }) => p.key)).toEqual(['1m', '6m', '12m']);
    const r = await request(app).post('/me/payments').set(auth).send({ plan: '6m', method: 'bkash', trxId: 'trx9abc123', amount: 1 });
    expect(r.status).toBe(201);
    expect(r.body.request).toMatchObject({ amount: 999, days: 180, trxId: 'TRX9ABC123', status: 'pending' }); // client "amount" ignored
    expect(sent.some((t) => t.includes('NEW PAYMENT REQUEST') && t.includes('TRX9ABC123') && t.includes('pay@example.com'))).toBe(true);
    expect((await request(app).post('/me/payments').set(auth).send({ plan: '1m', method: 'bkash', trxId: 'TRX9ABC123' })).status).toBe(409);
    // TrxID format: bKash must be 10 letters/digits
    expect((await request(app).post('/me/payments').set(auth).send({ plan: '1m', method: 'bkash', trxId: 'ABC12' })).status).toBe(400);
    expect((await request(app).post('/me/payments').set(auth).send({ plan: '1m', method: 'bkash', trxId: 'ABC-12345#' })).status).toBe(400);

    const list = await request(app).get('/admin/payments').set(admin);
    expect(list.body.pending).toBe(1);
    const id = list.body.requests[0]._id;
    const before = Date.parse(u.body.user.subscription.expiresAt);
    const ok = await request(app).post(`/admin/payments/${id}/approve`).set(admin);
    expect(ok.status).toBe(200);
    expect((await request(app).post(`/admin/payments/${id}/approve`).set(admin)).status).toBe(409); // no double extend
    const me = await request(app).get('/me').set(auth);
    expect(Math.round((Date.parse(me.body.user.subscription.expiresAt) - before) / 86_400_000)).toBe(180);
    expect(me.body.user.subscription.status).toBe('active');

    // undo the approval (wrong click): back to exactly the trial it was, logged
    expect((await request(app).post(`/admin/payments/${id}/revoke`).set(admin).send({})).status).toBe(400);
    const rv = await request(app).post(`/admin/payments/${id}/revoke`).set(admin).send({ reason: 'ভুল করে' });
    expect(rv.body.request.status).toBe('revoked');
    const back = await request(app).get('/me').set(auth);
    expect(Date.parse(back.body.user.subscription.expiresAt)).toBe(before);
    expect(back.body.user.subscription.status).toBe('trial');
    expect((await request(app).post(`/admin/payments/${id}/revoke`).set(admin).send({ reason: 'x' })).status).toBe(409);
  });

  it('reject needs a reason; non-admin cannot list', async () => {
    await login('own|owner@example.com');
    await login('p2|pay2@example.com');
    const auth = { authorization: 'Bearer p2|pay2@example.com' };
    const r = await request(app).post('/me/payments').set(auth).send({ plan: '1m', method: 'nagad', trxId: 'NG123456' });
    expect((await request(app).get('/admin/payments').set(auth)).status).toBe(403);
    expect((await request(app).post(`/admin/payments/${r.body.request._id}/reject`).set(admin).send({})).status).toBe(400);
    const rej = await request(app).post(`/admin/payments/${r.body.request._id}/reject`).set(admin).send({ reason: 'TrxID মেলেনি' });
    expect(rej.body.request.status).toBe('rejected');
    const mine = await request(app).get('/me/payments').set(auth);
    expect(mine.body.requests[0]).toMatchObject({ status: 'rejected', reason: 'TrxID মেলেনি' });
  });
});


describe('paid time: money and dates (architecture review 01/12/2026)', () => {
  const admin = { authorization: 'Bearer own|owner@example.com' };
  beforeEach(async () => {
    await mongoose.connection.collection('paymentrequests').deleteMany({});
    await mongoose.connection.collection('subscriptionlogs').deleteMany({});
    await mongoose.connection.collection('settings').deleteMany({});
  });
  const pay = (auth: object, plan: string, trxId: string) => request(app).post('/me/payments').set(auth).send({ plan, method: 'bkash', trxId });

  it('a revoked payment is not counted as income (approve + revoke = ৳0)', async () => {
    await login('own|owner@example.com');
    await login('m1|m1@example.com');
    const auth = { authorization: 'Bearer m1|m1@example.com' };
    const r = await pay(auth, '1m', 'REV0000001');
    await request(app).post(`/admin/payments/${r.body.request._id}/approve`).set(admin);
    let month = (await request(app).get('/admin/stats').set(admin)).body.revenueByMonth.at(-1);
    expect(month).toMatchObject({ taka: 199, orders: 1 });
    await request(app).post(`/admin/payments/${r.body.request._id}/revoke`).set(admin).send({ reason: 'ভুল ক্লিক' });
    month = (await request(app).get('/admin/stats').set(admin)).body.revenueByMonth.at(-1);
    expect(month).toMatchObject({ taka: 0, orders: 0 });
  });

  it('two approvals at the same moment: the days of both payments are kept', async () => {
    await login('own|owner@example.com');
    const u = await login('m2|m2@example.com');
    const auth = { authorization: 'Bearer m2|m2@example.com' };
    const a = await pay(auth, '1m', 'SIM0000001');
    const b = await pay(auth, '6m', 'SIM0000002');
    const before = Date.parse(u.body.user.subscription.expiresAt);
    const res = await Promise.all([
      request(app).post(`/admin/payments/${a.body.request._id}/approve`).set(admin),
      request(app).post(`/admin/payments/${b.body.request._id}/approve`).set(admin),
    ]);
    expect(res.map((x) => x.status)).toEqual([200, 200]);
    const me = await request(app).get('/me').set(auth);
    expect(Math.round((Date.parse(me.body.user.subscription.expiresAt) - before) / 86_400_000)).toBe(30 + 180);
  });

  it('approval never stays "approved" without the days (account gone → back to pending)', async () => {
    await login('own|owner@example.com');
    await login('m3|m3@example.com');
    const r = await pay({ authorization: 'Bearer m3|m3@example.com' }, '1m', 'GONE000001');
    await User.deleteOne({ email: 'm3@example.com' });
    expect((await request(app).post(`/admin/payments/${r.body.request._id}/approve`).set(admin)).status).toBe(404);
    const list = await request(app).get('/admin/payments').query({ status: 'all' }).set(admin);
    expect(list.body.requests[0].status).toBe('pending');
  });

  it('"set date" = valid through the whole of that day in Dhaka', async () => {
    await login('own|owner@example.com');
    const u = await login('m4|m4@example.com');
    const r = await request(app).post(`/admin/users/${u.body.user.accountId}/subscription`).set(admin).send({ action: 'set_date', expiresAt: '2027-01-31', plan: 'custom' });
    expect(r.body.user.subscription.expiresAt).toBe('2027-01-31T17:59:59.999Z'); // 31/01 23:59:59 Dhaka
  });

  it('subscriber list: ending soonest first, ending-in-7/30-days filters, last payment shown', async () => {
    await login('own|owner@example.com');
    const a = await login('l1|l1@example.com');
    const b = await login('l2|l2@example.com');
    const give = (id: string, days: number, amount: number) =>
      request(app).post(`/admin/users/${id}/subscription`).set(admin).send({ action: 'extend', days, plan: 'p', amount, method: 'bkash' });
    await give(a.body.user.accountId, 365, 1799);
    await give(b.body.user.accountId, 30, 199);
    const paid = await request(app).get('/admin/users').query({ filter: 'paid' }).set(admin);
    expect(paid.body.users.map((u: { email: string }) => u.email)).toEqual(['l2@example.com', 'l1@example.com']);
    expect(paid.body.users[0].lastPayment).toMatchObject({ amount: 199, method: 'bkash' });
    await request(app).post(`/admin/users/${b.body.user.accountId}/subscription`).set(admin).send({ action: 'set_date', expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10), plan: 'p' });
    const soon = await request(app).get('/admin/users').query({ filter: 'ending7' }).set(admin);
    expect(soon.body.users.map((u: { email: string }) => u.email)).toEqual(['l2@example.com']);
    const month = await request(app).get('/admin/users').query({ filter: 'ending30' }).set(admin);
    expect(month.body.users.map((u: { email: string }) => u.email)).toContain('l2@example.com');
    expect(month.body.users.map((u: { email: string }) => u.email)).not.toContain('l1@example.com');
  });

  it('uploading a payment QR does not freeze the trial days at 30 (env still counts)', async () => {
    await login('own|owner@example.com');
    await request(app).put('/admin/payment-qr').set(admin).send({ method: 'nagad', url: `${EP}/jomarkhata/payment-qr/n1.png`, fileId: 'n1' });
    const doc = await mongoose.connection.collection('settings').findOne({ _id: 'global' as never });
    expect(doc?.trialDays).toBeUndefined();
  });

  it('an email taken out of SUPER_ADMIN_EMAILS is no longer an admin', async () => {
    await login('ex|ex-admin@example.com');
    await User.updateOne({ email: 'ex-admin@example.com' }, { $set: { role: 'super_admin' } });
    const auth = { authorization: 'Bearer ex|ex-admin@example.com' };
    expect((await request(app).get('/admin/me').set(auth)).status).toBe(403);
    const again = await login('ex|ex-admin@example.com');
    expect(again.body.user.role).toBe('user');
  });
});

describe('admin search & user extras', () => {
  const admin = { authorization: 'Bearer own|owner@example.com' };
  it('shop identity from the app; Bangla/English digits both match; login method; promoter toggle', async () => {
    await login('own|owner@example.com');
    await login('g1|g1@example.com|google.com');
    const auth = { authorization: 'Bearer g1|g1@example.com|google.com' };
    expect((await request(app).put('/me/profile').set(auth).send({ shopName: 'মায়ের দোয়া স্টোর', ownerName: 'রহিম', phone: '০১৭১২৩৪৫৬৭৮' })).status).toBe(200);
    for (const q of ['01712', '০১৭১২', 'মায়ের দোয়া', 'রহিম']) {
      const r = await request(app).get('/admin/users').query({ q }).set(admin);
      expect(r.body.users.map((u: { email: string }) => u.email), q).toEqual(['g1@example.com']);
    }
    const id = (await request(app).get('/admin/users').query({ q: 'g1@' }).set(admin)).body.users[0];
    expect(id.signInProvider).toBe('google.com');
    expect(id.ownerName).toBe('রহিম');
    const p = await request(app).post(`/admin/users/${id.accountId}/referrer-type`).set(admin).send({ referrerType: 'promoter' });
    expect(p.body.user.referrerType).toBe('promoter');
  });
});

describe('bug reports', () => {
  it('guest and signed-in users can report; admin lists and resolves; owner can turn it off', async () => {
    await login('owner|owner@example.com');
    await login('r1|r1@example.com');
    const guest = await request(app).post('/reports').send({ message: 'বিক্রি সেভ হয় না', page: '/app · sales', appVersion: '0.3.1', shopName: 'করিম স্টোর', reporterName: 'করিম', reporterPhone: '01811000000' });
    expect(guest.status).toBe(201);
    expect(sent.at(-1)).toMatch(/Guest/);
    expect(sent.at(-1)).toMatch(/01811000000/);
    const signed = await request(app).post('/reports').set('authorization', 'Bearer r1|r1@example.com').send({ message: 'রিপোর্ট খোলে না' });
    expect(signed.status).toBe(201);
    expect(sent.at(-1)).toMatch(/r1@example.com/);
    expect((await request(app).post('/reports').send({ message: 'x' })).status).toBe(400);

    expect((await request(app).get('/admin/reports').set('authorization', 'Bearer r1|r1@example.com')).status).toBe(403);
    const list = await request(app).get('/admin/reports').set('authorization', 'Bearer owner|owner@example.com');
    expect(list.body.open).toBe(2);
    const id = list.body.reports.find((r: { email: string }) => r.email === 'r1@example.com')._id;
    const done = await request(app).post(`/admin/reports/${id}/status`).set('authorization', 'Bearer owner|owner@example.com').send({ status: 'resolved' });
    expect(done.body.report.resolvedBy).toBe('owner@example.com');

    await request(app).put('/admin/settings').set('authorization', 'Bearer owner|owner@example.com').send({ bugReportEnabled: false, supportEmail: 'help@example.com' });
    const cfg = await request(app).get('/config');
    expect(cfg.body).toMatchObject({ bugReportEnabled: false, supportEmail: 'help@example.com' });
    expect((await request(app).post('/reports').send({ message: 'আবার সমস্যা' })).status).toBe(403);
    await request(app).put('/admin/settings').set('authorization', 'Bearer owner|owner@example.com').send({ bugReportEnabled: true });
  });
});

describe('plans and tutorial videos from settings', () => {
  it('defaults: true savings on 6m/12m; owner can set a list price and badge; empty video links hidden', async () => {
    await login('owner|owner@example.com');
    const admin = { authorization: 'Bearer owner|owner@example.com' };
    await mongoose.connection.collection('settings').deleteMany({});
    const cfg = await request(app).get('/config');
    expect(cfg.body.plans[1]).toMatchObject({ key: '6m', price: 999, listPrice: 1194 });
    expect(cfg.body.paymentQr).toEqual({ bkash: '', nagad: '' });
    expect(cfg.body.tutorialVideos.every((v: { url: string }) => v.url)).toBe(true);
    // each video can name the page where its "▶ ভিডিও" button shows; one video per page
    expect(cfg.body.tutorialVideos.find((v: { place?: string }) => v.place === 'sale')?.url).toMatch(/youtube/);
    const vids = (place: string) => [
      { title: 'ক', url: 'https://youtube.com/shorts/a', place: 'sale' },
      { title: 'খ', url: 'https://youtube.com/shorts/b', place },
    ];
    expect((await request(app).put('/admin/settings').set(admin).send({ tutorialVideos: vids('sale') })).status).toBe(400);
    expect((await request(app).put('/admin/settings').set(admin).send({ tutorialVideos: vids('nowhere') })).status).toBe(400);
    expect((await request(app).put('/admin/settings').set(admin).send({ tutorialVideos: vids('dues') })).status).toBe(200);
    expect((await request(app).get('/config')).body.tutorialVideos.map((v: { place: string }) => v.place)).toEqual(['sale', 'dues']);
    // saved before places existed: a known link gets its default page, an unknown one stays list-only
    await mongoose.connection.collection('settings').updateOne(
      { _id: 'global' as never },
      { $set: { tutorialVideos: [{ title: 'old', url: 'https://youtube.com/shorts/DCKmmYqQwfw' }, { title: 'x', url: 'https://youtube.com/shorts/zzzzzzzz' }] } },
    );
    expect((await request(app).get('/config')).body.tutorialVideos.map((v: { place: string }) => v.place)).toEqual(['sale', 'list']);
    await mongoose.connection.collection('settings').deleteMany({});
    const plans = [{ key: '1m', label: '১ মাস', days: 30, price: 199, listPrice: 250, badge: 'লঞ্চ অফার' }];
    expect((await request(app).put('/admin/settings').set(admin).send({ plans })).status).toBe(200);
    expect((await request(app).get('/config')).body.plans[0]).toMatchObject({ listPrice: 250, badge: 'লঞ্চ অফার' });
  });
});

describe('super admin needs a verified email', () => {
  it('an unverified sign-up with the owner address stays a normal user and cannot open admin', async () => {
    await User.deleteMany({ email: 'owner@example.com' });
    const r = await login('fake|owner@example.com|password|unverified');
    expect(r.body.user.role).toBe('user');
    expect((await request(app).get('/admin/stats').set('authorization', 'Bearer fake|owner@example.com|password|unverified')).status).toBe(403);
    await User.deleteMany({ email: 'owner@example.com' });
  });
});

describe('image uploads (ImageKit)', () => {
  it('avatar: signed params up to 5 a day; only our folder; the replaced photo is deleted', async () => {
    deleted.length = 0;
    await login('a1|a1@example.com');
    const auth = { authorization: 'Bearer a1|a1@example.com' };
    for (let i = 0; i < 5; i++) expect((await request(app).get('/uploads/imagekit-auth?purpose=avatar').set(auth)).status).toBe(200);
    expect((await request(app).get('/uploads/imagekit-auth?purpose=avatar').set(auth)).status).toBe(429);
    expect((await request(app).put('/me/avatar').set(auth).send({ url: 'https://evil.example.com/x.jpg', fileId: 'x' })).status).toBe(400);
    await request(app).put('/me/avatar').set(auth).send({ url: `${EP}/jomarkhata/avatars/a.jpg`, fileId: 'f1' });
    await request(app).put('/me/avatar').set(auth).send({ url: `${EP}/jomarkhata/avatars/b.jpg`, fileId: 'f2' });
    expect(deleted).toEqual(['f1']);
    expect((await request(app).get('/me').set(auth)).body.user.avatarUrl).toBe(`${EP}/jomarkhata/avatars/b.jpg`);
    await request(app).put('/me/avatar').set(auth).send({ url: '' });
    expect(deleted).toEqual(['f1', 'f2']);
  });

  it('payment QR: super admin only; shows in /config; replaced QR deleted', async () => {
    deleted.length = 0;
    await login('owner|owner@example.com');
    await login('u9|u9@example.com');
    const admin = { authorization: 'Bearer owner|owner@example.com' };
    expect((await request(app).get('/uploads/imagekit-auth?purpose=qr').set({ authorization: 'Bearer u9|u9@example.com' })).status).toBe(403);
    expect((await request(app).get('/uploads/imagekit-auth?purpose=qr').set(admin)).status).toBe(200);
    expect((await request(app).put('/admin/payment-qr').set({ authorization: 'Bearer u9|u9@example.com' }).send({ method: 'bkash', url: '' })).status).toBe(403);
    await request(app).put('/admin/payment-qr').set(admin).send({ method: 'bkash', url: `${EP}/jomarkhata/payment-qr/q1.png`, fileId: 'q1' });
    await request(app).put('/admin/payment-qr').set(admin).send({ method: 'bkash', url: `${EP}/jomarkhata/payment-qr/q2.png`, fileId: 'q2' });
    expect(deleted).toEqual(['q1']);
    expect((await request(app).get('/config')).body.paymentQr.bkash).toBe(`${EP}/jomarkhata/payment-qr/q2.png`);
  });
});

describe('cloud backup', () => {
  it('save, meta, restore; previous is kept per day (not on every save); needs login', async () => {
    await login('c1|c1@example.com');
    const auth = { authorization: 'Bearer c1|c1@example.com' };
    expect((await request(app).get('/me/backup/meta')).status).toBe(401);
    expect((await request(app).get('/me/backup/meta').set(auth)).body).toEqual({ exists: false });
    expect((await request(app).get('/me/backup').set(auth)).status).toBe(404);
    const big = 'x'.repeat(1_500_000); // over the general 1 MB limit, under the backup limit
    const put = await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: big, size: big.length, shopName: 'রহিম স্টোর' });
    expect(put.status).toBe(200);
    await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"second":true}', size: 15 });
    const meta = await request(app).get('/me/backup/meta').set(auth);
    expect(meta.body).toMatchObject({ exists: true, size: 15 });
    const got = await request(app).get('/me/backup').set(auth);
    expect(got.body.payload).toBe('{"second":true}');
    const doc = await mongoose.connection.collection('cloudbackups').findOne({});
    expect(doc?.previous ?? null).toBeNull(); // same Dhaka day: no rotation (see the multi-phone test)
  });

  it('multi-phone guard: an old phone cannot overwrite a newer copy unless the owner forces it', async () => {
    await login('m1|m1@example.com');
    const auth = { authorization: 'Bearer m1|m1@example.com' };
    const body = (payload: string, baseRevision: number | null, extra: Record<string, unknown> = {}) => ({ encoding: 'plain', payload, size: payload.length, baseRevision, ...extra });

    const a = await request(app).put('/me/backup').set(auth).send(body('{"phone":"A1"}', null, { entries: 5, dataAt: '2026-12-01T10:00:00.000Z' }));
    expect(a.status).toBe(200);
    expect(a.body.revision).toBe(1);
    const a2 = await request(app).put('/me/backup').set(auth).send(body('{"phone":"A2"}', 1, { entries: 6 }));
    expect(a2.body.revision).toBe(2);

    // phone B last saw revision 1 (or never saw any) → refused, cloud unchanged
    for (const stale of [1, null]) {
      const b = await request(app).put('/me/backup').set(auth).send(body('{"phone":"B"}', stale));
      expect(b.status).toBe(409);
      expect(b.body).toMatchObject({ error: 'cloud_newer', cloud: { revision: 2, entries: 6 } });
    }
    expect((await request(app).get('/me/backup').set(auth)).body.payload).toBe('{"phone":"A2"}');

    // owner confirmed on phone B → overwrite
    const forced = await request(app).put('/me/backup').set(auth).send(body('{"phone":"B"}', 1, { force: true }));
    expect(forced.body.revision).toBe(3);
    const meta = await request(app).get('/me/backup/meta').set(auth);
    expect(meta.body).toMatchObject({ exists: true, revision: 3 });
    const col = mongoose.connection.collection('cloudbackups');
    const accountId = (await mongoose.connection.collection('users').findOne({ email: 'm1@example.com' }))?.accountId;
    const copies = () => request(app).get('/me/copies').set(auth).then((r) => r.body.copies as { id: string; reason: string }[]);
    // same Dhaka day: no earlier copy is kept on every save
    expect(await copies()).toEqual([]);
    // the current copy is from yesterday → the next save keeps it as an earlier copy ("আগের হিসাব")
    await col.updateOne({ accountId }, { $set: { 'current.savedAt': new Date(Date.now() - 36 * 3600_000) } });
    const next = await request(app).put('/me/backup').set(auth).send(body('{"phone":"B2"}', 3));
    expect(next.status).toBe(200);
    let list = await copies();
    expect(list.map((c) => c.reason)).toEqual(['day']);
    expect((await request(app).get(`/me/copies/${list[0].id}`).set(auth)).body).toMatchObject({ payload: '{"phone":"B"}', reason: 'day', pieces: [] });
    let doc = await col.findOne({ accountId });
    expect(doc?.previous ?? null).toBeNull();
    expect(doc?.current?.payload).toBe('{"phone":"B2"}');
    // and only once a day
    await request(app).put('/me/backup').set(auth).send(body('{"phone":"B3"}', 4));
    list = await copies();
    expect(list).toHaveLength(1);
    doc = await col.findOne({ accountId });
    expect(doc?.current?.payload).toBe('{"phone":"B3"}');
    expect(doc?.createdAt).toBeInstanceOf(Date);
  });

  it('efficient sync: pieces are numbered, fetched in order, absorbed by the daily full copy', async () => {
    await login('e1|e1@example.com');
    const auth = { authorization: 'Bearer e1|e1@example.com' };
    const piece = (epoch: number, payload: string) => request(app).post('/me/changes').set(auth).send({ epoch, encoding: 'plain', payload, rows: 1 });
    // no full copy yet → the device must put one first
    expect((await piece(0, '{"a":1}')).body.error).toBe('no_copy');
    const first = await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"full":0}', size: 10, upto: 0, epoch: 0 });
    expect(first.body).toMatchObject({ ok: true, epoch: 0, upto: 0 });
    expect((await piece(0, '{"pc":1}')).body).toEqual({ seq: 1 });
    expect((await piece(0, '{"ph":2}')).body).toEqual({ seq: 2 });
    expect((await piece(0, '{"pc":3}')).body).toEqual({ seq: 3 });
    const got = await request(app).get('/me/changes?after=1&epoch=0').set(auth);
    expect(got.body.seq).toBe(3);
    expect(got.body.changes.map((c: { seq: number; payload: string }) => [c.seq, c.payload])).toEqual([[2, '{"ph":2}'], [3, '{"pc":3}']]);
    // daily full copy up to 2 → pieces 1–2 deleted, 3 stays
    const daily = await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"full":2}', size: 10, upto: 2, epoch: 0 });
    expect(daily.body).toMatchObject({ ok: true, epoch: 0, upto: 2 });
    expect(await mongoose.connection.collection('khatachanges').countDocuments({})).toBe(1);
    // a device behind the full copy is told to take the full copy first
    expect((await request(app).get('/me/changes?after=1&epoch=0').set(auth)).body).toEqual({ snapshot: true, upto: 2, seq: 3 });
    expect((await request(app).get('/me/changes?after=2&epoch=0').set(auth)).body.changes).toHaveLength(1);
    // an older full copy never replaces a newer one; upto cannot run ahead of the pieces
    expect((await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"full":1}', size: 10, upto: 1, epoch: 0 })).body.error).toBe('stale_snapshot');
    expect((await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"full":9}', size: 10, upto: 9, epoch: 0 })).status).toBe(400);
    const meta = await request(app).get('/me/backup/meta').set(auth);
    expect(meta.body).toMatchObject({ exists: true, epoch: 0, seq: 3, upto: 2 });
    expect((await request(app).get('/me/backup').set(auth)).body).toMatchObject({ payload: '{"full":2}', upto: 2, seq: 3, epoch: 0 });
  });

  it('efficient sync: a reset starts a new epoch; devices on the old epoch are refused until they resync', async () => {
    await login('e2|e2@example.com');
    const auth = { authorization: 'Bearer e2|e2@example.com' };
    await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"full":0}', size: 10, upto: 0, epoch: 0 });
    await request(app).post('/me/changes').set(auth).send({ epoch: 0, encoding: 'plain', payload: '{"old":1}', rows: 1 });
    const reset = await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"cleared":true}', size: 10, upto: 0, epoch: 0, reset: true });
    expect(reset.body).toMatchObject({ ok: true, epoch: 1, upto: 1 });
    expect(await mongoose.connection.collection('khatachanges').countDocuments({})).toBe(0);
    const late = await request(app).post('/me/changes').set(auth).send({ epoch: 0, encoding: 'plain', payload: '{"pc":2}', rows: 1 });
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({ error: 'epoch', epoch: 1, reason: 'reset' });
    expect((await request(app).get('/me/changes?after=1&epoch=0').set(auth)).body).toMatchObject({ error: 'epoch', reason: 'reset' });
    expect((await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"stale":1}', size: 10, upto: 1, epoch: 0 })).body.error).toBe('epoch');
    expect((await request(app).post('/me/changes').set(auth).send({ epoch: 1, encoding: 'plain', payload: '{"pc":2}', rows: 1 })).body).toEqual({ seq: 2 });
  });

  it('efficient sync: an older app replacing the whole copy starts a new epoch (reason legacy)', async () => {
    await login('e3|e3@example.com');
    const auth = { authorization: 'Bearer e3|e3@example.com' };
    await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"full":0}', size: 10, upto: 0, epoch: 0 });
    await request(app).post('/me/changes').set(auth).send({ epoch: 0, encoding: 'plain', payload: '{"new":1}', rows: 1 });
    const old = await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"oldapp":1}', size: 12, baseRevision: 1 });
    expect(old.body).toMatchObject({ ok: true, epoch: 1 });
    expect((await request(app).get('/me/changes?after=1&epoch=0').set(auth)).body).toMatchObject({ error: 'epoch', reason: 'legacy' });
    // needs login
    expect((await request(app).get('/me/changes?after=0&epoch=0')).status).toBe(401);
    expect((await request(app).post('/me/changes').send({ epoch: 0, encoding: 'plain', payload: 'xx', rows: 1 })).status).toBe(401);
  });

  it('copies saved before the guard (no revision) are adopted by the first guarded save, then guarded', async () => {
    await login('l1|l1@example.com');
    const auth = { authorization: 'Bearer l1|l1@example.com' };
    await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"old":true}', size: 12 }); // old app: no baseRevision
    const users = mongoose.connection.collection('users');
    const accountId = (await users.findOne({ email: 'l1@example.com' }))?.accountId;
    await mongoose.connection.collection('cloudbackups').updateOne({ accountId }, { $unset: { 'current.revision': '' } }); // as saved by the old backend
    const first = await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"new":"one"}', size: 13, baseRevision: null });
    expect(first.status).toBe(200);
    expect(first.body.revision).toBe(1);
    const stale = await request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload: '{"new":"two"}', size: 13, baseRevision: null });
    expect(stale.status).toBe(409);
  });
});

describe('earlier copies ("আগের হিসাব", step 3)', () => {
  const full = (auth: object, payload: string, extra: object = {}) =>
    request(app).put('/me/backup').set(auth).send({ encoding: 'plain', payload, size: payload.length, upto: 0, epoch: 0, entries: 3, ...extra });

  it('a reset keeps the khata exactly as it was, with its pieces; only the owner can read it', async () => {
    await login('c1|c1@example.com');
    const auth = { authorization: 'Bearer c1|c1@example.com' };
    await full(auth, '{"full":"before"}');
    await request(app).post('/me/changes').set(auth).send({ epoch: 0, encoding: 'plain', payload: '{"piece":1}', rows: 1 });
    await full(auth, '{"cleared":true}', { reset: true });
    const list = (await request(app).get('/me/copies').set(auth)).body.copies;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ reason: 'reset', entries: 3, pieces: 1 });
    const one = (await request(app).get(`/me/copies/${list[0].id}`).set(auth)).body;
    expect(one.payload).toBe('{"full":"before"}');
    expect(one.pieces).toEqual([{ seq: 1, encoding: 'plain', payload: '{"piece":1}' }]);
    await login('c2|c2@example.com');
    const other = await request(app).get(`/me/copies/${list[0].id}`).set('authorization', 'Bearer c2|c2@example.com');
    expect(other.status).toBe(404);
    expect((await request(app).get('/me/copies/not-an-id').set(auth)).status).toBe(404);
    expect((await request(app).get('/me/copies')).status).toBe(401);
  });

  it('keeps only the newest earlier copy (owner 06/12: current + 1); an old single `previous` moves in once', async () => {
    await login('c3|c3@example.com');
    const auth = { authorization: 'Bearer c3|c3@example.com' };
    await full(auth, '{"copy-n":0}');
    const col = mongoose.connection.collection('cloudbackups');
    await col.updateOne({}, { $set: { previous: { encoding: 'plain', payload: '{"old":"previous"}', size: 1, savedAt: new Date(Date.now() - 9 * 86400_000) } } });
    for (let i = 1; i <= 9; i++) {
      const r = await full(auth, `{"copy-n":${i}}`, { reset: true, epoch: i - 1 });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    const list = (await request(app).get('/me/copies').set(auth)).body.copies as { reason: string }[];
    expect(list).toHaveLength(1);
    expect((await col.findOne({}))?.previous ?? null).toBeNull();
    expect(await mongoose.connection.collection('khatacopies').countDocuments({})).toBe(1);
  });

  it('the admin lists a user’s copies and brings one back as a reset; the khata before is kept (undo)', async () => {
    await login('c4|c4@example.com');
    const auth = { authorization: 'Bearer c4|c4@example.com' };
    await full(auth, '{"good":true}');
    await request(app).post('/me/changes').set(auth).send({ epoch: 0, encoding: 'plain', payload: '{"good-piece":1}', rows: 1 });
    await full(auth, '{"oops":"cleared"}', { reset: true }); // the shopkeeper cleared by mistake
    await request(app).post('/me/changes').set(auth).send({ epoch: 1, encoding: 'plain', payload: '{"after":1}', rows: 1 });
    await login('own|owner@example.com');
    const admin = { authorization: 'Bearer own|owner@example.com' };
    const accountId = (await mongoose.connection.collection('users').findOne({ email: 'c4@example.com' }))?.accountId;
    expect((await request(app).get(`/admin/users/${accountId}/copies`).set(auth)).status).toBe(403);
    const list = (await request(app).get(`/admin/users/${accountId}/copies`).set(admin)).body.copies;
    expect(list.map((c: { reason: string }) => c.reason)).toEqual(['reset']);
    sent.length = 0;
    const r = await request(app).post(`/admin/users/${accountId}/copies/${list[0].id}/restore`).set(admin);
    expect(r.status).toBe(200);
    expect(r.body.copies.map((c: { reason: string }) => c.reason).sort()).toEqual(['admin']); // only 1 kept (06/12): the undo copy replaces the one brought back
    expect(sent.join('\n')).toContain('EARLIER KHATA BROUGHT BACK');
    // the user's devices: new epoch (reset) → full copy = the good khata, its piece follows after `upto`
    const meta = (await request(app).get('/me/backup/meta').set(auth)).body;
    expect(meta).toMatchObject({ epoch: 2, upto: 2, seq: 3 });
    expect((await request(app).get('/me/backup').set(auth)).body.payload).toBe('{"good":true}');
    expect((await request(app).get('/me/changes?after=1&epoch=1').set(auth)).body).toMatchObject({ error: 'epoch', reason: 'reset' });
    const pieces = (await request(app).get('/me/changes?after=2&epoch=2').set(auth)).body.changes;
    expect(pieces.map((p: { payload: string }) => p.payload)).toEqual(['{"good-piece":1}']);
    // undo: the khata as it was before (cleared + the piece after it) is the `admin` copy
    const undo = r.body.copies.find((c: { reason: string }) => c.reason === 'admin');
    const before = (await request(app).get(`/me/copies/${undo.id}`).set(auth)).body;
    expect(before.payload).toBe('{"oops":"cleared"}');
    expect(before.pieces.map((p: { payload: string }) => p.payload)).toEqual(['{"after":1}']);
  });
});

describe('telegram message look', () => {
  it('bold title, one fact per line, View button (text link on localhost)', () => {
    const a: Alert = { title: '🆕 NEW USER', rows: [['Name', 'Rahim <Store>'], ['User ID', 'JK-1234-5678'], ['Phone', '']], button: { text: 'View user', url: 'https://jk.app/admin/users/JK-1234-5678' } };
    const live = renderAlert(a);
    expect(live.text).toBe(['<b>🆕 NEW USER</b>', '', 'Name: <b>Rahim &lt;Store&gt;</b>', 'User ID: <b>JK-1234-5678</b>'].join('\n'));
    expect(live.reply_markup).toEqual({ inline_keyboard: [[{ text: 'View user ↗', url: 'https://jk.app/admin/users/JK-1234-5678' }]] });
    const local = renderAlert({ ...a, button: { text: 'View user', url: 'http://localhost:3000/admin/users/x' } });
    expect(local.reply_markup).toBeUndefined();
    expect(local.text).toContain('View user: http://localhost:3000/admin/users/x');
  });

  it('coloured button: tone becomes Telegram style (blue user, red report, green money)', () => {
    const btn = { text: 'View', url: 'https://jk.app/admin/x' };
    for (const tone of ['primary', 'danger', 'success'] as const) {
      const r = renderAlert({ title: 'X', rows: [], button: btn, tone }) as { reply_markup: { inline_keyboard: Array<Array<{ style?: string }>> } };
      expect(r.reply_markup.inline_keyboard[0][0].style).toBe(tone);
    }
  });
});

describe('admin link for Telegram', () => {
  it('uses ADMIN_URL, else the live frontend from CORS_ORIGINS + /admin', async () => {
    const { adminUrl } = await import('../src/config.js');
    expect(adminUrl({ ADMIN_URL: 'https://x.app/admin/', CORS_ORIGINS: '' })).toBe('https://x.app/admin');
    expect(adminUrl({ ADMIN_URL: '', CORS_ORIGINS: 'http://localhost:3000,https://jk.vercel.app' })).toBe('https://jk.vercel.app/admin');
    expect(adminUrl({ ADMIN_URL: '', CORS_ORIGINS: 'http://localhost:3000' })).toBe('http://localhost:3000/admin');
  });
});

describe('Vercel deploy safety', () => {
  it('private key survives dashboard pastes (quotes, CRLF, literal \n, spaces)', async () => {
    const { cleanPrivateKey } = await import('../src/bootstrap.js');
    const want = '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----\n';
    expect(cleanPrivateKey('"-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----\n"')).toBe(want);
    expect(cleanPrivateKey('  -----BEGIN PRIVATE KEY-----\r\nABC\r\n-----END PRIVATE KEY-----\r\n ')).toBe(want.trimEnd());
  });
  it('zero-config entry: src/index.ts default-exports an Express app; no api/ or vercel.json', async () => {
    const fs = await import('node:fs');
    expect(fs.existsSync('api')).toBe(false);
    expect(fs.existsSync('vercel.json')).toBe(false);
    expect(fs.readFileSync('src/index.ts', 'utf8')).toMatch(/export default app;/);
    expect(fs.readFileSync('src/index.ts', 'utf8')).toMatch(/!process\.env\.VERCEL/);
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    expect(pkg.overrides.jose).toBe('5.10.0');
    expect(pkg.devDependencies.typescript).toMatch(/^\^?5\./);
  });
});
