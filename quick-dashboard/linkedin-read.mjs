// Reads one LinkedIn posting with the session linkedin-login.mjs saved.
//
// Logged out, LinkedIn redirects /jobs/view/{id}/ to its sign-in page, so a
// failed read says nothing about whether the job is still open. Only LinkedIn's
// own closure banner means closed (AGENTS.md, "LinkedIn JD loading guard").
// One page load and one wait of at most 5 seconds; no retries.

import { existsSync } from 'node:fs';

export const LINKEDIN_JOB_RE = /^https?:\/\/(?:www\.)?linkedin\.com\/(?:comm\/)?jobs\/view\/\d+/i;

export const LOGIN_HINT = 'Click the LinkedIn sign-in button at the top, then retry.';

export function classifyLinkedInPage({ finalUrl = '', text = '' }) {
  let path = '';
  try { path = new URL(finalUrl).pathname; } catch { /* leave empty */ }
  if (path === '/' || /^\/(login|authwall|checkpoint|uas|signup)\b/i.test(path) || /Sign in with email/i.test(text)) {
    return { status: 'login_required', reason: `LinkedIn asked for a sign-in. ${LOGIN_HINT}` };
  }
  if (/no longer accepting applications/i.test(text)) {
    return { status: 'closed', reason: 'no longer accepting applications' };
  }
  const start = text.search(/About the job/i);
  if (start >= 0 && text.length - start > 300) {
    // Keep the top card (title, company, location) as well as the description.
    return { status: 'ok', text: text.slice(0, 14000) };
  }
  return { status: 'unreadable', reason: 'LinkedIn did not load the job description. Retry later, or paste the text to Claude.' };
}

export async function readLinkedInPosting(url, sessionPath) {
  if (!existsSync(sessionPath)) {
    return { status: 'login_required', reason: `No saved LinkedIn login. ${LOGIN_HINT}` };
  }
  let browser;
  try {
    const { chromium } = await import('../lib/hardened-chromium.mjs');
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ storageState: sessionPath });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await page.mouse.wheel(0, 1200);
    await page.waitForFunction(
      () => /About the job|No longer accepting applications/i.test(document.body.innerText),
      null,
      { timeout: 5_000 },
    ).catch(() => {});
    const text = await page.evaluate(() => document.body.innerText);
    return classifyLinkedInPage({ finalUrl: page.url(), text });
  } catch (err) {
    return { status: 'unreadable', reason: `Could not read LinkedIn: ${String(err?.message || err).split('\n')[0]}` };
  } finally {
    await browser?.close().catch(() => {});
  }
}
