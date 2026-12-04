/**
 * Cloud backup of the khata (signed-in users).
 *   PUT  /me/backup        { encoding, payload, size, shopName?, appVersion?, baseRevision?, entries?, dataAt?, force? }
 *                          → saved. Max ~4 MB per upload (Vercel's body limit is 4.5 MB).
 *                          `previous` = the last copy of an EARLIER Dhaka day: it rotates once a day, inside the
 *                          database (efficient sync step 1, 04/12/2026). A save never reads the old payload, so
 *                          Atlas only receives the new copy (was ~3× the copy per save: read + 2 writes).
 *                          Multi-phone guard (2026-12-01): `baseRevision` = the cloud revision this phone last
 *                          saved or restored (null = never). If it differs from the cloud's revision, another
 *                          phone saved since → 409 `cloud_newer` with the cloud's meta, nothing overwritten.
 *                          `force: true` (owner confirmed on the phone) overwrites anyway. Requests without
 *                          `baseRevision` at all (app versions before the guard) keep the old behaviour.
 *   GET  /me/backup/meta   { exists, savedAt, size, shopName, appVersion, revision, entries, dataAt } (no payload)
 *   GET  /me/backup        { encoding, payload, … } the latest copy, for restoring on a phone
 */
import express, { type Express, type RequestHandler } from 'express';
import { z } from 'zod';
import { CloudBackup } from '../models/CloudBackup.js';
import type { UserDoc } from '../models/User.js';
import { dhakaDayStart } from '../lib/subscription.js';

const MAX_PAYLOAD = 4_000_000;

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
});

type Meta = { savedAt: Date; size: number; shopName: string; appVersion: string; revision?: number; entries?: number; dataAt?: Date | null };
const metaOf = (c: Meta) => ({
  savedAt: c.savedAt,
  size: c.size,
  shopName: c.shopName,
  appVersion: c.appVersion,
  revision: c.revision ?? 0,
  entries: c.entries ?? 0,
  dataAt: c.dataAt ?? null,
});

type Req = { user: UserDoc; body: unknown };

/** Parser for this route only (the rest of the API keeps the 1 MB limit). Mount BEFORE express.json(). */
export const backupBodyParser = express.json({ limit: '4500kb' });

export function registerBackupRoutes(app: Express, userGuard: RequestHandler[]) {
  app.put('/me/backup', ...userGuard, async (req, res) => {
    const { user } = req as unknown as Req;
    const parsed = input.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid', message: parsed.error.issues[0]?.message ?? 'তথ্য ঠিক নেই।' });
    const { baseRevision, force, dataAt, ...copy } = parsed.data;
    const now = new Date();
    // meta only: the old payload is never read (it was ~1 MB out of the database on every save)
    const existing = await CloudBackup.findOne({ userId: user._id }, { 'current.payload': 0, previous: 0 }).lean<{ current?: Meta & Record<string, unknown> }>();
    const cloudRev = existing?.current?.revision ?? 0;
    // A copy saved before the guard existed has no revision, and no phone knows one yet: the first
    // guarded save adopts it (as before the update). From then on every save must match.
    const legacyAdopt = !!existing?.current && typeof existing.current.revision !== 'number' && baseRevision === null;
    // A phone that knows the guard (sent baseRevision, even null) must have seen the latest copy.
    if (existing?.current && baseRevision !== undefined && !force && !legacyAdopt && baseRevision !== cloudRev) {
      return res.status(409).json({
        error: 'cloud_newer',
        message: 'অনলাইনে অন্য ফোন থেকে রাখা নতুন খাতা আছে। আগে সেটা দেখে নিন।',
        cloud: metaOf(existing.current),
      });
    }
    const revision = cloudRev + 1;
    const filter = existing?.current ? { userId: user._id, 'current.savedAt': existing.current.savedAt } : { userId: user._id };
    const current = { ...copy, dataAt: dataAt ? new Date(dataAt) : null, revision, savedAt: now };
    // One pipeline update: the old copy moves to `previous` inside the database, and only when it is
    // from an earlier Dhaka day (so `previous` = yesterday's last copy, not the one 5 minutes ago).
    const rotate = { $and: [{ $ne: [{ $type: '$current' }, 'missing'] }, { $lt: ['$current.savedAt', dhakaDayStart(now)] }] };
    const result = await CloudBackup.collection.updateOne(
      filter,
      [
        {
          $set: {
            accountId: user.accountId,
            previous: { $cond: [rotate, '$current', { $ifNull: ['$previous', null] }] },
            current: { $literal: current },
            createdAt: { $ifNull: ['$createdAt', now] },
            updatedAt: now,
          },
        },
      ],
      { upsert: !existing?.current },
    );
    // Two phones saving at the same moment: the second one lost the race.
    if (existing?.current && result.matchedCount === 0) {
      return res.status(409).json({ error: 'cloud_newer', message: 'অনলাইনে অন্য ফোন থেকে রাখা নতুন খাতা আছে। আগে সেটা দেখে নিন।' });
    }
    res.json({ ok: true, savedAt: now.toISOString(), revision });
  });

  app.get('/me/backup/meta', ...userGuard, async (req, res) => {
    const { user } = req as unknown as Req;
    const doc = await CloudBackup.findOne({ userId: user._id }, { 'current.payload': 0, previous: 0 }).lean<{ current?: Meta }>();
    if (!doc?.current) return res.json({ exists: false });
    res.json({ exists: true, ...metaOf(doc.current) });
  });

  app.get('/me/backup', ...userGuard, async (req, res) => {
    const { user } = req as unknown as Req;
    const doc = await CloudBackup.findOne({ userId: user._id }, { current: 1 }).lean<{ current?: unknown }>();
    if (!doc?.current) return res.status(404).json({ error: 'no_backup', message: 'ক্লাউডে কোনো ব্যাকআপ নেই।' });
    res.set('cache-control', 'no-store');
    res.json(doc.current);
  });
}
