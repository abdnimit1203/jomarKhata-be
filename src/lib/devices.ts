/**
 * Which devices a user opens the app on (owner, 2026-12-03), for the admin's user page.
 * The app sends a small description with GET /me (`?device=<json>`). We keep the last MAX_DEVICES,
 * newest first. Nothing here is trusted for security: it's display-only and length-capped.
 */
import { z } from 'zod';

export const MAX_DEVICES = 5;

const text = z.string().trim().max(40).optional().default('');
export const deviceInput = z.object({
  platform: text, // Android / iOS / Windows / macOS / Linux
  osVersion: text, // "14"
  model: text, // "RMX3830" (Chrome client hints; empty when the browser hides it)
  browser: text, // Chrome / Samsung Internet / Firefox / Safari / Edge / Facebook…
  installed: z.boolean().optional().default(false), // opened as the installed app
});
export type DeviceInfo = z.infer<typeof deviceInput>;
export type DeviceRow = DeviceInfo & { key: string; firstSeenAt: Date; lastSeenAt: Date };

/** `?device=` → DeviceInfo, or null when missing / not valid JSON / wrong shape. */
export function parseDevice(raw: unknown): DeviceInfo | null {
  if (typeof raw !== 'string' || raw.length > 400) return null;
  try {
    const parsed = deviceInput.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Same phone + same browser + same mode (app vs tab) = one row. */
export const deviceKey = (d: DeviceInfo) => [d.platform, d.model, d.browser, d.installed ? 'app' : 'web'].join('|').toLowerCase();

/** The list after seeing `d` at `now`: updated in place or added, newest first, at most MAX_DEVICES. */
export function recordDevice(list: DeviceRow[], d: DeviceInfo, now: Date): DeviceRow[] {
  const key = deviceKey(d);
  const old = list.find((x) => x.key === key);
  const row: DeviceRow = { ...d, key, firstSeenAt: old?.firstSeenAt ?? now, lastSeenAt: now };
  return [row, ...list.filter((x) => x.key !== key)].slice(0, MAX_DEVICES);
}

/** True when `d` isn't in the list yet (a new device is written at once, not only hourly). */
export const isNewDevice = (list: DeviceRow[], d: DeviceInfo) => !list.some((x) => x.key === deviceKey(d));
