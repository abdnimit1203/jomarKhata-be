/**
 * Online copy of the khata (signed-in users).
 *
 * Full copy (snapshot):
 *   PUT  /me/backup        { encoding, payload, size, shopName?, appVersion?, entries?, dataAt?,
 *                            baseRevision?, force?            ← whole-copy apps (before efficient sync)
 *                            upto?, epoch?, reset? }          ← efficient-sync apps (upto present)
 *                          → { ok, savedAt, revision, epoch, upto }. Max ~4 MB (Vercel's body limit is 4.5 MB).
 *     - Earlier copies ("আগের হিসাব", routes/copies.ts): the copy being replaced is kept once a Dhaka day
 *       (`day`) and before every reset (`reset`, with its pieces); newest KEEP_COPIES (2). Only then is its payload
 *       read. The old single `previous` moves into that list once.
 *     - Whole-copy apps: multi-phone guard (2026-12-01): `baseRevision` must equal the online revision
 *       unless `force` → else 409 `cloud_newer`. A successful replace of an existing copy starts a new
 *       epoch (reason `legacy`) and drops the change pieces (efficient-sync devices then join in full).
 *     - Efficient-sync apps: `upto` = the last change piece the copy contains. `reset: true` (owner
 *       cleared / restored a file / new shop) starts a new epoch (reason `reset`) and drops all pieces.
 *       Otherwise the epoch must match (409 `epoch`), `upto` ≤ `seq` (400), and not older than the
 *       stored copy's `upto` (409 `stale_snapshot`); pieces up to `upto` are deleted.
 *   GET  /me/backup/meta   { exists, savedAt, size, shopName, appVersion, revision, entries, dataAt, upto, epoch, seq }
 *   GET  /me/backup        { encoding, payload, …meta } the full copy
 *
 * Change pieces (efficient sync step 2, docs/plans/EFFICIENT_SYNC_PLAN.md):
 *   POST /me/changes       { epoch, encoding, payload, rows } → { seq }. 409 `no_copy` / `epoch`.
 *   GET  /me/changes?after=N&epoch=E → { seq, changes: [{ seq, encoding, payload }] } (up to 200, in order),
 *                          { snapshot: true, upto, seq } when N is older than the full copy, 409 `epoch`.
 */
import express, { type Express, type RequestHandler } from 'express';
import { z } from 'zod';
import { CloudBackup } from '../models/CloudBackup.js';
import { KhataChange } from '../models/KhataChange.js';
import { keepCopy } from './copies.js';
import type { UserDoc } from '../models/User.js';
import { dhakaDayStart } from '../lib/subscription.js';

const MAX_PAYLOAD = 4_000_000;
const MAX_CHANGE_PAYLOAD = 900_000; // under the general 1 MB JSON limit
const PAGE = 200;

const input = z.object({
  encoding: z.enum(['gzip-base64', 'plain']),
  payload: z.string().min(10).max(MAX_PAYLOAD, 'খাতা অনেক বড় — ফাইল ব্যাকআপ নিন।'),
  size: z.number().int().min(1),
  shopName: z.string().trim().max(120).default(''),
  appVersion: z.string().trim().max(40).default(''),
  baseRevision: z.number().int().min(0).nullable().optional(),
  entries: z.number().int().min(0).default(0),
  dataAt: z.string().datetime().nullable().default(null),
  force: z.boolean().default(false),
  upto: z.number().int().min(0).optional(),
  epoch: z.number().int().min(0).optional(),
  reset: z.boolean().default(false),
});

const changeInput = z.object({
  epoch: z.number().int().min(0),
  encoding: z.enum(['gzip-base64', 'plain']),
  payload: z.string().min(2).max(MAX_CHANGE_PAYLOAD),
  rows: z.number().int().min(1).max(1_000_000),
});

