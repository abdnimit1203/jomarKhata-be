/**
 * Earlier copies of the khata ("আগের হিসাব", FE-1 Q15 / EFFICIENT_SYNC_PLAN step 3, 04/12/2026).
 *
 *   GET  /me/copies          { copies: [{ id, reason, savedAt, entries, dataAt, shopName, pieces }] } newest first
 *   GET  /me/copies/:id      { id, reason, savedAt, encoding, payload, pieces: [{ seq, encoding, payload }], … }
 *
 * The admin (routes/admin.ts) lists and brings back copies with `listCopies` / `bringBackCopy`.
 * Copies are made by `keepCopy` (called from PUT /me/backup and from `bringBackCopy`).
 */
import type { Express, RequestHandler } from 'express';
import mongoose from 'mongoose';
import { CloudBackup } from '../models/CloudBackup.js';
import { KhataChange } from '../models/KhataChange.js';
import { KEEP_COPIES, KhataCopy } from '../models/KhataCopy.js';
import type { UserDoc } from '../models/User.js';

type Id = mongoose.Types.ObjectId | string;
type CopyMeta = {
  encoding: string;
  payload: string;
  size?: number;
  shopName?: string;
  entries?: number;
  dataAt?: Date | null;
  savedAt: Date;
  upto?: number;
};

/**
 * Keep the online khata as it is right now as an earlier copy (before it is replaced). `reset` /
 * `admin` copies also keep the change pieces after the full copy (= the exact khata before). An old
 * single `previous` copy is moved into the list once. Then only the newest KEEP_COPIES stay.
 */
export async function keepCopy(userId: Id, reason: 'day' | 'reset' | 'admin'): Promise<void> {
  const doc = await CloudBackup.findOne({ userId }, { current: 1, previous: 1, epoch: 1 }).lean<{
    current?: CopyMeta;
    previous?: CopyMeta | null;
    epoch?: number;
  }>();
  if (!doc?.current) return;
  const pieces =
    reason === 'day'
      ? []
      : await KhataChange.find({ userId, epoch: doc.epoch ?? 0, seq: { $gt: doc.current.upto ?? 0 } }, { seq: 1, encoding: 1, payload: 1, _id: 0 })
          .sort({ seq: 1 })
          .lean();
  const put = (c: CopyMeta, why: string, withPieces: unknown[]) =>
    KhataCopy.updateOne(
      { userId, savedAt: c.savedAt, reason: why },
      {
        $setOnInsert: {
          encoding: c.encoding,
          payload: c.payload,
          size: c.size ?? 0,
          shopName: c.shopName ?? '',
          entries: c.entries ?? 0,
          dataAt: c.dataAt ?? null,
          pieces: withPieces,
        },
      },
      { upsert: true },
    );
  if (doc.previous?.payload) {
    await put(doc.previous, 'day', []);
    await CloudBackup.updateOne({ userId }, { $set: { previous: null } });
  }
  await put(doc.current, reason, pieces);
  const old = await KhataCopy.find({ userId }, { _id: 1 }).sort({ savedAt: -1, createdAt: -1 }).skip(KEEP_COPIES).lean<{ _id: unknown }[]>();
  if (old.length) await KhataCopy.deleteMany({ _id: { $in: old.map((o) => o._id) } });
}

const LIST = { reason: 1, savedAt: 1, entries: 1, dataAt: 1, shopName: 1, size: 1, pieces: { $size: '$pieces' } };
type ListRow = { _id: unknown; reason: string; savedAt: Date; entries: number; dataAt: Date | null; shopName: string; size: number; pieces: number };

/** The earlier copies of one user, newest first (no payloads). */
export async function listCopies(userId: Id) {
  const rows = await KhataCopy.aggregate<ListRow>([
    { $match: { userId: new mongoose.Types.ObjectId(String(userId)) } },
    { $sort: { savedAt: -1, createdAt: -1 } },
    { $project: LIST },
  ]);
  return rows.map(({ _id, ...r }) => ({ id: String(_id), ...r }));
}

async function oneCopy(userId: Id, id: string) {
  if (!mongoose.isValidObjectId(id)) return null;
  return KhataCopy.findOne({ _id: id, userId }).lean<{
    _id: unknown;
    reason: string;
    savedAt: Date;
    encoding: string;
    payload: string;
    size: number;
    shopName: string;
    entries: number;
    dataAt: Date | null;
    pieces: { seq: number; encoding: string; payload: string }[];
  }>();
}

/**
 * The admin brings back an earlier copy for a user: the khata as it is now is kept first (`admin`,
 * so this can be undone), then the copy becomes the online khata as a RESET (new epoch): the user's
 * devices take it and put only their unsent entries on top. The copy's own pieces go back online as
 * new pieces after it, so devices join them in.
 */
export async function bringBackCopy(userId: Id, accountId: string, id: string): Promise<boolean> {
  const copy = await oneCopy(userId, id);
  if (!copy) return false;
  await keepCopy(userId, 'admin');
  const doc = await CloudBackup.findOne({ userId }, { seq: 1, epoch: 1, 'current.revision': 1 }).lean<{
    seq?: number;
    epoch?: number;
    current?: { revision?: number };
  }>();
  const head = doc?.seq ?? 0;
  const epoch = (doc?.epoch ?? 0) + (doc ? 1 : 0);
  const now = new Date();
  const current = {
    encoding: copy.encoding,
    payload: copy.payload,
    size: copy.size,
    shopName: copy.shopName,
    appVersion: 'admin',
    savedAt: now,
    revision: (doc?.current?.revision ?? 0) + 1,
    entries: copy.entries,
    dataAt: copy.dataAt,
    upto: head,
  };
  await KhataChange.deleteMany({ userId });
  const pieces = copy.pieces.map((p, i) => ({ userId, epoch, seq: head + 1 + i, encoding: p.encoding, payload: p.payload, rows: 1 }));
  if (pieces.length) await KhataChange.insertMany(pieces);
  await CloudBackup.updateOne(
    { userId },
    {
      $set: { accountId, current, seq: head + pieces.length, epoch, epochReason: 'reset', updatedAt: now },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true },
  );
  return true;
}

type Req = { user: UserDoc; params: Record<string, string> };

export function registerCopyRoutes(app: Express, userGuard: RequestHandler[]) {
  app.get('/me/copies', ...userGuard, async (req, res) => {
    const { user } = req as unknown as Req;
    res.set('cache-control', 'no-store');
    res.json({ copies: await listCopies(user._id) });
  });

  app.get('/me/copies/:id', ...userGuard, async (req, res) => {
    const { user, params } = req as unknown as Req;
    const c = await oneCopy(user._id, params.id);
    if (!c) return res.status(404).json({ error: 'not_found', message: 'এই হিসাবটি আর নেই।' });
    const { _id, ...rest } = c;
    res.set('cache-control', 'no-store');
    res.json({ id: String(_id), ...rest });
  });
}
