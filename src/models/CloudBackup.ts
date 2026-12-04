/**
 * Cloud copy of a shop's khata (owner, 2026-11-25: "ক্লাউডে সিঙ্ক করে রাখো"). One document per user
 * with the latest backup and the one before it (so a bad upload never wipes the only copy).
 * `payload` is the app's own backup file (checksummed JSON), gzip+base64 when the phone supports it.
 * This is a whole-khata snapshot, not record-by-record sync between phones.
 */
import mongoose, { Schema } from 'mongoose';

const copy = {
  encoding: { type: String, enum: ['gzip-base64', 'plain'], required: true },
  payload: { type: String, required: true },
  size: { type: Number, required: true }, // bytes of the original JSON
  shopName: { type: String, default: '' },
  appVersion: { type: String, default: '' },
  savedAt: { type: Date, required: true },
  /**
   * Multi-phone guard (owner, 2026-12-01): +1 on every save. A phone sends the revision it last saw;
   * if another phone saved since, the save is refused instead of overwriting newer data.
   * Copies saved before this field existed have none (treated as 0).
   */
  revision: { type: Number, default: 0 },
  /** Entries in the khata and when it last changed (shown side by side before a restore/overwrite). */
  entries: { type: Number, default: 0 },
  dataAt: { type: Date, default: null },
  /** Efficient sync: the last change piece (`KhataChange.seq`) this full copy already contains. */
  upto: { type: Number, default: 0 },
};

const cloudBackupSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    accountId: { type: String, required: true, index: true },
    current: copy,
    previous: { type: new Schema(copy, { _id: false }), default: null },
    /**
     * Efficient sync (04/12/2026): `seq` = the last change piece number handed out; `epoch` grows when
     * the full copy is replaced instead of extended: `reset` (the owner cleared / restored a file /
     * started a new shop) or `legacy` (an older app saved a whole copy). Devices on an older epoch
     * must resync before sending pieces.
     */
    seq: { type: Number, default: 0 },
    epoch: { type: Number, default: 0 },
    epochReason: { type: String, enum: ['reset', 'legacy', null], default: null },
  },
  { timestamps: true },
);

export const CloudBackup = mongoose.models.CloudBackup ?? mongoose.model('CloudBackup', cloudBackupSchema);
