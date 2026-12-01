/**
 * Everything the owner may change WITHOUT touching env or code (owner, 2026-11-24): one document,
 * edited from the super-admin dashboard (PUT /admin/settings). Secrets (DB URI, Firebase keys,
 * Telegram bot TOKEN) stay in .env; the Telegram chat IDs (who receives alerts) live here.
 */
import mongoose, { Schema } from 'mongoose';

const settingsSchema = new Schema(
  {
    _id: { type: String, default: 'global' },
    supportWhatsApp: { type: String, default: '' },
    /** Helpline email shown in the app's settings (empty = hidden). */
    supportEmail: { type: String, default: '' },
    /** Floating "সমস্যা জানান" button in the app; the owner turns it off from the dashboard. */
    bugReportEnabled: { type: Boolean, default: true },
    // no schema default: an upsert from elsewhere (e.g. the QR upload) would write 30 and hide
    // TRIAL_DAYS from env. getSettings() fills it: saved value → env → 30.
    trialDays: { type: Number, min: 0, max: 365 },
    referralRate: { type: Number, default: 0.2, min: 0, max: 1 },
    paymentNumbers: {
      bkash: { type: String, default: '' },
      nagad: { type: String, default: '' },
      bank: { type: String, default: '' },
    },
    /** Plans shown in the app's "নবায়ন" screen; price in taka. Editable in admin settings. */
    plans: {
      type: [{ _id: false, key: String, label: String, days: Number, price: Number, listPrice: Number, badge: String }],
      default: undefined,
    },
    /** QR images for the renew screen, as small data URLs (PNG/JPEG, resized in the admin panel). */
    /** QR images on ImageKit (/jomarkhata/payment-qr) + fileIds (a replaced QR is deleted). */
    paymentQr: {
      bkash: { type: String, default: '' },
      nagad: { type: String, default: '' },
    },
    paymentQrFileIds: {
      bkash: { type: String, default: '' },
      nagad: { type: String, default: '' },
    },
    /** Tutorial videos (YouTube links) shown on the landing page and in the app. */
    tutorialVideos: { type: [{ _id: false, title: String, url: String, place: String }], default: undefined },
    /** Who receives Telegram alerts (the bot token itself stays in .env). */
    telegramChatIds: { type: [String], default: [] },
    updatedBy: { type: String, default: '' },
  },
  { timestamps: true },
);

export const Settings = mongoose.models.Settings ?? mongoose.model('Settings', settingsSchema);

export interface SettingsValue {
  supportWhatsApp: string;
  supportEmail: string;
  bugReportEnabled: boolean;
  trialDays: number;
  referralRate: number;
  paymentNumbers: { bkash: string; nagad: string; bank: string };
  paymentQr: { bkash: string; nagad: string };
  paymentQrFileIds: { bkash: string; nagad: string };
  telegramChatIds: string[];
  plans: Plan[];
  tutorialVideos: TutorialVideo[];
}

/**
 * Where a video's "▶ ভিডিও" button shows in the app (owner, 01/12/2026; docs/plans/VIDEO_HELP_PLAN.md).
 * '' / 'list' = only in the video list. One video per page.
 */
export const VIDEO_PLACES = ['list', 'start', 'sale', 'purchase', 'cash', 'dues', 'party', 'reports', 'stock', 'settings'] as const;
export type VideoPlace = (typeof VIDEO_PLACES)[number];

export interface TutorialVideo {
  title: string;
  url: string;
  place?: VideoPlace | '';
}

export interface Plan {
  key: string;
  label: string;
  days: number;
  price: number;
  /** Optional "before" price shown struck through (e.g. 6 x the monthly price). 0/absent = none. */
  listPrice?: number;
  /** Optional small label on the plan card, e.g. "সবচেয়ে জনপ্রিয়", "লঞ্চ অফার". */
  badge?: string;
}

