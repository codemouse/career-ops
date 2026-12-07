#!/usr/bin/env node

/**
 * enrich-linkedin-pipeline.mjs — backfill real company/title/location/posted
 * date on LinkedIn pipeline.md leads, and flag closed postings while we're
 * already reading them.
 *
 * Why this exists: LinkedIn job-alert emails rarely carry a clean subject per
 * link, so the Gmail plugin (plugins/gmail/_helpers.mjs titleFromUrl) falls
 * back to a placeholder — blank company, title "Job lead #{id}" — because a
 * numeric LinkedIn job URL has no readable slug to derive one from. The same
 * gap leaves location and the `posted:` freshness segment (modes/pipeline.md
 * §Format of pipeline.md) blank for LinkedIn rows specifically — the scanner
 * fills them from the ATS API for every other portal, but there's no
 * unauthenticated API read for a LinkedIn posting. Filling any of this in
 * means reading the actual posting, and LinkedIn redirects every
 * unauthenticated /jobs/view/{id}/ request to an authwall (confirmed
 * directly: no JD, no closure banner, nothing to read) — the same reason
 * check-liveness.mjs silently returns "uncertain" for every LinkedIn URL.
 * There's no way around that without a real logged-in session, which is what
 * linkedin-login.mjs (run once, occasionally again after expiry) provides.
 *
 * With that session, this script batch-reads each pending LinkedIn URL's
 * <title> tag ("{role} | {company} | LinkedIn") and its top-card insight
 * line ("{location} · {Reposted }X {unit} ago · N people clicked apply") via
 * the authenticated browser context's request API — no page navigation
 * needed per URL, so it's fast even over ~150+ leads. Since it's already
 * reading the page, it also checks for LinkedIn's own closure banner ("No
 * longer accepting applications") and moves those rows straight to
 * Processed, same convention modes/pipeline.md's liveness sweep uses for
 * every other portal.
 *
 * Usage:
 *   node linkedin-login.mjs                  # once, or after session expiry
 *   node enrich-linkedin-pipeline.mjs [--dry-run] [--all] [--throttle[=ms]]
 *
 * --all       also re-check rows that already carry everything (title,
 *             company, location, posted:) — default: only rows missing at
 *             least one of those
 * --dry-run   print what would change, write nothing
 * --throttle  jittered delay between requests (default 300ms base)
 *
 * This only touches data/pipeline.md. If a closed posting also has a tracker
 * row in data/applications.md, that's printed as a flag, never auto-written —
 * discarding an already-evaluated (or further along) application is a call
 * for the person running this, not something to do unattended.
 */

import { chromium } from 'playwright';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { pathToFileURL } from 'url';
import { withPipelineLock } from './pipeline-lock.mjs';
import { sleep, jitteredDelayMs } from './liveness-browser.mjs';

const SESSION_FILE = '.linkedin-session.json';
const PIPELINE_PATH = 'data/pipeline.md';
const TRACKER_PATH = 'data/applications.md';
const ID_RE = /linkedin\.com\/(?:comm\/)?jobs\/view\/(\d+)/;
const PLACEHOLDER_ROLE_RE = /^(Job lead|View)\b/i;
// modes/pipeline.md §Format of pipeline.md — canonical label order.
export const LABEL_ORDER = ['dead', 'posted', 'trust', 'note', 'rank'];

export function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function parseArgs(argv) {
  const dryRun = argv.includes('--dry-run');
  const all = argv.includes('--all');
  const throttleArg = argv.find((a) => a === '--throttle' || a.startsWith('--throttle='));
  const throttleBaseMs = throttleArg ? (Number(throttleArg.split('=')[1]) || 300) : 300;
  return { dryRun, all, throttleBaseMs };
}

/** "3 weeks ago" / "Reposted 4 days ago" -> "YYYY-MM-DD", approximate. */
export function relativeAgoToDate(phrase, now = new Date()) {
  const m = phrase.match(/(\d+)\s+(hour|day|week|month)s?\s+ago/i);
  if (!m) return null;
  const n = Number(m[1]);
  const unitMs = { hour: 3600e3, day: 86400e3, week: 7 * 86400e3, month: 30 * 86400e3 }[m[2].toLowerCase()];
  return new Date(now.getTime() - n * unitMs).toISOString().slice(0, 10);
}

/** Split a pending-row content string ("url | company | ... | note: ...") into
 * positional cells (url, company, role, location, compensation — as present)
 * and labeled segments (dead/posted/trust/note/rank — as present). Labeled
 * segments "ride on any row shape" (modes/pipeline.md), identified by their
 * `{label}:` prefix rather than column position. */
export function parseRow(content) {
  const cells = content.split('|').map((c) => c.trim());
  const labelRe = new RegExp(`^(${LABEL_ORDER.join('|')}):\\s*(.*)$`, 'i');
  const positional = [];
  const labeled = {};
  for (const cell of cells) {
    const m = cell.match(labelRe);
    if (m) {
      labeled[m[1].toLowerCase()] = m[2];
    } else if (Object.keys(labeled).length === 0) {
      // Only collect as positional until the first labeled cell is seen —
      // matches the documented shape (positional cells first, then labels).
      positional.push(cell);
    }
  }
  return { positional, labeled };
}

