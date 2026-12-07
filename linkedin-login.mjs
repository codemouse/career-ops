#!/usr/bin/env node

/**
 * linkedin-login.mjs — one-time interactive LinkedIn session saver
 *
 * LinkedIn redirects every unauthenticated /jobs/view/{id}/ request to an
 * authwall (no JD, no closure banner, nothing to read) — confirmed directly,
 * not documented behavior. enrich-linkedin-pipeline.mjs and any future
 * LinkedIn-reading tool need a real session to get past it. Browser
 * automation can't complete LinkedIn's login (password + likely 2FA/captcha)
 * unattended, so this opens a headed browser and waits for a human. The session
 * is saved as soon as the sign-in completes, so the dashboard can run this too.
 *
 * Usage:
 *   node linkedin-login.mjs
 *
 * Saves Playwright storageState (cookies) to .linkedin-session.json — never
 * commit this file (it's equivalent to a session credential). It's
 * gitignored; keep it that way.
 */

import { chromium } from 'playwright';
import { chmodSync } from 'fs';
import { isSignedIn } from './quick-dashboard/linkedin-auth.mjs';

const SESSION_FILE = '.linkedin-session.json';

const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

async function main() {
  console.log('Opening a browser window — log into LinkedIn there. This saves and closes by itself.\n');
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('https://www.linkedin.com/login');

  const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
  while (!isSignedIn(page.url(), await context.cookies())) {
    if (page.isClosed()) throw new Error('The sign-in window was closed before login finished.');
    if (Date.now() > deadline) {
      await browser.close();
      throw new Error('Timed out waiting for the LinkedIn sign-in.');
    }
    await new Promise((r) => setTimeout(r, 1000));
  }

  await context.storageState({ path: SESSION_FILE });
  chmodSync(SESSION_FILE, 0o600); // a session credential: owner-only
  await browser.close();
  console.log(`\nSaved session to ${SESSION_FILE}. This file is gitignored — never commit it.`);
}

main().catch((err) => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
