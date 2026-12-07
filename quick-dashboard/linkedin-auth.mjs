// Whether the saved LinkedIn login is still usable.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** True once the sign-in window holds a session cookie and has left the login pages. */
export function isSignedIn(url, cookies) {
  let path = '';
  try { path = new URL(url).pathname; } catch { return false; }
  if (/^\/(login|checkpoint|authwall|uas|signup)\b/i.test(path)) return false;
  return cookies.some((c) => c.name === 'li_at' && c.value);
}

/** Records that LinkedIn rejected the session. A newer login overrides it. */
export function markLinkedInExpired(flagPath) {
  mkdirSync(dirname(flagPath), { recursive: true });
  writeFileSync(flagPath, new Date().toISOString());
}

export function linkedInSessionState(sessionPath, flagPath, now = Date.now()) {
  if (!existsSync(sessionPath)) return 'not_connected';
  try {
    const cookie = JSON.parse(readFileSync(sessionPath, 'utf8')).cookies.find((c) => c.name === 'li_at');
    if (!cookie || (cookie.expires > 0 && cookie.expires * 1000 < now)) return 'expired';
    if (existsSync(flagPath) && statSync(flagPath).mtimeMs > statSync(sessionPath).mtimeMs) return 'expired';
    return 'connected';
  } catch {
    return 'expired';
  }
}