export function serializeRow(positional, labeled) {
  // Trim trailing empty positional cells (don't manufacture a bare "| |").
  // Scraped titles can contain "|" ("Role | Remote"), which would split the row.
  const pos = Array.from(positional, (cell) => String(cell ?? '').replace(/\s*\|\s*/g, ' - '));
  while (pos.length > 1 && pos[pos.length - 1] === '') pos.pop();
  const parts = [...pos];
  for (const label of LABEL_ORDER) {
    if (labeled[label] !== undefined && labeled[label] !== '') {
      parts.push(`${label}: ${labeled[label]}`);
    }
  }
  return parts.join(' | ');
}

/** Parse data/pipeline.md's Pending block into rows carrying a LinkedIn job id. */
export function findLinkedInPendingRows(lines) {
  const pendingStart = lines.findIndex((l) => l.trim() === '## Pending');
  const processedStart = lines.findIndex((l) => l.trim() === '## Processed');
  const rows = [];
  for (let i = pendingStart + 1; i < processedStart; i++) {
    const line = lines[i];
    if (!line.trim().startsWith('- [ ]')) continue;
    const m = line.match(ID_RE);
    if (!m) continue;
    const content = line.replace(/^- \[ \]\s*/, '');
    const { positional, labeled } = parseRow(content);
    const company = (positional[1] || '').trim();
    const role = (positional[2] || '').trim();
    const location = (positional[3] || '').trim();
    const hasPosted = Boolean(labeled.posted && labeled.posted.trim());
    const needsEnrichment = !company || PLACEHOLDER_ROLE_RE.test(role) || !location || !hasPosted;
    rows.push({ lineIdx: i, id: m[1], positional, labeled, needsEnrichment });
  }
  return { pendingStart, processedStart, rows };
}

/**
 * Applies fetched results to the pipeline text as it is NOW, not as it was when
 * the run started, so a discard, apply or evaluation made meanwhile survives.
 * `updates` maps a row URL to { before, closed, company, role, location, posted },
 * where `before` is the row's cells when the run started. Only rows still
 * pending are touched, and a cell someone else changed since then is kept.
 */