type Meta = { savedAt: Date; size: number; shopName: string; appVersion: string; revision?: number; entries?: number; dataAt?: Date | null; upto?: number };
type Doc = { current?: Meta & Record<string, unknown>; seq?: number; epoch?: number; epochReason?: string | null };
const metaOf = (c: Meta) => ({
  savedAt: c.savedAt,
  size: c.size,
  shopName: c.shopName,
  appVersion: c.appVersion,
  revision: c.revision ?? 0,
  entries: c.entries ?? 0,
  dataAt: c.dataAt ?? null,
  upto: c.upto ?? 0,
});
const syncOf = (d: Doc) => ({ epoch: d.epoch ?? 0, seq: d.seq ?? 0 });
const NEWER = 'অনলাইনে অন্য ফোন থেকে রাখা নতুন খাতা আছে। আগে সেটা দেখে নিন।';
const epochConflict = (d: Doc) => ({ error: 'epoch', message: 'খাতা নতুন করে মেলাতে হবে।', epoch: d.epoch ?? 0, reason: d.epochReason ?? null });

type Req = { user: UserDoc; body: unknown; query: Record<string, unknown> };

/** Parser for this route only (the rest of the API keeps the 1 MB limit). Mount BEFORE express.json(). */
export const backupBodyParser = express.json({ limit: '4500kb' });

