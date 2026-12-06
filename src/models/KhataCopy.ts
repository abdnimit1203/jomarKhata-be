/**
 * Earlier copies of a khata ("আগের হিসাব", FE-1 Q15, EFFICIENT_SYNC_PLAN step 3, 04/12/2026).
 * The shopkeeper picks one in Settings and brings it back; the admin can too.
 *
 * Kept (newest KEEP_COPIES per user):
 * - `day`: the online full copy of an earlier Dhaka day, kept when the first full copy of a new day
 *   arrives (replaces the old single `previous`).
 * - `reset`: the online khata just before a reset (cleared / file restore / new shop), WITH the change
 *   pieces after its full copy, so it is the khata exactly as it was before the reset.
 * - `admin`: the online khata just before the admin brought back an earlier copy (so it can be undone).
 * `payload` / pieces are opaque (gzip+base64 JSON), like the full copy.
 */
import mongoose, { Schema } from 'mongoose';

/** Owner 06/12/2026: online = the current copy + TWO earlier copies (3 in all). One was too few: an auto-sync could overwrite the only good one. */
export const KEEP_COPIES = 2;

const pieceSchema = new Schema(
  {
    seq: { type: Number, required: true },
    encoding: { type: String, enum: ['gzip-base64', 'plain'], required: true },
    payload: { type: String, required: true },
  },
  { _id: false },
);

const khataCopySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    reason: { type: String, enum: ['day', 'reset', 'admin'], required: true },
    /** when this copy was the online khata (its full copy's savedAt) */
    savedAt: { type: Date, required: true },
    encoding: { type: String, enum: ['gzip-base64', 'plain'], required: true },
    payload: { type: String, required: true },
    size: { type: Number, default: 0 },
    shopName: { type: String, default: '' },
    entries: { type: Number, default: 0 },
    dataAt: { type: Date, default: null },
    /** change pieces after the full copy (reset / admin copies only), in order */
    pieces: { type: [pieceSchema], default: [] },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
khataCopySchema.index({ userId: 1, savedAt: -1 });
khataCopySchema.index({ userId: 1, savedAt: 1, reason: 1 }, { unique: true });

export const KhataCopy = mongoose.models.KhataCopy ?? mongoose.model('KhataCopy', khataCopySchema);