export function applyEnrichment(text, updates, strikeNote) {
  const lines = text.split('\n');
  const kept = [];
  const struck = [];
  let enriched = 0;
  let section = '';
  for (const line of lines) {
    if (/^##\s/.test(line)) section = line.trim();
    const m = section === '## Pending' && line.match(/^- \[ \]\s*(.*)$/);
    const row = m ? parseRow(m[1]) : null;
    const update = row && updates.get(row.positional[0]);
    if (!update) { kept.push(line); continue; }

    const positional = [...row.positional];
    [update.company, update.role, update.location].forEach((value, i) => {
      const cell = i + 1;
      if (value && (positional[cell] || '') === (update.before[cell] || '')) positional[cell] = value;
    });
    const labeled = { ...row.labeled };
    if (update.posted && !labeled.posted) labeled.posted = update.posted;
    const content = serializeRow(Array.from(positional, (c) => c ?? ''), labeled);

    if (update.closed) {
      struck.push(`- [x] ~~${content.trimEnd()}~~ — ${strikeNote}`);
    } else {
      kept.push(`- [ ] ${content}`);
      enriched++;
    }
  }
  if (struck.length) {
    let at = kept.findIndex((l) => l.trim() === '## Processed');
    if (at === -1) at = kept.push('', '## Processed') - 1;
    kept.splice(at + 1, 0, ...struck);
  }
  return { text: kept.join('\n'), enriched, closed: struck.length };
}

/** Saves some results now, so progress shows while a run is still going. */
export async function saveEnrichment(path, updates, strikeNote, dryRun) {
  let outcome;
  // Read, apply and write with no await in between, under the lock.
  await withPipelineLock(path, async () => {
    outcome = applyEnrichment(readFileSync(path, 'utf-8'), updates, strikeNote);
    if (!dryRun) writeFileSync(path, outcome.text);
  });
  return outcome;
}

export async function fetchLinkedInPosting(context, id) {
  const res = await context.request.get(`https://www.linkedin.com/jobs/view/${id}/`);
  const text = await res.text();
  const titleMatch = text.match(/<title>([^<]+)<\/title>/i);
  if (!titleMatch) return { ok: false, reason: 'no <title> tag in response' };
  let t = decodeEntities(titleMatch[1]).replace(/\s*\|\s*LinkedIn\s*$/i, '').trim();
  const closed = /no longer accepting applications/i.test(text);
  if (t === 'Jobs' || t === '') {
    // Redirected to LinkedIn's generic /jobs landing page — the posting is gone,
    // not just closed-with-a-banner (same class as a portal 301'ing a dead
    // permalink to its generic search page elsewhere in the pipeline).
    return { ok: false, closed: true, reason: 'redirected to generic LinkedIn jobs page' };
  }
  const parts = t.split(' | ');
  const company = parts.pop();
  const role = parts.join(' | ');
  if (!company || !role) return { ok: false, reason: `unparsed title: ${t}` };

  // Top-card insight line: "{location} · {Reposted }X {unit} ago · N people clicked apply".
  // Same <p class="...">...</p> element every time; identified by containing
  // "ago" rather than by its (webpack-hashed, unstable) class name.
  const pBlocks = [...text.matchAll(/<p class="[^"]*">([\s\S]*?)<\/p>/g)];
  let location = null, postedRaw = null;
  for (const m of pBlocks) {
    if (!/\bago\b/i.test(m[1])) continue;
    const plain = m[1].replace(/<[^>]+>/g, '|').split('|').map((s) => s.trim()).filter(Boolean);
    location = plain[0] || null;
    postedRaw = plain.find((s) => /\bago\b/i.test(s)) || null;
    break;
  }
  const posted = postedRaw ? relativeAgoToDate(postedRaw) : null;

  return { ok: true, role, company, closed, location, posted };
}

async function main() {
  const { dryRun, all, throttleBaseMs } = parseArgs(process.argv.slice(2));

  if (!existsSync(SESSION_FILE)) {
    console.error(`No ${SESSION_FILE} found. Run 'node linkedin-login.mjs' once first (logs in, saves the session).`);
    process.exit(1);
  }

  const text = readFileSync(PIPELINE_PATH, 'utf-8');
  const lines = text.split('\n');
  const { rows } = findLinkedInPendingRows(lines);
  const targets = all ? rows : rows.filter((r) => r.needsEnrichment);

  const uniqueIds = [...new Set(targets.map((r) => r.id))];

  if (uniqueIds.length === 0) {
    console.log(all ? 'No LinkedIn rows found in Pending.' : 'No LinkedIn rows need enrichment (use --all to re-check every row).');
    return;
  }

  console.log(`Checking ${uniqueIds.length} LinkedIn posting(s)${dryRun ? ' (dry run)' : ''}...\n`);

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ storageState: SESSION_FILE });

  // Session validity check: an authwalled request redirects and its body never
  // contains a real posting <title>. Cheap canary using the first target id.
  const canary = await fetchLinkedInPosting(context, uniqueIds[0]);
  if (!canary.ok && !canary.closed) {
    console.error(`Session looks invalid or expired (${canary.reason}). Run 'node linkedin-login.mjs' again.`);
    await browser.close();
    process.exit(1);
  }

  const strikeNote = 'posting expired (liveness sweep: no longer accepting applications)';
  let enriched = 0, closed = 0, failed = 0;
  const failedIds = [];
  const closedCompanies = new Set();

  for (let i = 0; i < uniqueIds.length; i++) {
    const id = uniqueIds[i];
    let r = canary;
    if (i > 0) {
      const wait = jitteredDelayMs(throttleBaseMs);
      if (wait) await sleep(wait);
      try {
        r = await fetchLinkedInPosting(context, id);
      } catch (e) {
        r = { ok: false, reason: String(e.message || e) };
      }
    }

    if (!r.ok && !r.closed) {
      failed++;
      failedIds.push(`${id} (${r.reason})`);
    } else {
      const updates = new Map();
      for (const row of targets.filter((t) => t.id === id)) {
        updates.set(row.positional[0], {
          before: row.positional,
          closed: r.closed,
          company: r.ok ? r.company : '',
          role: r.ok ? r.role : '',
          location: r.closed ? '' : r.location,
          posted: r.closed ? '' : r.posted,
        });
        if (r.closed) closedCompanies.add((r.ok && r.company) || (row.positional[1] || '').trim());
      }
      const outcome = await saveEnrichment(PIPELINE_PATH, updates, strikeNote, dryRun);
      enriched += outcome.enriched;
      closed += outcome.closed;
    }
    console.log(`PROGRESS ${i + 1}/${uniqueIds.length}`);
  }
  await browser.close();

  console.log(`Enriched: ${enriched}`);
  console.log(`Closed (moved to Processed): ${closed}`);
  if (failed) console.log(`Unresolved: ${failed} — ${failedIds.join(', ')}`);

  // Flag — never auto-write — tracker rows whose company matches a closed posting.
  if (closed && existsSync(TRACKER_PATH)) {
    const tracker = readFileSync(TRACKER_PATH, 'utf-8');
    const flagged = [...closedCompanies].filter((c) => c && tracker.includes(`| ${c} |`));
    if (flagged.length) {
      console.log(`\nThese closed postings' companies also have a tracker row — check data/applications.md manually (not auto-updated):`);
      for (const c of flagged) console.log(`  - ${c}`);
    }
  }

  console.log(dryRun ? '\nDry run — no files written.' : `\nWrote ${PIPELINE_PATH}.`);
}

// Guarded so this module can be imported (its helpers reused by a one-off
// script) without launching a browser as a side effect.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('Fatal:', err.message);
    process.exit(1);
  });
}