export function registerBackupRoutes(app: Express, userGuard: RequestHandler[]) {
  app.put('/me/backup', ...userGuard, async (req, res) => {
    const { user } = req as unknown as Req;
    const parsed = input.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid', message: parsed.error.issues[0]?.message ?? 'তথ্য ঠিক নেই।' });
    const { baseRevision, force, dataAt, upto, epoch: clientEpoch, reset, ...copy } = parsed.data;
    const now = new Date();
    // meta only: the old payload is never read (it was ~1 MB out of the database on every save)
    const existing = await CloudBackup.findOne({ userId: user._id }, { 'current.payload': 0, previous: 0 }).lean<Doc>();
    const cloudRev = existing?.current?.revision ?? 0;
    const epoch = existing?.epoch ?? 0;
    const head = existing?.seq ?? 0;
    let nextEpoch = epoch;
    let reason: 'reset' | 'legacy' | null = existing?.epochReason === 'reset' || existing?.epochReason === 'legacy' ? existing.epochReason : null;
    let newUpto: number;

    if (upto !== undefined) {
      // efficient-sync app
      if (reset) {
        if (existing?.current) {
          nextEpoch = epoch + 1;
          reason = 'reset';
        }
        newUpto = head;
      } else {
        if (existing?.current && clientEpoch !== epoch) return res.status(409).json(epochConflict(existing));
        if (upto > head) return res.status(400).json({ error: 'invalid', message: 'upto is ahead of the changes.' });
        if ((existing?.current?.upto ?? 0) > upto) return res.status(409).json({ error: 'stale_snapshot', message: 'A newer full copy is already online.', upto: existing?.current?.upto ?? 0 });
        newUpto = upto;
      }
    } else {
      // whole-copy app (before efficient sync)
      // A copy saved before the guard existed has no revision, and no phone knows one yet: the first
      // guarded save adopts it (as before the update). From then on every save must match.
      const legacyAdopt = !!existing?.current && typeof existing.current.revision !== 'number' && baseRevision === null;
      if (existing?.current && baseRevision !== undefined && !force && !legacyAdopt && baseRevision !== cloudRev) {
        return res.status(409).json({ error: 'cloud_newer', message: NEWER, cloud: metaOf(existing.current) });
      }
      if (existing?.current) {
        nextEpoch = epoch + 1; // replaced, not extended: efficient-sync devices must join in full
        reason = 'legacy';
      }
      newUpto = head;
    }

    // "আগের হিসাব" (step 3): keep the khata being replaced — before a reset always (with its pieces),
    // otherwise once a Dhaka day (the last copy of an earlier day). Only then is its payload read.
    const resetting = upto !== undefined && reset && !!existing?.current;
    if (resetting) await keepCopy(user._id, 'reset');
    else if (existing?.current && new Date(existing.current.savedAt) < dhakaDayStart(now)) await keepCopy(user._id, 'day');

    const revision = cloudRev + 1;
    const filter = existing?.current ? { userId: user._id, 'current.savedAt': existing.current.savedAt } : { userId: user._id };
    const current = { ...copy, dataAt: dataAt ? new Date(dataAt) : null, revision, savedAt: now, upto: newUpto };
    // One pipeline update; the old payload is never read here (earlier copies: keepCopy above).
    const result = await CloudBackup.collection.updateOne(
      filter,
      [
        {
          $set: {
            accountId: user.accountId,
            previous: { $ifNull: ['$previous', null] },
            current: { $literal: current },
            seq: { $ifNull: ['$seq', 0] },
            epoch: nextEpoch,
            epochReason: reason,
            createdAt: { $ifNull: ['$createdAt', now] },
            updatedAt: now,
          },
        },
      ],
      { upsert: !existing?.current },
    );
    // Two phones saving at the same moment: the second one lost the race.
    if (existing?.current && result.matchedCount === 0) return res.status(409).json({ error: 'cloud_newer', message: NEWER });
    // pieces now inside the full copy (or from a finished epoch) are not needed any more
    await KhataChange.deleteMany(nextEpoch !== epoch ? { userId: user._id } : { userId: user._id, seq: { $lte: newUpto } });
    res.json({ ok: true, savedAt: now.toISOString(), revision, epoch: nextEpoch, upto: newUpto });
  });

  app.get('/me/backup/meta', ...userGuard, async (req, res) => {
    const { user } = req as unknown as Req;
    const doc = await CloudBackup.findOne({ userId: user._id }, { 'current.payload': 0, previous: 0 }).lean<Doc>();
    if (!doc?.current) return res.json({ exists: false });
    res.json({ exists: true, ...metaOf(doc.current), ...syncOf(doc) });
  });

  app.get('/me/backup', ...userGuard, async (req, res) => {
    const { user } = req as unknown as Req;
    const doc = await CloudBackup.findOne({ userId: user._id }, { current: 1, seq: 1, epoch: 1 }).lean<Doc>();
    if (!doc?.current) return res.status(404).json({ error: 'no_backup', message: 'ক্লাউডে কোনো ব্যাকআপ নেই।' });
    res.set('cache-control', 'no-store');
    res.json({ ...doc.current, upto: doc.current.upto ?? 0, ...syncOf(doc) });
  });

  app.post('/me/changes', ...userGuard, async (req, res) => {
    const { user } = req as unknown as Req;
    const parsed = changeInput.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid', message: parsed.error.issues[0]?.message ?? 'তথ্য ঠিক নেই।' });
    const { epoch, ...piece } = parsed.data;
    // number the piece atomically, only within the device's epoch (a reset in between → refused)
    const doc = await CloudBackup.findOneAndUpdate(
      { userId: user._id, epoch: epoch === 0 ? { $in: [0, null] } : epoch, current: { $exists: true } },
      { $inc: { seq: 1 } },
      { new: true, projection: { seq: 1 } },
    ).lean<Doc>();
    if (!doc) {
      const d = await CloudBackup.findOne({ userId: user._id }, { epoch: 1, epochReason: 1, 'current.savedAt': 1 }).lean<Doc>();
      if (!d?.current) return res.status(409).json({ error: 'no_copy', message: 'আগে পুরো খাতা অনলাইনে রাখতে হবে।' });
      return res.status(409).json(epochConflict(d));
    }
    const seq = doc.seq ?? 1;
    await KhataChange.create({ userId: user._id, epoch, seq, ...piece });
    res.json({ seq });
  });

  app.get('/me/changes', ...userGuard, async (req, res) => {
    const { user } = req as unknown as Req;
    const after = Number((req as unknown as Req).query.after ?? 0);
    const epoch = Number((req as unknown as Req).query.epoch ?? 0);
    if (!Number.isInteger(after) || after < 0 || !Number.isInteger(epoch) || epoch < 0) {
      return res.status(400).json({ error: 'invalid', message: 'after/epoch must be whole numbers.' });
    }
    const doc = await CloudBackup.findOne({ userId: user._id }, { seq: 1, epoch: 1, epochReason: 1, 'current.upto': 1, 'current.savedAt': 1 }).lean<Doc>();
    if (!doc?.current) return res.json({ exists: false });
    if ((doc.epoch ?? 0) !== epoch) return res.status(409).json(epochConflict(doc));
    const upto = doc.current.upto ?? 0;
    res.set('cache-control', 'no-store');
    if (after < upto) return res.json({ snapshot: true, upto, seq: doc.seq ?? 0 });
    const changes = await KhataChange.find({ userId: user._id, epoch, seq: { $gt: after } }, { seq: 1, encoding: 1, payload: 1, _id: 0 })
      .sort({ seq: 1 })
      .limit(PAGE)
      .lean<{ seq: number; encoding: string; payload: string }[]>();
    res.json({ seq: doc.seq ?? 0, changes });
  });
}
