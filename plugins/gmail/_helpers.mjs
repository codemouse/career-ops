// @ts-check
// Pure, side-effect-free Gmail helpers. Ported verbatim from the gmail-helpers
// contributed by @SparshGarg999 in #1203 (with thanks). Files prefixed with _
// are never discovered as plugins.

import { fragmentPostingId } from '../../url-key.mjs';

/**
 * Extract all http/https URLs from a string (plain text or HTML). Normalizes
 * &amp; and strips trailing punctuation. Dedups.
 * @param {string} body
 * @returns {string[]}
 */
export function extractUrls(body) {
  if (!body) return [];
  const urls = [];
  const regex = /https?:\/\/[^\s"'<>\(\)]+/gi;
  let match;
  while ((match = regex.exec(body)) !== null) {
    const url = match[0].replace(/[\]\[{}.,;:!?]+$/, '').replace(/&amp;/g, '&');
    urls.push(url);
  }
  return [...new Set(urls)];
}

/** File types that are page furniture (logos, webfonts, media), never a posting. */
const ASSET_EXT_RE =
  /\.(jpe?g|png|gif|svg|webp|avif|ico|bmp|tiff?|css|js|mjs|woff2?|ttf|otf|eot|mp4|webm|mp3|wav)(\?|#|$)/i;

/** Subdomains that only ever serve static files. */
const ASSET_HOST_PREFIXES = ['cdn.', 'static.', 'assets.', 'img.', 'images.', 'media.'];

/**
 * Mail-vendor and ad-network domains. Matched anywhere in the hostname: a
 * posting is never hosted on one of these.
 */
const TRACKER_HOST_PARTS = [
  'doubleclick', 'googleadservices', 'googlesyndication', 'mailgun', 'mandrill',
  'mjml', 'openpixel', 'sendgrid', 'w3.org',
];

/**
 * Words that mark a click tracker, pixel or list-management link. Matched only
 * as a whole hostname word or a whole path segment, never as a substring of the
 * URL: `boards.greenhouse.io/clickhouse/jobs/1`, `jobs.lever.co/acme/fast-track-engineer`
 * and `?gh_src=newsletter` are all real postings.
 */
const TRACKER_WORDS = new Set([
  'click', 'clicks', 'newsletter', 'newsletters', 'openpixel', 'opt-out', 'optout',
  'profile', 'subscribe', 'subscription', 'subscriptions', 'track', 'tracker', 'tracking',
  'unsubscribe',
]);

/** Host-plus-path fragments that are account or legal pages, not postings. */
const NON_POSTING_PATHS = [
  'github.com/login', 'linkedin.com/help', 'linkedin.com/legal', 'linkedin.com/settings',
];

// ── Local rules (fork) ──────────────────────────────────────────────────────
// Job-alert emails are full of same-domain chrome links (manage alerts, feed
// glimmers, logos, search-result pages). For the boards below only one URL
// shape is an individual posting, so they are allowlisted by shape; everything
// else falls through to the generic checks in isCleanUrl.
const LINKEDIN_HOSTS = /(^|\.)linkedin\.com$/i;
const LINKEDIN_JOB_VIEW_PATH = /^\/(?:comm\/)?jobs\/view\/(\d+)\/?$/i;

/** Hosts that only ever carry tracking, footer or affiliate links. */
const NOISE_HOSTS = [
  /(^|\.)licdn\.com$/i, // LinkedIn image CDN
  /(^|\.)lensa\.com$/i, // digest tracking infrastructure only
  /(^|\.)kxcdn\.com$/i,
  /\.sjv\.io$/i, // affiliate funnel to a generic landing page
  /^(www\.)?indecollective\.net$/i,
  /^link\.mail\.beehiiv\.com$/i,
  /^(apps\.microsoft\.com|itunes\.apple\.com|apps\.apple\.com|play\.google\.com|app\.appsflyer\.com)$/i,
  /^(www\.)?(twitter|x|facebook)\.com$/i,
  /^[0-9a-f]{6,}\.open\.[a-z0-9.-]+-mail\d*\.com$/i, // per-send open tracker
];

/**
 * Verdict for hosts with a local rule; null means "no local rule".
 * @param {URL} u
 * @returns {boolean | null}
 */
function localHostVerdict(u) {
  const host = u.hostname.toLowerCase();
  const https = u.protocol === 'https:';
  if (LINKEDIN_HOSTS.test(host)) return https && LINKEDIN_JOB_VIEW_PATH.test(u.pathname);
  if (/(^|\.)glassdoor\.com$/i.test(host)) {
    return https && u.pathname.startsWith('/partner/jobListing.htm') && u.searchParams.has('jobListingId');
  }
  if (/(^|\.)adzuna\.com$/i.test(host)) return https && u.pathname.startsWith('/land/ad/');
  // BuiltIn: only a specific job page; newsletter landing pages open a dashboard.
  if (/^(www\.)?builtin\.com$/i.test(host)) return https && /^\/job\/[^/]+\/\d+/i.test(u.pathname);
  if (NOISE_HOSTS.some(re => re.test(host))) return false;
  if (host === 'substack.com' && u.pathname.startsWith('/redirect/')) return false;
  if (/^\/wf\/open\b/i.test(u.pathname)) return false; // ESP open pixel
  if (u.href.toLowerCase().includes('brandview-pixel')) return false;
  return null;
}

/**
 * Unwrap click-tracking redirects, put LinkedIn links in their public form and
 * strip per-send tracking params, so one posting has one URL.
 * @param {string} url
 * @returns {string}
 */
export function normalizeTrackingUrl(url) {
  try {
    let u = new URL(url);
    // AWS SES click wrapper (BuiltIn and others): the target is in the path.
    if (u.hostname.toLowerCase().endsWith('.awstrack.me') && u.pathname.startsWith('/L0/')) {
      u = new URL(decodeURIComponent(u.pathname.slice(4).split('/1/')[0]));
    }
    // LinkedIn's /comm/ prefix forces a login redirect; /jobs/view/{id}/ is public.
    const li = LINKEDIN_HOSTS.test(u.hostname) && u.pathname.match(LINKEDIN_JOB_VIEW_PATH);
    if (li) return `https://www.linkedin.com/jobs/view/${li[1]}/`;
    const TRACKING_PARAMS = [
      'lipi', 'midtoken', 'midsig', 'trk', 'trkemail', 'eid', 'otptoken',
      'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
      'refid', 'ref_id', 'trackingid', 'clickid',
    ];
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.includes(key.toLowerCase())) u.searchParams.delete(key);
    }
    // A hash-routed posting (`/#/jobs/123`) must keep its fragment.
    if (!fragmentPostingId(u.hash)) u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Is a URL clean and relevant (not a click tracker, unsubscribe link, or pixel)?
 * The query string is never read for tracker words: ATS postings routinely
 * carry `gh_src=newsletter` or `utm_medium=click` and are still postings.
 * @param {string} url
 * @returns {boolean}
 */
export function isCleanUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    const local = localHostVerdict(u);
    if (local !== null) return local;
    if (TRACKER_HOST_PARTS.some(part => host.includes(part))) return false;
    // Hostname words: `click.mail.example.com`, `email-tracking.example.com`.
    // A label is split on `-` so a tracker word joined to another word still
    // counts, while `clickup.wd5.myworkdayjobs.com` does not.
    if (host.split('.').flatMap(label => label.split('-')).some(w => TRACKER_WORDS.has(w))) return false;
    // Path segments, whole, with any file extension dropped: `/ls/click`,
    // `/track/open`, `/unsubscribe.php`. A slug such as `fast-track-engineer`
    // or `trackman` is one segment and does not match.
    const segments = path.split('/').map(seg => {
      try { return decodeURIComponent(seg); } catch { return seg; }
    }).map(seg => seg.toLowerCase().replace(/\.[a-z0-9]+$/, ''));
    if (segments.some(seg => TRACKER_WORDS.has(seg))) return false;
    if (NON_POSTING_PATHS.some(prefix => `${host}${path}`.includes(prefix))) return false;
    // Page assets, not postings. Job-alert emails embed one company logo per job,
    // and those URLs pass every check above: https, no tracker keyword, hosted on
    // the board's own domain. They land in the pipeline as untitled "job leads" you
    // have to click to discover are 160x160 PNGs. Extension check first (query
    // string included, since CDNs append cache-busters), then the CMS upload paths
    // and asset subdomains that serve files without one.
    if (ASSET_EXT_RE.test(u.pathname + u.search)) return false;
    if (/\/(wp-content|wp-includes)\//i.test(u.pathname)) return false;
    if (host === 'fonts.googleapis.com' || host === 'fonts.gstatic.com') return false;
    if (ASSET_HOST_PREFIXES.some(prefix => host.startsWith(prefix))) return false;
    // Alert-management hosts. These carry the recipient's own alert/unsubscribe
    // token in the query string: not a posting, and not something to write into a
    // file. Only reachable since quoted-printable parts are decoded — before that
    // the URL arrived cut at the fold (`https://subscriptio=`).
    if (/^subscriptions?\./.test(host)) return false;
    // A board's homepage (alert footers link it, often with utm_ or language tags)
    // is never a posting; a root URL carrying a real query such as `?gh_jid=` is kept,
    // and so is a hash-routed posting such as `/#/jobs/123`.
    if (path === '/' && !fragmentPostingId(u.hash)
      && [...u.searchParams.keys()].every(k => /^(utm_|lang$|locale$|hl$)/i.test(k))) return false;
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}

// Gmail stamps its own verdict with the authserv-id `mx.google.com`. RFC 8601 §5
// only requires a receiver to strip Authentication-Results headers claiming its
// OWN authserv-id, so a header the sender wrote under any other id survives
// delivery byte-for-byte: `Authentication-Results: evil.test; dmarc=pass
// header.from=linkedin.com` arrives exactly as sent, sitting below Gmail's real
// verdict. Reading those is letting the sender grade their own homework.
/** Gmail's own authserv-id, with the optional RFC 8601 authres-version. */
const GMAIL_AUTHSERV_ID = /^mx\.google\.com(?:\s+\d+)?$/i;

/**
 * Split an Authentication-Results value into its clauses in one pass, dropping
 * comments and respecting quoted strings.
 *
 * Both matter for a security decision. `smtp.mailfrom=` carries the sender's own
 * MAIL FROM, and RFC 5321 lets a quoted local-part hold `;`, so a naive split
 * would let a sender forge a clause boundary and open a clause of their own.
 * Comments nest, so they are tracked with a depth counter rather than a repeated
 * regex — linear in the length of the value however deeply they are nested.
 * @param {string} value
 * @returns {string[]} clauses, in order, trimmed
 */
function authResultsClauses(value) {
  const clauses = [];
  let current = '';
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length && (quoted || depth > 0)) {
      if (depth === 0) current += ch + value[i + 1];
      i++;
      continue;
    }
    if (quoted) {
      current += ch;
      if (ch === '"') quoted = false;
      continue;
    }
    if (depth > 0) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      continue;
    }
    if (ch === '(') { depth++; current += ' '; continue; }
    if (ch === '"') { quoted = true; current += ch; continue; }
    if (ch === ';') { clauses.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  clauses.push(current.trim());
  return clauses;
}

/**
 * Gmail's own DMARC clause, when it passed. '' otherwise — including when Gmail
 * reported a failure, when the domain publishes no DMARC record at all, and when
 * the only Authentication-Results present were written by someone else.
 *
 * The clause is read whole rather than by scanning the header for `dmarc=pass`
 * anywhere in it: `dmarc=fail reason="not dmarc=pass"` is a real shape.
 * @param {Array<{ name: string, value: string }>} headers
 * @returns {string} the `dmarc=pass …` clause, or ''
 */
function gmailDmarcClause(headers) {
  for (const h of Array.isArray(headers) ? headers : []) {
    if (h?.name?.toLowerCase() !== 'authentication-results') continue;
    const clauses = authResultsClauses(h.value || '');
    if (!GMAIL_AUTHSERV_ID.test(clauses[0])) continue;
    for (const clause of clauses.slice(1)) {
      if (/^dmarc\s*=\s*pass\b/i.test(clause)) return clause;
    }
    // Gmail spoke and it was not a pass. No header below it overrides that.
    return '';
  }
  return '';
}

/**
 * DMARC alignment check (anti-spoof gate, fail-closed). Only mail whose *Gmail*
 * Authentication-Results header reports dmarc=pass is trusted; a header carrying
 * any other authserv-id is the sender's own claim and is ignored.
 * @param {Array<{ name: string, value: string }>} headers
 * @returns {boolean}
 */
export function isAuthenticEmail(headers) {
  if (!Array.isArray(headers)) return false;
  return gmailDmarcClause(headers) !== '';
}

/**
 * Parse "{Role} at {Company}" from a subject line.
 * @param {string} subject
 * @returns {{ role: string, company: string } | null}
 */
export function parseRoleAtCompany(subject) {
  if (!subject) return null;
  let clean = subject.replace(/^(re|fwd|new match|job alert|alert|match|notification|alert for|daily alert for):\s*/i, '').trim();
  clean = clean.replace(/^.+?,\s*apply now to\s*["'“”‘’]?/i, '');
  clean = clean.replace(/["“”'‘’]+$/g, '').trim();
  clean = clean.split(/\s+[-|]\s+/)[0].trim();
  const match = clean.match(/^(.+?)\s+at\s+(.+)$/i);
  if (match) {
    const role = match[1].trim();
    const company = match[2].trim();
    if (role && company && role.length < 100 && company.length < 100) {
      return { role, company };
    }
  }
  return null;
}

/**
 * Decode a quoted-printable body.
 *
 * Needed because Gmail hands some parts through with their transfer encoding
 * intact, and quoted-printable does two things that break the URL sweep: it
 * folds long lines with a trailing `=` (which splits a job URL across two lines
 * mid-token) and it escapes every `=` in a query string as `=3D` (so `jk=c3626a…`
 * arrives as `jk=3Dc3626a…`, a plausible-looking id for a posting that does not
 * exist). Decoding is done byte-wise and only then read as UTF-8, because one CJK
 * character is three separate `=XX` escapes and decoding them individually
 * yields mojibake.
 * @param {string} text
 * @returns {string}
 */
export function decodeQuotedPrintable(text) {
  const unfolded = text.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
      continue;
    }
    // A code point, not a code unit. Quoted-printable is supposed to escape every
    // non-ASCII byte, but senders emit raw UTF-8 in these parts anyway, and an
    // astral character is two UTF-16 halves — encoding each half alone yields two
    // U+FFFD.
    const cp = String.fromCodePoint(/** @type {number} */ (unfolded.codePointAt(i)));
    for (const b of Buffer.from(cp, 'utf-8')) bytes.push(b);
    i += cp.length - 1;
  }
  return Buffer.from(bytes).toString('utf-8');
}

/**
 * @param {any} part
 * @param {string} name lowercased header name
 */
const partHeader = (part, name) =>
  (part?.headers || []).find(h => h.name?.toLowerCase() === name)?.value || '';

/**
 * Decode one MIME part's own body: base64url off the wire, then its declared
 * transfer encoding.
 *
 * Only a part that *declares* quoted-printable is decoded. Sniffing the content
 * for a trailing-`=` fold looks tempting and is wrong in the common case: RFC 2045
 * makes 7bit the default, plenty of senders omit the header entirely, and an
 * ordinary 7bit body that happens to wrap after `?gh_src=` would then have the
 * fold eaten and `=ab` read as a byte. Gmail's `format=full` gives every part its
 * headers, so a part that really is quoted-printable says so.
 * @param {any} part
 * @returns {string}
 */
function decodePartText(part) {
  if (!part?.body?.data) return '';
  const base64 = part.body.data.replace(/-/g, '+').replace(/_/g, '/');
  const text = Buffer.from(base64, 'base64').toString('utf-8');
  const encoding = partHeader(part, 'content-transfer-encoding').trim().toLowerCase();
  return encoding === 'quoted-printable' ? decodeQuotedPrintable(text) : text;
}

/**
 * Recursively decode a Gmail message payload's body parts to text: base64url,
 * then each part's declared transfer encoding.
 * @param {any} payload
 * @returns {string}
 */
export function getMessageBody(payload) {
  if (!payload) return '';
  let body = decodePartText(payload);
  for (const part of payload.parts || []) body += getMessageBody(part);
  return body;
}

/**
 * Best-effort company name from a known ATS URL (greenhouse/lever slug).
 * @param {string} url
 * @returns {string}
 */
export function companyFromUrl(url) {
  try {
    const { hostname, pathname } = new URL(url);
    if (hostname.endsWith('ashbyhq.com')) return pathname.split('/').filter(Boolean)[0] || '';
    if (hostname === 'boards.greenhouse.io' || hostname.endsWith('.greenhouse.io') ||
        hostname === 'jobs.lever.co' || hostname.endsWith('.lever.co')) {
      const parts = pathname.split('/').filter(Boolean);
      if (parts.length > 0) return parts[0];
    }
  } catch { /* malformed → no company */ }
  return '';
}

/**
 * Sender domain from the message's From header.
 * @param {Array<{ name: string, value: string }>} headers
 * @returns {string}
 */
export function senderDomain(headers) {
  if (!Array.isArray(headers)) return '';
  const from = headers.find(h => h.name?.toLowerCase() === 'from')?.value || '';
  const email = from.match(/<([^>]+)>/)?.[1] || from;
  return (email.split('@')[1] || '').toLowerCase().trim();
}

const SOURCE_DOMAINS = [
  ['linkedin.com', 'LinkedIn'], ['glassdoor.com', 'Glassdoor'],
  ['fractionaljobs.io', 'FractionalJobs'], ['substack.com', 'Substack'],
  ['beehiiv.com', 'Beehiiv'], ['builtin.com', 'BuiltIn'], ['adzuna.com', 'Adzuna'],
  ['lensa.com', 'Lensa'], ['a16z.com', 'a16z'],
];

/**
 * Source label (which board or newsletter sent the lead).
 * @param {Array<{ name: string, value: string }>} headers
 * @returns {string}
 */
export function sourceFromSender(headers) {
  if (!Array.isArray(headers)) return '';
  const fromRaw = headers.find(h => h.name?.toLowerCase() === 'from')?.value || '';
  const fromName = fromRaw.replace(/<[^>]+>/g, '').replace(/"/g, '').trim();
  const domain = senderDomain(headers);
  for (const [suffix, label] of SOURCE_DOMAINS) if (domain.endsWith(suffix)) return label;
  const lower = fromName.toLowerCase();
  if (lower.includes('a16z')) return 'a16z';
  if (lower.includes('linkedin')) return 'LinkedIn';
  if (lower.includes('glassdoor')) return 'Glassdoor';
  if (lower.includes('fractional')) return 'FractionalJobs';
  return fromName || domain || '';
}

// A board's own name is a source, never an employer.
const KNOWN_BOARD_NAMES = new Set([
  'builtin', 'built in', 'linkedin', 'glassdoor', 'indeed', 'adzuna', 'lensa',
  'fractionaljobs', 'fractional jobs', 'jotform', 'substack', 'beehiiv',
]);

/** @param {string} name */
export function isKnownBoardName(name) {
  return KNOWN_BOARD_NAMES.has(String(name || '').trim().toLowerCase().replace(/\s+/g, ' '));
}

/**
 * Company hint from the sender domain, for non-ATS links.
 * @param {string} domain
 * @returns {string}
 */
export function companyFromSender(domain) {
  if (!domain) return '';
  const blocked = ['linkedin.com', 'glassdoor.com', 'indeed.com', 'gmail.com', 'builtin.com', 'adzuna.com', 'lensa.com'];
  if (blocked.some(d => domain.endsWith(d))) return '';
  const core = domain.split('.').slice(0, -1).pop() || '';
  if (core.length < 3) return '';
  const name = core.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  return isKnownBoardName(name) ? '' : name;
}

/**
 * Title from the posting URL, for digests whose subject doesn't parse. Without
 * it every lead in a message shares one title and the company::role::source
 * dedupe collapses them. enrich-linkedin-pipeline.mjs / enrich-pipeline.mjs
 * later backfill the `Job lead #{id}` placeholder.
 * @param {string} url
 * @returns {string}
 */
export function titleFromUrl(url) {
  try {
    const u = new URL(url);
    const segments = u.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] || '';
    const readable = last.replace(/[-_]+/g, ' ').trim();
    if (readable && /[a-z]{3,}/i.test(readable) && !/\.htm$/i.test(last) && !/^[0-9a-f]{16,}$/i.test(last)) {
      return readable.replace(/\b\w/g, (c) => c.toUpperCase());
    }
    const idLike = u.searchParams.get('jobListingId') || (/\d/.test(last) ? last : segments[segments.length - 2]) || '';
    return idLike ? `Job lead #${idLike.slice(-10)}` : '';
  } catch {
    return '';
  }
}