// listPrice for 6m / 12m = the same months at the monthly price (a true saving, not a made-up one).
export const DEFAULT_PLANS: Plan[] = [
  { key: '1m', label: '১ মাস', days: 30, price: 199 },
  { key: '6m', label: '৬ মাস', days: 180, price: 999, listPrice: 1194, badge: 'সবচেয়ে জনপ্রিয়' },
  { key: '12m', label: '১ বছর', days: 365, price: 1799, listPrice: 2388, badge: 'সবচেয়ে সাশ্রয়ী' },
];

export const DEFAULT_TUTORIALS: TutorialVideo[] = [
  { title: 'জমারখাতা কী?', url: 'https://youtube.com/shorts/u9SRRsnLCVA', place: 'list' },
  { title: 'ফোনে ইনস্টল আর খাতা খোলা', url: 'https://youtube.com/shorts/Fi8aHoI28iQ', place: 'start' },
  { title: 'বিক্রি লেখা', url: 'https://youtube.com/shorts/DCKmmYqQwfw', place: 'sale' },
  { title: 'বাকির হিসাব', url: 'https://youtube.com/shorts/BOAdCXXBKDk', place: 'dues' },
  { title: 'পুরো টিউটোরিয়াল', url: 'https://youtube.com/shorts/9U2TcBv50LM', place: 'list' },
  { title: 'নতুন কাস্টমার যোগ', url: 'https://youtube.com/shorts/8ERBXfoGHb4', place: 'list' },
  { title: 'বাকির টাকা তুলুন', url: 'https://youtube.com/shorts/v-m-iKynfQ4', place: 'party' },
  { title: 'মাল কেনার সাথেই ক্যাশ ও বাকি মিলান', url: 'https://youtube.com/shorts/uXnsm3i1WQ4', place: 'purchase' },
];

const videoId = (url: string) => url.match(/(?:shorts\/|v=|youtu\.be\/)([\w-]{6,})/)?.[1] ?? url;
/**
 * Videos saved before "কোথায় দেখাবে" existed have no place: a known link gets its default page, so
 * the "▶ ভিডিও" buttons work right after deploy without the owner re-saving anything.
 */
function withDefaultPlace(v: TutorialVideo): TutorialVideo {
  if (v.place) return { title: v.title, url: v.url, place: v.place };
  const known = DEFAULT_TUTORIALS.find((d) => videoId(d.url) === videoId(v.url));
  return { title: v.title, url: v.url, place: known?.place ?? 'list' };
}

/** Current settings; created with defaults on first use. `fallback` fills from env until edited. */
export async function getSettings(fallback: Partial<SettingsValue> = {}): Promise<SettingsValue> {
  const doc = (await Settings.findById('global').lean()) as Partial<SettingsValue> | null;
  return {
    supportWhatsApp: doc?.supportWhatsApp ?? fallback.supportWhatsApp ?? '',
    supportEmail: doc?.supportEmail ?? fallback.supportEmail ?? '',
    bugReportEnabled: doc?.bugReportEnabled ?? fallback.bugReportEnabled ?? true,
    trialDays: doc?.trialDays ?? fallback.trialDays ?? 30,
    referralRate: doc?.referralRate ?? fallback.referralRate ?? 0.2,
    paymentNumbers: { bkash: '', nagad: '', bank: '', ...(doc?.paymentNumbers ?? {}) },
    paymentQr: { bkash: '', nagad: '', ...(doc?.paymentQr ?? {}) },
    paymentQrFileIds: { bkash: '', nagad: '', ...(doc?.paymentQrFileIds ?? {}) },
    tutorialVideos: doc?.tutorialVideos?.length ? doc.tutorialVideos.map(withDefaultPlace) : DEFAULT_TUTORIALS,
    telegramChatIds: doc?.telegramChatIds?.length ? doc.telegramChatIds : (fallback.telegramChatIds ?? []),
    plans: doc?.plans?.length ? doc.plans : DEFAULT_PLANS,
  };
}
