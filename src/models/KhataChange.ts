/**
 * One piece of a khata's changes (efficient sync, docs/plans/EFFICIENT_SYNC_PLAN.md step 2, 04/12/2026).
 * A device sends only the rows it changed; the server numbers each piece (`seq`, per user, in order)
 * and other devices fetch the pieces they have not seen. The daily full copy (CloudBackup.current
 * with `upto`) absorbs the pieces up to `upto`, which are then deleted. `payload` is opaque here
 * (gzip+base64 JSON of the rows), like the full copy.
 */
import mongoose, { Schema } from 'mongoose';

const khataChangeSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    /** The full copy's epoch this piece belongs to; a reset starts a new epoch. */
    epoch: { type: Number, required: true },
    seq: { type: Number, required: true },
    encoding: { type: String, enum: ['gzip-base64', 'plain'], required: true },
    payload: { type: String, required: true },
    rows: { type: Number, default: 0 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
khataChangeSchema.index({ userId: 1, seq: 1 }, { unique: true });

export const KhataChange = mongoose.models.KhataChange ?? mongoose.model('KhataChange', khataChangeSchema);
