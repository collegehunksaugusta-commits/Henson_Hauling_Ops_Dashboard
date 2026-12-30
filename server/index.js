const express = require('express');
const cors = require('cors');
const Redis = require('ioredis');
const crypto = require('crypto');

const app = express();
// 15MB for everything, except storing a completed onboarding package PDF
// (several drawn form pages can run larger).
const jsonNormal = express.json({ limit: '15mb', verify: (req, res, buf) => { req.rawBody = buf; } });
const jsonLarge = express.json({ limit: '40mb' });
const formTwilio = express.urlencoded({ extended: false, limit: '1mb' });
app.use((req, res, next) => (req.method === 'POST' && /^\/api\/twilio\//.test(req.path) ? formTwilio : req.method === 'POST' && /^\/api\/admin\/hiring\/candidates\/[^/]+\/completed-package$/.test(req.path) ? jsonLarge : jsonNormal)(req, res, next));
app.use(cors());

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(salt + ':' + derivedKey.toString('hex'));
    });
  });
}
function verifyPassword(password, storedHash) {
  return new Promise((resolve, reject) => {
    const parts = (storedHash || '').split(':');
    if (parts.length !== 2) return resolve(false);
    const [salt, key] = parts;
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) return reject(err);
      const keyBuf = Buffer.from(key, 'hex');
      if (keyBuf.length !== derivedKey.length) return resolve(false);
      resolve(crypto.timingSafeEqual(keyBuf, derivedKey));
    });
  });
}

const REDIS_URL = process.env.REDIS_URL || process.env.RENDER_KEY_VALUE_URL;
if (!REDIS_URL) {
  console.error('FATAL: No REDIS_URL / RENDER_KEY_VALUE_URL environment variable set.');
  process.exit(1);
}
const redis = new Redis(REDIS_URL);
redis.on('error', (err) => { console.error('Redis connection error:', err.message); });

// ============ Data key whitelist (existing dashboard data) ============
const ALLOWED_KEYS = new Set([
  'injury-reports',            // Injury Reports + OSHA 300 log (People tab)
  'labor-weeks',
  'ldEstimateClients',
  'labor-employee-rates',
  'labor-last-admin-gross',
  'fleet-trucks',
  'fleet-maintenance-logs',
  'paperwork-signed-records',
  'digital-work-packages',
  'work-package-documents',
  'attendance-records',
  'paperwork-uploads',
  'paperwork-job-archive',
  'compliance-business-authorizations',
  'compliance-truck-dot-inspections',
  'compliance-truck-safety-incidents',
  'compliance-truck-violations',
  'compliance-drivers',
  'compliance-esign-requests',
  'compliance-roadtest-tasks',
  'compliance-pretrip-inspections',
  'compliance-coi-list',
  'settings-config-files',
  'settings-handoff-guide',
  'mail-marketing-list',
  'mail-apartment-outreach',
  'mail-storage-outreach',
  'mail-realestate-outreach',
  'mail-propmgmt-outreach',
  'mail-seniorliving-outreach',
  'mail-neighborhoods',
  'mail-neighborhood-visits',
  'mail-marketing-materials',
  'hiring-interviews',
  'hiring-interview-materials',
  'mail-mailed-history',
  'square-tip-allocations',
  'square-tip-paid-weeks',
  'roster-manual-additions',
  'materials-items',
  'materials-checkouts',
  'materials-receivings',
  'compliance-eod-inspections',
  'damage-claims',
  'junk-removal-jobs',
  'moving-damage-reports',
  'manager-review-items',
  'truck-condition-acks',
  'financial-state-tax-records',
  'monthly-financials',
  'hourly-rate-history',
  'extra-pay-manual',
  'wingman-questions',
  'wingman-ratings',
  'captain-questions',
  'captain-ratings',
  'wingman-tasks',
  'materials-checkins',
  'wingman-review-skips',
  'google-review-allocations',
  'weight-tickets',
  'weight-ticket-trucks',
  'job-closeouts',              // jobs closed out in Manager Review as created by mistake
  'weight-ticket-truck-drivers',
  'expense-claims',
  'crew-loans',                 // short-term loans requested in My Money (Owner only)
  'company-store-orders',       // Company Store (Printful) orders from the HUNK Portal (Owner only)
  'time-off-requests',
  'damage-claim-crew-acks',
  'hiring-documents',
  'hiring-candidates',
  'hiring-reveal-log',
  'ops-manager-metrics-monthly-locks',
  'ops-manager-scorecards',         // Ops Manager weekly scorecard (goal set & review)
  'ops-manager-scripts'             // client call scripts -- everyone can read, only the Owner can change
]);
const ALLOWED_KEY_PREFIXES = ['injury-file-', 'wp-doc-file-', 'interview-material-doc-', 'expense-receipt-photo-', 'weight-ticket-photo-', 'fleet-invoice-', 'paperwork-job-link-', 'paperwork-upload-', 'compliance-doc-', 'settings-config-doc-', 'marketing-material-doc-', 'compliance-pti-photo-', 'compliance-eod-photo-', 'damage-claim-photo-', 'junk-removal-photo-', 'moving-photo-', 'junk-removal-invoice-', 'hiring-doc-file-', 'hiring-signature-'];

function isAllowedKey(key) {
  if (ALLOWED_KEYS.has(key)) return true;
  return ALLOWED_KEY_PREFIXES.some(prefix => key.startsWith(prefix));
}

// ============ GitHub webhook: auto-archive source snapshots ============
// Fires on every push to the repo's default branch. If index.html or
// server/index.js changed, fetches that exact commit's version and stores
// it in the same in-app "Dashboard Source Code" archive the manual upload
// panel writes to (settings-config-files / settings-config-doc-*), so a
// snapshot lands there automatically without a second manual upload step.
// Configured on GitHub's side under Repo Settings > Webhooks, pointed at
// this endpoint, with the shared secret set as GITHUB_WEBHOOK_SECRET here.
const GITHUB_WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET;
const CONFIG_SNAPSHOT_TARGETS = [
  { path: 'index.html', fileType: 'html', mimeType: 'text/html' },
  { path: 'server/index.js', fileType: 'server', mimeType: 'text/javascript' }
];

// GitHub already keeps every version of these files, so the in-app archive
// only needs the latest few: older snapshots are deleted after each new one
// (and once at startup). Each index.html copy is ~3 MB in the data store --
// keeping every push filled most of the database.
const CONFIG_SNAPSHOTS_KEEP_PER_TYPE = 3;
async function pruneConfigSnapshots() {
  const files = JSON.parse(await redis.get('settings-config-files') || '[]');
  const byType = {};
  // Only the source-code copies (Dashboard / Backend) are trimmed; anything
  // saved under "Other" is left alone.
  const keep = new Set(files.filter(f => f.fileType !== 'html' && f.fileType !== 'server').map(f => f.id)), drop = [];
  files.forEach(f => { if (f.fileType === 'html' || f.fileType === 'server') (byType[f.fileType] = byType[f.fileType] || []).push(f); });
  Object.values(byType).forEach(list => {
    list.sort((a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')));
    list.forEach((f, i) => (i < CONFIG_SNAPSHOTS_KEEP_PER_TYPE ? keep.add(f.id) : drop.push(f)));
  });
  // Also catch snapshot blobs no longer listed at all (orphans).
  const listed = new Set(files.map(f => f.id));
  const orphans = [];
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'settings-config-doc-*', 'COUNT', 500);
    cursor = next;
    keys.forEach(k => { const id = k.slice('settings-config-doc-'.length); if (!listed.has(id)) orphans.push(k); });
  } while (cursor !== '0');
  const toDelete = [...drop.map(f => 'settings-config-doc-' + f.id), ...orphans];
  for (let i = 0; i < toDelete.length; i += 100) await redis.del(...toDelete.slice(i, i + 100));
  if (drop.length) await redis.set('settings-config-files', JSON.stringify(files.filter(f => keep.has(f.id))));
  if (toDelete.length) console.log(`[config-snapshots] removed ${toDelete.length} old source snapshot(s); kept ${keep.size} file(s)`);
  return toDelete.length;
}
setTimeout(() => { pruneConfigSnapshots().catch(err => console.error('Snapshot cleanup failed:', err.message)); }, 15000);
// Who has Admin vs User dashboard logins (emails only, never passwords).
setTimeout(async () => {
  try {
    const users = await getUsers();
    const admins = Object.entries(users).filter(([, u]) => u && u.role === 'admin').map(([e]) => e);
    const others = Object.entries(users).filter(([, u]) => !u || u.role !== 'admin').map(([e]) => e);
    console.log(`[users] admin logins (${admins.length}): ${admins.join(', ') || '(none)'}`);
    console.log(`[users] user logins (${others.length}): ${others.join(', ') || '(none)'}`);
  } catch (err) { console.error('User list log failed:', err.message); }
}, 8000);

function verifyGithubSignature(req) {
  if (!GITHUB_WEBHOOK_SECRET || !req.rawBody) return false;
  const signature = req.headers['x-hub-signature-256'];
  if (typeof signature !== 'string' || !signature.startsWith('sha256=')) return false;
  const hmac = crypto.createHmac('sha256', GITHUB_WEBHOOK_SECRET);
  const digest = 'sha256=' + hmac.update(req.rawBody).digest('hex');
  const sigBuf = Buffer.from(signature);
  const digestBuf = Buffer.from(digest);
  if (sigBuf.length !== digestBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, digestBuf);
}

app.post('/api/github-webhook', async (req, res) => {
  // Respond immediately -- GitHub expects a fast response and will flag the
  // webhook as unhealthy otherwise, regardless of whether there's anything
  // in this particular push worth snapshotting.
  res.json({ ok: true });

  if (!verifyGithubSignature(req)) {
    console.error('GitHub webhook: invalid or missing signature, ignoring.');
    return;
  }
  if (req.headers['x-github-event'] !== 'push') return;

  const payload = req.body || {};
  const commit = payload.head_commit;
  const repoFullName = payload.repository && payload.repository.full_name;
  const defaultBranch = payload.repository && payload.repository.default_branch;
  if (!commit || !repoFullName) return; // e.g. a branch deletion push has no head_commit
  if (defaultBranch && payload.ref !== `refs/heads/${defaultBranch}`) return; // ignore pushes to other branches

  const changedFiles = new Set([...(commit.added || []), ...(commit.modified || [])]);

  for (const target of CONFIG_SNAPSHOT_TARGETS) {
    if (!changedFiles.has(target.path)) continue;
    try {
      const rawUrl = `https://raw.githubusercontent.com/${repoFullName}/${commit.id}/${target.path}`;
      const fileRes = await fetch(rawUrl);
      if (!fileRes.ok) {
        console.error(`GitHub webhook: could not fetch ${target.path} at ${commit.id}, status ${fileRes.status}`);
        continue;
      }
      const content = await fileRes.text();
      const dataUri = `data:${target.mimeType};base64,${Buffer.from(content, 'utf-8').toString('base64')}`;

      const fileId = 'config_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
      await redis.set('settings-config-doc-' + fileId, JSON.stringify(dataUri));

      const filesRaw = await redis.get('settings-config-files');
      const files = filesRaw ? JSON.parse(filesRaw) : [];
      const shortSha = commit.id.slice(0, 7);
      const commitMessage = (commit.message || '').split('\n')[0].slice(0, 200);
      files.push({
        id: fileId,
        fileType: target.fileType,
        fileName: target.path.split('/').pop(),
        notes: `Auto-saved from GitHub commit ${shortSha}${commitMessage ? ': ' + commitMessage : ''}`,
        uploadedAt: commit.timestamp || new Date().toISOString()
      });
      await redis.set('settings-config-files', JSON.stringify(files));
      console.log(`GitHub webhook: saved ${target.path} snapshot from commit ${shortSha}`);
      await pruneConfigSnapshots();
    } catch (err) {
      console.error(`GitHub webhook: failed to snapshot ${target.path}:`, err.message);
    }
  }
});

// ============ Auth: user accounts (stored separately, never exposed via /api/data) ============
// ======================================================================
// LOCATION PROFILE -- everything that ties this server to one College
// Hunks location. Each value can be set in Render (Environment) with the
// LOCATION_* name shown; otherwise the default here is used. The matching
// block for the dashboard is window.LOCATION_PROFILE at the top of
// index.html.
// ======================================================================
const LOCATION = {
  name: process.env.LOCATION_NAME || 'College Hunks Augusta',
  // Name searched on Google Maps to find this location's listing, and the
  // word the right Business Profile listing's title contains.
  googleListingQuery: process.env.LOCATION_GOOGLE_LISTING_QUERY || 'College Hunks Hauling Junk and Moving Augusta',
  googleListingMatch: process.env.LOCATION_GOOGLE_LISTING_MATCH || 'Augusta',
  officeLat: Number(process.env.LOCATION_OFFICE_LAT) || 33.5506581,
  officeLng: Number(process.env.LOCATION_OFFICE_LNG) || -82.1236477,
  // Local time zone: decides what "today" is for weight tickets, Google
  // review dates and similar.
  timeZone: process.env.LOCATION_TIME_ZONE || 'America/New_York',
  // First logins created on a brand-new install (owner as admin).
  initialAdminEmail: process.env.LOCATION_INITIAL_ADMIN_EMAIL || 'aaron.henson@chhj.com',
  initialUserEmails: (process.env.LOCATION_INITIAL_USER_EMAILS || 'administrative.assistantaug@chhj.com').split(',').map(e => e.trim()).filter(Boolean),
  // Defaults offered until changed in Configuration.
  googleReviewLink: process.env.LOCATION_GOOGLE_REVIEW_LINK || 'https://g.page/r/CTsnaSA6YbvlEBM/review',
  completedPaperworkCc: process.env.LOCATION_COMPLETED_PAPERWORK_CC || 'administrative.assistantaug@chhj.com,aaron.henson@chhj.com',
  emailSignature: process.env.LOCATION_EMAIL_SIGNATURE || 'College Hunks Hauling Junk & Moving \u2013 Augusta'
};

const USERS_KEY = 'auth:users';
const SESSION_PREFIX = 'auth:session:';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

const SEED_USERS = [
  { email: LOCATION.initialAdminEmail, role: 'admin' },
  ...LOCATION.initialUserEmails.map(email => ({ email, role: 'user' }))
];
const TEMP_PASSWORD = 'Password123!';

// ============ Auth: per-driver SSN-last-4 login for Pre-Trip Inspections ============
// A completely separate, narrowly-scoped credential path -- deliberately NOT
// part of the regular auth:users system. A driver session token only ever
// satisfies requireDriverAuth (below), never the regular requireAuth used by
// every other endpoint, so this can never reach payroll, fleet financials,
// or anything else even if it's passed around loosely.
//
// DRIVER_AUTH_LOOKUP_KEY holds { [last4]: employeeName }, rebuilt automatically
// from two sources every time either one is saved (see the labor-weeks and
// compliance-drivers write handlers below): the most recent payroll week's
// employee list (for the SSN data) crossed against compliance-drivers (for
// who is actually checkmarked as a driver on the Compliance tile). Being on
// payroll alone is never enough -- an office employee never gets Driver
// Portal access just by having last-4 SSN data on file. It is NOT in
// ALLOWED_KEYS, so it has no HTTP-reachable read or write path at all -- not
// even for an admin -- it only exists for this file's own login-time lookup.
// Turnover and role changes are both handled naturally: someone who drops
// off the last two weeks' payroll, or gets unchecked as a driver, simply
// isn't in the lookup rebuilt from either change, with no separate
// deprovisioning step needed.
const DRIVER_AUTH_LOOKUP_KEY = 'driver-auth-lookup';
const DRIVER_SESSION_PREFIX = 'auth:driver-session:';
// Wingman Portal access: same last-4-of-SSN login, same payroll source,
// but for everyone on the last two payroll weeks who is NOT checkmarked as an
// active driver. Kept in its own lookup key and its own session namespace,
// so a wingman session can never satisfy requireDriverAuth (and vice
// versa) -- the only crossover is requireDriverOrTaskWingman below, which
// lets a wingman act on a Captain's behalf strictly for a task that
// Captain assigned them.
const WINGMAN_AUTH_LOOKUP_KEY = 'wingman-auth-lookup';
const WINGMAN_SESSION_PREFIX = 'auth:wingman-session:';
const DRIVER_SESSION_TTL_SECONDS = 60 * 60 * 16; // 16 hours -- a work shift

// Last 4 of SSN for manually added employees, by name. Deliberately NOT an
// /api/data key -- it can only be written or cleared through the admin
// endpoints below, and the digits are never sent back to the dashboard.
const MANUAL_SSN_KEY = 'roster-manual-ssn';

// ============ Employee roles: Captain / Wingman checkboxes ============
// Set on the Employee Roster. These -- not "is a driver in Compliance" --
// decide HUNK Portal sign-in and who's in Captain vs Wingman scoring,
// reviews and metrics. Someone with nothing saved yet keeps the old
// behavior: an active driver is a Captain, everyone else a Wingman.
const EMPLOYEE_ROLES_KEY = 'employee-roles';   // { coreKey: { name, captain, wingman } }
async function loadRoleRules() {
  const [rolesRaw, driversRaw] = await Promise.all([redis.get(EMPLOYEE_ROLES_KEY), redis.get('compliance-drivers')]);
  const roles = JSON.parse(rolesRaw || '{}');
  const driverKeys = new Set(JSON.parse(driversRaw || '[]').filter(d => d && d.active).map(d => nameCoreKey(d.employeeName)));
  const saved = name => roles[nameCoreKey(name)];
  return {
    roles, driverKeys,
    isDriver: name => driverKeys.has(nameCoreKey(name)),
    isCaptain: name => { const r = saved(name); return r ? !!r.captain : driverKeys.has(nameCoreKey(name)); },
    isWingman: name => { const r = saved(name); return r ? !!r.wingman : !driverKeys.has(nameCoreKey(name)); }
  };
}
// Ratings for anyone not marked Wingman are left out of Wingman scoring
// (replaces "leave out active drivers"). Keys use nameDedupKey, as before.
async function fetchNotWingmanKeys() {
  const rules = await loadRoleRules();
  const [weeksRaw, manualRaw, driversRaw] = await Promise.all([redis.get('labor-weeks'), redis.get('roster-manual-additions'), redis.get('compliance-drivers')]);
  const names = new Set([...computeRosterNames(JSON.parse(weeksRaw || '[]'), JSON.parse(manualRaw || '[]')), ...JSON.parse(driversRaw || '[]').map(d => d.employeeName)]);
  return new Set([...names].filter(n => n && !rules.isWingman(n)).map(nameDedupKey));
}
// Everyone marked Captain (roster + Compliance drivers) -- who Captain
// Metrics scores (replaces "active drivers").
async function fetchCaptainNames() {
  const rules = await loadRoleRules();
  const [weeksRaw, manualRaw, driversRaw] = await Promise.all([redis.get('labor-weeks'), redis.get('roster-manual-additions'), redis.get('compliance-drivers')]);
  const names = new Set([...computeRosterNames(JSON.parse(weeksRaw || '[]'), JSON.parse(manualRaw || '[]')), ...JSON.parse(driversRaw || '[]').map(d => d.employeeName)]);
  return [...names].filter(n => n && rules.isCaptain(n));
}

async function rebuildDriverAuthLookup() {
  try {
    const [weeksRaw, driversRaw] = await Promise.all([
      redis.get('labor-weeks'),
      redis.get('compliance-drivers')
    ]);
    const weeks = weeksRaw ? JSON.parse(weeksRaw) : [];
    await loadRosterRemoved(weeks);
    const compDrivers = driversRaw ? JSON.parse(driversRaw) : [];
    // Only names actively checkmarked as a driver on the Compliance tile --
    // an office employee who happens to be on payroll never gets Driver
    // Portal access just by having last-4 SSN data on file.
    const activeDriverNames = new Set(compDrivers.filter(d => d && d.active).map(d => d.employeeName));
    // Driver Tools vs Wingman Tools follows the Captain checkbox (Employee Roster).
    const roleRules = await loadRoleRules();

    // The two most recent payroll weeks -- the same window the employee
    // roster uses -- so someone who took an unpaid week off (and so isn't
    // on the latest export) can still sign in. Older week first, so the
    // latest week's data wins wherever the two disagree.
    const recentTwo = weeks.slice().sort((a, b) => (b.weekStart || '').localeCompare(a.weekStart || '')).slice(0, 2);
    const employees = recentTwo.slice().reverse().flatMap(w => w.employees || []);
    const lookup = {};
    const wingmanLookup = {};
    employees.forEach(e => {
      if (!(e && e.name && e.ssnLast4 && /^\d{4}$/.test(e.ssnLast4))) return;
      if (isRosterRemoved(e.name)) return;   // terminated: no sign-in
      // A given last-4 maps to exactly one person and one portal.
      delete lookup[e.ssnLast4];
      delete wingmanLookup[e.ssnLast4];
      if (roleRules.isCaptain(e.name)) lookup[e.ssnLast4] = e.name;
      else wingmanLookup[e.ssnLast4] = e.name;
    });
    // Manually added employees (Roster Additions -- brand-new hires not on
    // a payroll report yet) with a last-4 entered get access too, as long
    // as payroll doesn't already have them and the digits aren't already
    // someone else's. Once they appear on payroll, payroll takes over and
    // their manual entry is dropped (see the roster reconciliation).
    try {
      const [manualRaw, manualSsnRaw] = await Promise.all([redis.get('roster-manual-additions'), redis.get(MANUAL_SSN_KEY)]);
      const manualNames = manualRaw ? JSON.parse(manualRaw) : [];
      const manualSsn = manualSsnRaw ? JSON.parse(manualSsnRaw) : {};
      const onManualList = new Set(manualNames.map(n => nameCoreKey(n)));
      const onPayroll = new Set(employees.filter(e => e && e.name).map(e => nameCoreKey(e.name)));
      let pruned = false;
      Object.keys(manualSsn).forEach(name => {
        // Removed from the list, or now on payroll: forget the manual digits.
        if (!onManualList.has(nameCoreKey(name)) || onPayroll.has(nameCoreKey(name))) { delete manualSsn[name]; pruned = true; return; }
        const last4 = manualSsn[name];
        if (!/^\d{4}$/.test(last4) || lookup[last4] || wingmanLookup[last4] || isRosterRemoved(name)) return;
        if (roleRules.isCaptain(name)) lookup[last4] = name; else wingmanLookup[last4] = name;
      });
      if (pruned) await redis.set(MANUAL_SSN_KEY, JSON.stringify(manualSsn));
    } catch (err) {
      console.error('Manual employee access step failed:', err.message);
    }

    // TEMPORARY diagnostic logging -- names and counts only, never SSN
    // digits -- to pinpoint exactly where a specific person's access is
    // coming from. Safe to remove once the current issue is resolved.
    console.log('[driver-auth-lookup] payroll weeks used:', recentTwo.map(w => w.weekStart).join(', ') || '(none)');
    console.log('[driver-auth-lookup] payroll employee names:', employees.map(e => e && e.name).filter(Boolean));
    console.log('[driver-auth-lookup] checkmarked active driver names:', [...activeDriverNames]);
    console.log('[driver-auth-lookup] final lookup names:', Object.values(lookup));
    await redis.set(DRIVER_AUTH_LOOKUP_KEY, JSON.stringify(lookup));
    await redis.set(WINGMAN_AUTH_LOOKUP_KEY, JSON.stringify(wingmanLookup));
  } catch (err) {
    console.error('Driver auth lookup rebuild failed:', err.message);
  }
}

// ---- App access for manually added employees ----
// Which manually added names have a last-4 on file (names only, never digits).
app.get('/api/admin/manual-employee-access', requireAuth, requireAdmin, async (req, res) => {
  try {
    const raw = await redis.get(MANUAL_SSN_KEY);
    res.json({ names: Object.keys(raw ? JSON.parse(raw) : {}) });
  } catch (err) {
    res.status(500).json({ error: 'Could not load.' });
  }
});

app.post('/api/admin/manual-employee-access', requireAuth, requireAdmin, async (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  const last4 = String((req.body && req.body.last4) || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required.' });
  if (!/^\d{4}$/.test(last4)) return res.status(400).json({ error: 'Enter exactly 4 digits.' });
  try {
    const [manualRaw, ssnRaw, weeksRaw] = await Promise.all([redis.get('roster-manual-additions'), redis.get(MANUAL_SSN_KEY), redis.get('labor-weeks')]);
    const manualNames = manualRaw ? JSON.parse(manualRaw) : [];
    const listed = manualNames.find(n => nameCoreKey(n) === nameCoreKey(name));
    if (!listed) return res.status(400).json({ error: 'Add the name to Roster Additions first.' });
    const manualSsn = ssnRaw ? JSON.parse(ssnRaw) : {};
    // The same 4 digits can only sign in one person.
    const weeks = weeksRaw ? JSON.parse(weeksRaw) : [];
    const recent = weeks.slice().sort((a, b) => (b.weekStart || '').localeCompare(a.weekStart || '')).slice(0, 2).flatMap(w => w.employees || []);
    const payrollHolder = recent.find(e => e && e.ssnLast4 === last4 && nameCoreKey(e.name || '') !== nameCoreKey(listed));
    const manualHolder = Object.keys(manualSsn).find(n => manualSsn[n] === last4 && nameCoreKey(n) !== nameCoreKey(listed));
    if (payrollHolder || manualHolder) {
      return res.status(409).json({ error: `Those 4 digits already belong to ${payrollHolder ? payrollHolder.name : manualHolder} \u2014 double-check them.` });
    }
    Object.keys(manualSsn).forEach(n => { if (nameCoreKey(n) === nameCoreKey(listed)) delete manualSsn[n]; });
    manualSsn[listed] = last4;
    await redis.set(MANUAL_SSN_KEY, JSON.stringify(manualSsn));
    await rebuildDriverAuthLookup();
    console.log(`[manual-employee-access] app access set for ${listed}`);
    res.json({ ok: true, name: listed });
  } catch (err) {
    console.error('Manual employee access save failed:', err.message);
    res.status(500).json({ error: 'Could not save.' });
  }
});

app.delete('/api/admin/manual-employee-access', requireAuth, requireAdmin, async (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  try {
    const raw = await redis.get(MANUAL_SSN_KEY);
    const manualSsn = raw ? JSON.parse(raw) : {};
    Object.keys(manualSsn).forEach(n => { if (nameCoreKey(n) === nameCoreKey(name)) delete manualSsn[n]; });
    await redis.set(MANUAL_SSN_KEY, JSON.stringify(manualSsn));
    await rebuildDriverAuthLookup();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not remove.' });
  }
});

async function ensureUsersSeeded() {
  try {
    const raw = await redis.get(USERS_KEY);
    let users = raw ? JSON.parse(raw) : {};
    let changed = false;
    for (const seed of SEED_USERS) {
      if (!users[seed.email]) {
        const passwordHash = await hashPassword(TEMP_PASSWORD);
        users[seed.email] = { passwordHash, mustReset: true, role: seed.role };
        changed = true;
      } else if (!users[seed.email].role) {
        // Migrate accounts created before roles existed.
        users[seed.email].role = seed.role;
        changed = true;
      }
    }
    if (changed) {
      await redis.set(USERS_KEY, JSON.stringify(users));
      console.log('Seeded/migrated default user accounts.');
    }
  } catch (err) {
    console.error('User seeding failed:', err.message);
  }
}

async function getUsers() {
  const raw = await redis.get(USERS_KEY);
  return raw ? JSON.parse(raw) : {};
}
async function saveUsers(users) {
  await redis.set(USERS_KEY, JSON.stringify(users));
}

// Simple in-memory rate limiting for login attempts (per IP).
const loginAttempts = new Map(); // ip -> [timestamps]
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
function isRateLimited(ip) {
  const now = Date.now();
  const attempts = (loginAttempts.get(ip) || []).filter(t => now - t < LOGIN_WINDOW_MS);
  loginAttempts.set(ip, attempts);
  return attempts.length >= LOGIN_MAX_ATTEMPTS;
}
function recordLoginAttempt(ip) {
  const attempts = loginAttempts.get(ip) || [];
  attempts.push(Date.now());
  loginAttempts.set(ip, attempts);
}

app.post('/api/login', async (req, res) => {
  const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many login attempts. Try again in a few minutes.' });
  }
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }
  try {
    const users = await getUsers();
    const user = users[email.toLowerCase().trim()];
    recordLoginAttempt(ip);
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    const match = await verifyPassword(password, user.passwordHash);
    if (!match) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    await redis.set(SESSION_PREFIX + token, email.toLowerCase().trim(), 'EX', SESSION_TTL_SECONDS);
    res.json({ token, mustReset: !!user.mustReset, role: user.role || 'user' });
  } catch (err) {
    console.error('Login failed:', err.message);
    res.status(500).json({ error: 'Login failed.' });
  }
});

app.post('/api/change-password', async (req, res) => {
  const { token, newPassword } = req.body || {};
  if (!token || !newPassword) {
    return res.status(400).json({ error: 'Token and new password are required.' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  }
  try {
    const email = await redis.get(SESSION_PREFIX + token);
    if (!email) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const users = await getUsers();
    if (!users[email]) return res.status(401).json({ error: 'Account not found.' });
    users[email].passwordHash = await hashPassword(newPassword);
    users[email].mustReset = false;
    await saveUsers(users);
    res.json({ ok: true });
  } catch (err) {
    console.error('Password change failed:', err.message);
    res.status(500).json({ error: 'Password change failed.' });
  }
});

app.post('/api/logout', async (req, res) => {
  const { token } = req.body || {};
  if (token) {
    try { await redis.del(SESSION_PREFIX + token); } catch (err) { console.error('Logout failed:', err.message); }
  }
  res.json({ ok: true });
});

// ============ Auth middleware: require a valid session for all data routes ============
async function requireAuth(req, res, next) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const email = await redis.get(SESSION_PREFIX + token);
    if (!email) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    req.userEmail = email;
    next();
  } catch (err) {
    console.error('Auth check failed:', err.message);
    res.status(500).json({ error: 'Auth check failed.' });
  }
}

async function requireAdmin(req, res, next) {
  try {
    const users = await getUsers();
    const user = users[req.userEmail];
    if (!user || user.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required.' });
    }
    next();
  } catch (err) {
    console.error('Admin check failed:', err.message);
    res.status(500).json({ error: 'Admin check failed.' });
  }
}

// ============ Driver access: shared-code login, deliberately isolated ============
app.post('/api/driver-login', async (req, res) => {
  const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  }
  const last4 = ((req.body || {}).last4 || '').toString().trim();
  if (!/^\d{4}$/.test(last4)) {
    return res.status(400).json({ error: 'Enter the last 4 digits of your SSN.' });
  }
  try {
    recordLoginAttempt(ip);
    const [raw, wingmanRaw] = await Promise.all([
      redis.get(DRIVER_AUTH_LOOKUP_KEY),
      redis.get(WINGMAN_AUTH_LOOKUP_KEY)
    ]);
    const lookup = raw ? JSON.parse(raw) : {};
    const wingmanLookup = wingmanRaw ? JSON.parse(wingmanRaw) : {};
    const driverName = lookup[last4];
    const token = crypto.randomBytes(32).toString('hex');
    if (driverName) {
      await redis.set(DRIVER_SESSION_PREFIX + token, driverName, 'EX', DRIVER_SESSION_TTL_SECONDS);
      return res.json({ token, driverName, role: 'captain' });
    }
    const wingmanName = wingmanLookup[last4];
    // Same generic message either way -- doesn't hint whether the digits
    // simply don't match anyone, so there's nothing to learn from a wrong guess.
    if (!wingmanName) {
      return res.status(401).json({ error: 'Those digits don\u2019t match anyone on file.' });
    }
    await redis.set(WINGMAN_SESSION_PREFIX + token, wingmanName, 'EX', DRIVER_SESSION_TTL_SECONDS);
    res.json({ token, driverName: wingmanName, role: 'wingman' });
  } catch (err) {
    console.error('Driver login failed:', err.message);
    res.status(500).json({ error: 'Login failed.' });
  }
});

app.post('/api/driver-logout', async (req, res) => {
  const { token } = req.body || {};
  if (token) {
    try { await redis.del(DRIVER_SESSION_PREFIX + token, WINGMAN_SESSION_PREFIX + token); } catch (err) { console.error('Driver logout failed:', err.message); }
  }
  res.json({ ok: true });
});

// Only ever satisfied by a driver-session token -- a driver token never
// satisfies requireAuth above (different Redis key namespace entirely), so
// it cannot be used against any other endpoint in this file. The session
// value is the specific driver's name (verified at login against payroll
// data), attached here so every downstream handler uses a server-verified
// identity instead of trusting whatever name a client happens to send.
async function requireDriverAuth(req, res, next) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const valid = await redis.get(DRIVER_SESSION_PREFIX + token);
    if (!valid || isRosterRemoved(valid)) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    req.driverName = valid;
    next();
  } catch (err) {
    console.error('Driver auth check failed:', err.message);
    res.status(500).json({ error: 'Auth check failed.' });
  }
}

// ============ Wingman Portal: auth, task delegation ============
async function requireWingmanAuth(req, res, next) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not logged in.' });
  try {
    const name = await redis.get(WINGMAN_SESSION_PREFIX + token);
    if (!name || isRosterRemoved(name)) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    req.wingmanName = name;
    next();
  } catch (err) {
    console.error('Wingman auth check failed:', err.message);
    res.status(500).json({ error: 'Auth check failed.' });
  }
}

const WINGMAN_TASKS_KEY = 'wingman-tasks';
const WINGMAN_TASK_TYPES = {
  'pretrip': 'Pre-Trip Inspection',
  'materials-checkout': 'Material Checkout',
  'eod': 'End of Day Inspection',
  'materials-checkin': 'Material Checkin',
  'moving-preexisting': 'Pre-Existing Damage Photos',
  'moving-caused': 'Crew-Caused Damage Photos'
};
// Today in Augusta (Eastern) -- the same day the phones stamp on checkouts
// and inspections. (UTC was already "tomorrow" from 8 PM.)
function todayIsoDate() { return easternDateFromMs(Date.now()); }
// Moving photo tasks: which photo category each one covers.
const MOVING_TASK_CATEGORY = { 'moving-preexisting': 'preexisting', 'moving-caused': 'caused' };

async function loadWingmanTasks() {
  const raw = await redis.get(WINGMAN_TASKS_KEY);
  return raw ? JSON.parse(raw) : [];
}
async function completeWingmanTask(taskId, completedBy) {
  const tasks = await loadWingmanTasks();
  const task = tasks.find(t => t.id === taskId);
  if (!task || task.status !== 'open') return;
  task.status = 'completed';
  task.completedAt = new Date().toISOString();
  task.completedBy = completedBy;
  await redis.set(WINGMAN_TASKS_KEY, JSON.stringify(tasks));
}

// Accepts either a normal Captain session, or a wingman session acting
// on an open task a Captain assigned them (identified by the
// X-Wingman-Task-Id header). In the wingman case, req.driverName is set
// to the assigning Captain -- so the record lands exactly where the
// Captain's own submission would, and Captain Metrics, PTI/EOD
// compliance and the Materials reconciliation all work unchanged -- and
// req.actingWingmanName records who actually did it. allowedTypes limits
// which task types may use the endpoint (null = any open task, for the
// read-only lookups the forms need). completesType, when the task is of
// that type, marks it complete once the endpoint responds successfully.
function requireDriverOrTaskWingman(allowedTypes, completesType, opts) {
  opts = opts || {};
  return async (req, res, next) => {
    const authHeader = req.headers['authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Not logged in.' });
    try {
      const driverName = await redis.get(DRIVER_SESSION_PREFIX + token);
      if (driverName && !isRosterRemoved(driverName)) { req.driverName = driverName; return next(); }
      const wingmanName0 = await redis.get(WINGMAN_SESSION_PREFIX + token);
      const wingmanName = wingmanName0 && !isRosterRemoved(wingmanName0) ? wingmanName0 : null;
      if (!wingmanName) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
      const taskId = String(req.headers['x-wingman-task-id'] || '');
      if (!taskId) return res.status(403).json({ error: 'This needs a task assigned to you by a Captain.' });
      const tasks = await loadWingmanTasks();
      const task = tasks.find(t => t.id === taskId);
      // Same-day changes: a wingman may come back to a task he finished
      // today (e.g. to add TV boxes he forgot to check out).
      const sameDayDone = opts.allowDoneToday && task && task.status === 'completed' && task.date === todayIsoDate();
      if (!task || (task.status !== 'open' && !sameDayDone) || nameDedupKey(task.wingmanName) !== nameDedupKey(wingmanName)) {
        return res.status(403).json({ error: 'That task is no longer assigned to you.' });
      }
      if (allowedTypes && !allowedTypes.includes(task.type)) {
        return res.status(403).json({ error: 'That task doesn\u2019t cover this.' });
      }
      req.driverName = task.captainName;
      req.actingWingmanName = wingmanName;
      req.wingmanTask = task;
      if (completesType && task.type === completesType) {
        res.on('finish', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            completeWingmanTask(task.id, wingmanName).catch(err => console.error('Wingman task completion failed:', err.message));
          }
        });
      }
      next();
    } catch (err) {
      console.error('Driver/wingman auth check failed:', err.message);
      res.status(500).json({ error: 'Auth check failed.' });
    }
  };
}

// Minimal truck list for the driver-facing form -- name only, nothing else
// from the fleet record (no VIN, purchase price, etc.).
app.get('/api/driver/trucks', requireDriverOrTaskWingman(null), async (req, res) => {
  try {
    const raw = await redis.get('fleet-trucks');
    const trucks = raw ? JSON.parse(raw) : [];
    // isDiesel / isJunk decide which extra Pre-Trip questions a truck gets.
    // Personal vehicles (tracked in Fleet Maintenance) never show for crews.
    res.json({ trucks: trucks.filter(t => !t.isPersonal).map(t => ({ id: t.id, nickname: t.nickname, isDiesel: !!t.isDiesel, isJunk: !!t.isJunk })) });
  } catch (err) {
    console.error('Driver truck list failed:', err.message);
    res.status(500).json({ error: 'Could not load trucks.' });
  }
});

// Read-only view of a truck's Registration and Insurance Card, for drivers
// who need to show proof in the field. Uses the exact same storage keys the
// admin-side Insurance section writes to (compliance-doc-truck-<id>-<type>)
// -- there's only ever one copy of each document, drivers just get a
// read-only window into it. No write access from this endpoint.
app.get('/api/driver/truck-docs/:truckId', requireDriverAuth, async (req, res) => {
  const truckId = req.params.truckId;
  if (!truckId) return res.status(400).json({ error: 'Truck ID is required.' });
  try {
    const [regRaw, insRaw] = await Promise.all([
      redis.get(`compliance-doc-truck-${truckId}-registration`),
      redis.get(`compliance-doc-truck-${truckId}-insuranceCard`)
    ]);
    res.json({
      registration: regRaw ? JSON.parse(regRaw) : null,
      insuranceCard: insRaw ? JSON.parse(insRaw) : null
    });
  } catch (err) {
    console.error('Driver truck-docs fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load truck documents.' });
  }
});

// Same name list as the staff /api/roster endpoint (most recent ADP payroll
// week), just reachable via the driver-scoped session instead of a regular
// staff login. Names only -- no pay, hours, or other payroll detail.
// This roster's only current consumer is the driver app's wingman-
// selection dropdown (who to rate after an EOD inspection) -- active
// drivers (Captains) are excluded entirely, since a Captain who
// occasionally fills in as someone else's wingman on a slower day is
// never themselves evaluated as one.
app.get('/api/driver/roster', requireDriverAuth, async (req, res) => {
  try {
    const [weeksRaw, manualRaw, activeDriverKeys] = await Promise.all([
      redis.get('labor-weeks'),
      redis.get('roster-manual-additions'),
      fetchActiveDriverKeys()
    ]);
    const weeks = weeksRaw ? JSON.parse(weeksRaw) : [];
    const manualAdditions = manualRaw ? JSON.parse(manualRaw) : [];
    // Everyone except the Captain himself -- other drivers sometimes work as
    // a wingman, and leaving them off forced Captains to type names in.
    const me = nameCoreKey(req.driverName);
    const rules = await loadRoleRules();
    // Everyone checked as a Wingman on the Employee Roster, except himself.
    const names = computeRosterNames(weeks, manualAdditions).filter(n => nameCoreKey(n) !== me && rules.isWingman(n));
    res.json({ names, drivers: names.filter(n => rules.isCaptain(n)) });
  } catch (err) {
    console.error('Driver roster fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load roster.' });
  }
});

// The current Wingman Metrics questions -- read-only for drivers, who only
// need to see what's currently configured, never edit it. Only non-empty
// slots are meaningful; the frontend filters blanks before asking anything.
app.get('/api/driver/wingman-questions', requireDriverAuth, async (req, res) => {
  try {
    const raw = await redis.get('wingman-questions');
    const questions = raw ? JSON.parse(raw) : [];
    res.json({ questions });
  } catch (err) {
    console.error('Driver wingman questions fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load wingman questions.' });
  }
});

// One wingman's set of yes/no answers from a single Captain, for a single
// EOD inspection -- a Captain reviewing several wingmen submits one of
// these per wingman. captainName comes from the authenticated session, not
// the request body, so it can't be spoofed.
app.post('/api/driver/wingman-rating', requireDriverAuth, async (req, res) => {
  const { wingmanName, answers } = req.body || {};
  if (typeof wingmanName !== 'string' || !wingmanName.trim()) {
    return res.status(400).json({ error: 'wingmanName is required.' });
  }
  if (!Array.isArray(answers) || answers.length === 0 || answers.some(a => !a || typeof a.question !== 'string' || typeof a.answer !== 'boolean')) {
    return res.status(400).json({ error: 'answers must be a non-empty array of { question, answer }.' });
  }
  try {
    // Only people on the roster can be rated (no typed-in names).
    const [weeksRaw, manualRaw] = await Promise.all([redis.get('labor-weeks'), redis.get('roster-manual-additions')]);
    const roster = computeRosterNames(JSON.parse(weeksRaw || '[]'), JSON.parse(manualRaw || '[]'));
    const match = roster.find(n => nameCoreKey(n) === nameCoreKey(wingmanName));
    if (!match) return res.status(400).json({ error: 'Pick the wingman from the list. If he isn\u2019t on it, ask the office to add him to the Employee Roster.' });
    const raw = await redis.get('wingman-ratings');
    const ratings = raw ? JSON.parse(raw) : [];
    ratings.push({
      id: 'wr_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      captainName: req.driverName,
      wingmanName: match,
      date: new Date().toISOString().slice(0, 10),
      answers: answers.map(a => ({ question: String(a.question).slice(0, 300), answer: !!a.answer })),
      createdAt: new Date().toISOString()
    });
    await redis.set('wingman-ratings', JSON.stringify(ratings));
    res.json({ ok: true });
  } catch (err) {
    console.error('Wingman rating submission failed:', err.message);
    res.status(500).json({ error: 'Could not save that wingman review.' });
  }
});

// Wingman Metrics cleanup: reviews saved under a name that isn't on the
// roster (typed in before names had to be picked from the list).
async function wingmanRosterAndRatings() {
  const [weeksRaw, manualRaw, ratingsRaw] = await Promise.all([redis.get('labor-weeks'), redis.get('roster-manual-additions'), redis.get('wingman-ratings')]);
  return { roster: computeRosterNames(JSON.parse(weeksRaw || '[]'), JSON.parse(manualRaw || '[]')), ratings: JSON.parse(ratingsRaw || '[]') };
}
app.get('/api/admin/wingman-ratings/unrecognized', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { roster, ratings } = await wingmanRosterAndRatings();
    const known = new Set(roster.map(nameCoreKey)), groups = {};
    ratings.forEach(r => {
      if (known.has(nameCoreKey(r.wingmanName))) return;
      const g = groups[r.wingmanName] = groups[r.wingmanName] || { name: r.wingmanName, count: 0, captains: new Set(), dates: [] };
      g.count++; g.captains.add(r.captainName); g.dates.push(r.date);
    });
    res.json({ roster, names: Object.values(groups).map(g => ({ name: g.name, count: g.count, captains: [...g.captains], first: g.dates.sort()[0], last: g.dates.sort().slice(-1)[0] })) });
  } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/wingman-ratings/fix', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { from, to, remove } = req.body || {};
    const { roster, ratings } = await wingmanRosterAndRatings();
    if (!from) return res.status(400).json({ error: 'Which name?' });
    let kept = ratings, n = 0;
    if (remove) { kept = ratings.filter(r => { const hit = r.wingmanName === from; if (hit) n++; return !hit; }); }
    else {
      const target = roster.find(x => x === to);
      if (!target) return res.status(400).json({ error: 'Pick someone on the roster.' });
      ratings.forEach(r => { if (r.wingmanName === from) { r.wingmanName = target; r.renamedFrom = from; n++; } });
    }
    await redis.set('wingman-ratings', JSON.stringify(kept));
    console.log(`[wingman] ${remove ? 'removed' : 'reassigned'} ${n} review(s) for "${from}"${remove ? '' : ' -> ' + to} by ${req.userEmail || ''}`);
    res.json({ ok: true, changed: n });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

// Employee Roster: read / set the Captain and Wingman checkboxes.
app.get('/api/employee-roles', requireAuth, async (req, res) => {
  try {
    const rules = await loadRoleRules();
    const [weeksRaw, manualRaw] = await Promise.all([redis.get('labor-weeks'), redis.get('roster-manual-additions')]);
    const out = {};
    computeRosterNames(JSON.parse(weeksRaw || '[]'), JSON.parse(manualRaw || '[]')).forEach(n => {
      out[n] = { captain: rules.isCaptain(n), wingman: rules.isWingman(n), driver: rules.isDriver(n), saved: !!rules.roles[nameCoreKey(n)] };
    });
    res.json({ roles: out });
  } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/employee-roles', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { name, captain, wingman } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Name required.' });
    const roles = JSON.parse(await redis.get(EMPLOYEE_ROLES_KEY) || '{}');
    roles[nameCoreKey(name)] = { name: String(name).slice(0, 100), captain: !!captain, wingman: !!wingman, updatedAt: new Date().toISOString(), by: req.userEmail || '' };
    await redis.set(EMPLOYEE_ROLES_KEY, JSON.stringify(roles));
    await rebuildDriverAuthLookup();   // sign-in follows the Captain checkbox right away
    console.log(`[roles] ${name}: captain=${!!captain} wingman=${!!wingman} (by ${req.userEmail || ''})`);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});
// "Driving today?" -- a Wingman who is a Driver in Compliance (a backup
// driver) can open Driver Tools for the day. Not checked as a Captain, so
// it doesn't put him in Captain scoring.
app.get('/api/wingman/can-drive', requireWingmanAuth, async (req, res) => {
  try { res.json({ canDrive: (await loadRoleRules()).isDriver(req.wingmanName) }); } catch (err) { res.json({ canDrive: false }); }
});
app.post('/api/wingman/drive-today', requireWingmanAuth, async (req, res) => {
  try {
    if (!(await loadRoleRules()).isDriver(req.wingmanName)) return res.status(403).json({ error: 'You\u2019re not set up as a driver yet \u2014 ask the office.' });
    const token = crypto.randomBytes(32).toString('hex');
    await redis.set(DRIVER_SESSION_PREFIX + token, req.wingmanName, 'EX', DRIVER_SESSION_TTL_SECONDS);
    console.log(`[roles] ${req.wingmanName} opened Driver Tools for the day (backup driver)`);
    res.json({ token, driverName: req.wingmanName, role: 'captain' });
  } catch (err) { res.status(500).json({ error: 'Could not switch.' }); }
});

// ============ Required daily Wingman Review ============
// Once a Captain's End of Day Inspection is in, Wingman Review is a
// required step: the Driver Portal keeps sending him back to it until he
// has reviewed at least one wingman, or confirmed he worked alone that
// day. Keyed off his most recent End of Day in the last 18 hours (rather
// than a calendar date, since an evening End of Day can cross midnight
// UTC) -- so closing the app, a reload, or a dropped connection right
// after submitting can no longer lose the review.
const WINGMAN_REVIEW_WINDOW_MS = 18 * 60 * 60 * 1000;
const WINGMAN_REVIEW_LOOKBACK_MS = 16 * 60 * 60 * 1000; // reviews done earlier in the same shift still count
app.get('/api/driver/wingman-review-status', requireDriverAuth, async (req, res) => {
  try {
    const [qRaw, eodRaw, ratingsRaw, skipsRaw] = await Promise.all([
      redis.get('wingman-questions'),
      redis.get('compliance-eod-inspections'),
      redis.get('wingman-ratings'),
      redis.get('wingman-review-skips')
    ]);
    const questions = qRaw ? JSON.parse(qRaw) : [];
    const questionsConfigured = Array.isArray(questions) && questions.some(q => (q || '').trim());
    const eods = eodRaw ? JSON.parse(eodRaw) : [];
    const ratings = ratingsRaw ? JSON.parse(ratingsRaw) : [];
    const skips = skipsRaw ? JSON.parse(skipsRaw) : [];
    const now = Date.now();
    const latestEod = eods
      .filter(e => e.driverName === req.driverName && e.submittedAt && (now - Date.parse(e.submittedAt)) <= WINGMAN_REVIEW_WINDOW_MS)
      .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))[0];
    if (!latestEod) return res.json({ required: false, questionsConfigured, reviewedNames: [], declaredSolo: false });
    const since = new Date(Date.parse(latestEod.submittedAt) - WINGMAN_REVIEW_LOOKBACK_MS).toISOString();
    const reviewedNames = ratings.filter(r => r.captainName === req.driverName && (r.createdAt || '') >= since).map(r => r.wingmanName);
    const declaredSolo = skips.some(k => k.captainName === req.driverName && (k.createdAt || '') >= since);
    res.json({
      required: questionsConfigured && reviewedNames.length === 0 && !declaredSolo,
      questionsConfigured, reviewedNames, declaredSolo,
      eodSubmittedAt: latestEod.submittedAt
    });
  } catch (err) {
    console.error('Wingman review status failed:', err.message);
    res.status(500).json({ error: 'Could not check wingman review status.' });
  }
});

// A Captain confirming he had no wingman on any job that day -- the only
// way past a required Wingman Review without reviewing someone. Recorded
// so the office can see who's saying it, and how often.
app.post('/api/driver/wingman-review-solo', requireDriverAuth, async (req, res) => {
  try {
    const raw = await redis.get('wingman-review-skips');
    const skips = raw ? JSON.parse(raw) : [];
    skips.push({
      id: 'wrskip_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      captainName: req.driverName,
      date: todayIsoDate(),
      createdAt: new Date().toISOString()
    });
    await redis.set('wingman-review-skips', JSON.stringify(skips));
    res.json({ ok: true });
  } catch (err) {
    console.error('Wingman review solo declaration failed:', err.message);
    res.status(500).json({ error: 'Could not save that.' });
  }
});

// Full neighborhood catalog for the door-hanger route tool -- name, general
// area, and coordinates only (no addresses), nothing sensitive here so the
// full record is fine to expose.
app.get('/api/driver/neighborhoods', requireDriverAuth, async (req, res) => {
  try {
    const raw = await redis.get('mail-neighborhoods');
    const neighborhoods = raw ? JSON.parse(raw) : [];
    res.json({ neighborhoods });
  } catch (err) {
    console.error('Driver neighborhoods fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load neighborhoods.' });
  }
});

// Logs a door-hanger visit as a new entry in a growing history (mirrors the
// pre-trip inspection log pattern) rather than overwriting a single
// "last visited" field, so admins can see full coverage over time.
app.post('/api/driver/neighborhood-visit', requireDriverAuth, async (req, res) => {
  const { neighborhoodId, neighborhoodName } = req.body || {};
  const driverName = req.driverName;
  if (!neighborhoodId) {
    return res.status(400).json({ error: 'Neighborhood is required.' });
  }
  try {
    const raw = await redis.get('mail-neighborhood-visits');
    const visits = raw ? JSON.parse(raw) : [];
    visits.push({
      id: 'visit_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      neighborhoodId, neighborhoodName: neighborhoodName || '',
      driverName: String(driverName).slice(0, 100),
      date: new Date().toISOString().slice(0, 10),
      submittedAt: new Date().toISOString()
    });
    await redis.set('mail-neighborhood-visits', JSON.stringify(visits));
    res.json({ ok: true });
  } catch (err) {
    console.error('Neighborhood visit log failed:', err.message);
    res.status(500).json({ error: 'Could not log visit.' });
  }
});

app.post('/api/driver/pretrip', requireDriverOrTaskWingman(['pretrip'], 'pretrip'), async (req, res) => {
  const { truckId, truckNickname, date, odometer, checklist, additionalNotes, backPhoto } = req.body || {};
  const driverName = req.driverName;
  if (!truckId || !Array.isArray(checklist) || checklist.length === 0) {
    return res.status(400).json({ error: 'Truck and checklist are required.' });
  }
  if (!backPhoto || typeof backPhoto !== 'string' || !backPhoto.startsWith('data:image/')) {
    return res.status(400).json({ error: 'A photo of the back of the truck is required.' });
  }
  const inspectionDate = date || new Date().toISOString().slice(0, 10);
  try {
    // A Materials Checkout must be on file for this driver, for this same
    // date, before their Pre-Trip Inspection can be submitted. Enforced
    // here (not just in the UI) so it can't be bypassed by calling this
    // endpoint directly.
    const checkoutsRaw = await redis.get('materials-checkouts');
    const checkouts = checkoutsRaw ? JSON.parse(checkoutsRaw) : [];
    const hasCheckoutToday = checkouts.some(c => c.driverName === driverName && c.date === inspectionDate);
    if (!hasCheckoutToday) {
      return res.status(400).json({ error: 'Please complete a Materials Checkout for today before submitting your Pre-Trip Inspection.', requiresMaterialsCheckout: true });
    }

    const raw = await redis.get('compliance-pretrip-inspections');
    const records = raw ? JSON.parse(raw) : [];
    const hasDefect = checklist.some(c => c.status === 'defect');
    const id = 'pti_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
    // Stored as its own blob key (not inline on the record) so the main PTI
    // list stays lean -- same pattern as Completed Paperwork uploads.
    const backPhotoKey = 'compliance-pti-photo-' + id;
    await redis.set(backPhotoKey, JSON.stringify(backPhoto));
    records.push({
      id,
      truckId, truckNickname: truckNickname || '',
      driverName: String(driverName).slice(0, 100),
      date: inspectionDate,
      odometer: odometer || '',
      checklist,
      overallStatus: hasDefect ? 'defects' : 'ok',
      additionalNotes: (additionalNotes || '').slice(0, 2000),
      backPhotoKey,
      ...(req.actingWingmanName ? { completedByWingman: String(req.actingWingmanName).slice(0, 100) } : {}),
      submittedAt: new Date().toISOString()
    });
    await redis.set('compliance-pretrip-inspections', JSON.stringify(records));
    res.json({ ok: true });
  } catch (err) {
    console.error('Pre-trip submission failed:', err.message);
    res.status(500).json({ error: 'Could not submit inspection.' });
  }
});

// Materials list for the driver checkout form -- item identity only (number
// and description), never price or minimum-quantity, which are internal
// inventory-management fields with no reason to be driver-visible.
app.get('/api/driver/materials-items', requireDriverOrTaskWingman(null), async (req, res) => {
  try {
    const raw = await redis.get('materials-items');
    const items = raw ? JSON.parse(raw) : [];
    res.json({ items: items.map(i => ({ id: i.id, supplierItemNumber: i.supplierItemNumber, description: i.description, nickname: i.nickname })) });
  } catch (err) {
    console.error('Driver materials list failed:', err.message);
    res.status(500).json({ error: 'Could not load materials.' });
  }
});

// The authenticated driver's own jobs scheduled for today -- powers the
// Materials Checkout job dropdown in Pre-Trip Inspection, so a Captain
// with more than one job that day can tie each checkout to the correct
// one instead of typing job numbers freehand (which used to double-count
// the full quantity against every job typed, rather than splitting it).
app.get('/api/driver/today-jobs', requireDriverOrTaskWingman(null), async (req, res) => {
  try {
    const archiveRaw = await redis.get(JOB_ARCHIVE_KEY);
    const archive = archiveRaw ? JSON.parse(archiveRaw) : [];
    const todayStr = new Date().toISOString().slice(0, 10);
    const rules = await loadRoleRules();
    const jobs = archive
      .filter(j => jobCoversDay(j, todayStr) && j.jobNumber && (j.captainName === req.driverName || captainJobAccess(j, req.driverName, rules) === 'unassigned'))
      .map(j => ({ jobNumber: j.jobNumber, clientName: j.clientName || '' }));
    res.json({ jobs });
  } catch (err) {
    console.error('Driver today-jobs fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load today\u2019s jobs.' });
  }
});

// Lets the driver portal check -- before a driver fills out the whole
// Pre-Trip Inspection form -- whether today's Materials Checkout is already
// on file, so it can redirect them proactively instead of only rejecting
// the PTI submission afterward. The actual enforcement lives in
// /api/driver/pretrip itself; this is just for a better prompt.
app.get('/api/driver/materials-checkout-status', requireDriverOrTaskWingman(null), async (req, res) => {
  const driverName = req.driverName;
  const date = (req.query.date || new Date().toISOString().slice(0, 10)).toString();
  try {
    const raw = await redis.get('materials-checkouts');
    const checkouts = raw ? JSON.parse(raw) : [];
    const hasCheckoutToday = checkouts.some(c => c.driverName === driverName && c.date === date);
    res.json({ hasCheckoutToday });
  } catch (err) {
    console.error('Materials checkout status check failed:', err.message);
    res.status(500).json({ error: 'Could not check checkout status.' });
  }
});

// Jobs closed out in Manager Review because they were created by mistake
// (e.g. a second day of a Long Distance Move scheduled as its own job).
// { [jobNumber]: { coveredBy, note, by, at } }. A closed-out job's materials
// count toward the job it was really part of (coveredBy), or nowhere.
async function getJobCloseouts() { try { return JSON.parse(await redis.get('job-closeouts') || '{}') || {}; } catch (e) { return {}; } }
function jobRemapper(closeouts) {
  const one = n => { const c = closeouts[n]; return c ? (String(c.coveredBy || '').trim() || null) : n; };
  return list => [...new Set((list || []).map(n => one(String(n || '').trim())).filter(Boolean))];
}
// ---- Materials reminder for the Captain (HUNK Portal pop-up) ----
// open:    his jobs (last 7 days) with materials pulled and no invoice yet --
//          "make sure these are billed when the job is finished";
// missing: his invoiced jobs flagged in Underbilled Jobs (not yet reviewed).
app.get('/api/driver/materials-reminders', requireDriverAuth, async (req, res) => {
  try {
    const me = req.driverName, meKey = nameCoreKey(me);
    const [archiveRaw, checkoutsRaw, itemsRaw, uploadsRaw, reviewRaw] = await Promise.all([
      redis.get(JOB_ARCHIVE_KEY), redis.get('materials-checkouts'), redis.get('materials-items'), redis.get('paperwork-uploads'), redis.get('manager-review-items')
    ]);
    const closeouts = await getJobCloseouts(), remap = jobRemapper(closeouts);
    const archive = JSON.parse(archiveRaw || '[]').filter(j => !closeouts[j.jobNumber]), checkouts = JSON.parse(checkoutsRaw || '[]').map(c => Object.assign({}, c, { jobNumbers: remap(c.jobNumbers) }));
    const items = new Map(JSON.parse(itemsRaw || '[]').map(i => [i.id, i]));
    const invoiced = new Set(JSON.parse(uploadsRaw || '[]').filter(u => u.jobNumber && u.invoiceUploadedAt && !u.invoiceNotFound).map(u => u.jobNumber));
    const from = isoDay(-7), to = isoDay(0);
    const jobsByNumber = new Map(archive.filter(j => j.jobNumber).map(j => [j.jobNumber, j]));
    const mine = j => j && nameCoreKey(j.captainName || '') === meKey;
    const open = new Map();
    checkouts.filter(c => (c.date || '') >= from && (c.date || '') <= to).forEach(c => {
      const jobs = (c.jobNumbers || []).filter(Boolean);
      const forMe = jobs.filter(n => mine(jobsByNumber.get(n)) || (!jobsByNumber.get(n) && nameCoreKey(c.driverName || '') === meKey));
      // One entry per pull: a pull shared by several of his jobs shows once.
      const group = forMe.filter(n => !invoiced.has(n)).sort();
      if (!group.length) return;
      [group.join(',')].forEach(key => {
        const js = group.map(n => jobsByNumber.get(n) || {});
        const e = open.get(key) || { jobNumber: group.join(', '), clientName: js.map(j => j.clientName).filter(Boolean).join(' & '), date: js.map(j => j.assignmentDate).filter(Boolean).sort().pop() || c.date, items: {}, sharedWith: new Set() };
        if (group.length > 1) e.sharedWith.add('split');
        (c.items || []).forEach(it => {
          const def = items.get(it.itemId) || {};
          if (def.neverBilled || !(Number(it.quantity) > 0)) return;
          const row = e.items[it.itemId] || { name: def.description || it.description || 'Item', billAs: def.nickname || '', quantity: 0 };
          row.quantity += Number(it.quantity) || 0;
          e.items[it.itemId] = row;
        });
        open.set(key, e);
      });
    });
    const openList = [...open.values()].map(e => ({ jobNumber: e.jobNumber, clientName: e.clientName, date: e.date, sharedWith: [...e.sharedWith], items: Object.values(e.items) }))
      .filter(e => e.items.length).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const missing = JSON.parse(reviewRaw || '[]')
      .filter(i => i.type === 'underbilled' && (!i.source || i.source === 'materials') && !i.reviewedAt && mine(jobsByNumber.get(i.jobNumber)))
      .map(i => ({ jobNumber: i.jobNumber, clientName: (jobsByNumber.get(i.jobNumber) || {}).clientName || i.clientName || '', items: (i.items || []).map(x => ({ name: x.description, used: x.netUsed != null ? x.netUsed : x.checkedOut, billed: x.billed || 0 })) }));
    res.json({ open: openList, missing });
  } catch (err) { console.error('Materials reminders failed:', err.message); res.status(500).json({ error: 'Could not load reminders.' }); }
});
app.post('/api/driver/materials-checkout', requireDriverOrTaskWingman(['pretrip', 'materials-checkout']), async (req, res) => {
  const { jobNumbers, items, date } = req.body || {};
  const driverName = req.driverName;
  const cleanItems = Array.isArray(items)
    ? items.filter(i => i && i.itemId && Number(i.quantity) > 0).map(i => ({ itemId: String(i.itemId), quantity: Math.floor(Number(i.quantity)) }))
    : [];
  const cleanJobNumbers = Array.isArray(jobNumbers) ? jobNumbers.map(j => String(j).trim()).filter(Boolean) : [];
  const totalQuantity = cleanItems.reduce((sum, i) => sum + i.quantity, 0);
  // A job number is only required when something was actually taken --
  // reporting "nothing today" needs no job to attribute it to.
  if (totalQuantity > 0 && cleanJobNumbers.length === 0) {
    return res.status(400).json({ error: 'At least one Job Number is required when materials were taken.' });
  }
  const checkoutDate = date || new Date().toISOString().slice(0, 10);
  try {
    const [itemsRaw, checkoutsRaw] = await Promise.all([
      redis.get('materials-items'),
      redis.get('materials-checkouts')
    ]);
    const materialsItems = itemsRaw ? JSON.parse(itemsRaw) : [];
    const checkouts = checkoutsRaw ? JSON.parse(checkoutsRaw) : [];

    // Snapshot item number/description onto the checkout record itself, so
    // this checkout's history stays accurate and readable even if an item
    // is later renamed or deleted from the active list.
    const itemsById = new Map(materialsItems.map(i => [i.id, i]));
    const checkoutItems = cleanItems.map(i => {
      const item = itemsById.get(i.itemId);
      return {
        itemId: i.itemId,
        supplierItemNumber: item ? item.supplierItemNumber : '',
        description: item ? item.description : '(item no longer on file)',
        quantity: i.quantity
      };
    });

    checkouts.push({
      id: 'checkout_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      driverName: String(driverName).slice(0, 100),
      date: checkoutDate,
      jobNumbers: cleanJobNumbers,
      items: checkoutItems,
      ...(req.actingWingmanName ? { completedByWingman: String(req.actingWingmanName).slice(0, 100) } : {}),
      checkedOutAt: new Date().toISOString()
    });

    // Checking materials out of the racks decrements on-hand inventory --
    // this is the one place quantityOnHand actually goes down.
    cleanItems.forEach(i => {
      const item = itemsById.get(i.itemId);
      if (item) item.quantityOnHand = Math.max(0, (Number(item.quantityOnHand) || 0) - i.quantity);
    });

    await Promise.all([
      redis.set('materials-items', JSON.stringify(materialsItems)),
      redis.set('materials-checkouts', JSON.stringify(checkouts))
    ]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Materials checkout submission failed:', err.message);
    res.status(500).json({ error: 'Could not submit checkout.' });
  }
});

// ============ Truck Condition "Fail" -> Captain notice ============
// A Truck Condition the manager marks Fail shows to the Captain as a pop-up
// from the next day on, until he acknowledges it ("I Understand").
const TRUCK_COND_ACKS_KEY = 'truck-condition-acks';   // { itemId: { name, at } }
async function conditionNoticesFor(name) {
  // Manager Review items marked Fail for this Captain -- truck conditions and
  // underbilled jobs -- with the manager's note when one was given.
  const [itemsRaw, acksRaw, archiveRaw] = await Promise.all([redis.get('manager-review-items'), redis.get(TRUCK_COND_ACKS_KEY), redis.get(JOB_ARCHIVE_KEY)]);
  const acks = JSON.parse(acksRaw || '{}'), today = easternDateFromMs(Date.now());
  const cutoff = easternDateFromMs(Date.now() - 30 * 864e5);
  const captainByJob = new Map(JSON.parse(archiveRaw || '[]').map(j => [String(j.jobNumber), j.captainName || '']));
  const me = nameCoreKey(name);
  const UB_LABEL = { materials: 'Materials not billed', 'travel-line': 'Truck & Travel fee missing', 'junk-removal': 'Junk removal billed under the estimate' };
  return JSON.parse(itemsRaw || '[]').filter(i => i.outcome === 'fail' && i.reviewedAt && !acks[i.id])
    .filter(i => {
      if (i.type === 'truck-condition') return nameCoreKey(i.driverName || '') === me;
      if (i.type === 'underbilled') return nameCoreKey(i.captainName || captainByJob.get(String(i.jobNumber)) || '') === me;
      return false;
    })
    .filter(i => { const d = easternDateFromMs(Date.parse(i.reviewedAt)); return d < today && d >= cutoff; })   // from the next day on
    .map(i => i.type === 'truck-condition'
      ? { id: i.id, kind: 'truck', date: i.date, truckNickname: i.truckNickname || '', summary: i.visionSummary || '', issues: (i.visionIssues || []).map(x => ({ issue: String(x.issue || ''), severity: x.severity || '' })), reason: i.failReason || '' }
      : { id: i.id, kind: 'underbilled', date: i.jobDate || '', jobNumber: i.jobNumber || '', clientName: i.clientName || '', what: UB_LABEL[i.source] || 'Underbilled job',
          items: (i.items || []).map(x => String(x.description || x.billingName || x.name || '') + (x.netUsed ? ` (used ${x.netUsed}${x.billed != null ? ', billed ' + x.billed : ''})` : '')).filter(Boolean).slice(0, 8), reason: i.failReason || '' });
}
app.get('/api/driver/condition-notices', requireDriverAuth, async (req, res) => {
  try { res.json({ notices: await conditionNoticesFor(req.driverName) }); }
  catch (err) { console.error('Condition notices failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/driver/condition-notices/ack', requireDriverAuth, async (req, res) => {
  try {
    const mine = new Set((await conditionNoticesFor(req.driverName)).map(n => n.id));
    const ids = (Array.isArray((req.body || {}).ids) ? req.body.ids : []).filter(id => mine.has(id));
    const acks = JSON.parse(await redis.get(TRUCK_COND_ACKS_KEY) || '{}');
    ids.forEach(id => { acks[id] = { name: req.driverName, at: new Date().toISOString() }; });
    await redis.set(TRUCK_COND_ACKS_KEY, JSON.stringify(acks));
    res.json({ ok: true, acknowledged: ids.length });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

// ============ Same-day changes to Material Checkout / Checkin ============
// Today's records for this Captain can be changed (add items, raise or lower
// quantities). Inventory moves by the difference, and every change is logged
// on the record. Same day only, so history and billing don't shift later.
const MAT_EDIT_KINDS = {
  checkout: { key: 'materials-checkouts', field: 'items', sign: -1, task: ['pretrip', 'materials-checkout'] },
  checkin: { key: 'materials-checkins', field: 'returnedItems', sign: 1, task: ['materials-checkin'] }
};
app.get('/api/driver/materials-today/:kind', (req, res, next) => {
  const k = MAT_EDIT_KINDS[req.params.kind]; if (!k) return res.status(400).json({ error: 'Unknown type.' });
  return requireDriverOrTaskWingman(k.task, null, { allowDoneToday: true })(req, res, next);
}, async (req, res) => {
  try {
    const k = MAT_EDIT_KINDS[req.params.kind], today = todayIsoDate();
    const [itemsRaw, recsRaw] = await Promise.all([redis.get('materials-items'), redis.get(k.key)]);
    const recs = JSON.parse(recsRaw || '[]').filter(r => r.date === today && nameCoreKey(r.driverName) === nameCoreKey(req.driverName));
    const items = JSON.parse(itemsRaw || '[]').map(i => ({ id: i.id, description: i.description, nickname: i.nickname || '', supplierItemNumber: i.supplierItemNumber || '' }));
    res.json({ today, records: recs.map(r => ({ id: r.id, jobNumbers: r.jobNumbers || [], items: (r[k.field] || []).map(i => ({ itemId: i.itemId, quantity: i.quantity })), edits: r.edits || [], at: r.checkedOutAt || r.checkedInAt || r.submittedAt || null })), items });
  } catch (err) { console.error('Materials today failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/driver/materials-today/:kind/:id', (req, res, next) => {
  const k = MAT_EDIT_KINDS[req.params.kind]; if (!k) return res.status(400).json({ error: 'Unknown type.' });
  return requireDriverOrTaskWingman(k.task, null, { allowDoneToday: true })(req, res, next);
}, async (req, res) => {
  try {
    const k = MAT_EDIT_KINDS[req.params.kind], today = todayIsoDate();
    const wanted = {};
    (Array.isArray((req.body || {}).items) ? req.body.items : []).forEach(i => { if (i && i.itemId) wanted[String(i.itemId)] = Math.max(0, Math.min(9999, Math.floor(Number(i.quantity) || 0))); });
    const [itemsRaw, recsRaw] = await Promise.all([redis.get('materials-items'), redis.get(k.key)]);
    const stock = JSON.parse(itemsRaw || '[]'), recs = JSON.parse(recsRaw || '[]');
    const rec = recs.find(r => r.id === req.params.id);
    if (!rec || rec.date !== today || nameCoreKey(rec.driverName) !== nameCoreKey(req.driverName)) return res.status(404).json({ error: 'Only today\u2019s records can be changed.' });
    const byId = new Map(stock.map(i => [i.id, i]));
    const before = {}; (rec[k.field] || []).forEach(i => { before[i.itemId] = (before[i.itemId] || 0) + (Number(i.quantity) || 0); });
    const ids = new Set([...Object.keys(before), ...Object.keys(wanted)]);
    const changes = [];
    ids.forEach(id => {
      const was = before[id] || 0, now = id in wanted ? wanted[id] : was;
      if (now === was) return;
      const item = byId.get(id);
      // Checkout takes from stock (sign -1); checkin puts back (sign +1).
      if (item) item.quantityOnHand = Math.max(0, (Number(item.quantityOnHand) || 0) + k.sign * (now - was));
      changes.push({ itemId: id, description: item ? item.description : '(item no longer on file)', from: was, to: now });
    });
    if (!changes.length) return res.json({ ok: true, changes: [] });
    rec[k.field] = [...ids].map(id => ({ id, q: id in wanted ? wanted[id] : (before[id] || 0) })).filter(x => x.q > 0).map(x => {
      const item = byId.get(x.id), old = (rec[k.field] || []).find(i => i.itemId === x.id) || {};
      return { itemId: x.id, supplierItemNumber: item ? item.supplierItemNumber : (old.supplierItemNumber || ''), description: item ? item.description : (old.description || '(item no longer on file)'), quantity: x.q };
    });
    rec.edits = (rec.edits || []).concat([{ at: new Date().toISOString(), by: req.actingWingmanName || req.driverName, changes }]).slice(-20);
    await Promise.all([redis.set('materials-items', JSON.stringify(stock)), redis.set(k.key, JSON.stringify(recs))]);
    console.log(`[materials] ${req.actingWingmanName || req.driverName} changed today's ${req.params.kind}: ${changes.map(c => `${c.description} ${c.from}->${c.to}`).join(', ')}`);
    res.json({ ok: true, changes });
  } catch (err) { console.error('Materials change failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});

// ============ Driver: End of Day Inspection ============
// Requires a photo of the truck's cargo area, plus quantities of any unused
// packing materials being returned to the racks. Returned quantities credit
// back to inventory (the mirror of Materials Checkout decrementing it), and
// are also the basis for netting "actually used" against what was billed --
// see the Materials tile's Underbilled Jobs comparison.
const COMPARE_TRUCK_PHOTOS_TOOL = {
  name: 'compare_truck_photos',
  description: 'Compare a moving truck\u2019s cargo area photo from the start and end of the day, and flag any equipment issues.',
  input_schema: {
    type: 'object',
    properties: {
      issues: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            issue: { type: 'string', description: 'A short, specific description, e.g. "Missing furniture dolly", "Moving blankets not folded", "Fewer blankets visible than this morning".' },
            severity: { type: 'string', enum: ['minor', 'moderate'], description: 'How significant this looks.' }
          },
          required: ['issue', 'severity']
        },
        description: 'Equipment issues noticed between the two photos -- missing items (dollies, moving blankets, straps, hand trucks), blankets left unfolded or messy, or anything that looks damaged or different in a way that matters for equipment upkeep. Do not flag ordinary cargo/boxes changing, since that\u2019s expected as jobs get completed. Empty array if the truck looks properly equipped and organized in both photos.'
      },
      summary: { type: 'string', description: 'One sentence overall assessment.' }
    },
    required: ['issues', 'summary']
  }
};

async function compareTruckPhotos(ptiPhotoDataUri, eodPhotoDataUri) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return { status: 'failed', issues: [], summary: '' };
  const ptiMatch = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(ptiPhotoDataUri || '');
  const eodMatch = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(eodPhotoDataUri || '');
  if (!ptiMatch || !eodMatch) return { status: 'failed', issues: [], summary: '' };
  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        tools: [COMPARE_TRUCK_PHOTOS_TOOL],
        tool_choice: { type: 'tool', name: 'compare_truck_photos' },
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'This first photo is the back/cargo area of a moving truck, taken this morning during Pre-Trip Inspection:' },
            { type: 'image', source: { type: 'base64', media_type: ptiMatch[1], data: ptiMatch[2] } },
            { type: 'text', text: 'This second photo is the same truck, taken this evening during End of Day Inspection:' },
            { type: 'image', source: { type: 'base64', media_type: eodMatch[1], data: eodMatch[2] } },
            { type: 'text', text: 'Compare the two. Flag any equipment issues: missing items (dollies, moving blankets, straps, hand trucks), blankets left unfolded or not properly stored, or anything that looks damaged. Do not flag ordinary cargo/box changes, since that\u2019s expected as jobs get completed during the day.' }
          ]
        }]
      })
    });
    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('Truck photo comparison failed:', anthropicRes.status, errBody);
      return { status: 'failed', issues: [], summary: '' };
    }
    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'compare_truck_photos');
    if (!toolUseBlock) return { status: 'failed', issues: [], summary: '' };
    const issues = Array.isArray(toolUseBlock.input.issues) ? toolUseBlock.input.issues : [];
    return { status: issues.length > 0 ? 'issues_found' : 'ok', issues, summary: toolUseBlock.input.summary || '' };
  } catch (err) {
    console.error('Truck photo comparison failed:', err.message);
    return { status: 'failed', issues: [], summary: '' };
  }
}

// ============ Junk Removal: volume estimation ============
const JUNK_REMOVAL_TIERS = [
  '1/8', '1/6', '1/4', '1/3', '3/8', '1/2', '5/8', '2/3', '3/4', '5/6', '7/8', 'full'
];

const ESTIMATE_JUNK_VOLUME_TOOL = {
  name: 'estimate_junk_volume',
  description: 'Estimate what fraction of a moving truck a pile of junk/furniture/trash would fill, or how full a truck bed already is.',
  input_schema: {
    type: 'object',
    properties: {
      tier: {
        type: 'string',
        enum: JUNK_REMOVAL_TIERS,
        description: 'The closest matching fraction of a full truckload.'
      },
      reasoning: {
        type: 'string',
        description: 'One or two sentences explaining the estimate -- mention the key items/volume you\u2019re weighing and how they compare to the fridge-volume reference.'
      }
    },
    required: ['tier', 'reasoning']
  }
};

const JUNK_VOLUME_REFERENCE_TEXT = 'A College HUNKS junk removal truck holds up to 8 full-size refrigerators\u2019 worth of volume standing upright -- each 1/8 of the truck equals one of those refrigerators. Use that as your reference scale when judging size.';

async function estimateJunkVolume(photoDataUris, stage) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return { status: 'failed', tier: null, reasoning: '' };
  const images = (photoDataUris || [])
    .map(uri => /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(uri || ''))
    .filter(Boolean);
  if (images.length === 0) return { status: 'failed', tier: null, reasoning: '' };

  const framingText = stage === 'final'
    ? `This photo (or photos) shows a moving truck bed already loaded with junk/furniture/items. ${JUNK_VOLUME_REFERENCE_TEXT} Looking at how much of the truck bed is filled in the photo(s), estimate the closest tier.`
    : `This photo (or photos) shows a pile of junk, furniture, or trash that needs to be removed and hauled away, before it has been loaded into a truck. ${JUNK_VOLUME_REFERENCE_TEXT} Estimate how much of the truck these items would fill once loaded, and pick the closest tier.`;

  const content = [{ type: 'text', text: framingText }];
  images.forEach(m => content.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }));

  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        tools: [ESTIMATE_JUNK_VOLUME_TOOL],
        tool_choice: { type: 'tool', name: 'estimate_junk_volume' },
        messages: [{ role: 'user', content }]
      })
    });
    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('Junk volume estimate failed:', anthropicRes.status, errBody);
      return { status: 'failed', tier: null, reasoning: '' };
    }
    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'estimate_junk_volume');
    if (!toolUseBlock) return { status: 'failed', tier: null, reasoning: '' };
    return { status: 'ok', tier: toolUseBlock.input.tier, reasoning: toolUseBlock.input.reasoning || '' };
  } catch (err) {
    console.error('Junk volume estimate failed:', err.message);
    return { status: 'failed', tier: null, reasoning: '' };
  }
}

async function getJunkRemovalPricing() {
  try {
    const raw = await redis.get(APP_SETTINGS_KEY);
    const saved = raw ? JSON.parse(raw) : null;
    const merged = mergeAppSettings(saved);
    return merged.junkRemoval.pricing;
  } catch (err) {
    console.error('Could not load junk removal pricing, using defaults:', err.message);
    return DEFAULT_APP_SETTINGS.junkRemoval.pricing;
  }
}

app.post('/api/driver/eod-inspection', requireDriverOrTaskWingman(['eod'], 'eod'), async (req, res) => {
  const { truckId, truckNickname, date, jobNumbers, returnedItems, backPhoto, additionalNotes } = req.body || {};
  const driverName = req.driverName;
  if (!truckId) {
    return res.status(400).json({ error: 'Truck is required.' });
  }
  if (!backPhoto || typeof backPhoto !== 'string' || !backPhoto.startsWith('data:image/')) {
    return res.status(400).json({ error: 'A photo of the back of the truck is required.' });
  }
  const cleanReturnedItems = Array.isArray(returnedItems)
    ? returnedItems.filter(i => i && i.itemId && Number(i.quantity) > 0).map(i => ({ itemId: String(i.itemId), quantity: Math.floor(Number(i.quantity)) }))
    : [];
  const cleanJobNumbers = Array.isArray(jobNumbers) ? jobNumbers.map(j => String(j).trim()).filter(Boolean) : [];
  const totalReturned = cleanReturnedItems.reduce((sum, i) => sum + i.quantity, 0);
  // A job number is required when returning something, same reasoning as
  // checkout -- it's what lets the return be credited to the right job.
  if (totalReturned > 0 && cleanJobNumbers.length === 0) {
    return res.status(400).json({ error: 'At least one Job Number is required when returning materials, so it can be credited to the right job.' });
  }
  const inspectionDate = date || new Date().toISOString().slice(0, 10);

  try {
    const [itemsRaw, eodRaw, ptiRaw] = await Promise.all([
      redis.get('materials-items'),
      redis.get('compliance-eod-inspections'),
      redis.get('compliance-pretrip-inspections')
    ]);
    const materialsItems = itemsRaw ? JSON.parse(itemsRaw) : [];
    const eodRecords = eodRaw ? JSON.parse(eodRaw) : [];
    const ptiRecords = ptiRaw ? JSON.parse(ptiRaw) : [];

    const itemsById = new Map(materialsItems.map(i => [i.id, i]));
    const returnedItemDetails = cleanReturnedItems.map(i => {
      const item = itemsById.get(i.itemId);
      return {
        itemId: i.itemId,
        supplierItemNumber: item ? item.supplierItemNumber : '',
        description: item ? item.description : '(item no longer on file)',
        quantity: i.quantity
      };
    });

    // Returning materials to the racks credits inventory back -- the mirror
    // of Materials Checkout decrementing it.
    cleanReturnedItems.forEach(i => {
      const item = itemsById.get(i.itemId);
      if (item) item.quantityOnHand = (Number(item.quantityOnHand) || 0) + i.quantity;
    });

    const id = 'eod_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
    const backPhotoKey = 'compliance-eod-photo-' + id;
    await redis.set(backPhotoKey, JSON.stringify(backPhoto));

    // Same truck, same date's PTI photo is the "before" picture -- if it's
    // on file, compare now so the finding is ready as soon as the admin
    // looks at Captain Metrics, rather than computed on demand later.
    const matchingPti = ptiRecords.find(p => p.truckId === truckId && p.date === inspectionDate && p.backPhotoKey);
    let visionStatus = 'no_pti_photo';
    let visionIssues = [];
    let visionSummary = '';
    if (matchingPti) {
      try {
        const ptiPhotoRaw = await redis.get(matchingPti.backPhotoKey);
        const ptiPhoto = ptiPhotoRaw ? JSON.parse(ptiPhotoRaw) : null;
        if (ptiPhoto) {
          const result = await compareTruckPhotos(ptiPhoto, backPhoto);
          visionStatus = result.status;
          visionIssues = result.issues;
          visionSummary = result.summary;
        }
      } catch (err) {
        console.error('Truck photo lookup/comparison failed:', err.message);
        visionStatus = 'failed';
      }
    }

    eodRecords.push({
      id,
      truckId, truckNickname: truckNickname || '',
      driverName: String(driverName).slice(0, 100),
      date: inspectionDate,
      jobNumbers: cleanJobNumbers,
      returnedItems: returnedItemDetails,
      backPhotoKey,
      additionalNotes: (additionalNotes || '').slice(0, 2000),
      visionStatus, visionIssues, visionSummary,
      ...(req.actingWingmanName ? { completedByWingman: String(req.actingWingmanName).slice(0, 100) } : {}),
      submittedAt: new Date().toISOString()
    });

    // Feeds Manager Review's Truck Conditions tab -- a discrete, reviewable
    // record separate from the EOD record itself, since it needs its own
    // independent reviewed/open state that a live re-scan of eodRecords
    // couldn't track.
    if (visionStatus === 'issues_found' && Array.isArray(visionIssues) && visionIssues.length > 0) {
      try {
        const reviewRaw = await redis.get('manager-review-items');
        const reviewItems = reviewRaw ? JSON.parse(reviewRaw) : [];
        reviewItems.push({
          id: 'mgrreview_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
          type: 'truck-condition',
          createdAt: new Date().toISOString(),
          reviewedAt: null,
          reviewedBy: null,
          eodRecordId: id,
          driverName: String(driverName).slice(0, 100),
          truckNickname: truckNickname || '',
          date: inspectionDate,
          visionSummary,
          visionIssues
        });
        await redis.set('manager-review-items', JSON.stringify(reviewItems));
      } catch (err) {
        console.error('Manager review truck-condition write failed:', err.message);
      }
    }

    await Promise.all([
      redis.set('materials-items', JSON.stringify(materialsItems)),
      redis.set('compliance-eod-inspections', JSON.stringify(eodRecords))
    ]);
    res.json({ ok: true });
  } catch (err) {
    console.error('End of day inspection submission failed:', err.message);
    res.status(500).json({ error: 'Could not submit inspection.' });
  }
});

// ============ Material Checkin (standalone) ============
// The returned-materials half of End of Day Inspection, on its own, for
// when a Captain hands just that part to a wingman. Same shape as an EOD
// record's jobNumbers/returnedItems, kept in its own key so it never
// counts as an End of Day Inspection for compliance -- the Materials
// reconciliation reads both. Credits inventory back exactly like EOD does.
app.post('/api/driver/materials-checkin', requireDriverOrTaskWingman(['materials-checkin'], 'materials-checkin'), async (req, res) => {
  const { jobNumbers, returnedItems, date } = req.body || {};
  const cleanReturnedItems = Array.isArray(returnedItems)
    ? returnedItems.filter(i => i && i.itemId && Number(i.quantity) > 0).map(i => ({ itemId: String(i.itemId), quantity: Math.floor(Number(i.quantity)) }))
    : [];
  const cleanJobNumbers = Array.isArray(jobNumbers) ? jobNumbers.map(j => String(j).trim()).filter(Boolean) : [];
  const totalReturned = cleanReturnedItems.reduce((sum, i) => sum + i.quantity, 0);
  if (totalReturned > 0 && cleanJobNumbers.length === 0) {
    return res.status(400).json({ error: 'At least one Job Number is required when returning materials, so it can be credited to the right job.' });
  }
  try {
    const [itemsRaw, checkinsRaw] = await Promise.all([
      redis.get('materials-items'),
      redis.get('materials-checkins')
    ]);
    const materialsItems = itemsRaw ? JSON.parse(itemsRaw) : [];
    const checkins = checkinsRaw ? JSON.parse(checkinsRaw) : [];
    const itemsById = new Map(materialsItems.map(i => [i.id, i]));
    const returnedItemDetails = cleanReturnedItems.map(i => {
      const item = itemsById.get(i.itemId);
      return {
        itemId: i.itemId,
        supplierItemNumber: item ? item.supplierItemNumber : '',
        description: item ? item.description : '(item no longer on file)',
        quantity: i.quantity
      };
    });
    cleanReturnedItems.forEach(i => {
      const item = itemsById.get(i.itemId);
      if (item) item.quantityOnHand = (Number(item.quantityOnHand) || 0) + i.quantity;
    });
    checkins.push({
      id: 'checkin_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      driverName: String(req.driverName).slice(0, 100),
      date: date || todayIsoDate(),
      jobNumbers: cleanJobNumbers,
      returnedItems: returnedItemDetails,
      ...(req.actingWingmanName ? { completedByWingman: String(req.actingWingmanName).slice(0, 100) } : {}),
      submittedAt: new Date().toISOString()
    });
    await Promise.all([
      redis.set('materials-items', JSON.stringify(materialsItems)),
      redis.set('materials-checkins', JSON.stringify(checkins))
    ]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Material checkin failed:', err.message);
    res.status(500).json({ error: 'Could not submit material checkin.' });
  }
});

// ============ Weight Tickets (Long Distance Moves) ============
// A Captain on a Long Distance Move photographs two scale tickets -- the
// truck weighed empty and weighed full. Each ticket's highest printed
// weight is read with Claude; the load's weight is the higher of the two
// minus the lower. The photos are held here only until that job's invoice
// is uploaded on Job Paperwork, which then appends them to the client's
// completed paperwork package and deletes them.
const WEIGHT_TICKETS_KEY = 'weight-tickets';
const WEIGHT_TICKET_KINDS = ['empty', 'full'];
// More than one truck can go out of town on a job: each truck has its own
// empty and full ticket ("truck" 1, 2, ...; tickets from before trucks were
// numbered are Truck 1). How many trucks a job has is kept here, by job.
const WEIGHT_TICKET_TRUCKS_KEY = 'weight-ticket-trucks';
const WEIGHT_TICKET_MAX_TRUCKS = 10;
const ticketTruck = t => Number(t && t.truck) || 1;
async function weightTicketTruckCounts() {
  const raw = await redis.get(WEIGHT_TICKET_TRUCKS_KEY);
  return raw ? JSON.parse(raw) : {};
}
const READ_WEIGHT_TICKET_TOOL = {
  name: 'read_weight_ticket',
  description: 'Report the weights printed on a truck scale ticket.',
  input_schema: {
    type: 'object',
    properties: {
      isWeightTicket: { type: 'boolean', description: 'True if this is a photo of a vehicle scale / weigh station ticket or receipt.' },
      weights: {
        type: 'array',
        description: 'Every weight figure printed on the ticket, exactly as printed (e.g. gross, tare, net, steer/drive/trailer axle, total).',
        items: { type: 'object', properties: { label: { type: 'string' }, value: { type: 'number' } }, required: ['value'] }
      },
      highestWeight: { type: 'number', description: 'The single largest weight printed on the ticket. Usually the gross or total weight. Use 0 if none can be read.' },
      unit: { type: 'string', enum: ['lb', 'kg'], description: 'Unit of the weights. US truck scales print pounds (lb).' },
      confident: { type: 'boolean', description: 'False if the photo is blurry, cut off, or the numbers are hard to read.' }
    },
    required: ['isWeightTicket', 'weights', 'highestWeight', 'unit', 'confident']
  }
};

async function readWeightTicketPhoto(photoDataUri) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(photoDataUri || '');
  if (!apiKey || !match) return { error: 'Could not read that photo.' };
  const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      tools: [READ_WEIGHT_TICKET_TOOL],
      tool_choice: { type: 'tool', name: 'read_weight_ticket' },
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } },
        { type: 'text', text: 'This is a photo of a truck scale weight ticket from a moving company\u2019s truck. List every weight printed on it, and report the highest one. Read digits carefully -- a misread digit changes the bill.' }
      ] }]
    })
  });
  if (!anthropicRes.ok) {
    console.error('Weight ticket read failed:', anthropicRes.status, await anthropicRes.text().catch(() => ''));
    return { error: 'Could not read the ticket right now \u2014 try again in a moment.' };
  }
  const data = await anthropicRes.json();
  const block = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'read_weight_ticket');
  if (!block) return { error: 'Could not read the ticket \u2014 try again.' };
  const r = block.input || {};
  // The highest weight is taken from the individual figures too, in case
  // the model's own "highest" disagrees with what it listed.
  const listed = (Array.isArray(r.weights) ? r.weights : []).map(w => Number(w.value)).filter(v => v > 0);
  let highest = Math.max(Number(r.highestWeight) || 0, ...listed, 0);
  if (r.unit === 'kg') highest = Math.round(highest * 2.20462);
  return { isWeightTicket: !!r.isWeightTicket, highestWeight: Math.round(highest), weights: r.weights || [], unitRead: r.unit || 'lb', confident: !!r.confident };
}

// The Captain's Long Distance Moves for today (Eastern), plus yesterday's,
// so a ticket from a late finish can still be added the next morning.
// Includes jobs where he drives another truck: the lead Captain assigns
// Truck 2, 3... to other Captains ('weight-ticket-truck-drivers'), who then
// see that job -- just their own truck -- and upload its tickets.
const WT_DRIVERS_KEY = 'weight-ticket-truck-drivers';
async function weightTicketDrivers() { return JSON.parse(await redis.get(WT_DRIVERS_KEY) || '{}'); }
async function captainLongDistanceJobs(captainName) {
  const archiveRaw = await redis.get(JOB_ARCHIVE_KEY);
  const archive = archiveRaw ? JSON.parse(archiveRaw) : [];
  const drivers = await weightTicketDrivers();
  const me = nameDedupKey(captainName);
  const today = easternDateFromMs(Date.now());
  const yesterday = easternDateFromMs(Date.now() - 24 * 60 * 60 * 1000);
  const closeouts = await getJobCloseouts();
  return archive.filter(j => j.jobNumber && !closeouts[j.jobNumber] && j.jobType === 'longdistance' && (j.assignmentDate === today || j.assignmentDate === yesterday))
    .map(j => {
      const lead = nameDedupKey(j.captainName || '') === me;
      const assigned = drivers[j.jobNumber] || {};
      const myTrucks = Object.entries(assigned).filter(([, n]) => nameDedupKey(n) === me).map(([t]) => Number(t));
      return (lead || myTrucks.length) ? Object.assign({}, j, { _lead: lead, _myTrucks: myTrucks, _drivers: assigned }) : null;
    }).filter(Boolean);
}

function summarizeWeightTicketJob(job, tickets, today, truckCounts) {
  const forJob = tickets.filter(t => t.jobNumber === job.jobNumber);
  const count = Math.max(Number((truckCounts || {})[job.jobNumber]) || 1, ...forJob.map(ticketTruck), 1);
  const pick = (kind, truck) => {
    const t = forJob.find(x => x.kind === kind && ticketTruck(x) === truck);
    return t ? { highestWeight: t.highestWeight, uploadedAt: t.uploadedAt, confident: t.confident } : null;
  };
  const trucks = [];
  for (let n = 1; n <= count; n++) {
    const empty = pick('empty', n), full = pick('full', n);
    trucks.push({ truck: n, empty, full, netWeight: empty && full ? Math.abs(full.highestWeight - empty.highestWeight) : null });
  }
  const complete = trucks.every(t => t.netWeight !== null);
  return {
    jobNumber: job.jobNumber, clientName: job.clientName || '', assignmentDate: job.assignmentDate, isToday: job.assignmentDate === today,
    trucks, truckCount: count, complete,
    // Total load across every truck, once every truck has both tickets.
    netWeight: complete ? trucks.reduce((sum, t) => sum + t.netWeight, 0) : null,
    // Truck 1, for anything that still reads a single pair.
    empty: trucks[0].empty, full: trucks[0].full,
    // Who drives which truck (lead Captain = every truck not assigned).
    lead: job._lead !== false, leadCaptain: job.captainName || '', drivers: job._drivers || {},
    myTrucks: job._lead === false ? (job._myTrucks || []) : trucks.map(t => t.truck)
  };
}

app.get('/api/driver/weight-tickets', requireDriverAuth, async (req, res) => {
  try {
    const [jobs, raw, counts] = await Promise.all([captainLongDistanceJobs(req.driverName), redis.get(WEIGHT_TICKETS_KEY), weightTicketTruckCounts()]);
    const tickets = raw ? JSON.parse(raw) : [];
    const today = easternDateFromMs(Date.now());
    // Yesterday's job only stays on the list while it's still missing a ticket.
    const summaries = jobs.map(j => summarizeWeightTicketJob(j, tickets, today, counts))
      .filter(sm => sm.isToday || !sm.complete);
    // Captains he can hand a truck to.
    let captains = [];
    if (summaries.some(sm => sm.lead)) {
      const rules = await loadRoleRules();
      const [weeksRaw, manualRaw] = await Promise.all([redis.get('labor-weeks'), redis.get('roster-manual-additions')]);
      captains = computeRosterNames(JSON.parse(weeksRaw || '[]'), JSON.parse(manualRaw || '[]')).filter(n => rules.isCaptain(n) && nameDedupKey(n) !== nameDedupKey(req.driverName));
    }
    res.json({ jobs: summaries, captains });
  } catch (err) {
    console.error('Weight tickets fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load weight tickets.' });
  }
});

// Reads and stores one ticket for a job; shared by the Captain's upload
// and the office's upload at work package closure. A retake replaces the
// earlier ticket of the same kind.
async function saveWeightTicket(job, kind, photo, uploadedBy, uploaderName, truckRaw) {
  if (!WEIGHT_TICKET_KINDS.includes(kind)) return { status: 400, body: { error: 'Say which ticket this is \u2014 empty or full.' } };
  const truck = Number(truckRaw) || 1;
  const counts = await weightTicketTruckCounts();
  if (!(truck >= 1 && truck <= Math.max(Number(counts[job.jobNumber]) || 1, 1))) return { status: 400, body: { error: 'Add that truck to the job first.' } };
  if (typeof photo !== 'string' || !photo.startsWith('data:image/')) return { status: 400, body: { error: 'Take a photo of the ticket first.' } };
  const reading = await readWeightTicketPhoto(photo);
  if (reading.error) return { status: 502, body: { error: reading.error } };
  if (!reading.isWeightTicket || !reading.highestWeight) {
    return { status: 422, body: { error: 'Couldn\u2019t find a weight on that photo. Retake it straight-on, close enough to read the numbers, with no glare.' } };
  }
  const raw = await redis.get(WEIGHT_TICKETS_KEY);
  const tickets = raw ? JSON.parse(raw) : [];
  const sameSlot = t => t.jobNumber === job.jobNumber && t.kind === kind && ticketTruck(t) === truck;
  const previous = tickets.filter(sameSlot);
  const id = 'wt_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  const kept = tickets.filter(t => !sameSlot(t));
  kept.push({
    id, jobNumber: job.jobNumber, kind, truck, captainName: job.captainName || '', jobDate: job.assignmentDate,
    highestWeight: reading.highestWeight, weights: reading.weights, unitRead: reading.unitRead, confident: reading.confident,
    // 'captain' from the Driver Portal; 'office' when the Ops Manager had
    // to upload it at closure -- i.e. the Captain didn't.
    uploadedBy, uploaderName: String(uploaderName || '').slice(0, 100),
    photoKey: 'weight-ticket-photo-' + id, uploadedAt: new Date().toISOString(), mergedAt: null
  });
  // Stored JSON-encoded like every other /api/data value, so the
  // dashboard can read it back.
  await redis.set('weight-ticket-photo-' + id, JSON.stringify(photo));
  await redis.set(WEIGHT_TICKETS_KEY, JSON.stringify(kept));
  if (previous.length) await redis.del(...previous.map(t => t.photoKey));
  return { status: 200, body: { ok: true, job: summarizeWeightTicketJob(job, kept, easternDateFromMs(Date.now()), counts) } };
}

// Add or remove a truck on a job. A truck can only be removed while it has
// no tickets, so nothing uploaded is ever lost this way.
async function setWeightTicketTruckCount(job, countRaw) {
  const count = Math.round(Number(countRaw) || 0);
  if (!(count >= 1 && count <= WEIGHT_TICKET_MAX_TRUCKS)) return { status: 400, body: { error: `A job can have 1 to ${WEIGHT_TICKET_MAX_TRUCKS} trucks.` } };
  const raw = await redis.get(WEIGHT_TICKETS_KEY);
  const tickets = raw ? JSON.parse(raw) : [];
  const highestUsed = Math.max(0, ...tickets.filter(t => t.jobNumber === job.jobNumber).map(ticketTruck));
  if (count < highestUsed) return { status: 409, body: { error: `Truck ${highestUsed} already has a ticket \u2014 it can\u2019t be removed.` } };
  const counts = await weightTicketTruckCounts();
  if (count === 1) delete counts[job.jobNumber]; else counts[job.jobNumber] = count;
  await redis.set(WEIGHT_TICKET_TRUCKS_KEY, JSON.stringify(counts));
  const drivers = await weightTicketDrivers();
  if (drivers[job.jobNumber]) { Object.keys(drivers[job.jobNumber]).forEach(t => { if (Number(t) > count) delete drivers[job.jobNumber][t]; }); await redis.set(WT_DRIVERS_KEY, JSON.stringify(drivers)); job._drivers = drivers[job.jobNumber]; }
  return { status: 200, body: { ok: true, job: summarizeWeightTicketJob(job, tickets, easternDateFromMs(Date.now()), counts) } };
}

app.post('/api/driver/weight-ticket-trucks', requireDriverAuth, async (req, res) => {
  const { jobNumber, count } = req.body || {};
  try {
    const job = (await captainLongDistanceJobs(req.driverName)).find(j => j.jobNumber === String(jobNumber));
    if (!job) return res.status(403).json({ error: 'That isn\u2019t one of your Long Distance Moves today.' });
    if (!job._lead) return res.status(403).json({ error: 'Only the job\u2019s Captain can add or remove trucks.' });
    const r = await setWeightTicketTruckCount(job, count);
    res.status(r.status).json(r.body);
  } catch (err) {
    console.error('Weight ticket truck count failed:', err.message);
    res.status(500).json({ error: 'Could not change the trucks.' });
  }
});

app.post('/api/admin/weight-ticket-trucks', requireAuth, async (req, res) => {
  const { jobNumber, count } = req.body || {};
  try {
    const archive = JSON.parse(await redis.get(JOB_ARCHIVE_KEY) || '[]');
    const job = archive.find(j => j.jobNumber === String(jobNumber) && j.jobType === 'longdistance');
    if (!job) return res.status(404).json({ error: 'That job isn\u2019t on file as a Long Distance Move.' });
    const r = await setWeightTicketTruckCount(job, count);
    res.status(r.status).json(r.body);
  } catch (err) {
    console.error('Office weight ticket truck count failed:', err.message);
    res.status(500).json({ error: 'Could not change the trucks.' });
  }
});

// The lead Captain hands Truck 2, 3... to another Captain ('' takes it back).
app.post('/api/driver/weight-ticket-truck-driver', requireDriverAuth, async (req, res) => {
  const { jobNumber, truck, driverName } = req.body || {};
  try {
    const job = (await captainLongDistanceJobs(req.driverName)).find(j => j.jobNumber === String(jobNumber));
    if (!job || !job._lead) return res.status(403).json({ error: 'Only the job\u2019s Captain can assign trucks.' });
    const n = Number(truck), counts = await weightTicketTruckCounts();
    if (!(n >= 2 && n <= (Number(counts[job.jobNumber]) || 1))) return res.status(400).json({ error: 'Add that truck to the job first.' });
    const drivers = await weightTicketDrivers();
    const forJob = drivers[job.jobNumber] = drivers[job.jobNumber] || {};
    const name = String(driverName || '').trim();
    if (!name) delete forJob[n];
    else {
      const rules = await loadRoleRules();
      const [weeksRaw, manualRaw] = await Promise.all([redis.get('labor-weeks'), redis.get('roster-manual-additions')]);
      const match = computeRosterNames(JSON.parse(weeksRaw || '[]'), JSON.parse(manualRaw || '[]')).find(x => rules.isCaptain(x) && nameDedupKey(x) === nameDedupKey(name));
      if (!match || nameDedupKey(match) === nameDedupKey(req.driverName)) return res.status(400).json({ error: 'Pick a Captain on the roster.' });
      forJob[n] = match;
    }
    if (!Object.keys(forJob).length) delete drivers[job.jobNumber];
    await redis.set(WT_DRIVERS_KEY, JSON.stringify(drivers));
    console.log(`[weight-tickets] job ${job.jobNumber} truck ${n}: ${name ? 'assigned to ' + forJob[n] : 'taken back'} by ${req.driverName}`);
    job._drivers = drivers[job.jobNumber] || {};
    const tickets = JSON.parse(await redis.get(WEIGHT_TICKETS_KEY) || '[]');
    res.json({ ok: true, job: summarizeWeightTicketJob(job, tickets, easternDateFromMs(Date.now()), counts) });
  } catch (err) { console.error('Weight ticket truck driver failed:', err.message); res.status(500).json({ error: 'Could not assign the truck.' }); }
});

app.post('/api/driver/weight-ticket', requireDriverAuth, async (req, res) => {
  const { jobNumber, kind, photo, truck } = req.body || {};
  try {
    const jobs = await captainLongDistanceJobs(req.driverName);
    const job = jobs.find(j => j.jobNumber === String(jobNumber));
    if (job && !job._lead && !(job._myTrucks || []).includes(Number(truck) || 1)) return res.status(403).json({ error: 'You can only upload the tickets for your own truck.' });
    if (!job) return res.status(403).json({ error: 'That isn\u2019t one of your Long Distance Moves today.' });
    const result = await saveWeightTicket(job, kind, photo, 'captain', req.driverName, truck);
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error('Weight ticket upload failed:', err.message);
    res.status(500).json({ error: 'Could not save that weight ticket.' });
  }
});

// The office side: any Long Distance Move, any date -- used when a
// Captain handed in paper tickets instead of uploading them.
app.post('/api/admin/weight-ticket', requireAuth, async (req, res) => {
  const { jobNumber, kind, photo, truck } = req.body || {};
  try {
    const archiveRaw = await redis.get(JOB_ARCHIVE_KEY);
    const archive = archiveRaw ? JSON.parse(archiveRaw) : [];
    const job = archive.find(j => j.jobNumber === String(jobNumber) && j.jobType === 'longdistance');
    if (!job) return res.status(404).json({ error: 'That job isn\u2019t on file as a Long Distance Move.' });
    const result = await saveWeightTicket(job, kind, photo, 'office', req.userEmail, truck);
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error('Office weight ticket upload failed:', err.message);
    res.status(500).json({ error: 'Could not save that weight ticket.' });
  }
});

// ============ AI auto-crop for document photos ============
// Finds the edges of the document/card/receipt in a photo so the phone or
// computer can crop away the countertop around it. Only used for
// document-type photos (licenses, medical cards, receipts, weight tickets,
// driver-file uploads) -- never for damage, truck, or job-site photos.
// Returns the box as fractions of the image (0-1); the device does the crop.
const CROP_TOOL = {
  name: 'document_bounds',
  description: 'Where the main document is in the photo.',
  input_schema: {
    type: 'object',
    properties: {
      found: { type: 'boolean', description: 'True if one main document, card, receipt or ticket is clearly visible.' },
      left: { type: 'number', description: 'Left edge of the document, 0-1000 across the image width.' },
      top: { type: 'number', description: 'Top edge, 0-1000 down the image height.' },
      right: { type: 'number', description: 'Right edge, 0-1000.' },
      bottom: { type: 'number', description: 'Bottom edge, 0-1000.' },
      confident: { type: 'boolean', description: 'False if the edges are unclear (cut off, blurry, cluttered).' }
    },
    required: ['found', 'left', 'top', 'right', 'bottom', 'confident']
  }
};
async function findDocumentBounds(image, kind) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const m = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(image || '');
  if (!apiKey || !m) return { found: false };
  const what = { license: "a driver's license card", medical: 'a DOT medical examiner\u2019s certificate (card or paper)', receipt: 'a receipt', ticket: 'a scale weight ticket', document: 'a document, card or form' }[kind] || 'a document';
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 300, tools: [CROP_TOOL], tool_choice: { type: 'tool', name: 'document_bounds' },
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } },
        { type: 'text', text: `This photo should show ${what}. Give the tight bounding box of that item's outer edges (include all of it, every corner and edge), on a 0-1000 scale of the image width and height, so the background around it can be cropped away. If no such item is clearly visible, set found to false.` }
      ] }] })
  });
  if (!r.ok) return { found: false };
  const d = await r.json();
  const b = ((d.content || []).find(x => x.type === 'tool_use') || {}).input || {};
  const clamp = v => Math.max(0, Math.min(1000, Number(v) || 0)) / 1000;
  const box = { left: clamp(b.left), top: clamp(b.top), right: clamp(b.right), bottom: clamp(b.bottom) };
  const area = Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
  // Not worth cropping (already fills the frame) or implausible.
  if (!b.found || !b.confident || area < 0.06 || area > 0.9 || box.right <= box.left || box.bottom <= box.top) return { found: false };
  return { found: true, box };
}
async function aiCropHandler(req, res) {
  try {
    const { image, kind } = req.body || {};
    if (!/^data:image\//.test(image || '') || image.length > 3 * 1024 * 1024) return res.json({ found: false });
    res.json(await findDocumentBounds(image, String(kind || 'document')));
  } catch (err) { console.error('AI crop failed:', err.message); res.json({ found: false }); }
}
app.post('/api/ai-crop', requireAuth, aiCropHandler);
app.post('/api/driver/ai-crop', requireDriverAuth, aiCropHandler);
app.post('/api/wingman/ai-crop', requireWingmanAuth, aiCropHandler);

// ============ Expenses (HUNK Portal -> Manager Review -> Extra Pay) ============
// A Hunk photographs a receipt; Claude reads merchant, date, total and a
// category; he confirms and submits. The office approves or denies it in
// Manager Review, and approved expenses are paid in that pay week's Extra
// Pay ("Expenses" column). Claims live in 'expense-claims'; each receipt
// photo in its own 'expense-receipt-photo-<id>' key.
const EXPENSE_CLAIMS_KEY = 'expense-claims';
const EXPENSE_CATEGORIES = ['Fuel', 'Supplies', 'Tolls & Parking', 'Meals', 'DOT Physical', 'Other'];
const READ_RECEIPT_TOOL = {
  name: 'read_receipt',
  description: 'Details read from a purchase receipt.',
  input_schema: {
    type: 'object',
    properties: {
      isReceipt: { type: 'boolean', description: 'False if the photo is not a receipt.' },
      merchant: { type: 'string', description: 'Store or business name.' },
      date: { type: 'string', description: 'Purchase date as YYYY-MM-DD, or empty if not printed.' },
      total: { type: 'number', description: 'Final total paid, in dollars (after tax), or 0 if unreadable.' },
      category: { type: 'string', enum: EXPENSE_CATEGORIES, description: 'Best fit for a moving & junk-removal crew expense.' },
      description: { type: 'string', description: 'A few words on what was bought, e.g. "Diesel, 32.4 gal" or "Ratchet straps (4)".' },
      confident: { type: 'boolean', description: 'False if the total or date was hard to read.' }
    },
    required: ['isReceipt', 'merchant', 'date', 'total', 'category', 'description', 'confident']
  }
};

async function readReceiptPhoto(photoDataUri) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(photoDataUri || '');
  if (!apiKey || !match) return { error: 'Could not read that photo.' };
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6', max_tokens: 1024,
      tools: [READ_RECEIPT_TOOL], tool_choice: { type: 'tool', name: 'read_receipt' },
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } },
        { type: 'text', text: 'This is a photo of a receipt a moving-company crew member paid for out of pocket and wants reimbursed. Read the store name, purchase date, and the FINAL total paid (after tax), pick the best category, and describe what was bought in a few words.' }
      ] }]
    })
  });
  if (!r.ok) { console.error('Receipt read failed:', r.status, (await r.text().catch(() => '')).slice(0, 300)); return { error: 'Could not read the receipt right now \u2014 try again in a moment.' }; }
  const d = await r.json();
  const block = (d.content || []).find(b => b.type === 'tool_use' && b.name === 'read_receipt');
  if (!block) return { error: 'Could not read the receipt \u2014 try again.' };
  const x = block.input || {};
  return {
    isReceipt: x.isReceipt !== false, merchant: String(x.merchant || '').slice(0, 120),
    date: /^\d{4}-\d{2}-\d{2}$/.test(x.date || '') ? x.date : '',
    total: Math.max(0, Math.round((Number(x.total) || 0) * 100) / 100),
    category: EXPENSE_CATEGORIES.includes(x.category) ? x.category : 'Other',
    description: String(x.description || '').slice(0, 200), confident: !!x.confident
  };
}

// How the employee wants to be paid back: Next Paycheck (default), CashApp
// ($Cashtag required) or Zelle (phone or email required).
function readReimburseVia(body) {
  const method = ['paycheck', 'cashapp', 'zelle'].includes(body && body.reimburseMethod) ? body.reimburseMethod : 'paycheck';
  if (method === 'paycheck') return { ok: true, via: { method: 'paycheck' } };
  let handle = String(body.reimburseHandle || '').trim().slice(0, 120);
  if (method === 'cashapp') {
    handle = handle.replace(/^\$?/, '$');
    if (!/^\$[A-Za-z][A-Za-z0-9_-]{0,19}$/.test(handle)) return { ok: false, error: 'Enter your CashApp $Cashtag (like $JohnSmith).' };
  } else {
    const digits = handle.replace(/\D/g, '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(handle) && digits.length !== 10 && !(digits.length === 11 && digits[0] === '1')) return { ok: false, error: 'Enter the phone number or email on your Zelle account.' };
  }
  return { ok: true, via: { method, handle } };
}

async function submitExpense(personName, role, body) {
  const photo = body && body.photo;
  if (!/^data:image\/[a-zA-Z]+;base64,/.test(photo || '')) return { status: 400, body: { error: 'Take a photo of the receipt first.' } };
  if (photo.length > 6 * 1024 * 1024) return { status: 400, body: { error: 'That photo is too large \u2014 try again.' } };
  const total = Math.round((Number(body.total) || 0) * 100) / 100;
  if (!(total > 0)) return { status: 400, body: { error: 'Enter the receipt total.' } };
  const rv = readReimburseVia(body);
  if (!rv.ok) return { status: 400, body: { error: rv.error } };
  const id = 'exp_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  const claim = {
    id, employeeName: String(personName).slice(0, 100), role, submittedAt: new Date().toISOString(),
    merchant: String(body.merchant || '').slice(0, 120), date: /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : '',
    total, category: EXPENSE_CATEGORIES.includes(body.category) ? body.category : 'Other',
    description: String(body.description || '').slice(0, 200), note: String(body.note || '').slice(0, 500),
    aiRead: body.aiRead && typeof body.aiRead === 'object' ? { merchant: String(body.aiRead.merchant || '').slice(0, 120), total: Number(body.aiRead.total) || 0, date: String(body.aiRead.date || '').slice(0, 10), confident: !!body.aiRead.confident } : null,
    photoKey: 'expense-receipt-photo-' + id, status: 'pending', reimburseVia: rv.via
  };
  await redis.set(claim.photoKey, JSON.stringify(photo));
  const claims = JSON.parse(await redis.get(EXPENSE_CLAIMS_KEY) || '[]');
  claims.push(claim);
  await redis.set(EXPENSE_CLAIMS_KEY, JSON.stringify(claims));
  console.log(`[expenses] ${personName} submitted $${total} (${claim.category})`);
  return { status: 200, body: { ok: true, id } };
}

// Mileage: work miles driven in a personal vehicle. Same claims list as
// receipts (type 'mileage'); approved in Manager Review -> Expenses at the
// rate in Configuration -> Pay, and paid in Extra Pay's Mileage column.
async function submitMileage(personName, role, body) {
  const miles = Math.round((Number(body && body.miles) || 0) * 10) / 10;
  const date = String(body && body.date || '');
  const purpose = String(body && body.purpose || '').trim();
  const today = easternDateFromMs(Date.now());
  const oldest = easternDateFromMs(Date.now() - 60 * 24 * 60 * 60 * 1000);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > today) return { status: 400, body: { error: 'Pick the day you drove (not a future date).' } };
  if (date < oldest) return { status: 400, body: { error: 'Mileage has to be turned in within 60 days.' } };
  if (!(miles > 0) || miles > 1000) return { status: 400, body: { error: 'Enter the miles you drove (up to 1,000).' } };
  if (purpose.length < 3) return { status: 400, body: { error: 'Say what the trip was for.' } };
  const rv = readReimburseVia(body);
  if (!rv.ok) return { status: 400, body: { error: rv.error } };
  const claims = JSON.parse(await redis.get(EXPENSE_CLAIMS_KEY) || '[]');
  const id = 'mil_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  claims.push({ id, type: 'mileage', employeeName: String(personName).slice(0, 100), role, submittedAt: new Date().toISOString(),
    date, miles, purpose: purpose.slice(0, 300), status: 'pending', reimburseVia: rv.via });
  await redis.set(EXPENSE_CLAIMS_KEY, JSON.stringify(claims));
  console.log(`[mileage] ${personName} submitted ${miles} mi for ${date}`);
  return { status: 200, body: { ok: true, id } };
}

async function myExpenses(personName) {
  const me = nameCoreKey(personName);
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  return JSON.parse(await redis.get(EXPENSE_CLAIMS_KEY) || '[]')
    .filter(c => nameCoreKey(c.employeeName) === me && (c.submittedAt || '') >= cutoff)
    .sort((a, b) => (b.submittedAt || '').localeCompare(a.submittedAt || ''))
    .map(c => ({ id: c.id, type: c.type || 'receipt', submittedAt: c.submittedAt, merchant: c.merchant, date: c.date, total: c.total, approvedAmount: c.approvedAmount, category: c.category, description: c.description,
      miles: c.miles, purpose: c.purpose, approvedMiles: c.approvedMiles, approvedRate: c.approvedRate,
      reimbursedVia: c.reimbursedOutside ? c.reimbursedOutside.method : null,
      wants: c.reimburseVia || { method: 'paycheck' },
      status: c.status, payWeek: c.payWeek || null, denyReason: c.denyReason || '', charge: c.type === 'charge' ? (c.charge || {}) : undefined }));
}

// ============ Digital Work Packages (Work Package Generator -> Captain's app) ============
// The office pushes a generated work package to the job's Captain; it shows
// in his HUNK Portal, he completes the signing with the client there, and the
// signed record is saved with the others (paperwork-signed-records).
const DIGITAL_WP_KEY = 'digital-work-packages';
// The work package document list (Configuration -> Job Paperwork) and its
// uploaded PDFs, read-only for Captains signing a pushed package.
app.get('/api/driver/work-package-docs', requireDriverAuth, async (req, res) => {
  try { res.json({ documents: JSON.parse(await redis.get('work-package-documents') || '[]') }); }
  catch (err) { res.status(500).json({ error: 'Could not load the documents.' }); }
});
app.get('/api/driver/work-package-docs/:id/file', requireDriverAuth, async (req, res) => {
  try {
    const d = JSON.parse(await redis.get('work-package-documents') || '[]').find(x => x.id === req.params.id);
    if (!d || !d.fileKey || !/^wp-doc-file-/.test(d.fileKey)) return res.status(404).json({ error: 'Not found.' });
    const raw = await redis.get(d.fileKey);
    res.json({ dataUri: raw ? JSON.parse(raw) : null });
  } catch (err) { res.status(500).json({ error: 'Could not load the document.' }); }
});
app.get('/api/driver/work-packages', requireDriverAuth, async (req, res) => {
  try {
    const me = nameCoreKey(req.driverName);
    const cutoff = new Date(Date.now() - 7 * 864e5).toISOString();
    const list = JSON.parse(await redis.get(DIGITAL_WP_KEY) || '[]')
      .filter(w => nameCoreKey(w.captainName || '') === me && w.status !== 'paper' && (w.status !== 'completed' || (w.completedAt || '') >= cutoff))
      .sort((a, b) => (a.status === 'completed') - (b.status === 'completed') || String(a.jobDate || '').localeCompare(String(b.jobDate || '')))
      .map(w => ({ jobKey: w.jobKey, jobNumber: w.jobNumber, clientName: w.clientName, jobType: w.jobType, jobDate: w.jobDate || '', status: w.status, pushedAt: w.pushedAt, completedAt: w.completedAt || null }));
    res.json({ packages: list });
  } catch (err) { res.status(500).json({ error: 'Could not load your work packages.' }); }
});
app.get('/api/driver/work-packages/:jobKey', requireDriverAuth, async (req, res) => {
  try {
    const w = JSON.parse(await redis.get(DIGITAL_WP_KEY) || '[]').find(x => x.jobKey === req.params.jobKey);
    if (!w || nameCoreKey(w.captainName || '') !== nameCoreKey(req.driverName)) return res.status(404).json({ error: 'That work package isn\u2019t assigned to you.' });
    const jobData = JSON.parse(await redis.get('paperwork-job-link-' + w.jobKey) || 'null');
    if (!jobData) return res.status(404).json({ error: 'That work package could not be found \u2014 ask the office to push it again.' });
    res.json({ jobData, status: w.status });
  } catch (err) { res.status(500).json({ error: 'Could not load the work package.' }); }
});
// The Captain decides on site to do this job's paperwork on paper instead.
app.post('/api/driver/work-packages/:jobKey/paper', requireDriverAuth, async (req, res) => {
  try {
    const list = JSON.parse(await redis.get(DIGITAL_WP_KEY) || '[]');
    const w = list.find(x => x.jobKey === req.params.jobKey);
    if (!w || nameCoreKey(w.captainName || '') !== nameCoreKey(req.driverName)) return res.status(404).json({ error: 'That work package isn\u2019t assigned to you.' });
    if (w.status === 'completed') return res.status(400).json({ error: 'This one was already completed in the app.' });
    w.status = 'paper'; w.paperAt = new Date().toISOString(); w.paperBy = req.driverName;
    await redis.set(DIGITAL_WP_KEY, JSON.stringify(list));
    console.log(`[digital-wp] ${req.driverName} switched job ${w.jobNumber} (${w.clientName}) to paper`);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});
app.post('/api/driver/work-packages/:jobKey/complete', requireDriverAuth, async (req, res) => {
  try {
    const list = JSON.parse(await redis.get(DIGITAL_WP_KEY) || '[]');
    const w = list.find(x => x.jobKey === req.params.jobKey);
    if (!w || nameCoreKey(w.captainName || '') !== nameCoreKey(req.driverName)) return res.status(404).json({ error: 'That work package isn\u2019t assigned to you.' });
    const record = (req.body || {}).record;
    if (!record || !Array.isArray(record.documents)) return res.status(400).json({ error: 'Nothing was signed.' });
    record.id = record.id || ('signed_' + Date.now());
    record.signedVia = 'hunk-portal'; record.captainName = req.driverName; record.digitalWorkPackage = w.jobKey;
    const records = JSON.parse(await redis.get('paperwork-signed-records') || '[]');
    records.push(record);
    await redis.set('paperwork-signed-records', JSON.stringify(records));
    w.status = 'completed'; w.completedAt = new Date().toISOString(); w.signedRecordId = record.id;
    await redis.set(DIGITAL_WP_KEY, JSON.stringify(list));
    console.log(`[digital-wp] ${req.driverName} completed job ${w.jobNumber} (${w.clientName})`);
    res.json({ ok: true });
  } catch (err) { console.error('Digital work package complete failed:', err.message); res.status(500).json({ error: 'Could not save the signed paperwork.' }); }
});

// ============ Time-off requests (HUNK Portal -> Manager Review) ============
const TIME_OFF_KEY = 'time-off-requests';
async function submitTimeOff(personName, role, body) {
  const start = String(body && body.start || ''), end = String(body && body.end || body && body.start || '');
  const reason = String(body && body.reason || '').trim();
  const today = easternDateFromMs(Date.now());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return { status: 400, body: { error: 'Pick the day(s) you want off.' } };
  if (start < today) return { status: 400, body: { error: 'Time off can\u2019t start in the past.' } };
  if (end < start) return { status: 400, body: { error: 'The last day off can\u2019t be before the first day.' } };
  const days = Math.round((Date.parse(end + 'T12:00:00Z') - Date.parse(start + 'T12:00:00Z')) / 864e5) + 1;
  if (days > 30) return { status: 400, body: { error: 'Request 30 days or fewer at a time.' } };
  if (reason.length < 3) return { status: 400, body: { error: 'Enter the reason you\u2019re requesting off.' } };
  const list = JSON.parse(await redis.get(TIME_OFF_KEY) || '[]');
  const me = nameCoreKey(personName);
  if (list.some(r => nameCoreKey(r.employeeName) === me && r.status !== 'denied' && r.status !== 'cancelled' && r.start <= end && start <= r.end))
    return { status: 400, body: { error: 'You already have a request that covers some of those days.' } };
  const rec = { id: 'to_' + Date.now() + '_' + Math.floor(Math.random() * 1000), employeeName: String(personName).slice(0, 100), role, start, end, days, reason: reason.slice(0, 500), status: 'pending', submittedAt: new Date().toISOString() };
  list.push(rec);
  await redis.set(TIME_OFF_KEY, JSON.stringify(list));
  console.log(`[time-off] ${personName} requested ${start}${end !== start ? ' to ' + end : ''} (${days} day${days === 1 ? '' : 's'})`);
  return { status: 200, body: { ok: true, request: rec } };
}
async function myTimeOff(personName) {
  const me = nameCoreKey(personName);
  const cutoff = easternDateFromMs(Date.now() - 120 * 864e5);
  return JSON.parse(await redis.get(TIME_OFF_KEY) || '[]')
    .filter(r => nameCoreKey(r.employeeName) === me && (r.end || '') >= cutoff)
    .sort((a, b) => (b.start || '').localeCompare(a.start || ''))
    .map(r => ({ id: r.id, start: r.start, end: r.end, days: r.days, reason: r.reason, status: r.status, submittedAt: r.submittedAt, decidedAt: r.decidedAt || null, denyReason: r.denyReason || '' }));
}

[['/api/driver', requireDriverAuth, req => req.driverName, 'captain'],
 ['/api/wingman', requireWingmanAuth, req => req.wingmanName, 'wingman']].forEach(([base, auth, who, role]) => {
  app.post(base + '/time-off', auth, async (req, res) => {
    try { const r = await submitTimeOff(who(req), role, req.body || {}); res.status(r.status).json(r.body); }
    catch (err) { console.error('Time-off submit failed:', err.message); res.status(500).json({ error: 'Could not submit the request.' }); }
  });
  app.get(base + '/time-off', auth, async (req, res) => {
    try { res.json({ requests: await myTimeOff(who(req)) }); }
    catch (err) { res.status(500).json({ error: 'Could not load your requests.' }); }
  });
  app.post(base + '/expense/read', auth, async (req, res) => {
    try {
      const r = await readReceiptPhoto(req.body && req.body.photo);
      if (r.error) return res.status(400).json(r);
      res.json(r);
    } catch (err) { console.error('Receipt read failed:', err.message); res.status(500).json({ error: 'Could not read the receipt.' }); }
  });
  app.post(base + '/expense', auth, async (req, res) => {
    try { const r = await submitExpense(who(req), role, req.body || {}); res.status(r.status).json(r.body); }
    catch (err) { console.error('Expense submit failed:', err.message); res.status(500).json({ error: 'Could not submit the expense.' }); }
  });
  app.post(base + '/mileage', auth, async (req, res) => {
    try { const r = await submitMileage(who(req), role, req.body || {}); res.status(r.status).json(r.body); }
    catch (err) { console.error('Mileage submit failed:', err.message); res.status(500).json({ error: 'Could not submit mileage.' }); }
  });
  app.get(base + '/expenses', auth, async (req, res) => {
    try {
      const settings = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
      res.json({ expenses: await myExpenses(who(req)), categories: EXPENSE_CATEGORIES, mileageRate: Number(settings.extraPay.mileageRate) || 0 });
    }
    catch (err) { console.error('My expenses failed:', err.message); res.status(500).json({ error: 'Could not load expenses.' }); }
  });
});

// ============ Short-term loans (HUNK Portal -> My Money -> Extra Pay) ============
// A Hunk asks the Owner for a short-term loan (amount + reason). The Owner
// approves it in Extra Pay and splits the repayment over any number of
// paychecks; each paycheck's share comes off Extra Pay ("Loan Repayment").
// 'crew-loans' (Owner only): [{ id, employeeName, role, requestedAt, amount,
// reason, status: pending|approved|declined|canceled, approvedAmount,
// installments: [{ week, amount }], decidedAt, declineReason, paidOff }].
const CREW_LOANS_KEY = 'crew-loans';
async function submitLoan(personName, role, body) {
  const amount = Math.round((Number(String(body && body.amount || '').replace(/[^0-9.]/g, '')) || 0) * 100) / 100;
  const reason = String(body && body.reason || '').trim();
  if (!(amount >= 1) || amount > 10000) return { status: 400, body: { error: 'Enter the amount you need (up to $10,000).' } };
  if (reason.length < 3) return { status: 400, body: { error: 'Say what the loan is for.' } };
  // Sent by CashApp or Zelle -- same handle rules as expense reimbursements.
  const rv = readReimburseVia(body);
  if (!rv.ok) return { status: 400, body: { error: rv.error } };
  if (rv.via.method === 'paycheck') return { status: 400, body: { error: 'Choose CashApp or Zelle.' } };
  const loans = JSON.parse(await redis.get(CREW_LOANS_KEY) || '[]');
  const me = nameCoreKey(personName);
  if (loans.some(l => nameCoreKey(l.employeeName) === me && l.status === 'pending')) return { status: 400, body: { error: 'You already have a request waiting for an answer.' } };
  const id = 'loan_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  loans.push({ id, employeeName: String(personName).slice(0, 100), role, requestedAt: new Date().toISOString(), amount, reason: reason.slice(0, 500), status: 'pending', via: rv.via });
  await redis.set(CREW_LOANS_KEY, JSON.stringify(loans));
  console.log(`[loans] ${personName} requested a loan`);
  return { status: 200, body: { ok: true, id } };
}
async function myLoans(personName) {
  const me = nameCoreKey(personName);
  const paidWeeks = new Set(JSON.parse(await redis.get('labor-weeks') || '[]').map(w => w && w.weekStart));
  const cutoff = new Date(Date.now() - 365 * 864e5).toISOString();
  return JSON.parse(await redis.get(CREW_LOANS_KEY) || '[]')
    .filter(l => nameCoreKey(l.employeeName) === me && ((l.decidedAt || l.requestedAt || '') >= cutoff || l.status === 'approved'))
    .sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)))
    .map(l => ({ id: l.id, requestedAt: l.requestedAt, amount: l.amount, reason: l.reason, status: l.status, approvedAmount: l.approvedAmount, decidedAt: l.decidedAt || null,
      declineReason: l.declineReason || '', via: l.via || null, sentAt: l.sentAt || null, paidOff: l.paidOff ? { at: l.paidOff.at } : null,
      installments: (l.installments || []).map(i => ({ week: i.week, amount: i.amount, paid: paidWeeks.has(i.week) })) }));
}
[['/api/driver', requireDriverAuth, req => req.driverName, 'captain'],
 ['/api/wingman', requireWingmanAuth, req => req.wingmanName, 'wingman']].forEach(([base, auth, who, role]) => {
  app.get(base + '/loans', auth, async (req, res) => {
    try { res.json({ loans: await myLoans(who(req)) }); }
    catch (err) { console.error('My loans failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
  });
  app.post(base + '/loans', auth, async (req, res) => {
    try { const r = await submitLoan(who(req), role, req.body || {}); res.status(r.status).json(r.body); }
    catch (err) { console.error('Loan request failed:', err.message); res.status(500).json({ error: 'Could not send the request.' }); }
  });
  app.post(base + '/loans/:id/cancel', auth, async (req, res) => {
    try {
      const loans = JSON.parse(await redis.get(CREW_LOANS_KEY) || '[]');
      const l = loans.find(x => x.id === req.params.id && nameCoreKey(x.employeeName) === nameCoreKey(who(req)));
      if (!l || l.status !== 'pending') return res.status(400).json({ error: 'Only a request still waiting for an answer can be canceled.' });
      l.status = 'canceled'; l.decidedAt = new Date().toISOString();
      await redis.set(CREW_LOANS_KEY, JSON.stringify(loans));
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: 'Could not cancel.' }); }
  });
});

// ============ Company Store (Printful) ============
// Branded items are designed in Printful (Stores -> products); the HUNK
// Portal lists them, and an employee orders for himself, shipped to his home.
// He sees Printful's own cost: the item, shipping and tax, no markup.
// Pay: by card (a Square payment link -- the order goes to Printful once
// paid), or by payroll deduction up to the cap in Configuration -> Pay (the
// cost comes off his next paycheck in Extra Pay's Loans & Store column).
// Orders over the "no approval needed" amount wait for the Owner.
// 'company-store-orders' (Owner only): [{ id, employeeName, role, createdAt,
// items: [{ variantId, productName, name, size, color, qty, image }],
// address, pay: card|payroll, costs: { subtotal, shipping, tax, total },
// total, needsApproval, approvedAt, approvedBy, status, pay link fields,
// printful: { id, status, shipments }, deduction: { week, amount } }].
// status: awaiting_approval | awaiting_payment | submitted | shipped |
// declined | canceled | failed.
const STORE_ORDERS_KEY = 'company-store-orders';
const STORE_ADDR_KEY = 'company-store-addresses';   // employee key -> last ship-to address
const storeCfg = async () => Object.assign({ enabled: false, payrollMax: 0, autoApproveMax: 0, shipMode: 'home', shipAddress: {} }, (await getAppSettings()).companyStore || {});
const storeShipsToCompany = (cfg, pay) => pay === 'payroll' || cfg.shipMode === 'all';
const storePersonName = n => { const p = String(n || '').split(','); return p.length > 1 ? `${p[1].trim()} ${p[0].trim()}` : String(n || '').trim(); };
const storeMoney = n => Math.round((Number(n) || 0) * 100) / 100;
const printfulReady = () => !!process.env.PRINTFUL_API_KEY;
async function printfulApi(path, opts) {
  const key = process.env.PRINTFUL_API_KEY;
  if (!key) throw new Error('Printful isn’t connected yet.');
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  if (process.env.PRINTFUL_STORE_ID) headers['X-PF-Store-Id'] = process.env.PRINTFUL_STORE_ID;
  const r = await fetch('https://api.printful.com' + path, { method: (opts && opts.method) || 'GET', headers, body: opts && opts.body ? JSON.stringify(opts.body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Printful: ' + ((d.error && d.error.message) || (typeof d.result === 'string' ? d.result : '') || ('HTTP ' + r.status)));
  return d.result;
}
// Catalog: every product in the Printful store that isn't ignored, with the
// variants still for sale. Cached 10 minutes.
let storeCatalogCache = { at: 0, products: null, error: null }, storeCatalogLogged = false;
async function storeCatalog(force) {
  if (!force && storeCatalogCache.products && Date.now() - storeCatalogCache.at < 10 * 60e3) return storeCatalogCache.products;
  const list = await printfulApi('/store/products?limit=100');
  const products = [];
  for (const p of (Array.isArray(list) ? list : [])) {
    if (!p || p.is_ignored) continue;
    const d = await printfulApi('/store/products/' + p.id);
    const variants = ((d && d.sync_variants) || [])
      .filter(v => v && !v.is_ignored && v.synced !== false && !/discontinued|^out_of_stock/.test(String(v.availability_status || '')))
      .map(v => {
        // Every mockup saved on the listing (front, back, sleeves, ...), not just the first.
        const images = [];
        (v.files || []).filter(f => f && /preview|mockup/.test(String(f.type || '')))   // Printful marks these 'visible: false'; they're still the mockups
          .forEach(f => { const u = f.preview_url || f.url || f.thumbnail_url; if (u && !images.includes(u)) images.push(u); });
        if (!images.length && v.product && v.product.image) images.push(v.product.image);
        return { id: v.id, name: v.name || '', size: v.size || '', color: v.color || '', image: images[0] || p.thumbnail_url || '', images };
      });
    if (!storeCatalogLogged) { storeCatalogLogged = true; const sv = (d && d.sync_variants) || []; console.log(`[store] Printful product "${p.name}": ${sv.length} variants; files on the first: ${JSON.stringify(((sv[0] || {}).files || []).map(f => f.type + (f.visible === false ? '(hidden)' : '')))}`); }
    if (variants.length) products.push({ id: p.id, name: p.name || 'Item', thumb: p.thumbnail_url || (variants[0] && variants[0].image) || '', variants });
  }
  storeCatalogCache = { at: Date.now(), products, error: null };
  return products;
}
const storeVariant = (products, id) => { for (const p of products) { const v = p.variants.find(x => String(x.id) === String(id)); if (v) return { p, v }; } return null; };
// A Printful recipient from the address the employee typed.
function storeRecipient(a, name) {
  return { name: String(a.name || name || '').slice(0, 80), company: String(a.company || '').slice(0, 80) || undefined, address1: String(a.address1 || '').slice(0, 120), address2: String(a.address2 || '').slice(0, 120) || undefined,
    city: String(a.city || '').slice(0, 60), state_code: String(a.state || '').toUpperCase().slice(0, 2), country_code: 'US', zip: String(a.zip || '').slice(0, 10),
    phone: String(a.phone || '').slice(0, 20) || undefined };
}
function storeAddressError(a) {
  if (!a || String(a.name || '').trim().length < 2) return 'Enter the name to ship to.';
  if (String(a.address1 || '').trim().length < 4) return 'Enter the street address.';
  if (String(a.city || '').trim().length < 2) return 'Enter the city.';
  if (!/^[A-Za-z]{2}$/.test(String(a.state || '').trim())) return 'Enter the 2-letter state (like GA).';
  if (!/^\d{5}(-\d{4})?$/.test(String(a.zip || '').trim())) return 'Enter a 5-digit ZIP code.';
  return null;
}
// Printful's own cost for a cart shipped to an address: items, shipping, tax.
async function storeEstimate(items, address, name) {
  const r = await printfulApi('/orders/estimate-costs', { method: 'POST', body: { recipient: storeRecipient(address, name), items: items.map(i => ({ sync_variant_id: Number(i.variantId), quantity: i.qty })) } });
  const c = (r && r.costs) || {};
  const total = storeMoney(c.total);
  if (!(total > 0)) throw new Error('Printful couldn’t price this order — try again in a minute.');
  return { subtotal: storeMoney(c.subtotal), shipping: storeMoney(c.shipping), tax: storeMoney(Number(c.tax || 0) + Number(c.vat || 0)), discount: storeMoney(c.discount), fees: storeMoney(Number(c.digitization || 0) + Number(c.additional_fee || 0) + Number(c.fulfillment_fee || 0)), total };
}
// Per-item cost (no shipping or tax), for the price on each product. Cached a day.
const storeItemCost = {};
async function storeItemCosts(product) {
  const out = {}, todo = [];
  product.variants.forEach(v => { const c = storeItemCost[v.id]; if (c && Date.now() - c.at < 864e5) out[v.id] = c.cost; else todo.push(v); });
  const sample = { name: 'Price check', address1: '1 Broad St', city: 'Augusta', state: 'GA', zip: '30901' };
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(async v => {
      try { const e = await storeEstimate([{ variantId: v.id, qty: 1 }], sample, 'Price check'); storeItemCost[v.id] = { at: Date.now(), cost: e.subtotal }; out[v.id] = e.subtotal; } catch (err) { /* left unpriced */ }
    }));
  }
  return out;
}
async function loadStoreOrders() { return JSON.parse(await redis.get(STORE_ORDERS_KEY) || '[]'); }
async function saveStoreOrders(list) { await redis.set(STORE_ORDERS_KEY, JSON.stringify(list)); }
// Square payment link for a card order. The money goes to the business's
// Square account; the order is sent to Printful once Square shows it paid.
async function storeCreatePayLink(o) {
  const token = process.env.SQUARE_ACCESS_TOKEN, locationId = process.env.SQUARE_LOCATION_ID;
  if (!token || !locationId) throw new Error('Card payments need Square connected on the server.');
  const r = await fetch('https://connect.squareup.com/v2/online-checkout/payment-links', {
    method: 'POST', headers: { 'Square-Version': '2026-07-15', Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ idempotency_key: o.id + '-link', description: `Company Store order for ${o.employeeName}`,
      quick_pay: { name: `College Hunks Company Store — ${o.items.reduce((t, i) => t + i.qty, 0)} item(s)`, price_money: { amount: Math.round(o.total * 100), currency: 'USD' }, location_id: locationId },
      payment_note: `Company Store ${o.id} — ${o.employeeName}` })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.payment_link) throw new Error('Square: ' + (((d.errors || [])[0] || {}).detail || ('HTTP ' + r.status)));
  o.payLink = { id: d.payment_link.id, url: d.payment_link.url, orderId: d.payment_link.order_id, at: new Date().toISOString() };
}
async function storeCheckPaid(o) {
  const token = process.env.SQUARE_ACCESS_TOKEN;
  if (!token || !o.payLink || !o.payLink.orderId) return false;
  const r = await fetch('https://connect.squareup.com/v2/orders/' + encodeURIComponent(o.payLink.orderId), { headers: { 'Square-Version': '2026-07-15', Authorization: 'Bearer ' + token } });
  if (!r.ok) return false;
  const ord = ((await r.json().catch(() => ({}))) || {}).order || {};
  const paid = (ord.tenders || []).length > 0 && ['OPEN', 'COMPLETED'].includes(ord.state);
  if (paid) o.paidAt = o.paidAt || new Date().toISOString();
  return paid;
}
// Moves an order along as far as it can go right now.
async function storeAdvance(o) {
  if (['declined', 'canceled', 'submitted', 'shipped'].includes(o.status)) return;
  if (o.needsApproval && !o.approvedAt) { o.status = 'awaiting_approval'; return; }
  if (o.pay === 'card' && !o.paidAt) {
    if (!o.payLink) { try { await storeCreatePayLink(o); } catch (err) { o.status = 'failed'; o.error = err.message; return; } }
    if (!(await storeCheckPaid(o).catch(() => false))) { o.status = 'awaiting_payment'; delete o.error; return; }
  }
  try {
    const r = await printfulApi('/orders?confirm=true', { method: 'POST', body: { external_id: o.id, shipping: 'STANDARD', recipient: storeRecipient(o.address, o.employeeName),
      items: o.items.map(i => ({ sync_variant_id: Number(i.variantId), quantity: i.qty })) } });
    o.printful = { id: r && r.id, status: (r && r.status) || 'pending', shipments: [] };
    o.submittedAt = new Date().toISOString(); o.status = 'submitted'; delete o.error;
    if (r && r.costs && Number(r.costs.total) > 0) o.chargedTotal = storeMoney(r.costs.total);
    if (o.pay === 'payroll') o.deduction = { week: payWeekStartOf(easternDateFromMs(Date.now())), amount: o.total };
    console.log(`[store] ${o.id} sent to Printful for ${o.employeeName} (${o.pay})`);
  } catch (err) { o.status = 'failed'; o.error = err.message; console.error(`[store] ${o.id} could not be sent to Printful:`, err.message); }
}
// Shipping updates from Printful (and payments from Square), for open orders.
async function storeRefresh(list) {
  let changed = false;
  for (const o of list) {
    if (o.status === 'awaiting_payment') { const before = o.status; await storeAdvance(o); if (o.status !== before) changed = true; continue; }
    if (o.status !== 'submitted' || !o.printful) continue;
    if (o.checkedAt && Date.now() - Date.parse(o.checkedAt) < 30 * 60e3) continue;
    try {
      const r = await printfulApi('/orders/@' + encodeURIComponent(o.id));
      o.checkedAt = new Date().toISOString(); changed = true;
      o.printful.status = r.status;
      o.printful.shipments = (r.shipments || []).map(s => ({ carrier: s.carrier || '', service: s.service || '', tracking: s.tracking_number || '', url: s.tracking_url || '', shippedAt: s.shipped_at || s.ship_date || null }));
      if (r.status === 'fulfilled') o.status = 'shipped';
      if (r.status === 'canceled') { o.status = 'canceled'; o.canceledBy = 'Printful'; delete o.deduction; }
    } catch (err) { /* try again later */ }
  }
  return changed;
}
async function storeRefreshAll() {
  if (!printfulReady()) return;
  try { const list = await loadStoreOrders(); if (await storeRefresh(list)) await saveStoreOrders(list); } catch (e) { console.error('Store refresh failed:', e.message); }
}
setInterval(storeRefreshAll, 10 * 60e3);
// Shipped to the company: the Owner marks it received, then the employee
// gets a pop-up in the HUNK Portal until he marks it picked up.
const storeReadyForPickup = o => !!(o.toCompany && o.receivedAt && !o.pickedUpAt && !['canceled', 'declined'].includes(o.status));
const storeOrderPublic = o => ({ id: o.id, createdAt: o.createdAt, items: o.items, address: o.toCompany ? null : o.address, toCompany: !!o.toCompany, receivedAt: o.receivedAt || null, pickedUpAt: o.pickedUpAt || null, pay: o.pay, costs: o.costs, total: o.total, status: o.status,
  payUrl: o.status === 'awaiting_payment' && o.payLink ? o.payLink.url : null, paidAt: o.paidAt || null, declineReason: o.declineReason || '',
  shipments: (o.printful && o.printful.shipments) || [], printfulStatus: (o.printful && o.printful.status) || null, deduction: o.deduction || null, error: o.status === 'failed' ? 'The office is looking into it.' : '' });

[['/api/driver', requireDriverAuth, req => req.driverName, 'captain'],
 ['/api/wingman', requireWingmanAuth, req => req.wingmanName, 'wingman']].forEach(([base, auth, who, role]) => {
  app.get(base + '/store', auth, async (req, res) => {
    try {
      const cfg = await storeCfg();
      if (!cfg.enabled || !printfulReady()) return res.json({ open: false });
      const me = nameCoreKey(who(req));
      const list = await loadStoreOrders();
      const mine = list.filter(o => nameCoreKey(o.employeeName) === me);
      // The home-screen tile only needs to know the store is open.
      if (req.query.peek) return res.json({ open: true, toPay: mine.filter(o => o.status === 'awaiting_payment').length, toPickUp: mine.filter(storeReadyForPickup).map(storeOrderPublic) });
      if (await storeRefresh(mine)) await saveStoreOrders(list);
      let products = [], error = null;
      try { products = await storeCatalog(); } catch (err) { error = 'The store couldn’t load right now — try again in a bit.'; console.error('Store catalog failed:', err.message); }
      const addr = JSON.parse(await redis.get(STORE_ADDR_KEY) || '{}')[me] || null;
      const sa = cfg.shipAddress || {};
      res.json({ open: true, products, error, payrollMax: Number(cfg.payrollMax) || 0, address: addr,
        shipMode: cfg.shipMode === 'all' ? 'all' : 'home', payrollReady: !storeAddressError(Object.assign({}, sa, { name: 'x x' })),
        orders: mine.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 30).map(storeOrderPublic) });
    } catch (err) { console.error('Store load failed:', err.message); res.status(500).json({ error: 'Could not load the store.' }); }
  });
  // Every item's price at once, for the "from $X" on the product list.
  app.get(base + '/store/prices', auth, async (req, res) => {
    try {
      const prices = {};
      for (const p of await storeCatalog()) Object.assign(prices, await storeItemCosts(p));
      res.json({ prices });
    } catch (err) { res.status(500).json({ error: 'Could not price the store.' }); }
  });
  app.get(base + '/store/prices/:productId', auth, async (req, res) => {
    try {
      const p = (await storeCatalog()).find(x => String(x.id) === String(req.params.productId));
      if (!p) return res.status(404).json({ error: 'Not found.' });
      res.json({ prices: await storeItemCosts(p) });
    } catch (err) { res.status(500).json({ error: 'Could not price this item.' }); }
  });
  // Exact total (items, shipping, tax) for the cart, before ordering.
  const readCart = async (body, cfg, person) => {
    const products = await storeCatalog();
    const items = [];
    for (const it of ((body && body.items) || []).slice(0, 20)) {
      const hit = storeVariant(products, it.variantId), qty = Math.floor(Number(it.qty) || 0);
      if (!hit || qty < 1 || qty > 20) return { error: 'An item in your cart isn’t available anymore.' };
      items.push({ variantId: hit.v.id, productName: hit.p.name, name: hit.v.name, size: hit.v.size, color: hit.v.color, qty, image: hit.v.image || hit.p.thumb });
    }
    if (!items.length) return { error: 'Your cart is empty.' };
    const pay = (body && body.pay) === 'payroll' ? 'payroll' : 'card';
    // Shipped to the address in Configuration: addressed to the employee there.
    const toCompany = storeShipsToCompany(cfg, pay);
    const a = toCompany ? Object.assign({}, cfg.shipAddress || {}, { name: storePersonName(person), company: (cfg.shipAddress || {}).name || '' }) : ((body && body.address) || {});
    const bad = storeAddressError(a);
    if (bad) return { error: toCompany ? (pay === 'payroll' ? 'Paycheck orders aren\u2019t set up yet \u2014 pay by card, or let the office know.' : 'The store\u2019s shipping address isn\u2019t set up yet \u2014 let the office know.') : bad };
    const address = { name: String(a.name).trim().slice(0, 80), company: String(a.company || '').trim().slice(0, 80), address1: String(a.address1).trim().slice(0, 120), address2: String(a.address2 || '').trim().slice(0, 120), city: String(a.city).trim().slice(0, 60), state: String(a.state).trim().toUpperCase(), zip: String(a.zip).trim(), phone: String(a.phone || '').trim().slice(0, 20) };
    return { items, address, toCompany };
  };
  app.post(base + '/store/quote', auth, async (req, res) => {
    try {
      const cfg = await storeCfg();
      if (!cfg.enabled || !printfulReady()) return res.status(400).json({ error: 'The store is closed.' });
      const c = await readCart(req.body, cfg, who(req));
      if (c.error) return res.status(400).json({ error: c.error });
      const costs = await storeEstimate(c.items, c.address, who(req));
      res.json({ costs, payrollMax: Number(cfg.payrollMax) || 0 });
    } catch (err) { console.error('Store quote failed:', err.message); res.status(500).json({ error: /address|recipient|zip|state/i.test(err.message) ? 'Printful couldn’t ship to that address — check it and try again.' : 'Could not get a price — try again.' }); }
  });
  app.post(base + '/store/orders', auth, async (req, res) => {
    try {
      const cfg = await storeCfg();
      if (!cfg.enabled || !printfulReady()) return res.status(400).json({ error: 'The store is closed.' });
      const pay = (req.body || {}).pay === 'payroll' ? 'payroll' : 'card';
      const c = await readCart(req.body, cfg, who(req));
      if (c.error) return res.status(400).json({ error: c.error });
      const costs = await storeEstimate(c.items, c.address, who(req));
      const payrollMax = Number(cfg.payrollMax) || 0;
      if (pay === 'payroll' && !(payrollMax > 0)) return res.status(400).json({ error: 'Payroll deduction isn’t available — pay by card.' });
      if (pay === 'payroll' && costs.total > payrollMax) return res.status(400).json({ error: `Payroll deduction is for orders up to $${payrollMax.toFixed(2)}. This one is $${costs.total.toFixed(2)} — pay by card or take something out.` });
      const name = who(req), me = nameCoreKey(name);
      const list = await loadStoreOrders();
      if (list.filter(o => nameCoreKey(o.employeeName) === me && ['awaiting_approval', 'awaiting_payment'].includes(o.status)).length >= 3) return res.status(400).json({ error: 'You have orders still waiting — finish or cancel those first.' });
      const id = 'cs' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
      const autoMax = Number(cfg.autoApproveMax) || 0;
      const o = { id, employeeName: String(name).slice(0, 100), role, createdAt: new Date().toISOString(), items: c.items, address: c.address, toCompany: !!c.toCompany, pay, costs, total: costs.total, needsApproval: !(costs.total <= autoMax), status: 'new' };
      await storeAdvance(o);
      list.push(o); await saveStoreOrders(list);
      if (!c.toCompany) { const addrs = JSON.parse(await redis.get(STORE_ADDR_KEY) || '{}'); addrs[me] = c.address; await redis.set(STORE_ADDR_KEY, JSON.stringify(addrs)); }
      console.log(`[store] ${name} ordered ${id} ($${o.total.toFixed(2)}, ${pay}) -> ${o.status}`);
      res.json({ ok: true, order: storeOrderPublic(o) });
    } catch (err) { console.error('Store order failed:', err.message); res.status(500).json({ error: 'Could not place the order — try again.' }); }
  });
  app.post(base + '/store/orders/:id/picked-up', auth, async (req, res) => {
    try {
      const list = await loadStoreOrders();
      const o = list.find(x => x.id === req.params.id && nameCoreKey(x.employeeName) === nameCoreKey(who(req)));
      if (!o || !storeReadyForPickup(o)) return res.status(400).json({ error: 'This order isn\u2019t waiting for pickup.' });
      o.pickedUpAt = new Date().toISOString();
      await saveStoreOrders(list);
      console.log(`[store] ${o.employeeName} picked up ${o.id}`);
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
  });
  app.post(base + '/store/orders/:id/cancel', auth, async (req, res) => {
    try {
      const list = await loadStoreOrders();
      const o = list.find(x => x.id === req.params.id && nameCoreKey(x.employeeName) === nameCoreKey(who(req)));
      if (!o || !['awaiting_approval', 'awaiting_payment', 'failed'].includes(o.status)) return res.status(400).json({ error: 'This order can’t be canceled anymore.' });
      if (o.status === 'awaiting_payment' && (await storeCheckPaid(o).catch(() => false))) { await storeAdvance(o); await saveStoreOrders(list); return res.status(400).json({ error: 'This one is already paid, so it’s on its way to be made.' }); }
      o.status = 'canceled'; o.canceledAt = new Date().toISOString(); o.canceledBy = 'employee';
      await saveStoreOrders(list); res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: 'Could not cancel.' }); }
  });
});
// Manager Review -> Company Store. Any admin sees the orders and marks
// packages received; approving, declining, retrying and canceling (money)
// are the Owner's.
const storeIsOwner = async req => { const o = await ownerEmailSetting(); return !!o && o === String(req.userEmail || '').toLowerCase(); };
app.get('/api/admin/store', requireAuth, requireAdmin, async (req, res) => {
  try {
    const list = await loadStoreOrders();
    if (printfulReady() && await storeRefresh(list)) await saveStoreOrders(list);
    let products = null, catalogError = null;
    if (printfulReady()) { try { products = (await storeCatalog(req.query.refresh === '1')).length; } catch (err) { catalogError = err.message; } }
    res.json({ canApprove: await storeIsOwner(req), connected: printfulReady(), squareReady: !!(process.env.SQUARE_ACCESS_TOKEN && process.env.SQUARE_LOCATION_ID), products, catalogError,
      orders: list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 200).map(o => Object.assign(storeOrderPublic(o), { address: o.address, employeeName: o.employeeName, receivedBy: o.receivedBy || '', needsApproval: !!o.needsApproval, approvedAt: o.approvedAt || null, approvedBy: o.approvedBy || '', submittedAt: o.submittedAt || null, chargedTotal: o.chargedTotal || null, adminError: o.error || '' })) });
  } catch (err) { console.error('Store admin load failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/store/:id/:action', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { id, action } = req.params;
    if (!['approve', 'decline', 'retry', 'cancel', 'received', 'unreceive'].includes(action)) return res.status(404).json({ error: 'Not found.' });
    if (!['received', 'unreceive'].includes(action) && !(await storeIsOwner(req))) return res.status(403).json({ error: 'Only the Owner can do that.' });
    const list = await loadStoreOrders(), o = list.find(x => x.id === id);
    if (!o) return res.status(404).json({ error: 'Not found.' });
    if (action === 'approve') {
      if (o.status !== 'awaiting_approval') return res.status(400).json({ error: 'This order isn’t waiting for approval.' });
      o.approvedAt = new Date().toISOString(); o.approvedBy = req.userEmail || '';
      await storeAdvance(o);
    } else if (action === 'decline') {
      if (o.status !== 'awaiting_approval') return res.status(400).json({ error: 'This order isn’t waiting for approval.' });
      o.status = 'declined'; o.declineReason = String((req.body || {}).reason || '').trim().slice(0, 300); o.declinedAt = new Date().toISOString();
    } else if (action === 'received') {
      if (!o.toCompany || !['submitted', 'shipped'].includes(o.status)) return res.status(400).json({ error: 'Only an order shipped to you can be marked received.' });
      o.receivedAt = new Date().toISOString(); o.receivedBy = req.userEmail || '';
    } else if (action === 'unreceive') {
      if (o.pickedUpAt) return res.status(400).json({ error: 'It\u2019s already been picked up.' });
      delete o.receivedAt; delete o.receivedBy;
    } else if (action === 'retry') {
      if (o.status !== 'failed') return res.status(400).json({ error: 'Only an order that failed can be retried.' });
      o.status = 'new'; await storeAdvance(o);
    } else {
      if (!['awaiting_approval', 'awaiting_payment', 'failed'].includes(o.status)) return res.status(400).json({ error: 'Once it’s sent to Printful, cancel it in Printful.' });
      o.status = 'canceled'; o.canceledAt = new Date().toISOString(); o.canceledBy = req.userEmail || 'office';
    }
    await saveStoreOrders(list);
    res.json({ ok: true, status: o.status, error: o.error || '' });
  } catch (err) { console.error('Store action failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});

// ============ My Tips (HUNK Portal) ============
// Each person's own tips for this pay week (Mon-Sun, by job date) and last
// week, from the Tip Allocator -- split evenly among everyone allocated to
// the job, exactly as Extra Pay pays them. Only allocated tips appear.
function payWeekStartOf(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const dow = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
  return d.toISOString().slice(0, 10);
}
async function myTipsFor(personName) {
  const raw = await redis.get('square-tip-allocations');
  const allocations = (raw ? JSON.parse(raw) : {}).allocations || {};
  const me = nameCoreKey(personName);
  const thisWeek = payWeekStartOf(easternDateFromMs(Date.now()));
  const lastWeekD = new Date(thisWeek + 'T00:00:00Z'); lastWeekD.setUTCDate(lastWeekD.getUTCDate() - 7);
  const lastWeek = lastWeekD.toISOString().slice(0, 10);
  const jobs = [];
  let lastWeekTotal = 0;
  Object.values(allocations).forEach(a => {
    if (!a || !a.date || !Array.isArray(a.employees) || a.employees.length === 0) return;
    if (!a.employees.some(n => nameCoreKey(n) === me)) return;
    const share = Math.round((Number(a.tipAmount) || 0) / a.employees.length * 100) / 100;
    const wk = payWeekStartOf(a.date);
    // A tip the office changed from what Square reported carries the
    // original amount and the reason given, so the crew can see why.
    const adjusted = a.originalTipAmount != null && Number(a.originalTipAmount) !== Number(a.tipAmount);
    if (wk === thisWeek) jobs.push({ date: a.date, jobNumber: a.jobNumber, tipAmount: Number(a.tipAmount) || 0, share, splitWays: a.employees.length,
      ...(adjusted ? { originalTipAmount: Number(a.originalTipAmount), adjustReason: String(a.adjustReason || '') } : {}) });
    else if (wk === lastWeek) lastWeekTotal += share;
  });
  jobs.sort((x, y) => (y.date || '').localeCompare(x.date || ''));
  const weekEnd = new Date(thisWeek + 'T00:00:00Z'); weekEnd.setUTCDate(weekEnd.getUTCDate() + 6);
  return { weekStart: thisWeek, weekEnd: weekEnd.toISOString().slice(0, 10),
    total: Math.round(jobs.reduce((t, j) => t + j.share, 0) * 100) / 100, jobs,
    lastWeekTotal: Math.round(lastWeekTotal * 100) / 100 };
}
// ============ My Money: Review Bonuses + Expected Commission ============
// Review bonuses are figured live (credited reviews by the date posted x the
// per-review amount). Expected commission is exactly what Extra Pay shows:
// each time the Owner opens Extra Pay it saves everyone's expected
// commission (after any damage deduction) per pay week; each person only
// ever gets his own.
const CREW_PAY_PREVIEW_KEY = 'crew-pay-preview';   // { payWeek: { publishedAt, people: { name: { commission, damage } } } }
// Only 5-star reviews earn the review bonus. Lower-star reviews can still be
// credited -- the crew sees them in the HUNK Portal as feedback. The rating
// is saved on the credit; credits saved before this rule have none and pay.
function reviewCreditPays(a) { return !(a && Number(a.rating) > 0 && Number(a.rating) < 5); }
async function myExtrasFor(personName) {
  const me = nameCoreKey(personName);
  const [allocRaw, previewRaw] = await Promise.all([redis.get('google-review-allocations'), redis.get(CREW_PAY_PREVIEW_KEY)]);
  const st = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
  const rate = Number((st.commission || {}).reviewBonusPerReview) || 0;
  const thisWeek = payWeekStartOf(easternDateFromMs(Date.now()));
  const lw = new Date(thisWeek + 'T00:00:00Z'); lw.setUTCDate(lw.getUTCDate() - 7); const lastWeek = lw.toISOString().slice(0, 10);
  const reviews = { rate, thisWeek: { count: 0, items: [] }, lastWeek: { count: 0 } };
  Object.values(JSON.parse(allocRaw || '{}')).forEach(a => {
    if (!a || !a.date || !(a.employees || []).some(n => nameCoreKey(n) === me)) return;
    if (!reviewCreditPays(a)) return;
    const wk = payWeekStartOf(a.date);
    if (wk === thisWeek) { reviews.thisWeek.count++; reviews.thisWeek.items.push({ date: a.date, reviewer: String(a.reviewerName || a.author || '').slice(0, 60) }); }
    else if (wk === lastWeek) reviews.lastWeek.count++;
  });
  reviews.thisWeek.items.sort((x, y) => y.date.localeCompare(x.date));
  reviews.thisWeek.amount = Math.round(reviews.thisWeek.count * rate * 100) / 100;
  reviews.lastWeek.amount = Math.round(reviews.lastWeek.count * rate * 100) / 100;
  reviews.weekStart = thisWeek;
  // Most recent pay week Extra Pay has figured.
  const preview = JSON.parse(previewRaw || '{}');
  const wk = Object.keys(preview).sort().reverse()[0];
  let commission = null;
  if (wk) {
    const entry = Object.entries((preview[wk] || {}).people || {}).find(([n]) => nameCoreKey(n) === me);
    const workWeek = new Date(wk + 'T00:00:00Z'); workWeek.setUTCDate(workWeek.getUTCDate() - 7);
    commission = { payWeek: wk, workWeekStart: workWeek.toISOString().slice(0, 10), publishedAt: preview[wk].publishedAt || null,
      amount: entry ? Math.round((Number(entry[1].commission) || 0) * 100) / 100 : 0, damage: entry ? Math.round((Number(entry[1].damage) || 0) * 100) / 100 : 0 };
  }
  return { reviews, commission };
}
app.get('/api/driver/my-extras', requireDriverAuth, async (req, res) => {
  try { res.json(await myExtrasFor(req.driverName)); } catch (err) { console.error('My extras failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});
app.get('/api/wingman/my-extras', requireWingmanAuth, async (req, res) => {
  try { res.json(await myExtrasFor(req.wingmanName)); } catch (err) { console.error('My extras failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});

// ---- Review shout-outs: a credited Google review pops up in the HUNK Portal ----
// Each crew member sees each review credited to them once, and taps to
// collect. Only reviews credited after this started (REVIEW_POP_START) pop up.
const REVIEW_POP_ACKS_KEY = 'review-popup-acks';   // { coreKey: [reviewId, ...] }
const REVIEW_POP_START = '2026-11-02T00:00:00Z';
app.get('/api/crew/review-shoutouts', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const key = nameCoreKey(me);
    const [allocRaw, reviewsRaw, acksRaw] = await Promise.all([redis.get('google-review-allocations'), redis.get(GOOGLE_REVIEWS_KEY), redis.get(REVIEW_POP_ACKS_KEY)]);
    const seen = new Set((JSON.parse(acksRaw || '{}')[key]) || []);
    const reviews = new Map(JSON.parse(reviewsRaw || '[]').map(r => [r.id, r]));
    const st = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
    const bonus = Number((st.commission || {}).reviewBonusPerReview) || 0;
    const list = Object.entries(JSON.parse(allocRaw || '{}'))
      .filter(([id, a]) => a && (a.allocatedAt || '') >= REVIEW_POP_START && !seen.has(id) && (a.employees || []).some(n => nameCoreKey(n) === key))
      .map(([id, a]) => { const r = reviews.get(id) || {}; const rating = Number(a.rating) || Number(r.rating) || 5;
        return { id, authorName: r.authorName || a.reviewerName || 'A customer', photoUrl: r.photoUrl || '', rating, text: r.text || '', date: r.date || a.date, publishedAt: r.publishedAt || null,
        // Below 5 stars: feedback to read and acknowledge, no bonus.
        feedback: !reviewCreditPays({ rating }),
        crew: (a.employees || []).filter(n => nameCoreKey(n) !== key) }; })
      .sort((x, y) => String(x.date).localeCompare(String(y.date)));
    res.json({ reviews: list, bonus });
  } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/crew/review-shoutouts/:id/ack', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const acks = JSON.parse(await redis.get(REVIEW_POP_ACKS_KEY) || '{}'), key = nameCoreKey(me);
    acks[key] = Array.from(new Set([...(acks[key] || []), String(req.params.id)])).slice(-500);
    await redis.set(REVIEW_POP_ACKS_KEY, JSON.stringify(acks));
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

app.get('/api/driver/my-tips', requireDriverAuth, async (req, res) => {
  try { res.json(await myTipsFor(req.driverName)); } catch (err) { console.error('My tips failed:', err.message); res.status(500).json({ error: 'Could not load tips.' }); }
});
app.get('/api/wingman/my-tips', requireWingmanAuth, async (req, res) => {
  try { res.json(await myTipsFor(req.wingmanName)); } catch (err) { console.error('My tips failed:', err.message); res.status(500).json({ error: 'Could not load tips.' }); }
});

// ============ Closed damage claims, shown to the crew ============
// When a damage claim is closed (its Resolution moved off Pending), the
// Captain and any wingmen it's charged to see it in their portal: the
// damage photos, the outcome, and their share coming off commission. Each
// person clears their own copy with "Reviewed". Acknowledgements live in
// their own key so the dashboard saving a claim never wipes them out.
const DAMAGE_ACKS_KEY = 'damage-claim-crew-acks';
const DAMAGE_RES_LABELS = { repaired: 'Repaired', replaced: 'Replaced', reimbursed: 'Reimbursed', denied: 'Denied', no_damage_found: 'No Damage Found' };

// Each person's share of a claim's cost, weighted by commission rate
// (Configuration -> Pay): the Captain at the driver rate, each wingman at
// the wingman rate. If both rates are 0, it falls back to an even split.
function damageCostShares(cost, captain, wingmen, rates) {
  const crew = [...new Set([captain, ...(wingmen || [])].filter(Boolean))];
  const weight = n => (n === captain ? Number(rates.driverRate) : Number(rates.wingmanRate)) || 0;
  const total = crew.reduce((t, n) => t + weight(n), 0);
  const shares = {};
  crew.forEach(n => { shares[n] = Math.round((total > 0 ? cost * weight(n) / total : cost / crew.length) * 100) / 100; });
  return { crew, shares, weighted: total > 0 };
}

async function crewDamageNoticesFor(personName) {
  const [claimsRaw, archiveRaw, acksRaw, reportsRaw] = await Promise.all([
    redis.get('damage-claims'), redis.get(JOB_ARCHIVE_KEY), redis.get(DAMAGE_ACKS_KEY), redis.get('moving-damage-reports')
  ]);
  const claims = claimsRaw ? JSON.parse(claimsRaw) : [];
  const archive = archiveRaw ? JSON.parse(archiveRaw) : [];
  const acks = acksRaw ? JSON.parse(acksRaw) : {};
  const reports = reportsRaw ? JSON.parse(reportsRaw) : [];
  const me = nameDedupKey(personName);
  const settingsRaw = await redis.get(APP_SETTINGS_KEY);
  const rates = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null).commission || {};
  const cutoff = easternDateFromMs(Date.now() - 60 * 24 * 60 * 60 * 1000);
  const out = [];
  claims.forEach(c => {
    const res = c.resolution || 'pending';
    if (res === 'pending') return;
    const closedOn = c.resolvedDate || String(c.createdAt || '').slice(0, 10);
    if (closedOn < cutoff) return;
    const job = archive.find(j => String(j.jobNumber) === String(c.jobNumber)) || {};
    const captain = c.costCaptainName || job.captainName || '';
    const crew = [...new Set([captain, ...(c.costWingmen || [])].filter(Boolean))];
    if (!crew.some(n => nameDedupKey(n) === me)) return;
    if (acks[c.id] && acks[c.id][me]) return;
    const cost = Number(c.totalCost) || 0;
    const deducted = cost > 0 && c.costRecordedAt;
    const split = damageCostShares(cost, captain, c.costWingmen, rates);
    const mine = Object.keys(split.shares).find(n => nameDedupKey(n) === me);
    const share = deducted && mine ? split.shares[mine] : 0;
    const report = reports.find(r => String(r.jobNumber) === String(c.jobNumber)) || {};
    out.push({
      claimId: c.id, jobNumber: c.jobNumber, clientName: c.clientName || job.clientName || '',
      outcome: DAMAGE_RES_LABELS[res] || 'Closed', closedOn,
      totalCost: cost, share, splitWays: crew.length, weightedSplit: split.weighted, isCaptain: nameDedupKey(captain) === me, jobDate: job.assignmentDate || null,
      photoCount: (c.photos || []).length + (report.causedPhotoKeys || []).length
    });
  });
  return out.sort((a, b) => (b.closedOn || '').localeCompare(a.closedOn || ''));
}

async function crewDamagePhotos(personName, claimId) {
  const notices = await crewDamageNoticesFor(personName);
  const n = notices.find(x => x.claimId === claimId);
  if (!n) return null;
  const claims = JSON.parse(await redis.get('damage-claims') || '[]');
  const c = claims.find(x => x.id === claimId);
  const report = JSON.parse(await redis.get('moving-damage-reports') || '[]').find(r => String(r.jobNumber) === String(c.jobNumber)) || {};
  const keys = [...(c.photos || []).map(p => `damage-claim-photo-${c.id}-${p.id}`), ...(report.causedPhotoKeys || [])].slice(0, 12);
  const photos = [];
  for (const k of keys) {
    const raw = await redis.get(k);
    let uri = null; try { uri = raw ? JSON.parse(raw) : null; } catch (e) { uri = raw; }
    if (typeof uri === 'string' && uri.startsWith('data:image/')) photos.push(uri);
  }
  return photos;
}

async function acknowledgeCrewDamage(personName, claimId) {
  const notices = await crewDamageNoticesFor(personName);
  if (!notices.some(x => x.claimId === claimId)) return false;
  const acks = JSON.parse(await redis.get(DAMAGE_ACKS_KEY) || '{}');
  acks[claimId] = acks[claimId] || {};
  acks[claimId][nameDedupKey(personName)] = { name: personName, at: new Date().toISOString() };
  await redis.set(DAMAGE_ACKS_KEY, JSON.stringify(acks));
  return true;
}

[['/api/driver/damage-notices', requireDriverAuth, req => req.driverName],
 ['/api/wingman/damage-notices', requireWingmanAuth, req => req.wingmanName]].forEach(([base, auth, who]) => {
  app.get(base, auth, async (req, res) => {
    try { res.json({ notices: await crewDamageNoticesFor(who(req)) }); }
    catch (err) { console.error('Damage notices failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
  });
  app.get(base + '/:claimId/photos', auth, async (req, res) => {
    try {
      const photos = await crewDamagePhotos(who(req), req.params.claimId);
      if (!photos) return res.status(404).json({ error: 'Not found.' });
      res.json({ photos });
    } catch (err) { console.error('Damage notice photos failed:', err.message); res.status(500).json({ error: 'Could not load photos.' }); }
  });
  app.post(base + '/:claimId/reviewed', auth, async (req, res) => {
    try {
      if (!(await acknowledgeCrewDamage(who(req), req.params.claimId))) return res.status(404).json({ error: 'Not found.' });
      console.log(`[damage-notice] ${who(req)} reviewed claim ${req.params.claimId}`);
      res.json({ ok: true });
    } catch (err) { console.error('Damage notice review failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
  });
});

// ============ Captain -> Wingman task assignment ============
// A Captain's own tasks for today (anything not cancelled), so the
// Driver Portal can show what's assigned, to whom, and whether it's done.
app.get('/api/driver/wingman-tasks', requireDriverAuth, async (req, res) => {
  try {
    const today = todayIsoDate();
    const tasks = (await loadWingmanTasks())
      .filter(t => t.date === today && t.status !== 'cancelled' && nameDedupKey(t.captainName) === nameDedupKey(req.driverName));
    res.json({ tasks, taskTypes: WINGMAN_TASK_TYPES });
  } catch (err) {
    console.error('Captain wingman-task list failed:', err.message);
    res.status(500).json({ error: 'Could not load tasks.' });
  }
});

app.post('/api/driver/wingman-tasks', requireDriverAuth, async (req, res) => {
  const { type, wingmanName } = req.body || {};
  if (!WINGMAN_TASK_TYPES[type]) return res.status(400).json({ error: 'Unknown task.' });
  if (typeof wingmanName !== 'string' || !wingmanName.trim()) return res.status(400).json({ error: 'Pick a wingman.' });
  try {
    // Same eligible list as the Wingman Review dropdown: the payroll roster
    // minus every active driver.
    const [weeksRaw, manualRaw, activeDriverKeys] = await Promise.all([
      redis.get('labor-weeks'),
      redis.get('roster-manual-additions'),
      fetchActiveDriverKeys()
    ]);
    const weeks = weeksRaw ? JSON.parse(weeksRaw) : [];
    const manualAdditions = manualRaw ? JSON.parse(manualRaw) : [];
    const rules = await loadRoleRules();
    // Wingman-checked, and not a Captain (Captains sign in to Driver Tools,
    // where wingman tasks don't show).
    const eligible = computeRosterNames(weeks, manualAdditions).filter(n => rules.isWingman(n) && !rules.isCaptain(n) && nameCoreKey(n) !== nameCoreKey(req.driverName));
    const match = eligible.find(n => nameDedupKey(n) === nameDedupKey(wingmanName));
    if (!match) return res.status(400).json({ error: 'That person isn\u2019t on the wingman roster.' });

    const today = todayIsoDate();
    const tasks = await loadWingmanTasks();
    const existing = tasks.find(t => t.date === today && t.type === type && t.status !== 'cancelled' && nameDedupKey(t.captainName) === nameDedupKey(req.driverName));
    if (existing) {
      return res.status(409).json({ error: existing.status === 'open'
        ? `Already assigned to ${existing.wingmanName} \u2014 unassign it first to hand it to someone else.`
        : 'That task is already done for today.' });
    }
    const task = {
      id: 'wtask_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      type,
      captainName: req.driverName,
      wingmanName: match,
      date: today,
      status: 'open',
      createdAt: new Date().toISOString()
    };
    // Keep the list from growing forever: drop anything older than 60 days.
    const cutoff = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const kept = tasks.filter(t => (t.date || '') >= cutoff);
    kept.push(task);
    await redis.set(WINGMAN_TASKS_KEY, JSON.stringify(kept));
    res.json({ ok: true, task });
  } catch (err) {
    console.error('Wingman task assignment failed:', err.message);
    res.status(500).json({ error: 'Could not assign that task.' });
  }
});

app.delete('/api/driver/wingman-tasks/:id', requireDriverAuth, async (req, res) => {
  try {
    const tasks = await loadWingmanTasks();
    const task = tasks.find(t => t.id === req.params.id);
    if (!task || nameDedupKey(task.captainName) !== nameDedupKey(req.driverName)) return res.status(404).json({ error: 'Task not found.' });
    if (task.status !== 'open') return res.status(409).json({ error: 'That task is already done.' });
    task.status = 'cancelled';
    task.cancelledAt = new Date().toISOString();
    await redis.set(WINGMAN_TASKS_KEY, JSON.stringify(tasks));
    res.json({ ok: true });
  } catch (err) {
    console.error('Wingman task cancel failed:', err.message);
    res.status(500).json({ error: 'Could not unassign that task.' });
  }
});

// ============ Wingman Portal endpoints ============
app.get('/api/wingman/motive-locations', requireWingmanAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const result = await fetchMotiveTruckLocations();
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json({ trucks: result.trucks });
});

// Same current-month scoring the admin Wingman Metrics tile uses, shaped
// exactly like the Captain Leaderboard's response so the portal renders
// it with the same component.
app.get('/api/wingman/leaderboard', requireWingmanAuth, async (req, res) => {
  try {
    const { activeMonth } = await getActiveWingmanMetricsMonth();
    const [ratingsRaw, activeDriverKeys] = await Promise.all([
      redis.get('wingman-ratings'),
      fetchNotWingmanKeys()
    ]);
    const ratings = ratingsRaw ? JSON.parse(ratingsRaw) : [];
    const scores = computeWingmanScoresForMonth(activeMonth, ratings, activeDriverKeys);
    const entries = Object.keys(scores)
      .filter(name => scores[name].overall !== null)
      .map(name => ({
        name,
        value: scores[name].overall,
        detail: `${scores[name].ratingCount} Captain review${scores[name].ratingCount === 1 ? '' : 's'}`
      }))
      .sort((a, b) => b.value - a.value);
    const categories = entries.length > 0 ? [{ key: 'overall', title: 'Overall Wingman Score', entries }] : [];
    res.json({ categories });
  } catch (err) {
    console.error('Wingman leaderboard fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load leaderboard.' });
  }
});

// Active Captains to choose from for a Captain Review, plus which ones
// this wingman has already reviewed today.
app.get('/api/wingman/captains', requireWingmanAuth, async (req, res) => {
  try {
    const [driversRaw, ratingsRaw] = await Promise.all([
      redis.get('compliance-drivers'),
      redis.get('captain-ratings')
    ]);
    const drivers = driversRaw ? JSON.parse(driversRaw) : [];
    const ratings = ratingsRaw ? JSON.parse(ratingsRaw) : [];
    const names = [...new Set(drivers.filter(d => d && d.active && d.employeeName).map(d => d.employeeName))].sort((a, b) => a.localeCompare(b));
    const today = todayIsoDate();
    const reviewedToday = ratings
      .filter(r => r.date === today && nameDedupKey(r.wingmanName || '') === nameDedupKey(req.wingmanName))
      .map(r => r.captainName);
    res.json({ names, reviewedToday });
  } catch (err) {
    console.error('Wingman captain list failed:', err.message);
    res.status(500).json({ error: 'Could not load Captains.' });
  }
});

app.get('/api/wingman/captain-questions', requireWingmanAuth, async (req, res) => {
  try {
    const raw = await redis.get('captain-questions');
    res.json({ questions: raw ? JSON.parse(raw) : [] });
  } catch (err) {
    console.error('Captain questions fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load questions.' });
  }
});

// One set of yes/no answers from one wingman about one Captain. The
// wingman's name comes from the session, never the request body. One
// review per Captain per wingman per day.
app.post('/api/wingman/captain-rating', requireWingmanAuth, async (req, res) => {
  const { captainName, answers } = req.body || {};
  if (typeof captainName !== 'string' || !captainName.trim()) return res.status(400).json({ error: 'captainName is required.' });
  if (!Array.isArray(answers) || answers.length === 0 || answers.some(a => !a || typeof a.question !== 'string' || typeof a.answer !== 'boolean')) {
    return res.status(400).json({ error: 'answers must be a non-empty array of { question, answer }.' });
  }
  try {
    const [driversRaw, ratingsRaw] = await Promise.all([
      redis.get('compliance-drivers'),
      redis.get('captain-ratings')
    ]);
    const drivers = driversRaw ? JSON.parse(driversRaw) : [];
    const ratings = ratingsRaw ? JSON.parse(ratingsRaw) : [];
    const captain = drivers.find(d => d && d.active && nameDedupKey(d.employeeName || '') === nameDedupKey(captainName));
    if (!captain) return res.status(400).json({ error: 'That Captain isn\u2019t on the active driver list.' });
    const today = todayIsoDate();
    const dup = ratings.some(r => r.date === today && nameDedupKey(r.captainName || '') === nameDedupKey(captain.employeeName) && nameDedupKey(r.wingmanName || '') === nameDedupKey(req.wingmanName));
    if (dup) return res.status(409).json({ error: 'You already reviewed this Captain today.' });
    ratings.push({
      id: 'cr_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      wingmanName: req.wingmanName,
      captainName: captain.employeeName,
      date: today,
      answers: answers.map(a => ({ question: String(a.question).slice(0, 300), answer: !!a.answer })),
      createdAt: new Date().toISOString()
    });
    await redis.set('captain-ratings', JSON.stringify(ratings));
    res.json({ ok: true });
  } catch (err) {
    console.error('Captain rating submission failed:', err.message);
    res.status(500).json({ error: 'Could not save that Captain review.' });
  }
});

// Today's tasks assigned to this wingman. An open Pre-Trip or End of Day
// task the Captain went ahead and did himself is closed out here, so the
// wingman isn't sent to redo it.
app.get('/api/wingman/tasks', requireWingmanAuth, async (req, res) => {
  try {
    const today = todayIsoDate();
    const [tasks, ptiRaw, eodRaw] = await Promise.all([
      loadWingmanTasks(),
      redis.get('compliance-pretrip-inspections'),
      redis.get('compliance-eod-inspections')
    ]);
    const ptis = ptiRaw ? JSON.parse(ptiRaw) : [];
    const eods = eodRaw ? JSON.parse(eodRaw) : [];
    let changed = false;
    const mine = tasks.filter(t => t.date === today && t.status !== 'cancelled' && nameDedupKey(t.wingmanName) === nameDedupKey(req.wingmanName));
    mine.forEach(t => {
      if (t.status !== 'open') return;
      const records = t.type === 'pretrip' ? ptis : (t.type === 'eod' ? eods : null);
      if (records && records.some(r => r.date === today && r.driverName === t.captainName)) {
        t.status = 'completed';
        t.completedAt = new Date().toISOString();
        t.completedBy = t.captainName;
        changed = true;
      }
    });
    if (changed) await redis.set(WINGMAN_TASKS_KEY, JSON.stringify(tasks));
    res.json({ tasks: mine, taskTypes: WINGMAN_TASK_TYPES });
  } catch (err) {
    console.error('Wingman task list failed:', err.message);
    res.status(500).json({ error: 'Could not load tasks.' });
  }
});

// Material Checkout can span several job-by-job submissions, so it's
// closed out explicitly once the wingman is done -- and only if a
// checkout is actually on file for that Captain today.
app.post('/api/wingman/tasks/:id/complete', requireWingmanAuth, async (req, res) => {
  try {
    const tasks = await loadWingmanTasks();
    const task = tasks.find(t => t.id === req.params.id);
    if (!task || task.status !== 'open' || nameDedupKey(task.wingmanName) !== nameDedupKey(req.wingmanName)) {
      return res.status(404).json({ error: 'That task is no longer assigned to you.' });
    }
    if (task.type !== 'materials-checkout') return res.status(400).json({ error: 'That task completes when you submit it.' });
    const raw = await redis.get('materials-checkouts');
    const checkouts = raw ? JSON.parse(raw) : [];
    if (!checkouts.some(c => c.driverName === task.captainName && c.date === task.date)) {
      return res.status(400).json({ error: 'No Material Checkout is on file yet for today.' });
    }
    await completeWingmanTask(task.id, req.wingmanName);
    res.json({ ok: true });
  } catch (err) {
    console.error('Wingman task complete failed:', err.message);
    res.status(500).json({ error: 'Could not complete that task.' });
  }
});

// ============ Junk Removal: driver-facing endpoints ============
const JUNK_REMOVAL_JOBS_KEY = 'junk-removal-jobs';

function junkRemovalPriceForTier(pricing, tier) {
  const entry = pricing.find(p => p.tier === tier);
  if (!entry) return null;
  return { low: entry.price - 40, high: entry.price + 40 };
}

// Full pricing table so the driver portal can instantly recompute the price
// range client-side as a Captain adjusts the estimated tier, with no extra
// round trip per adjustment.
app.get('/api/driver/junk-removal-pricing', requireDriverAuth, async (req, res) => {
  try {
    const pricing = await getJunkRemovalPricing();
    res.json({ pricing });
  } catch (err) {
    console.error('Driver junk removal pricing load failed:', err.message);
    res.status(500).json({ error: 'Could not load pricing.' });
  }
});

// Jobs assigned to a given Captain that aren't finished yet -- a completed
// job (final photo + estimate already recorded) drops off this list.
app.get('/api/driver/junk-removal-jobs', requireDriverAuth, async (req, res) => {
  const captainName = req.driverName;
  try {
    const raw = await redis.get(JUNK_REMOVAL_JOBS_KEY);
    const jobs = raw ? JSON.parse(raw) : [];
    const mine = jobs
      .filter(j => j.captainName === captainName && j.status !== 'completed')
      .map(j => ({
        id: j.id, jobNumber: j.jobNumber, clientName: j.clientName, status: j.status, addOnToMove: !!j.addOnToMove,
        initialEstimate: j.initialEstimate || null, initialConfirmedTier: j.initialConfirmedTier || null
      }));
    res.json({ jobs: mine });
  } catch (err) {
    console.error('Driver junk removal jobs load failed:', err.message);
    res.status(500).json({ error: 'Could not load jobs.' });
  }
});

// Lets a Captain pull up the photos already submitted for a stage, so they
// can add ones they forgot (or remove one) and re-submit for a fresh
// estimate, rather than being stuck with whatever they first uploaded.
// Junk removal as an add-on to a Move: the Move's Captain starts a junk
// removal job linked to it (same job #, client and Captain) and uses the
// same photo-estimate flow. Reuses an unfinished add-on rather than
// making a duplicate.
app.post('/api/driver/junk-removal/from-move', requireDriverAuth, async (req, res) => {
  try {
    const jobNumber = String((req.body || {}).jobNumber || '').trim();
    const archive = JSON.parse(await redis.get(JOB_ARCHIVE_KEY) || '[]');
    const move = archive.find(j => j.jobNumber === jobNumber && MOVING_JOB_TYPES.includes(j.jobType));
    if (!move) return res.status(404).json({ error: 'Move job not found.' });
    const access = captainJobAccess(move, req.driverName, await loadRoleRules());
    if (access !== 'mine' && access !== 'unassigned') return res.status(403).json({ error: 'That move isn\u2019t assigned to you.' });
    const jobs = JSON.parse(await redis.get(JUNK_REMOVAL_JOBS_KEY) || '[]');
    let job = jobs.find(j => j.jobNumber === jobNumber && j.status !== 'completed');
    if (job) {
      if (!job.captainName) { job.captainName = req.driverName; job.updatedAt = new Date().toISOString(); await redis.set(JUNK_REMOVAL_JOBS_KEY, JSON.stringify(jobs)); }
      return res.json({ ok: true, job: { id: job.id, jobNumber: job.jobNumber }, existing: true });
    }
    const now = new Date().toISOString();
    job = { id: 'junk_' + Date.now() + '_' + Math.floor(Math.random() * 1000), jobNumber, clientName: move.clientName || '', captainName: req.driverName,
      assignmentDate: easternDateFromMs(Date.now()), status: 'assigned', addOnToMove: true,
      initialPhotoKeys: [], initialEstimate: null, initialConfirmedTier: null, finalPhotoKeys: [], finalEstimate: null, finalConfirmedTier: null, createdAt: now, updatedAt: now };
    jobs.push(job);
    await redis.set(JUNK_REMOVAL_JOBS_KEY, JSON.stringify(jobs));
    console.log(`[junk-removal] ${req.driverName} added junk removal to move ${jobNumber}`);
    res.json({ ok: true, job: { id: job.id, jobNumber } });
  } catch (err) { console.error('Junk add-on failed:', err.message); res.status(500).json({ error: 'Could not start the junk removal estimate.' }); }
});
app.get('/api/driver/junk-removal/:jobId/photos', requireDriverAuth, async (req, res) => {
  const stage = req.query.stage;
  if (stage !== 'initial' && stage !== 'final') {
    return res.status(400).json({ error: 'Invalid stage.' });
  }
  try {
    const raw = await redis.get(JUNK_REMOVAL_JOBS_KEY);
    const jobs = raw ? JSON.parse(raw) : [];
    const job = jobs.find(j => j.id === req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found.' });

    const keys = (stage === 'initial' ? job.initialPhotoKeys : job.finalPhotoKeys) || [];
    const photos = [];
    for (const key of keys) {
      const photoRaw = await redis.get(key);
      if (photoRaw) photos.push(JSON.parse(photoRaw));
    }
    res.json({ photos });
  } catch (err) {
    console.error('Driver junk removal photo fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load those photos.' });
  }
});

app.post('/api/driver/junk-removal/:jobId/estimate', requireDriverAuth, async (req, res) => {
  const { stage, photos } = req.body || {};
  if (stage !== 'initial' && stage !== 'final') {
    return res.status(400).json({ error: 'Invalid stage.' });
  }
  if (!Array.isArray(photos) || photos.length === 0) {
    return res.status(400).json({ error: 'At least one photo is required.' });
  }
  const MAX_JUNK_REMOVAL_PHOTOS = 20;
  if (photos.length > MAX_JUNK_REMOVAL_PHOTOS) {
    return res.status(400).json({ error: `Please upload ${MAX_JUNK_REMOVAL_PHOTOS} photos or fewer at a time.` });
  }
  for (const p of photos) {
    if (typeof p !== 'string' || !p.startsWith('data:image/')) {
      return res.status(400).json({ error: 'One of those files doesn\'t look like a photo.' });
    }
  }
  try {
    const raw = await redis.get(JUNK_REMOVAL_JOBS_KEY);
    const jobs = raw ? JSON.parse(raw) : [];
    const job = jobs.find(j => j.id === req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found.' });

    const result = await estimateJunkVolume(photos, stage);
    if (result.status !== 'ok') {
      return res.status(502).json({ error: 'Could not estimate volume from those photos \u2014 try again.' });
    }

    const photoKeys = [];
    for (const p of photos) {
      const photoId = crypto.randomBytes(8).toString('hex');
      const key = `junk-removal-photo-${job.id}-${stage}-${photoId}`;
      await redis.set(key, JSON.stringify(p));
      photoKeys.push(key);
    }

    const pricing = await getJunkRemovalPricing();
    const range = junkRemovalPriceForTier(pricing, result.tier);
    const now = new Date().toISOString();

    if (stage === 'initial') {
      job.initialPhotoKeys = photoKeys;
      job.initialPhotosAt = now;
      job.initialEstimate = { tier: result.tier, reasoning: result.reasoning };
      job.initialConfirmedTier = result.tier; // defaults to Claude's read; Captain can adjust via the confirm endpoint
      job.status = 'estimated';
    } else {
      job.finalPhotoKeys = photoKeys;
      job.finalPhotosAt = now;
      job.finalEstimate = { tier: result.tier, reasoning: result.reasoning };
      job.finalConfirmedTier = result.tier;
      job.status = 'completed';
    }
    job.updatedAt = now;
    await redis.set(JUNK_REMOVAL_JOBS_KEY, JSON.stringify(jobs));

    res.json({ tier: result.tier, reasoning: result.reasoning, priceLow: range ? range.low : null, priceHigh: range ? range.high : null });
  } catch (err) {
    console.error('Junk removal estimate failed:', err.message);
    res.status(500).json({ error: 'Could not process that estimate.' });
  }
});

// Lets the Captain adjust the tier before quoting the client (initial
// stage) or correct the final record if needed, without re-running vision.
app.post('/api/driver/junk-removal/:jobId/confirm-tier', requireDriverAuth, async (req, res) => {
  const { stage, tier } = req.body || {};
  if (stage !== 'initial' && stage !== 'final') {
    return res.status(400).json({ error: 'Invalid stage.' });
  }
  if (!JUNK_REMOVAL_TIERS.includes(tier)) {
    return res.status(400).json({ error: 'Invalid tier.' });
  }
  try {
    const raw = await redis.get(JUNK_REMOVAL_JOBS_KEY);
    const jobs = raw ? JSON.parse(raw) : [];
    const job = jobs.find(j => j.id === req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found.' });

    const pricing = await getJunkRemovalPricing();
    const range = junkRemovalPriceForTier(pricing, tier);

    if (stage === 'initial') {
      job.initialConfirmedTier = tier;
      job.status = 'quoted';
    } else {
      job.finalConfirmedTier = tier;
    }
    job.updatedAt = new Date().toISOString();
    await redis.set(JUNK_REMOVAL_JOBS_KEY, JSON.stringify(jobs));

    res.json({ ok: true, priceLow: range ? range.low : null, priceHigh: range ? range.high : null });
  } catch (err) {
    console.error('Junk removal tier confirm failed:', err.message);
    res.status(500).json({ error: 'Could not save that.' });
  }
});

// ============ Moving: driver-facing damage documentation ============
// Job assignment is automatically detected from the same job-entry data
// already captured for every Move/Move Labor via Job Paperwork -- there is
// no separate "assign a moving job" step. paperwork-job-archive is the
// source of truth for which jobs exist and who's assigned; moving-damage-
// reports holds the actual submitted photos/notes, one record per job
// number, created the first time either category is submitted.
const JOB_ARCHIVE_KEY = 'paperwork-job-archive';
const MOVING_DAMAGE_REPORTS_KEY = 'moving-damage-reports';
const MOVING_JOB_LOOKBACK_DAYS = 14; // how far back an assignment date can be and still show as active for the driver
const MOVING_JOB_LOOKAHEAD_DAYS = 7; // lets a job entered a few days ahead of the move already show up
const MAX_MOVING_PHOTOS = 20;
const MOVING_JOB_TYPES = ['move', 'movelabor', 'longdistance']; // Moves, Move Labors and Long Distance Moves all get moving photos

function sanitizeMovingJobKey(jobNumber) {
  return String(jobNumber).replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Jobs assigned to this driver as either a Move or Move Labor, whose
// assignment date falls in a relevant recent/upcoming window -- merged with
// whatever damage-report state (photo counts, submission timestamps)
// already exists for each one. Photo blobs themselves are never included
// here, only counts -- the list stays lightweight, and photos are fetched
// per-job only when a driver actually opens that job's detail view.
// Which jobs a Captain can work on (photos, materials):
//  - his own (he's the recorded Captain);
//  - "unassigned" ones: no Captain recorded, or the recorded name isn't a
//    Captain on the Employee Roster (e.g. the owner testing a work
//    package) -- the first Captain to add photos becomes its Captain;
//  - another Captain's job dated yesterday..tomorrow (last-minute swaps).
const isoDay = offset => { const d = new Date(); d.setDate(d.getDate() + offset); return d.toISOString().slice(0, 10); };
// A job "is on" a date from its start through its last day (multi-day Moves).
function jobCoversDay(job, day) {
  if (!job || !job.assignmentDate) return false;
  const days = Math.max(1, Math.min(14, parseInt(job.jobDays, 10) || 1));
  const end = new Date(job.assignmentDate + 'T12:00:00Z'); end.setUTCDate(end.getUTCDate() + days - 1);
  return day >= job.assignmentDate && day <= end.toISOString().slice(0, 10);
}
function captainJobAccess(job, driverName, rules) {
  if (job.captainName === driverName) return 'mine';
  if (!job.captainName || !rules.isCaptain(job.captainName)) return 'unassigned';
  if (job.assignmentDate && job.assignmentDate >= isoDay(-1) && job.assignmentDate <= isoDay(1)) return 'covering';
  return null;
}
app.get('/api/driver/moving-jobs', requireDriverOrTaskWingman(['moving-preexisting', 'moving-caused']), async (req, res) => {
  const driverName = req.driverName;
  try {
    const [archiveRaw, reportsRaw, uploadsRaw] = await Promise.all([
      redis.get(JOB_ARCHIVE_KEY),
      redis.get(MOVING_DAMAGE_REPORTS_KEY),
      redis.get('paperwork-uploads')
    ]);
    // Closed out = its invoice is on file with the completed paperwork.
    const closedOut = new Set(JSON.parse(uploadsRaw || '[]').filter(u => u.jobNumber && u.invoiceUploadedAt && !u.invoiceNotFound).map(u => u.jobNumber));
    const archive = archiveRaw ? JSON.parse(archiveRaw) : [];
    const reports = reportsRaw ? JSON.parse(reportsRaw) : [];
    const reportsByJobNumber = new Map(reports.map(r => [r.jobNumber, r]));

    const today = new Date();
    const windowStart = new Date(today); windowStart.setDate(windowStart.getDate() - MOVING_JOB_LOOKBACK_DAYS);
    const windowStartStr = windowStart.toISOString().slice(0, 10);
    const windowEnd = new Date(today); windowEnd.setDate(windowEnd.getDate() + MOVING_JOB_LOOKAHEAD_DAYS);
    const windowEndStr = windowEnd.toISOString().slice(0, 10);

    const rules = await loadRoleRules();
    const mine = archive
      .filter(j => MOVING_JOB_TYPES.includes(j.jobType) && j.assignmentDate && j.assignmentDate >= windowStartStr && j.assignmentDate <= windowEndStr)
      .filter(j => !closedOut.has(j.jobNumber))
      .map(j => ({ j, access: captainJobAccess(j, driverName, rules) }))
      // Only his own jobs, plus a job for TODAY with no real Captain set.
      // Other Captains' jobs never show here.
      .filter(x => x.access === 'mine' || (x.access === 'unassigned' && jobCoversDay(x.j, isoDay(0))))
      .map(({ j, access }) => {
        const report = reportsByJobNumber.get(j.jobNumber);
        return {
          jobNumber: j.jobNumber,
          clientName: j.clientName,
          jobType: j.jobType,
          assignmentDate: j.assignmentDate,
          access, assignedTo: access === 'covering' ? j.captainName : '', jobDays: parseInt(j.jobDays, 10) || 1,
          preExistingPhotoCount: (report && report.preExistingPhotoKeys && report.preExistingPhotoKeys.length) || 0,
          preExistingSubmittedAt: (report && report.preExistingSubmittedAt) || null,
          causedPhotoCount: (report && report.causedPhotoKeys && report.causedPhotoKeys.length) || 0,
          causedSubmittedAt: (report && report.causedSubmittedAt) || null
        };
      })
      .sort((a, b) => (b.assignmentDate || '').localeCompare(a.assignmentDate || ''));
    res.json({ jobs: mine });
  } catch (err) {
    console.error('Driver moving jobs load failed:', err.message);
    res.status(500).json({ error: 'Could not load jobs.' });
  }
});

// Lets a driver pull up the photos already submitted for a category, so
// they can add ones they forgot and re-submit -- same edit pattern as
// Junk Removal's photo flow.
app.get('/api/driver/moving/:jobNumber/photos', requireDriverOrTaskWingman(['moving-preexisting', 'moving-caused']), async (req, res) => {
  const category = req.query.category;
  if (category !== 'preexisting' && category !== 'caused') {
    return res.status(400).json({ error: 'Invalid category.' });
  }
  if (req.wingmanTask && MOVING_TASK_CATEGORY[req.wingmanTask.type] !== category) {
    return res.status(403).json({ error: 'That task doesn\u2019t cover these photos.' });
  }
  try {
    const raw = await redis.get(MOVING_DAMAGE_REPORTS_KEY);
    const reports = raw ? JSON.parse(raw) : [];
    const report = reports.find(r => r.jobNumber === req.params.jobNumber);
    if (!report) return res.json({ photos: [], notes: '' });

    const keys = (category === 'preexisting' ? report.preExistingPhotoKeys : report.causedPhotoKeys) || [];
    const photos = [];
    for (const key of keys) {
      const photoRaw = await redis.get(key);
      if (photoRaw) photos.push(JSON.parse(photoRaw));
    }
    res.json({ photos, notes: (category === 'preexisting' ? report.preExistingNotes : report.causedNotes) || '' });
  } catch (err) {
    console.error('Driver moving photo fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load those photos.' });
  }
});

app.post('/api/driver/moving/:jobNumber/photos', requireDriverOrTaskWingman(['moving-preexisting', 'moving-caused']), async (req, res) => {
  const driverName = req.driverName;
  const jobNumber = req.params.jobNumber;
  const { category, photos, notes } = req.body || {};
  if (category !== 'preexisting' && category !== 'caused') {
    return res.status(400).json({ error: 'Invalid category.' });
  }
  // A wingman on a Moving photo task can only add the kind of photos it
  // covers; saving them completes the task.
  if (req.wingmanTask) {
    if (MOVING_TASK_CATEGORY[req.wingmanTask.type] !== category) {
      return res.status(403).json({ error: 'That task doesn\u2019t cover these photos.' });
    }
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        completeWingmanTask(req.wingmanTask.id, req.actingWingmanName).catch(err => console.error('Wingman task completion failed:', err.message));
      }
    });
  }
  if (!Array.isArray(photos) || photos.length === 0) {
    return res.status(400).json({ error: 'At least one photo is required.' });
  }
  if (photos.length > MAX_MOVING_PHOTOS) {
    return res.status(400).json({ error: `Please upload ${MAX_MOVING_PHOTOS} photos or fewer at a time.` });
  }
  for (const p of photos) {
    if (typeof p !== 'string' || !p.startsWith('data:image/')) {
      return res.status(400).json({ error: 'One of those files doesn\'t look like a photo.' });
    }
  }
  try {
    // Confirms this job is actually assigned to the requesting driver
    // before accepting anything -- the archive's captainName is the
    // server-verified source of truth, never trusted from the client.
    const archiveRaw = await redis.get(JOB_ARCHIVE_KEY);
    const archive = archiveRaw ? JSON.parse(archiveRaw) : [];
    const archivedJob = archive.find(j => j.jobNumber === jobNumber && MOVING_JOB_TYPES.includes(j.jobType));
    if (!archivedJob) return res.status(404).json({ error: 'Job not found.' });
    const access = req.wingmanTask ? 'mine' : captainJobAccess(archivedJob, driverName, await loadRoleRules());
    if (!access) return res.status(403).json({ error: `This job is assigned to ${archivedJob.captainName || 'another Captain'} in the app \u2014 ask the office to change the Captain.` });
    if (access === 'unassigned') {
      // He's working it: record him as the job's Captain (Captain Metrics reads this).
      console.log(`[moving] job ${jobNumber}: Captain set to ${driverName} (was "${archivedJob.captainName || ''}") when he added photos`);
      archivedJob.captainName = driverName;
      await redis.set(JOB_ARCHIVE_KEY, JSON.stringify(archive));
    } else if (access === 'covering') console.log(`[moving] job ${jobNumber}: photos added by ${driverName}, covering for ${archivedJob.captainName}`);

    const raw = await redis.get(MOVING_DAMAGE_REPORTS_KEY);
    const reports = raw ? JSON.parse(raw) : [];
    let report = reports.find(r => r.jobNumber === jobNumber);
    if (!report) {
      report = { jobNumber, clientName: archivedJob.clientName, jobType: archivedJob.jobType, captainName: driverName };
      reports.push(report);
    }

    const jobKey = sanitizeMovingJobKey(jobNumber);
    const photoKeys = [];
    for (const p of photos) {
      const photoId = crypto.randomBytes(8).toString('hex');
      const key = `moving-photo-${jobKey}-${category}-${photoId}`;
      await redis.set(key, JSON.stringify(p));
      photoKeys.push(key);
    }

    const now = new Date().toISOString();
    if (category === 'preexisting') {
      report.preExistingPhotoKeys = photoKeys;
      report.preExistingNotes = (notes || '').toString().slice(0, 2000);
      report.preExistingSubmittedAt = now;
    } else {
      report.causedPhotoKeys = photoKeys;
      report.causedNotes = (notes || '').toString().slice(0, 2000);
      report.causedSubmittedAt = now;
    }
    report.updatedAt = now;
    await redis.set(MOVING_DAMAGE_REPORTS_KEY, JSON.stringify(reports));

    res.json({ ok: true });
  } catch (err) {
    console.error('Moving photo submission failed:', err.message);
    res.status(500).json({ error: 'Could not save those photos.' });
  }
});
// The office deletes a crew moving photo (a duplicate, a mistake) or moves it
// to the other section (Pre-Existing <-> Crew-Caused). Updates the job's
// moving report -- what the AI recommendation reads -- and the copy kept on
// any damage claim for the job.
app.post('/api/admin/moving-photos/edit', requireAuth, async (req, res) => {
  try {
    const { jobNumber, key, action } = req.body || {};
    if (!['delete', 'move'].includes(action)) return res.status(400).json({ error: 'Unknown action.' });
    const reports = JSON.parse(await redis.get(MOVING_DAMAGE_REPORTS_KEY) || '[]');
    const report = reports.find(r => String(r.jobNumber) === String(jobNumber));
    if (!report) return res.status(404).json({ error: 'No crew photos on file for that job.' });
    const inPre = (report.preExistingPhotoKeys || []).includes(key), inCaused = (report.causedPhotoKeys || []).includes(key);
    if (!inPre && !inCaused) return res.status(404).json({ error: 'That photo isn’t on this job any more — refresh and try again.' });
    const now = new Date().toISOString();
    report.preExistingPhotoKeys = (report.preExistingPhotoKeys || []).filter(k => k !== key);
    report.causedPhotoKeys = (report.causedPhotoKeys || []).filter(k => k !== key);
    if (action === 'move') {
      if (inPre) { report.causedPhotoKeys.push(key); report.causedSubmittedAt = report.causedSubmittedAt || now; }
      else { report.preExistingPhotoKeys.push(key); report.preExistingSubmittedAt = report.preExistingSubmittedAt || now; }
    }
    report.photoEdits = (report.photoEdits || []).concat([{ key, action, from: inPre ? 'preexisting' : 'caused', by: req.userEmail || '', at: now }]).slice(-50);
    report.updatedAt = now;
    await redis.set(MOVING_DAMAGE_REPORTS_KEY, JSON.stringify(reports));
    const claims = JSON.parse(await redis.get('damage-claims') || '[]');
    let claimsChanged = false;
    claims.filter(c => String(c.jobNumber) === String(jobNumber)).forEach(c => {
      c.crewPreExistingPhotoKeys = report.preExistingPhotoKeys.slice(); c.crewCausedPhotoKeys = report.causedPhotoKeys.slice(); claimsChanged = true;
    });
    if (claimsChanged) await redis.set('damage-claims', JSON.stringify(claims));
    if (action === 'delete') await redis.del(key);
    console.log(`[moving] job ${jobNumber}: ${req.userEmail || ''} ${action === 'delete' ? 'deleted' : 'moved'} a ${inPre ? 'pre-existing' : 'crew-caused'} photo`);
    res.json({ ok: true, preExistingPhotoKeys: report.preExistingPhotoKeys, causedPhotoKeys: report.causedPhotoKeys });
  } catch (err) { console.error('Moving photo edit failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});
// from the same admin-side records Captain Metrics uses, and returns only
// the aggregated results -- drivers never get raw access to
// compliance-pretrip-inspections, paperwork-job-archive, or paperwork-uploads
// directly (those stay behind requireAuth, not requireDriverAuth).
//
// Response shape is a generic list of categories so new metrics can be added
// here later without the driver-portal frontend needing any changes -- it
// just renders whatever categories come back.
// ============ Captain Metrics: shared monthly scoring ============
const CAPTAIN_METRICS_MONTHLY_LOCKS_KEY = 'captain-metrics-monthly-locks';

function monthAfter(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  const nm = m === 12 ? 1 : m + 1;
  const ny = m === 12 ? y + 1 : y;
  return `${ny}-${String(nm).padStart(2, '0')}`;
}

// Computes each of the 5 scoring categories, and the combined weighted
// score, for every Captain, for one calendar month. A category a Captain
// has no applicable data for (e.g. no move jobs that month) is left out of
// their score entirely rather than counted as a 0 -- see the weight
// re-normalization below.
function computeCaptainScoresForMonth(monthStr, data, weights, opsManagerNames, activeDriverNames, travelLineCheckStartDate) {
  const rangeStart = monthStr + '-01';
  const rangeEnd = monthAfter(monthStr) + '-01'; // exclusive upper bound
  return computeCaptainScoresForRange(rangeStart, rangeEnd, data, weights, opsManagerNames, activeDriverNames, travelLineCheckStartDate);
}

// Same scoring logic as computeCaptainScoresForMonth, generalized to any
// [rangeStart, rangeEnd) date range -- reused by the weekly trend graph,
// which needs the identical formula at a finer granularity, not a
// second, drifting implementation of it.
// Normalizes a name for matching regardless of "Last, First" vs "First
// Last" order, casing, or extra whitespace -- ported from the frontend's
// identical nameDedupKey, so the same person is recognized consistently
// wherever their name might be typed slightly differently (a manually
// logged attendance record vs. the payroll-sourced Captain name, say).
function nameDedupKey(name) {
  return String(name || '').replace(/,/g, ' ').split(/\s+/).filter(Boolean).map(w => w.toLowerCase()).sort().join(' ');
}

// ============ Driving Safety (Motive safety events -> the Captain driving) ============
// Motive records safety events against the truck. The driver is whoever
// had the wheel at that moment: the Pre-Trip Inspection for that truck that
// day, or a later "I'm driving" switch from the HUNK Portal. Events are
// synced from Motive into 'motive-safety-events'; Manager Review can void
// one or move it to someone else ('driving-safety-reviews').
const SAFETY_EVENTS_KEY = 'motive-safety-events';
const DRIVER_SWITCHES_KEY = 'truck-driver-switches';
const SAFETY_REVIEWS_KEY = 'driving-safety-reviews';
// Not about how the truck was driven -- never counted.
const SAFETY_NOT_DRIVING = new Set(['manual_event', 'road_facing_cam_obstruction', 'driver_facing_cam_obstruction', 'forward_parking', 'unsafe_parking']);
const SAFETY_LABELS = { hard_accel: 'Hard acceleration', hard_brake: 'Hard braking', hard_corner: 'Hard cornering', crash: 'Crash', seat_belt_violation: 'No seat belt', tailgating: 'Tailgating', cell_phone: 'Phone use', stop_sign_violation: 'Ran a stop sign', distraction: 'Distracted', unsafe_lane_change: 'Unsafe lane change', drowsiness: 'Drowsy', forward_collision_warning: 'Collision warning', near_miss: 'Near miss', driver_fatigue: 'Fatigue', driver_microsleep: 'Microsleep', yawning: 'Yawning', driver_eating: 'Eating', smoking: 'Smoking', individual_lane_swerving: 'Lane swerving', aggregated_lane_swerving: 'Lane swerving', speeding: 'Speeding' };
const MOTIVE_DISMISSED = new Set(['dismissed', 'uncoachable', 'not_coachable', 'invalid', 'auto_dismissed']);
const kphToMph = v => (v == null || v === '' || isNaN(Number(v))) ? null : Math.round(Number(v) / 1.609344);
const unwrapMotive = x => (x && typeof x === 'object' && Object.keys(x).length === 1 && typeof x[Object.keys(x)[0]] === 'object' && !Array.isArray(x[Object.keys(x)[0]])) ? x[Object.keys(x)[0]] : x;
function storeCameraMedia(cm) {
  cm = unwrapMotive(cm);
  if (!cm || !cm.available) return null;
  return { id: cm.id || null, positions: Array.isArray(cm.cam_positions) ? cm.cam_positions : [], durationSec: cm.duration != null ? Number(cm.duration) : null };
}
// Motive's downloadable_videos -> the clips worth showing, best first.
function pickMotiveVideos(cm) {
  cm = unwrapMotive(cm) || {};
  const dv = cm.downloadable_videos || {};
  const out = [];
  // A link can come as a plain string, a protocol-relative string, or an
  // object holding the URL ({ url }, { download_url }, ...).
  const urlOf = v => {
    if (typeof v === 'string') { const t = v.trim(); return /^https?:\/\//i.test(t) ? t : t.startsWith('//') ? 'https:' + t : null; }
    if (v && typeof v === 'object') { const d = v.url || v.download_url || v.signed_url || v.href; return d ? urlOf(d) : findMediaUrl(v, 0); }
    return null;
  };
  const add = (label, ...keys) => { for (const x of keys) { const u = urlOf(dv[x]); if (u) { out.push({ label, url: u }); return; } } };
  add('Road + driver', 'dual_facing_enhanced_url', 'dual_facing_plain_url');
  add('Road', 'front_facing_enhanced_url', 'front_facing_plain_url', 'front_facing_enhanced_ai_viz_url');
  add('Driver', 'driver_facing_enhanced_url', 'driver_facing_plain_url');
  return out;
}
function findMediaUrl(obj, depth) {
  if (!obj || depth > 4) return null;
  if (typeof obj === 'string') return /^https?:\/\//.test(obj) && /mp4|video|media|download/i.test(obj) ? obj : null;
  if (typeof obj !== 'object') return null;
  for (const k of Object.keys(obj)) { const u = findMediaUrl(obj[k], (depth || 0) + 1); if (u) return u; }
  return null;
}
async function motiveGetAll(path, params, listKey) {
  const apiKey = process.env.MOTIVE_API_KEY;
  if (!apiKey) throw new Error('MOTIVE_API_KEY is not set.');
  const out = [];
  for (let pageNo = 1; pageNo <= 40; pageNo++) {
    const q = new URLSearchParams(Object.assign({}, params, { per_page: '100', page_no: String(pageNo) }));
    const r = await fetch(`https://api.gomotive.com${path}?${q.toString()}`, { headers: { 'X-Api-Key': apiKey, 'X-Metric-Units': 'false', 'Content-Type': 'application/json' } });
    if (!r.ok) {
      const body = (await r.text().catch(() => '')).slice(0, 300);
      const e = new Error(`Motive ${path} HTTP ${r.status}${body ? ': ' + body : ''}`); e.status = r.status; throw e;
    }
    const data = await r.json();
    const list = Array.isArray(data[listKey]) ? data[listKey] : (Object.values(data).find(Array.isArray) || []);
    out.push(...list.map(unwrapMotive));
    if (list.length < 100) break;
  }
  return out;
}
// Everything Motive sent about an event except media links and the nested
// vehicle/driver records -- kept so we can see which field marks an event
// as reviewed by Motive (to only pull events after their screening).
function motiveFieldSnapshot(e) {
  const out = {};
  Object.entries(e || {}).forEach(([k, v]) => {
    if (/media|url|vehicle|driver|camera|thumbnail|video/i.test(k)) return;
    if (v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      if (typeof v === 'string' && /^https?:/i.test(v)) return;
      out[k] = typeof v === 'string' ? v.slice(0, 80) : v;
    } else if (Array.isArray(v)) out[k] = `[${v.length}] ` + JSON.stringify(v.map(x => (x && typeof x === 'object') ? unwrapMotive(x) : x)).replace(/https?:[^"]*/g, 'URL').slice(0, 200);
    else if (typeof v === 'object') out[k] = JSON.stringify(unwrapMotive(v)).replace(/https?:[^"]*/g, 'URL').slice(0, 200);
  });
  return out;
}
// Motive's severity grade for a stored event (older records only have it
// inside the raw-field snapshot).
function motiveSeverity(ev) {
  if (!ev) return null;
  if (ev.severity) return ev.severity;
  try { return JSON.parse((ev.motiveFields || {}).metadata || '{}').severity || null; } catch (e) { return null; }
}
// Pulls the last `days` days of safety and speeding events from Motive.
let safetySyncRunning = false;
async function syncMotiveSafetyEvents(days) {
  if (safetySyncRunning) return { skipped: true };
  safetySyncRunning = true;
  const store = JSON.parse(await redis.get(SAFETY_EVENTS_KEY) || '{}');
  store.events = store.events || {};
  const end = easternDateFromMs(Date.now() + 864e5), start = easternDateFromMs(Date.now() - (days || 7) * 864e5);
  const errors = [];
  let added = 0;
  const newIds = [];
  const put = ev => {
    const prev = store.events[ev.id];
    if (!prev) { added++; newIds.push(ev.id); }
    // Motive just finished screening it (it now has a severity): text about it now.
    else if (/^p/.test(ev.id) && !motiveSeverity(prev) && ev.severity) newIds.push(ev.id);
    store.events[ev.id] = Object.assign({}, prev || {}, ev);
  };
  try {
    try {
      const perf = await motiveGetAll('/v2/driver_performance_events', { start_date: start, end_date: end, media_required: 'true' }, 'driver_performance_events');
      perf.forEach(e => {
        if (!e || e.id == null || !e.start_time) return;
        const v = unwrapMotive(e.vehicle) || {};
        put({ id: 'p' + e.id, source: 'motive', type: String(e.type || ''), at: e.start_time, endAt: e.end_time || null,
          vehicleId: v.id != null ? String(v.id) : null, vehicleNumber: v.number || '', vin: v.vin || '',
          // Motive gives event speeds in km/h (even with X-Metric-Units: false).
          // Motive puts its severity grade in metadata once its review (AI +
          // safety team) confirms the event; until then it's blank.
          maxSpeedMph: kphToMph(e.max_speed), severity: (e.metadata && typeof e.metadata === 'object' && e.metadata.severity) || e.severity || null, aggregated: !!e.aggregated,
          location: e.location || '', lat: e.lat || null, lon: e.lon || null,
          mediaUrl: findMediaUrl(e.camera_media || e.media || null, 0), coachingStatus: e.coaching_status || null,
          // Dashcam clip: Motive's video links expire, so only what's needed
          // to fetch fresh ones is kept (see /driving-safety/:id/video).
          camera: storeCameraMedia(e.camera_media), motiveFields: motiveFieldSnapshot(e) });
      });
    } catch (err) { errors.push(err.message); }
    try {
      const sp = await motiveGetAll('/v1/speeding_events', { start_date: start, end_date: end }, 'speeding_events');
      sp.forEach(e => {
        if (!e || e.id == null || !e.start_time) return;
        const v = unwrapMotive(e.vehicle) || {};
        put({ id: 's' + e.id, source: 'motive', type: 'speeding', at: e.start_time, endAt: e.end_time || null,
          vehicleId: v.id != null ? String(v.id) : null, vehicleNumber: v.number || '', vin: '',
          maxSpeedMph: kphToMph(e.max_vehicle_speed), overMph: kphToMph(e.max_over_speed_in_kph), postedMph: kphToMph(e.max_posted_speed_limit_in_kph),
          durationSec: e.duration != null ? Number(e.duration) : null, severity: e.severity || null, motiveStatus: e.status || null, coachingStatus: e.coaching_status || null,
          location: '', lat: e.start_lat || null, lon: e.start_lon || null, mediaUrl: null, motiveFields: motiveFieldSnapshot(e) });
      });
    } catch (err) { errors.push(err.message); }
    // Safety and speeding events often leave out the VIN, and Fleet usually
    // matches trucks by VIN -- fill it in from Motive's vehicle list.
    if (Object.values(store.events).some(e => e.vehicleId && !e.vin)) {
      try {
        const byId = await fetchMotiveOdometers();
        Object.values(store.events).forEach(e => { if (e.vehicleId && !e.vin && byId[e.vehicleId] && byId[e.vehicleId].vin) e.vin = byId[e.vehicleId].vin; });
      } catch (err) { console.error('Motive VIN fill failed:', err.message); }
    }
    // Keep 120 days.
    const cutoff = new Date(Date.now() - 120 * 864e5).toISOString();
    Object.keys(store.events).forEach(id => { if (String(store.events[id].at) < cutoff) delete store.events[id]; });
    store.lastSync = new Date().toISOString();
    store.lastError = errors.length ? errors.join(' | ').slice(0, 600) : null;
    await redis.set(SAFETY_EVENTS_KEY, JSON.stringify(store));
    console.log(`[driving-safety] synced ${start}..${end}: ${added} new, ${Object.keys(store.events).length} on file${errors.length ? ' -- errors: ' + store.lastError : ''}`);
    if (newIds.length) alertNewSafetyEvents(newIds).catch(err => console.error('Motive event alert failed:', err.message));
    // Breakdown of the last few days (on the longer syncs), to compare
    // against Motive's Safety page.
    if ((days || 7) >= 7) {
      const recent = easternDateFromMs(Date.now() - 4 * 864e5);
      const byDay = {};
      Object.values(store.events).forEach(e => { const d = easternDateFromMs(Date.parse(e.at)); if (d >= recent) (byDay[d] = byDay[d] || []).push(e); });
      Object.keys(byDay).sort().forEach(d => console.log(`[driving-safety] ${d}: ${byDay[d].length} events -- ` + byDay[d].sort((a, b) => String(a.at).localeCompare(String(b.at)))
        .map(e => `${e.id} ${e.type}${e.aggregated ? '(agg)' : ''} ${new Date(e.at).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })} veh ${e.vehicleNumber || e.vehicleId || '?'} coach=${e.coachingStatus || '-'} status=${e.motiveStatus || '-'}${e.type === 'speeding' ? ` over=${e.overMph}` : ''} max=${e.maxSpeedMph}`).join(' | ')));
    }
    return { added, total: Object.keys(store.events).length, error: store.lastError };
  } finally { safetySyncRunning = false; }
}
setTimeout(() => { if (process.env.MOTIVE_API_KEY) syncMotiveSafetyEvents(30).catch(err => console.error('Driving safety sync failed:', err.message)); }, 45000);
// Every 15 minutes (last 2 days), so alerts go out soon after an event.
setInterval(() => { if (process.env.MOTIVE_API_KEY) syncMotiveSafetyEvents(2).catch(err => console.error('Driving safety sync failed:', err.message)); }, 15 * 60 * 1000);
// Once a day, a week back, for anything Motive filed late.
setInterval(() => { if (process.env.MOTIVE_API_KEY) syncMotiveSafetyEvents(7).catch(err => console.error('Driving safety sync failed:', err.message)); }, 24 * 60 * 60 * 1000);

// Text the office's forwarding numbers (Team Messages settings) about new
// events. Only events from the last 6 hours -- never a backlog.
const SAFETY_SERIOUS = new Set(['crash', 'forward_collision_warning', 'near_miss', 'cell_phone', 'seat_belt_violation', 'stop_sign_violation', 'drowsiness', 'driver_microsleep', 'driver_fatigue']);
async function alertNewSafetyEvents(newIds) {
  if (!twilioReady()) return;
  const ctx = await loadSafetyContext();
  const mode = ctx.settings.motiveAlerts || 'all';
  if (mode === 'off') return;
  const ids = new Set(newIds), since = Date.now() - 6 * 3600e3;
  const hits = ctx.events.filter(e => ids.has(e.id) && e.eligible && Date.parse(e.at) >= since)
    .filter(e => mode !== 'serious' || SAFETY_SERIOUS.has(e.type) || (e.type === 'speeding' && e.overMph >= 20))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  if (!hits.length) return;
  const st = await getAppSettings();
  const nums = [...new Set(String((st.teamTexts || {}).forwardRepliesTo || '').split(/[,;\n]+/).map(x => toE164(x)).filter(Boolean))].slice(0, 5);
  if (!nums.length) return;
  const tm = iso => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
  const line = e => `${e.label}${e.type === 'speeding' && e.overMph != null ? ` (${e.maxSpeedMph} in a ${e.postedMph})` : ''} \u2014 ${e.truckName || 'truck'}${e.driver ? ', ' + e.driver : ''}, ${tm(e.at)}`;
  const body = hits.length === 1 ? `Motive event: ${line(hits[0])}. See Manager Review \u2192 Motive Events.`
    : `Motive: ${hits.length} new events\n${hits.slice(0, 6).map(line).join('\n')}${hits.length > 6 ? `\n+${hits.length - 6} more` : ''}\nSee Manager Review \u2192 Motive Events.`;
  for (const n of nums) await twilioSend(n, body).catch(e => console.error('Motive alert text failed:', e.message));
  console.log(`[driving-safety] alerted ${nums.length} number(s) about ${hits.length} event(s)`);
}

// Fleet truck for a Motive vehicle: the link picked in Fleet, then VIN, then
// the Motive unit number vs. the truck's nickname (same rule as Fleet).
function truckForMotiveVehicle(trucks, ev) {
  const vin = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), nk = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return trucks.find(t => t.motiveId && String(t.motiveId) === String(ev.vehicleId))
    || (vin(ev.vin).length >= 11 ? trucks.find(t => vin(t.vin) === vin(ev.vin)) : null)
    || (nk(ev.vehicleNumber) ? trucks.find(t => nk(t.nickname) === nk(ev.vehicleNumber)) : null) || null;
}
// Who had the wheel of each truck, by day: Pre-Trips and "I'm driving" switches.
function driverTimeline(ptiRecords, switches) {
  const tl = {};   // `${truckId}|${date}` -> [{ name, at, how }]
  const add = (truckId, date, name, at, how) => { if (!truckId || !date || !name) return; (tl[truckId + '|' + date] = tl[truckId + '|' + date] || []).push({ name, at: at || date + 'T00:00:00Z', how }); };
  (ptiRecords || []).forEach(p => add(p.truckId, p.date, p.driverName, p.submittedAt, 'pti'));
  (switches || []).forEach(sw => add(sw.truckId, sw.date, sw.name, sw.at, 'switch'));
  Object.values(tl).forEach(list => list.sort((a, b) => String(a.at).localeCompare(String(b.at))));
  return tl;
}
// Every event with its truck, driver and whether it counts.
function attributeSafetyEvents(store, trucks, ptiRecords, switches, reviews, settings) {
  const tl = driverTimeline(ptiRecords, switches);
  const minOver = Number((settings || {}).speedingMinOverMph);
  const threshold = isNaN(minOver) ? 10 : minOver;
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String((settings || {}).motiveStartDate || '')) ? settings.motiveStartDate : '';
  return Object.values((store || {}).events || {}).map(ev => {
    const t = truckForMotiveVehicle(trucks || [], ev);
    const date = easternDateFromMs(Date.parse(ev.at));
    let driver = null, how = 'none';
    if (t) {
      const list = tl[t.id + '|' + date] || [];
      const before = list.filter(x => String(x.at) <= String(new Date(Date.parse(ev.at)).toISOString()));
      const pick = before.length ? before[before.length - 1] : list[0];
      if (pick) { driver = pick.name; how = before.length ? pick.how : 'pti-later'; }
    }
    const rv = (reviews || {})[ev.id] || null;
    if (rv && rv.reassignTo && (rv.status === 'reassigned' || rv.outcome)) { driver = rv.reassignTo; how = 'reassigned'; }
    // eligible: the kind of event that can count. The Manager's Pass/Fail
    // decides: only a Fail counts against the driver; one still waiting on
    // a call counts neither way. (Older 'void' = Pass, 'ok' = Fail.)
    let eligible = !SAFETY_NOT_DRIVING.has(ev.type);
    if (ev.type === 'speeding') eligible = ev.overMph != null && ev.overMph >= threshold && ev.motiveStatus !== 'invalid';
    // Dismissed, not coachable or invalid in Motive: Motive's own Safety page
    // leaves these out, so they don't need a review here either.
    const motiveDismissed = MOTIVE_DISMISSED.has(String(ev.coachingStatus || '').toLowerCase()) || MOTIVE_DISMISSED.has(String(ev.motiveStatus || '').toLowerCase());
    if (motiveDismissed) eligible = false;
    const outcome = !rv ? null : rv.outcome || (rv.status === 'void' ? 'pass' : rv.status === 'ok' ? 'fail' : null);
    // Only events Motive has confirmed (given a severity) come in for review,
    // so the office isn't re-screening what Motive throws out. Events from
    // before this was tracked (no motiveFields) and ones already decided here
    // are left as they were.
    const awaitingMotive = /^p/.test(ev.id) && !!ev.motiveFields && !motiveSeverity(ev);
    if (awaitingMotive && !outcome) eligible = false;
    const counts = eligible && outcome === 'fail';
    return Object.assign({}, ev, { motiveDismissed, awaitingMotive, date, truckId: t ? t.id : null, truckName: t ? (t.nickname || ev.vehicleNumber) : ev.vehicleNumber, driver, how, eligible, outcome, pending: eligible && !outcome, counts, label: SAFETY_LABELS[ev.type] || ev.type.replace(/_/g, ' '), review: rv });
  }).filter(e => !startDate || e.date >= startDate).sort((a, b) => String(b.at).localeCompare(String(a.at)));
}
// Days each person drove (Pre-Trip or switch), for the score's denominator.
function drivingDaysByName(ptiRecords, switches) {
  const days = {};
  (ptiRecords || []).forEach(p => { if (p.driverName && p.date) (days[p.driverName] = days[p.driverName] || new Set()).add(p.date); });
  (switches || []).forEach(sw => { if (sw.name && sw.date) (days[sw.name] = days[sw.name] || new Set()).add(sw.date); });
  return days;
}
async function loadSafetyContext() {
  const [evRaw, trucksRaw, ptiRaw, swRaw, rvRaw, settingsRaw] = await Promise.all([redis.get(SAFETY_EVENTS_KEY), redis.get('fleet-trucks'), redis.get('compliance-pretrip-inspections'), redis.get(DRIVER_SWITCHES_KEY), redis.get(SAFETY_REVIEWS_KEY), redis.get(APP_SETTINGS_KEY)]);
  const settings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null).captainMetrics || {};
  const store = JSON.parse(evRaw || '{}'), ptiRecords = JSON.parse(ptiRaw || '[]'), switches = JSON.parse(swRaw || '[]'), reviews = JSON.parse(rvRaw || '{}');
  const trucks = JSON.parse(trucksRaw || '[]');
  return { store, trucks, ptiRecords, switches, reviews, settings, events: attributeSafetyEvents(store, trucks, ptiRecords, switches, reviews, settings) };
}

// Office: every event (last 60 days), plus sync status.
app.get('/api/admin/driving-safety', requireAuth, async (req, res) => {
  try {
    const ctx = await loadSafetyContext();
    const cutoff = easternDateFromMs(Date.now() - 60 * 864e5);
    res.json({ events: ctx.events.filter(e => e.date >= cutoff), lastSync: ctx.store.lastSync || null, lastError: ctx.store.lastError || null,
      configured: !!process.env.MOTIVE_API_KEY, speedingMinOverMph: ctx.settings.speedingMinOverMph, motiveAlerts: ctx.settings.motiveAlerts || 'all',
      alertNumbers: String(((await getAppSettings()).teamTexts || {}).forwardRepliesTo || '').split(/[,;\n]+/).map(x => x.trim()).filter(Boolean).length, textingReady: twilioReady(),
      unlinkedVehicles: [...new Set(ctx.events.filter(e => !e.truckId).map(e => e.vehicleNumber || e.vehicleId))].filter(Boolean) });
  } catch (err) { console.error('Driving safety load failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/driving-safety/sync', requireAuth, async (req, res) => {
  try { const r = await syncMotiveSafetyEvents(Math.min(60, Math.max(1, Number((req.body || {}).days) || 14))); res.json({ ok: true, ...r }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
// Void, reassign, or put back (status 'clear').
// Fresh dashcam video links for one Motive event. Motive's links expire, so
// they're fetched when someone presses Watch, not stored.
// ---- Motive video recall: ask the dashcam for an event's footage ----
// One minute around the event (Motive's limit for smart dashcams), both
// cameras. Uses the company's monthly video-recall quota, so it's a button,
// not automatic. Request ids are kept per event in MOTIVE_RECALLS_KEY.
const MOTIVE_RECALLS_KEY = 'motive-video-recalls';
async function motiveRequest(method, path, body) {
  const apiKey = process.env.MOTIVE_API_KEY;
  if (!apiKey) throw new Error('MOTIVE_API_KEY is not set.');
  const r = await fetch('https://api.gomotive.com' + path, { method, headers: { 'X-Api-Key': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text().catch(() => '');
  let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) {}
  if (!r.ok) {
    const msg = (data && (data.error_message || data.error || data.message)) || text.slice(0, 200) || ('HTTP ' + r.status);
    const e = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg).slice(0, 200)); e.status = r.status; throw e;
  }
  return data;
}
app.post('/api/admin/driving-safety/:id/recall', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    const store = JSON.parse(await redis.get(SAFETY_EVENTS_KEY) || '{}');
    const ev = ((store && store.events) || {})[id];
    if (!ev) return res.status(404).json({ error: 'Event not found.' });
    if (!ev.vehicleNumber) return res.status(400).json({ error: 'Motive didn\u2019t say which truck this was, so the clip can\u2019t be requested.' });
    const recalls = JSON.parse(await redis.get(MOTIVE_RECALLS_KEY) || '{}');
    if (recalls[id] && recalls[id].id && Date.now() - Date.parse(recalls[id].at) < 6 * 3600e3) return res.json({ ok: true, already: true });
    const start = new Date(Date.parse(ev.at) - 30e3).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const out = unwrapMotive(await motiveRequest('POST', '/v1/video_recall_requests', { start_time: start, duration: 1, vehicle_number: ev.vehicleNumber, recall_type: 'regular', camera_positions: ['front_facing', 'driver_facing'] }));
    const rid = out && (out.id || (out.video_recall_request && out.video_recall_request.id));
    if (!rid) throw new Error('Motive didn\u2019t return a request id.');
    recalls[id] = { id: rid, at: new Date().toISOString(), by: req.userEmail || '' };
    await redis.set(MOTIVE_RECALLS_KEY, JSON.stringify(recalls));
    let quota = null;
    try {
      const q = unwrapMotive(await motiveRequest('GET', '/v1/video_recall_requests/quota'));
      const reg = q && (q.quota_info || q).regular;
      if (reg) quota = { used: reg.used_minutes, remaining: reg.remaining_minutes };
    } catch (e) {}
    console.log(`[driving-safety] video recall ${rid} requested for ${id} (${ev.vehicleNumber} ${start}) by ${req.userEmail || ''}${quota ? ` -- quota ${quota.remaining} min left` : ''}`);
    res.json({ ok: true, quota });
  } catch (err) {
    console.error('Motive video recall failed:', err.status || '', err.message);
    const why = err.status === 403 || err.status === 401 ? 'Motive refused \u2014 the API key may not have permission for video requests (ask Motive to turn on Video Recall for your API key).'
      : err.status === 429 ? 'Motive\u2019s request limit was hit \u2014 wait a minute and try again, or the monthly video quota may be used up.'
      : 'Motive couldn\u2019t request the clip: ' + err.message;
    res.status(502).json({ error: why });
  }
});
app.get('/api/admin/driving-safety/:id/video', requireAuth, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    if (!/^p\d+$/.test(id)) return res.json({ videos: [], reason: 'Motive doesn\u2019t record dashcam video for speeding alerts \u2014 only for dashcam events like hard braking, phone use or following distance.' });
    const store = JSON.parse(await redis.get(SAFETY_EVENTS_KEY) || '{}');
    const ev = ((store && store.events) || {})[id];
    if (!ev) return res.status(404).json({ error: 'Event not found.' });
    const day = easternDateFromMs(Date.parse(ev.at));
    const params = { start_date: easternDateFromMs(Date.parse(ev.at) - 864e5), end_date: easternDateFromMs(Date.parse(ev.at) + 864e5), media_required: 'true' };
    if (ev.vehicleId) params['vehicle_ids[]'] = ev.vehicleId;
    const list = await motiveGetAll('/v2/driver_performance_events', params, 'driver_performance_events');
    const hit = list.find(e => 'p' + e.id === id);
    if (!hit) return res.json({ videos: [], reason: 'Motive didn\u2019t return this event (' + day + ').' });
    const videos = pickMotiveVideos(hit.camera_media);
    const cm = unwrapMotive(hit.camera_media) || {};
    // Motive often leaves the event's download links empty. Then use a clip
    // the office requested from the camera (Motive "video recall"), if any.
    if (!videos.length) {
      const recall = JSON.parse(await redis.get(MOTIVE_RECALLS_KEY) || '{}')[id];
      if (recall && recall.id) {
        try {
          const rr = unwrapMotive(await motiveRequest('GET', '/v1/video_recall_requests/' + encodeURIComponent(recall.id)));
          const cams = Array.isArray(rr && rr.cameras) ? rr.cameras.map(c => unwrapMotive(c)) : [];
          const label = pos => ({ front_facing: 'Road', driver_facing: 'Driver', front_narrow_facing: 'Road (narrow)' })[pos] || String(pos || 'Camera').replace(/_/g, ' ');
          const got = cams.filter(c => c && typeof c.download_url === 'string' && /^https?:/.test(c.download_url)).map(c => ({ label: label(c.position), url: c.download_url }));
          if (got.length) return res.json({ videos: got, recall: { status: 'ready', at: recall.at } });
          const when = new Date(recall.at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
          const stt = (rr && rr.status) || 'pending';
          return res.json({ videos: [], recall: { status: stt, at: recall.at },
            reason: `Clip requested from the camera ${when} \u2014 Motive is still preparing it (status: ${stt}). It usually takes a few minutes once the truck is on and has signal; press Watch again later.` });
        } catch (e) {
          return res.json({ videos: [], canRecall: true, reason: 'Couldn\u2019t check the requested clip with Motive (' + String(e.message).slice(0, 120) + '). You can request it again.' });
        }
      }
    }
    if (!videos.length) console.log(`[driving-safety] no video for ${id}: camera_media ${JSON.stringify(cm ? { available: cm.available, cam_positions: cm.cam_positions, keys: Object.keys(cm.downloadable_videos || {}), shapes: Object.fromEntries(Object.entries(cm.downloadable_videos || {}).map(([k, v]) => [k, v == null ? 'null' : typeof v === 'string' ? 'str:' + v.slice(0, 12) : typeof v === 'object' ? 'obj:' + Object.keys(v).join('/') : typeof v])) } : null)}`);
    res.json({ videos, canRecall: !videos.length && !!ev.vehicleNumber,
      reason: videos.length ? '' : cm.available ? 'Motive recorded this clip but didn\u2019t send a download link with the event. Request the clip from the camera below \u2014 Motive prepares it in a few minutes.' : 'Motive didn\u2019t attach a clip to this event. You can try requesting the footage from the camera below (it only works while the truck\u2019s camera still has it).' });
  } catch (err) {
    console.error('Driving safety video failed:', err.message);
    res.status(502).json({ error: 'Could not get the video from Motive.' });
  }
});
app.post('/api/admin/driving-safety/:id/review', requireAuth, async (req, res) => {
  try {
    const { status, reassignTo, note } = req.body || {};
    if (!['pass', 'fail', 'reassigned', 'clear'].includes(status)) return res.status(400).json({ error: 'Unknown action.' });
    if (status === 'reassigned' && !String(reassignTo || '').trim()) return res.status(400).json({ error: 'Pick who was driving.' });
    const reviews = JSON.parse(await redis.get(SAFETY_REVIEWS_KEY) || '{}');
    const id = req.params.id, prev = reviews[id] || {};
    const stamp = { by: req.userEmail || '', at: new Date().toISOString() };
    if (status === 'clear') delete reviews[id];
    // Moving an event keeps any Pass/Fail; Pass/Fail keeps any move.
    else if (status === 'reassigned') reviews[id] = Object.assign({}, prev, { status: prev.outcome ? 'decided' : 'reassigned', reassignTo: String(reassignTo).slice(0, 100) }, prev.outcome ? {} : stamp);
    else reviews[id] = Object.assign({}, prev, { status: 'decided', outcome: status, note: String(note || '').slice(0, 300) }, stamp);
    await redis.set(SAFETY_REVIEWS_KEY, JSON.stringify(reviews));
    // A Fail sends the driver the matching safety lesson (if one is approved).
    if (status === 'fail') {
      loadSafetyContext().then(ctx => { const ev = (ctx.events || []).find(e => e.id === id); if (ev) assignLessonForMotiveFail(ev); }).catch(err => console.error('Lesson after fail:', err.message));
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

// HUNK Portal: who's driving each truck out today, plus my own events.
async function crewDrivingView(name) {
  const ctx = await loadSafetyContext();
  const today = easternDateFromMs(Date.now());
  const tl = driverTimeline(ctx.ptiRecords, ctx.switches);
  const trucks = [];
  Object.keys(tl).forEach(k => {
    const [truckId, date] = k.split('|');
    if (date !== today) return;
    const t = ctx.trucks.find(x => x.id === truckId) || {};
    const pti = ctx.ptiRecords.find(p => p.truckId === truckId && p.date === today) || {};
    const list = tl[k], cur = list[list.length - 1];
    trucks.push({ truckId, name: t.nickname || pti.truckNickname || 'Truck', driver: cur.name, since: cur.at, how: cur.how, me: nameCoreKey(cur.name) === nameCoreKey(name) });
  });
  const cutoff = easternDateFromMs(Date.now() - 30 * 864e5);
  const mine = ctx.events.filter(e => e.eligible && e.outcome !== 'pass' && e.driver && nameCoreKey(e.driver) === nameCoreKey(name) && e.date >= cutoff)
    .map(e => ({ id: e.id, at: e.at, label: e.label, truckName: e.truckName, maxSpeedMph: e.maxSpeedMph, overMph: e.overMph, postedMph: e.postedMph, location: e.location }));
  return { trucks: trucks.sort((a, b) => a.name.localeCompare(b.name)), myEvents: mine };
}
[['/api/driver', requireDriverAuth, req => req.driverName],
 ['/api/wingman', requireWingmanAuth, req => req.wingmanName]].forEach(([base, auth, who]) => {
  app.get(base + '/driving', auth, async (req, res) => {
    try { const rules = await loadRoleRules(); res.json(Object.assign({ canDrive: rules.isDriver(who(req)) }, await crewDrivingView(who(req)))); }
    catch (err) { console.error('Driving view failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
  });
  // "I'm driving this truck now."
  app.post(base + '/driving', auth, async (req, res) => {
    try {
      const name = who(req), truckId = String((req.body || {}).truckId || '');
      if (!(await loadRoleRules()).isDriver(name)) return res.status(403).json({ error: 'You\u2019re not set up as a driver \u2014 ask the office.' });
      const today = easternDateFromMs(Date.now());
      const pti = JSON.parse(await redis.get('compliance-pretrip-inspections') || '[]').find(p => p.truckId === truckId && p.date === today);
      if (!pti) return res.status(400).json({ error: 'That truck has no Pre-Trip Inspection today.' });
      const switches = JSON.parse(await redis.get(DRIVER_SWITCHES_KEY) || '[]');
      switches.push({ id: 'sw_' + Date.now(), truckId, truckNickname: pti.truckNickname || '', name, date: today, at: new Date().toISOString() });
      const cutoff = easternDateFromMs(Date.now() - 180 * 864e5);
      await redis.set(DRIVER_SWITCHES_KEY, JSON.stringify(switches.filter(x => x.date >= cutoff)));
      console.log(`[driving-safety] ${name} took the wheel of ${pti.truckNickname || truckId}`);
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
  });
});

function computeCaptainScoresForRange(rangeStart, rangeEnd, data, weights, opsManagerNames, activeDriverNames, travelLineCheckStartDate, detail) {
  const todayStr = new Date().toISOString().slice(0, 10);
  // detail (optional, for the drill-down): filled with the jobs / days /
  // records behind each Captain's category score -- ok true (counted good),
  // false (counted against him) or null (not counted yet).
  const D = (cat, captain, row) => { if (!detail || !captain) return; const c = detail[captain] = detail[captain] || {}; (c[cat] = c[cat] || []).push(row); };
  const { archive, ptiRecords, eodRecords, uploads, attendanceRecords, movingReports, materialsCheckouts, materialsItems, managerReviewItems, junkRemovalJobs, captainRatings } = data;
  const nowMs = Date.now();
  const DAY_MS = 24 * 60 * 60 * 1000;
  const opsManagerKeys = new Set((opsManagerNames || []).map(nameDedupKey));
  // Only someone currently checked as a driver on Compliance is eligible
  // to be scored -- the Captain-selection dropdown on Job Data Entry pulls
  // from the full employee roster, not filtered by driver status, so
  // anyone could technically end up as a job's captainName even without
  // ever being marked a driver. undefined means "no driver list available"
  // (an older caller, or the data genuinely couldn't be fetched) -- treated
  // as no restriction, rather than silently excluding everyone.
  const activeDriverKeys = activeDriverNames ? new Set(activeDriverNames.map(nameDedupKey)) : null;

  // Only jobs whose scheduled day has actually passed count toward
  // anything here -- a job later in the range hasn't had a chance to be
  // late/incomplete/etc. yet. An Operations Manager is excluded from
  // scoring entirely, even on a day they're listed as a job's Captain --
  // that role doesn't get measured by Captain Metrics regardless of how
  // the job happened to be assigned.
  const monthJobsRaw = archive.filter(j =>
    j.captainName && j.jobNumber && j.assignmentDate &&
    j.assignmentDate >= rangeStart && j.assignmentDate < rangeEnd && j.assignmentDate < todayStr &&
    !opsManagerKeys.has(nameDedupKey(j.captainName)) &&
    (activeDriverKeys === null || activeDriverKeys.has(nameDedupKey(j.captainName)))
  );

  // Normalize Captain identity BEFORE any category computation runs --
  // two jobs with differently-spelled names for the same person (e.g.
  // "Gilbert Holland" vs "Holland, Gilbert") must be scored as ONE
  // Captain everywhere below, never as two separate people. Whichever
  // spelling appears on the most recently assigned job is used as that
  // person's display name, since it's the most likely to reflect the
  // current, correct spelling.
  const canonicalNameByKey = {};
  const latestDateByKey = {};
  monthJobsRaw.forEach(j => {
    const key = nameDedupKey(j.captainName);
    if (!latestDateByKey[key] || j.assignmentDate >= latestDateByKey[key]) {
      canonicalNameByKey[key] = j.captainName;
      latestDateByKey[key] = j.assignmentDate;
    }
  });
  const monthJobs = monthJobsRaw.map(j => Object.assign({}, j, { captainName: canonicalNameByKey[nameDedupKey(j.captainName)] }));

  // ---- 1. Completed Paperwork -- the Captain's part: getting the job's
  // paperwork filled out and uploaded. Each job scores the AI completeness
  // check of the upload (share of required signatures, initials and
  // handwritten fields filled in). Emailing the customer and reconciling
  // the invoice are the Ops Manager's job, so they don't count here.
  // A job with no upload yet isn't counted until the close-out window
  // passes; after that it counts as 0. An upload still being checked isn't
  // counted yet; an upload the AI couldn't check counts as complete. ----
  const uploadsByJob = {};
  uploads.forEach(u => { if (u.jobNumber) uploadsByJob[u.jobNumber] = u; });
  const paperworkByCaptain = {};
  const paperworkWindowMs = (Number(data.paperworkCloseoutWindowDays) || 4) * DAY_MS;
  monthJobs.forEach(j => {
    const upload = uploadsByJob[j.jobNumber];
    const pRow = extra => D('completedPaperwork', j.captainName, Object.assign({ date: j.assignmentDate, jobNumber: j.jobNumber, client: j.clientName || '' }, extra));
    let jobPct = null, note = '';
    if (!upload) {
      if ((nowMs - Date.parse(j.assignmentDate + 'T00:00:00Z')) <= paperworkWindowMs) { pRow({ ok: null, note: 'Not due yet — paperwork not uploaded yet' }); return; }
      jobPct = 0; note = 'Paperwork not uploaded';
    } else if (upload.completenessAssessing) {
      pRow({ ok: null, note: 'Uploaded — the AI completeness check is still running' }); return;
    } else if (typeof upload.completenessPercent === 'number') {
      jobPct = Math.max(0, Math.min(100, upload.completenessPercent));
      const missing = Array.isArray(upload.incompleteFields) ? upload.incompleteFields.filter(Boolean) : [];
      note = jobPct >= 99.5 ? 'Uploaded — every required signature and field filled in' : `${Math.round(jobPct)}% complete${missing.length ? ' — missing: ' + missing.join('; ') : ''}`;
      if (upload.completenessConfident === false) note += ' (the AI had trouble reading it)';
    } else { jobPct = 100; note = 'Uploaded (not checked by the AI)'; }
    if (!paperworkByCaptain[j.captainName]) paperworkByCaptain[j.captainName] = { sum: 0, total: 0 };
    paperworkByCaptain[j.captainName].total++;
    paperworkByCaptain[j.captainName].sum += jobPct / 100;
    pRow({ ok: jobPct >= 99.5, pct: Math.round(jobPct), note });
  });

  // ---- 2. Attendance -- any unexcused tardy or absence on file for a
  // Captain this month drops that category to 0% outright; otherwise 100%.
  // Only scored for a Captain who actually had a job this month. Matched
  // by normalized name, not exact string -- an attendance record logged
  // as "Gilbert Holland" must still count against a job archive's
  // "Holland, Gilbert" for the same person. ----
  const attendanceByCaptain = {};
  const captainsThisMonth = new Set(monthJobs.map(j => j.captainName));
  captainsThisMonth.forEach(captain => { attendanceByCaptain[captain] = 100; });
  const captainByNormalizedKey = {};
  captainsThisMonth.forEach(captain => { captainByNormalizedKey[nameDedupKey(captain)] = captain; });
  (attendanceRecords || []).filter(r => r.employeeName && r.date && r.date >= rangeStart && r.date < rangeEnd)
    .forEach(r => {
      const matchedCaptain = captainByNormalizedKey[nameDedupKey(r.employeeName)];
      if (matchedCaptain) { attendanceByCaptain[matchedCaptain] = 0; D('attendance', matchedCaptain, { date: r.date, ok: false, note: [r.type, r.notes].filter(Boolean).join(' \u2014 ') || 'Attendance record' }); }
    });
  captainsThisMonth.forEach(c => { if (attendanceByCaptain[c] === 100) D('attendance', c, { ok: true, note: 'No unexcused tardy or absence this week' }); });

  // ---- 3. Pre-Trip + End of Day Inspection Completion -- a day only
  // counts as compliant if BOTH are on file for that Captain that day.
  // Estimates never generate an archive record in the first place, so
  // nothing further is needed to exclude them. ----
  const assignedDaysByCaptain = {};
  monthJobs.forEach(j => {
    if (!assignedDaysByCaptain[j.captainName]) assignedDaysByCaptain[j.captainName] = new Set();
    assignedDaysByCaptain[j.captainName].add(j.assignmentDate);
  });
  const ptiEodByCaptain = {};
  Object.keys(assignedDaysByCaptain).forEach(captain => {
    const days = [...assignedDaysByCaptain[captain]];
    if (days.length === 0) return;
    const captainKey = nameDedupKey(captain);
    // Inspection dates are stamped in UTC, so an End of Day submitted
    // after 8 PM Eastern lands on the next calendar date -- one filed
    // before 10:00 UTC (6 AM Eastern) the next morning still counts for
    // the work day it belongs to.
    const nextDay = d => new Date(Date.parse(d + 'T00:00:00Z') + DAY_MS).toISOString().slice(0, 10);
    const eodCoversDay = (e, day) => e.date === day ||
      (e.date === nextDay(day) && e.submittedAt && new Date(e.submittedAt).getUTCHours() < 10);
    const isCompliant = day =>
      ptiRecords.some(p => nameDedupKey(p.driverName) === captainKey && p.date === day) &&
      eodRecords.some(e => nameDedupKey(e.driverName) === captainKey && eodCoversDay(e, day));
    // A day isn't due until 6 AM Eastern the next morning, unless it's
    // already complete -- so an evening job still waiting on its End of
    // Day doesn't show as a miss.
    const dueDays = days.filter(day => isCompliant(day) || nowMs >= Date.parse(day + 'T00:00:00Z') + DAY_MS + 10 * 60 * 60 * 1000);
    days.sort().forEach(day => {
      const pti = ptiRecords.some(p => nameDedupKey(p.driverName) === captainKey && p.date === day);
      const eod = eodRecords.some(e => nameDedupKey(e.driverName) === captainKey && eodCoversDay(e, day));
      D('ptiEod', captain, { date: day, ok: dueDays.includes(day) ? (pti && eod) : null, note: dueDays.includes(day) ? (pti && eod ? 'Pre-Trip and End of Day both on file' : [!pti && 'no Pre-Trip', !eod && 'no End of Day'].filter(Boolean).join(', ')) : 'Not due yet' });
    });
    if (dueDays.length === 0) return;
    const compliant = dueDays.filter(isCompliant).length;
    ptiEodByCaptain[captain] = { pct: (compliant / dueDays.length) * 100 };
  });

  // ---- 4. Move Job Photo Upload -- "move" job type only, at least one
  // pre-existing-damage photo on file for that job. ----
  const moveJobsByCaptain = {};
  monthJobs.filter(j => j.jobType === 'move').forEach(j => {
    if (!moveJobsByCaptain[j.captainName]) moveJobsByCaptain[j.captainName] = { withPhoto: 0, total: 0 };
    moveJobsByCaptain[j.captainName].total++;
    const report = (movingReports || []).find(r => r.jobNumber === j.jobNumber);
    const hasPhoto = !!(report && Array.isArray(report.preExistingPhotoKeys) && report.preExistingPhotoKeys.length > 0);
    if (hasPhoto) moveJobsByCaptain[j.captainName].withPhoto++;
    D('movePhoto', j.captainName, { date: j.assignmentDate, jobNumber: j.jobNumber, client: j.clientName || '', ok: hasPhoto, note: hasPhoto ? `${report.preExistingPhotoKeys.length} pre-existing damage photo${report.preExistingPhotoKeys.length === 1 ? '' : 's'}` : 'No pre-existing damage photos' });
  });

  // ---- 5. Underbilled Jobs -- "% of applicable jobs that are NOT
  // manager-confirmed bad." A job is applicable if it had materials
  // checked out, is a Junk Removal job that's been invoiced, or is a
  // Move/Move Labor job dated on or after travelLineCheckStartDate. A
  // job the AI never flagged at all counts as good automatically --
  // nothing to review means nothing wrong. A job the AI flagged but the
  // Manager hasn't reviewed yet is excluded entirely (not yet due), same
  // as everywhere else in this app. A job counts as bad only once the
  // Manager has reviewed at least one of its flagged issues and marked
  // it Fail; a job can have more than one flagged issue (e.g. missing
  // materials AND a missing travel line), and any single confirmed Fail
  // is enough to make the whole job count as bad.
  const billableItemIds = new Set((materialsItems || []).filter(i => !i.neverBilled).map(i => i.id));
  const checkedOutByJob = {};
  (materialsCheckouts || []).forEach(co => {
    (co.jobNumbers || []).forEach(jobNumber => {
      if (!checkedOutByJob[jobNumber]) checkedOutByJob[jobNumber] = {};
      (co.items || []).forEach(it => {
        if (!billableItemIds.has(it.itemId)) return;
        checkedOutByJob[jobNumber][it.itemId] = (checkedOutByJob[jobNumber][it.itemId] || 0) + Number(it.quantity || 0);
      });
    });
  });
  const MOVE_JOB_TYPES_FOR_TRAVEL_CHECK = new Set(['move', 'movelabor']);
  // Same rule as Junk Removal below: a Move/Move Labor job isn't
  // applicable to the travel-line check until its invoice is on file.
  // Before that, "no confirmed travel line" just means "no invoice yet."
  const invoicedJobNumbers = new Set((uploads || []).filter(u => u.jobNumber && u.invoiceUploadedAt && !u.invoiceNotFound).map(u => u.jobNumber));
  const underbilledItemsByJob = {};
  (managerReviewItems || []).forEach(item => {
    if (item.type !== 'underbilled' || !item.jobNumber) return;
    if (!underbilledItemsByJob[item.jobNumber]) underbilledItemsByJob[item.jobNumber] = [];
    underbilledItemsByJob[item.jobNumber].push(item);
  });
  const underbilledVerdict = (jobNumber) => {
    const items = underbilledItemsByJob[jobNumber] || [];
    if (items.some(i => i.reviewedAt && i.outcome === 'fail')) return 'bad';
    if (items.some(i => !i.reviewedAt)) return 'pending';
    return 'good';
  };
  const underbilledByCaptain = {};
  const underbilledNote = (jobNumber, verdict) => {
    const items = underbilledItemsByJob[jobNumber] || [];
    const src = i => ({ materials: 'materials not billed', 'travel-line': 'travel line missing from invoice', 'junk-removal': 'junk removal billed under the quoted price' })[i.source] || 'underbilled';
    if (verdict === 'good') return items.length ? 'Flagged, but the Manager passed it' : 'Billed correctly \u2014 nothing flagged';
    if (verdict === 'pending') return 'Not counted yet \u2014 waiting on Manager Review (' + items.filter(i => !i.reviewedAt).map(src).join(', ') + ')';
    return items.filter(i => i.reviewedAt && i.outcome === 'fail').map(i => {
      let t = src(i);
      if (i.source === 'materials' && Array.isArray(i.items) && i.items.length) t += ': ' + i.items.map(x => [x.name || x.itemName, x.missing != null ? '(' + x.missing + ' short)' : ''].filter(Boolean).join(' ')).join(', ');
      if (i.source === 'junk-removal' && i.shortfall) t += ` (short $${Number(i.shortfall).toFixed(2)})`;
      if (i.failReason) t += ' \u2014 ' + i.failReason;
      return t;
    }).join('; ');
  };
  const tallyUnderbilled = (rawCaptainName, verdict, job) => {
    if (!rawCaptainName) return;
    if (opsManagerKeys.has(nameDedupKey(rawCaptainName))) return;
    if (activeDriverKeys !== null && !activeDriverKeys.has(nameDedupKey(rawCaptainName))) return;
    const captainKey = nameDedupKey(rawCaptainName);
    const captainName = canonicalNameByKey[captainKey] || rawCaptainName;
    if (job) D('underbilled', captainName, { date: job.assignmentDate, jobNumber: job.jobNumber, client: job.clientName || '', ok: verdict === 'pending' ? null : verdict === 'good', note: underbilledNote(job.jobNumber, verdict) });
    if (verdict === 'pending') return;
    if (!underbilledByCaptain[captainName]) underbilledByCaptain[captainName] = { ok: 0, total: 0 };
    underbilledByCaptain[captainName].total++;
    if (verdict === 'good') underbilledByCaptain[captainName].ok++;
  };
  monthJobs.forEach(j => {
    const checkedOut = checkedOutByJob[j.jobNumber];
    // Like the travel line, materials are only checkable once the invoice
    // is on file -- before that, nothing has been billed yet.
    const hasMaterialsCheckedOut = !!(checkedOut && Object.keys(checkedOut).length > 0) && invoicedJobNumbers.has(j.jobNumber);
    const needsTravelLine = MOVE_JOB_TYPES_FOR_TRAVEL_CHECK.has(j.jobType) &&
      (!travelLineCheckStartDate || j.assignmentDate >= travelLineCheckStartDate) &&
      invoicedJobNumbers.has(j.jobNumber);
    if (!hasMaterialsCheckedOut && !needsTravelLine) return; // not applicable either way
    tallyUnderbilled(j.captainName, underbilledVerdict(j.jobNumber), j);
  });
  // Junk Removal jobs live in their own storage key, separate from the
  // main job archive, so they need their own pass over the same range
  // and exclusion rules monthJobs already applied.
  (junkRemovalJobs || []).forEach(j => {
    if (!j.jobNumber || !j.captainName || !j.assignmentDate) return;
    if (!(Number(j.invoiceTotal) > 0)) return; // not yet invoiced -- not applicable yet
    if (j.assignmentDate < rangeStart || j.assignmentDate >= rangeEnd) return;
    tallyUnderbilled(j.captainName, underbilledVerdict(j.jobNumber), j);
  });

  // ---- 6. Truck Conditions -- "% of EOD inspections that are NOT
  // manager-confirmed bad," its own category separate from Underbilled
  // Jobs. Every EOD inspection a Captain filed this month is in the
  // denominator, attributed via the same normalized driver-name match
  // PTI/EOD compliance already uses -- one the AI never flagged counts
  // as good automatically. One the AI flagged but the Manager hasn't
  // reviewed yet is excluded entirely (not yet due). One the AI flagged
  // AND the Manager confirmed Fail counts as bad.
  const truckConditionItemByEodId = {};
  (managerReviewItems || []).forEach(item => {
    if (item.type === 'truck-condition' && item.eodRecordId) truckConditionItemByEodId[item.eodRecordId] = item;
  });
  const truckConditionsByCaptain = {};
  (eodRecords || []).forEach(e => {
    if (!e.driverName || !e.date || e.date < rangeStart || e.date >= rangeEnd) return;
    if (opsManagerKeys.has(nameDedupKey(e.driverName))) return;
    if (activeDriverKeys !== null && !activeDriverKeys.has(nameDedupKey(e.driverName))) return;

    const item = truckConditionItemByEodId[e.id];
    const captainKey = nameDedupKey(e.driverName);
    const captainName = canonicalNameByKey[captainKey] || e.driverName;
    const issues = item ? (Array.isArray(item.visionIssues) && item.visionIssues.length ? item.visionIssues.map(x => typeof x === 'string' ? x : (x.issue || x.description || x.text || '')).filter(Boolean).join('; ') : (item.visionSummary || '')) : '';
    const tRow = (ok, note) => D('truckConditions', captainName, { date: e.date, truck: e.truckNickname || e.truckName || e.truckId || '', ok, note });
    if (item && !item.reviewedAt) { tRow(null, 'Not counted yet \u2014 flagged, waiting on Manager Review' + (issues ? ': ' + issues : '')); return; } // flagged, still awaiting review -- excluded, not yet due
    const failed = !!(item && item.reviewedAt && item.outcome === 'fail');
    tRow(!failed, failed ? (issues || 'Manager marked the truck condition Fail') + (item.failReason ? ' \u2014 ' + item.failReason : '') : item ? 'Flagged, but the Manager passed it' : 'End of Day truck condition OK');
    if (!truckConditionsByCaptain[captainName]) truckConditionsByCaptain[captainName] = { ok: 0, total: 0 };
    truckConditionsByCaptain[captainName].total++;
    const isBad = !!(item && item.reviewedAt && item.outcome === 'fail');
    if (!isBad) truckConditionsByCaptain[captainName].ok++;
  });

  // ---- 7. Captain Reviews -- share of "Yes" answers across every
  // Captain Review wingmen submitted about this Captain in the range.
  // No reviews means no score for this category (left out, not 0). ----
  const captainReviewsByCaptain = {};
  (captainRatings || []).forEach(r => {
    if (!r.captainName || !r.date || r.date < rangeStart || r.date >= rangeEnd) return;
    if (!Array.isArray(r.answers) || r.answers.length === 0) return;
    const captainKey = nameDedupKey(r.captainName);
    if (opsManagerKeys.has(captainKey)) return;
    if (activeDriverKeys !== null && !activeDriverKeys.has(captainKey)) return;
    const captainName = canonicalNameByKey[captainKey] || r.captainName;
    if (!captainReviewsByCaptain[captainName]) captainReviewsByCaptain[captainName] = { yes: 0, total: 0 };
    r.answers.forEach(a => {
      captainReviewsByCaptain[captainName].total++;
      if (a.answer === true) captainReviewsByCaptain[captainName].yes++;
    });
    const noes = r.answers.filter(a => a.answer !== true).map(a => a.question || 'a question');
    D('captainReviews', captainName, { date: r.date, by: r.wingmanName || '', ok: noes.length === 0, yes: r.answers.length - noes.length, total: r.answers.length, note: noes.length ? 'Answered No: ' + noes.join('; ') : 'All Yes' });
  });

  // ---- 8. Driving Safety -- share of the days a Captain drove with no
  // Motive event the Manager marked Fail while he had the wheel. A day with
  // an event still waiting on the Manager's call isn't counted yet. ----
  const drivingSafetyByCaptain = {};
  if (data.drivingDays) {
    const unsafe = {};
    const waiting = {};
    const eventsByDay = {};
    (data.safetyEvents || []).forEach(e => { if (!e.driver || e.date < rangeStart || e.date >= rangeEnd) return;
      const bucket = e.counts ? unsafe : e.pending ? waiting : null; if (!bucket) return;
      (eventsByDay[nameDedupKey(e.driver) + '|' + e.date] = eventsByDay[nameDedupKey(e.driver) + '|' + e.date] || []).push(e);
      (bucket[nameDedupKey(e.driver)] = bucket[nameDedupKey(e.driver)] || new Set()).add(e.date); });
    const evText = e => [e.label || e.type, e.type === 'speeding' && e.overMph != null ? `${Math.round(e.overMph)} over` : '', e.at ? new Date(e.at).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }) : '', e.truckName ? 'in ' + e.truckName : ''].filter(Boolean).join(' ');
    Object.keys(data.drivingDays).forEach(name => {
      const key = nameDedupKey(name);
      if (opsManagerKeys.has(key)) return;
      if (activeDriverKeys !== null && !activeDriverKeys.has(key)) return;
      const days = [...data.drivingDays[name]].filter(d => d >= rangeStart && d < rangeEnd && d < todayStr);
      if (!days.length) return;
      const captainName = canonicalNameByKey[key] || name;
      const e = drivingSafetyByCaptain[captainName] = drivingSafetyByCaptain[captainName] || { safe: 0, total: 0, days: new Set() };
      days.forEach(d => { if (e.days.has(d)) return; const bad = unsafe[key] && unsafe[key].has(d);
        const evs = eventsByDay[key + '|' + d] || [];
        if (!bad && waiting[key] && waiting[key].has(d)) { D('drivingSafety', captainName, { date: d, ok: null, note: 'Not counted yet \u2014 waiting on your Pass/Fail: ' + evs.map(evText).join('; ') }); return; }
        D('drivingSafety', captainName, { date: d, ok: !bad, note: bad ? 'Motive event marked Fail: ' + evs.filter(x => x.counts).map(evText).join('; ') : 'Drove with no failed Motive events' });
        e.days.add(d); e.total++; if (!bad) e.safe++; });
    });
  }

  // ---- Combine into per-category percentages + one weighted overall
  // score, re-normalizing weights among only the categories each Captain
  // actually has applicable data for. ----
  const pct = (obj, numKey, denKey) => obj && obj[denKey] > 0 ? (obj[numKey] / obj[denKey]) * 100 : null;
  const categoryDefs = [
    { key: 'completedPaperwork', weight: Number(weights.completedPaperwork) || 0, get: c => pct(paperworkByCaptain[c], 'sum', 'total') },
    { key: 'attendance', weight: Number(weights.attendance) || 0, get: c => (attendanceByCaptain[c] != null ? attendanceByCaptain[c] : null) },
    { key: 'ptiEod', weight: Number(weights.ptiEod) || 0, get: c => (ptiEodByCaptain[c] ? ptiEodByCaptain[c].pct : null) },
    { key: 'movePhoto', weight: Number(weights.movePhoto) || 0, get: c => pct(moveJobsByCaptain[c], 'withPhoto', 'total') },
    { key: 'underbilled', weight: Number(weights.underbilled) || 0, get: c => pct(underbilledByCaptain[c], 'ok', 'total') },
    { key: 'truckConditions', weight: Number(weights.truckConditions) || 0, get: c => pct(truckConditionsByCaptain[c], 'ok', 'total') },
    { key: 'captainReviews', weight: Number(weights.captainReviews) || 0, get: c => pct(captainReviewsByCaptain[c], 'yes', 'total') },
    { key: 'drivingSafety', weight: Number(weights.drivingSafety) || 0, get: c => pct(drivingSafetyByCaptain[c], 'safe', 'total') }
  ];

  const allCaptains = new Set([
    ...Object.keys(paperworkByCaptain), ...Object.keys(attendanceByCaptain),
    ...Object.keys(ptiEodByCaptain), ...Object.keys(moveJobsByCaptain), ...Object.keys(underbilledByCaptain),
    ...Object.keys(truckConditionsByCaptain), ...Object.keys(captainReviewsByCaptain), ...Object.keys(drivingSafetyByCaptain)
  ]);

  const scores = {};
  allCaptains.forEach(captain => {
    const values = categoryDefs.map(c => ({ ...c, pct: c.get(captain) }));
    const applicable = values.filter(c => c.pct !== null && c.weight > 0);
    const byCategory = {};
    values.forEach(c => { byCategory[c.key] = c.pct === null ? null : Math.round(c.pct); });
    if (applicable.length === 0) {
      scores[captain] = { overall: null, ...byCategory };
      return;
    }
    const totalWeight = applicable.reduce((s, c) => s + c.weight, 0);
    const overall = totalWeight > 0 ? applicable.reduce((s, c) => s + c.pct * c.weight, 0) / totalWeight : null;
    scores[captain] = { overall: overall === null ? null : Math.round(overall), ...byCategory };
  });
  return scores;
}

// A wingman's score is simply the percentage of "yes" answers across every
// rating they received (from any Captain, on any job) within a date range
// -- no weighted categories, since these are all plain yes/no questions.
// Matched by normalized name, same as everywhere else names get compared
// in this app, so a roster spelling correction doesn't split one person's
// ratings into two separate records.
function computeWingmanScoresForRange(rangeStart, rangeEnd, ratings, activeDriverKeys) {
  const scores = {};
  (ratings || []).forEach(r => {
    if (!r.wingmanName || !r.date || r.date < rangeStart || r.date >= rangeEnd) return;
    if (!Array.isArray(r.answers) || r.answers.length === 0) return;
    const key = nameDedupKey(r.wingmanName);
    // A Captain occasionally fills in as someone else's wingman on a
    // slower day, but is never evaluated AS a wingman themselves --
    // excluded entirely here, not just hidden from the selection list,
    // in case a rating already exists for them from before this rule.
    if (activeDriverKeys && activeDriverKeys.has(key)) return;
    if (!scores[key]) scores[key] = { displayName: r.wingmanName, totalYes: 0, totalQuestions: 0, ratingCount: 0 };
    // The most recently dated rating's spelling wins for display, same
    // canonicalization rule Captain Metrics already uses.
    if (r.date >= (scores[key].latestDate || '')) { scores[key].displayName = r.wingmanName; scores[key].latestDate = r.date; }
    r.answers.forEach(a => {
      scores[key].totalQuestions++;
      if (a.answer === true) scores[key].totalYes++;
    });
    scores[key].ratingCount++;
  });
  const byName = {};
  Object.values(scores).forEach(s => {
    byName[s.displayName] = {
      overall: s.totalQuestions > 0 ? Math.round((s.totalYes / s.totalQuestions) * 100) : null,
      totalYes: s.totalYes, totalQuestions: s.totalQuestions, ratingCount: s.ratingCount
    };
  });
  return byName;
}

function computeWingmanScoresForMonth(monthStr, ratings, activeDriverKeys) {
  const rangeStart = monthStr + '-01';
  const rangeEnd = monthAfter(monthStr) + '-01';
  return computeWingmanScoresForRange(rangeStart, rangeEnd, ratings, activeDriverKeys);
}

// A normalized set of every currently-active driver's name -- a Captain
// who occasionally wingmans for someone else is still excluded from
// ever being evaluated as one. Shared by every Wingman Metrics endpoint
// so there's one definition of "who's excluded," not several.
async function fetchActiveDriverKeys() {
  const driversRaw = await redis.get('compliance-drivers');
  const drivers = driversRaw ? JSON.parse(driversRaw) : [];
  return new Set(drivers.filter(d => d.active).map(d => nameDedupKey(d.employeeName)));
}

const WINGMAN_METRICS_MONTHLY_LOCKS_KEY = 'wingman-metrics-monthly-locks';

// Call this before reading current Wingman scores anywhere they're
// displayed, and also right after a payroll week save -- same monthly
// lock mechanism as Captain Metrics, same trigger.
async function getActiveWingmanMetricsMonth() {
  let cachedRatings = null;
  let cachedDriverKeys = null;
  const getRatings = async () => {
    if (!cachedRatings) {
      const ratingsRaw = await redis.get('wingman-ratings');
      cachedRatings = ratingsRaw ? JSON.parse(ratingsRaw) : [];
    }
    return cachedRatings;
  };
  return getActiveMetricsMonth(WINGMAN_METRICS_MONTHLY_LOCKS_KEY, async (monthStr) => {
    const ratings = await getRatings();
    if (!cachedDriverKeys) cachedDriverKeys = await fetchNotWingmanKeys();
    return computeWingmanScoresForMonth(monthStr, ratings, cachedDriverKeys);
  });
}

async function fetchCaptainMetricsRawData() {
  const [archiveRaw, ptiRaw, uploadsRaw, eodRaw, attendanceRaw, movingRaw, checkoutsRaw, itemsRaw, excludedRaw, driversRaw, reviewItemsRaw, junkRemovalJobsRaw, captainRatingsRaw, settingsRaw] = await Promise.all([
    redis.get('paperwork-job-archive'), redis.get('compliance-pretrip-inspections'),
    redis.get('paperwork-uploads'), redis.get('compliance-eod-inspections'),
    redis.get('attendance-records'), redis.get('moving-damage-reports'),
    redis.get('materials-checkouts'), redis.get('materials-items'),
    redis.get('settings-captain-metrics-excluded-employees'), redis.get('compliance-drivers'),
    redis.get('manager-review-items'), redis.get('junk-removal-jobs'),
    redis.get('captain-ratings'), redis.get(APP_SETTINGS_KEY)
  ]);
  const omSettings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null).opsManagerMetrics || {};
  const closeouts = await getJobCloseouts();
  const opsManagerNames = excludedRaw ? JSON.parse(excludedRaw) : [];
  // Distinguish "the key was never set" (driver data genuinely
  // unavailable -- fail open, apply no restriction) from "the key exists
  // but happens to list no one as currently active" (a real, deliberate
  // state that correctly restricts scoring to no one). Using driversRaw
  // itself for this, not the parsed array's length, since an empty array
  // is a valid, real value once the key exists.
  // Who's scored as a Captain: the Captain checkbox (Employee Roster).
  const activeDriverNames = driversRaw ? await fetchCaptainNames() : null;
  let safetyEvents = [], drivingDays = null;
  try { const sc = await loadSafetyContext(); safetyEvents = sc.events; drivingDays = drivingDaysByName(sc.ptiRecords, sc.switches); } catch (err) { console.error('Driving safety data failed:', err.message); }
  return {
    safetyEvents, drivingDays,
    archive: (archiveRaw ? JSON.parse(archiveRaw) : []).filter(j => !closeouts[j.jobNumber]),
    ptiRecords: ptiRaw ? JSON.parse(ptiRaw) : [],
    uploads: uploadsRaw ? JSON.parse(uploadsRaw) : [],
    eodRecords: eodRaw ? JSON.parse(eodRaw) : [],
    attendanceRecords: attendanceRaw ? JSON.parse(attendanceRaw) : [],
    movingReports: movingRaw ? JSON.parse(movingRaw) : [],
    materialsCheckouts: (checkoutsRaw ? JSON.parse(checkoutsRaw) : []).map(c => Object.assign({}, c, { jobNumbers: jobRemapper(closeouts)(c.jobNumbers) })),
    materialsItems: itemsRaw ? JSON.parse(itemsRaw) : [],
    managerReviewItems: reviewItemsRaw ? JSON.parse(reviewItemsRaw) : [],
    junkRemovalJobs: junkRemovalJobsRaw ? JSON.parse(junkRemovalJobsRaw) : [],
    captainRatings: captainRatingsRaw ? JSON.parse(captainRatingsRaw) : [],
    // Same close-out window Ops Manager Metrics uses (Configuration ->
    // Ops Manager Metrics Settings), default 4 days.
    paperworkCloseoutWindowDays: Number(omSettings.timelyCloseoutWindowDays) || 4,
    opsManagerNames,
    activeDriverNames
  };
}

// The active (still-live, not yet locked) scoring month for ANY metric
// system, plus locks any months that have fallen due -- a month locks
// once a payroll week dated in a LATER month has been uploaded, since
// that's the trigger these monthly scores are meant to wait for. Handles
// a payroll catch-up spanning several months at once, locking each in
// turn, not just the immediately-next one. Shared by Captain Metrics,
// Wingman Metrics, and (from the frontend, since its scoring stays
// client-side) Ops Manager Metrics -- one mechanism, one set of rules,
// rather than three drifting copies of the same logic.
// computeMonthScoresFn(monthStr) should compute and return that month's
// scores; it's only ever called for months that actually need locking,
// preserving the original "don't do the expensive work unless there's
// locking to do" behavior.
async function getActiveMetricsMonth(locksKey, computeMonthScoresFn) {
  const laborWeeksRaw = await redis.get('labor-weeks');
  const laborWeeks = laborWeeksRaw ? JSON.parse(laborWeeksRaw) : [];
  const locksRaw = await redis.get(locksKey);
  let locks = locksRaw ? JSON.parse(locksRaw) : [];

  const currentCalendarMonth = new Date().toISOString().slice(0, 7);
  const latestPayrollMonth = laborWeeks.reduce((max, w) => {
    const m = (w.weekStart || '').slice(0, 7);
    return m > max ? m : max;
  }, '');

  let activeMonth = locks.length > 0
    ? monthAfter([...locks].map(l => l.month).sort().slice(-1)[0])
    : currentCalendarMonth;

  if (latestPayrollMonth && activeMonth < latestPayrollMonth) {
    const lockedMonthSet = new Set(locks.map(l => l.month));
    let changed = false;
    while (activeMonth < latestPayrollMonth) {
      if (!lockedMonthSet.has(activeMonth)) {
        const scores = await computeMonthScoresFn(activeMonth);
        locks.push({ month: activeMonth, lockedAt: new Date().toISOString(), scores });
        lockedMonthSet.add(activeMonth);
        changed = true;
      }
      activeMonth = monthAfter(activeMonth);
    }
    if (changed) await redis.set(locksKey, JSON.stringify(locks));
  }

  return { activeMonth, locks };
}

// Call this before reading current Captain scores anywhere they're
// displayed, and also right after a payroll week save.
async function getActiveCaptainMetricsMonth(weights, travelLineCheckStartDate) {
  let cachedData = null;
  const getData = async () => { if (!cachedData) cachedData = await fetchCaptainMetricsRawData(); return cachedData; };
  return getActiveMetricsMonth(CAPTAIN_METRICS_MONTHLY_LOCKS_KEY, async (monthStr) => {
    const data = await getData();
    return computeCaptainScoresForMonth(monthStr, data, weights, data.opsManagerNames, data.activeDriverNames, travelLineCheckStartDate);
  });
}

app.get('/api/driver/leaderboard', requireDriverAuth, async (req, res) => {
  try {
    const settingsRaw = await redis.get(APP_SETTINGS_KEY);
    const settings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null);
    const weights = settings.captainMetrics.weights;
    const travelLineCheckStartDate = settings.captainMetrics.travelLineCheckStartDate;

    const { activeMonth } = await getActiveCaptainMetricsMonth(weights, travelLineCheckStartDate);
    const data = await fetchCaptainMetricsRawData();
    const scores = computeCaptainScoresForMonth(activeMonth, data, weights, data.opsManagerNames, data.activeDriverNames, travelLineCheckStartDate);

    const labelMap = { completedPaperwork: 'Paperwork', attendance: 'Attendance', ptiEod: 'PTI/EOD', movePhoto: 'Move Photos', underbilled: 'Billing', truckConditions: 'Truck Conditions', captainReviews: 'Captain Reviews', drivingSafety: 'Driving Safety' };
    const entries = Object.keys(scores)
      .filter(captain => scores[captain].overall !== null)
      .map(captain => {
        const s = scores[captain];
        const breakdown = ['completedPaperwork', 'attendance', 'ptiEod', 'movePhoto', 'underbilled', 'truckConditions', 'captainReviews', 'drivingSafety']
          .filter(k => s[k] !== null).map(k => `${labelMap[k]} ${s[k]}%`).join(' \u00b7 ');
        return { name: captain, value: s.overall, detail: breakdown };
      })
      .sort((a, b) => b.value - a.value);

    const categories = entries.length > 0 ? [{ key: 'overall', title: 'Overall Captain Score', entries }] : [];
    res.json({ categories });
  } catch (err) {
    console.error('Driver leaderboard fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load leaderboard.' });
  }
});

// Admin Captain Metrics tile: current (live, in-progress) month's scores
// per Captain, broken out by category -- unlike the driver leaderboard,
// this includes the full per-category breakdown, not just an overall
// number, since the admin tile shows the score within each category's own
// panel rather than a single combined leaderboard.
app.get('/api/admin/captain-metrics/current', requireAuth, async (req, res) => {
  try {
    const settingsRaw = await redis.get(APP_SETTINGS_KEY);
    const settings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null);
    const weights = settings.captainMetrics.weights;
    const travelLineCheckStartDate = settings.captainMetrics.travelLineCheckStartDate;
    const { activeMonth } = await getActiveCaptainMetricsMonth(weights, travelLineCheckStartDate);
    const data = await fetchCaptainMetricsRawData();
    const scores = computeCaptainScoresForMonth(activeMonth, data, weights, data.opsManagerNames, data.activeDriverNames, travelLineCheckStartDate);
    res.json({ month: activeMonth, scores });
  } catch (err) {
    console.error('Captain Metrics current-month fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load Captain Metrics.' });
  }
});

// Wingman Reviews of Captains, for the admin Captain Metrics tile -- the
// individual reviews behind the Captain Reviews category.
// Same month the rest of the tile is showing, same yes-percentage math
// as Wingman Metrics, plus each Captain's individual reviews so the tile
// can show exactly who said what.
app.get('/api/admin/captain-metrics/wingman-reviews', requireAuth, async (req, res) => {
  try {
    const settingsRaw = await redis.get(APP_SETTINGS_KEY);
    const settings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null);
    const { activeMonth } = await getActiveCaptainMetricsMonth(settings.captainMetrics.weights, settings.captainMetrics.travelLineCheckStartDate);
    const raw = await redis.get('captain-ratings');
    const ratings = raw ? JSON.parse(raw) : [];
    const monthStart = activeMonth + '-01';
    const monthEnd = monthAfter(activeMonth) + '-01';
    const byKey = {};
    ratings
      .filter(r => r.captainName && r.date && r.date >= monthStart && r.date < monthEnd && Array.isArray(r.answers) && r.answers.length > 0)
      .forEach(r => {
        const key = nameDedupKey(r.captainName);
        if (!byKey[key]) byKey[key] = { displayName: r.captainName, latestDate: '', totalYes: 0, totalQuestions: 0, ratingCount: 0, reviews: [] };
        const entry = byKey[key];
        if (r.date >= entry.latestDate) { entry.displayName = r.captainName; entry.latestDate = r.date; }
        r.answers.forEach(a => { entry.totalQuestions++; if (a.answer === true) entry.totalYes++; });
        entry.ratingCount++;
        entry.reviews.push({ date: r.date, wingmanName: r.wingmanName, answers: r.answers, createdAt: r.createdAt });
      });
    const captains = Object.values(byKey).map(e => ({
      name: e.displayName,
      overall: e.totalQuestions > 0 ? Math.round((e.totalYes / e.totalQuestions) * 100) : null,
      totalYes: e.totalYes,
      totalQuestions: e.totalQuestions,
      ratingCount: e.ratingCount,
      reviews: e.reviews.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''))
    })).sort((a, b) => (a.overall ?? 101) - (b.overall ?? 101));
    res.json({ month: activeMonth, captains });
  } catch (err) {
    console.error('Captain wingman-reviews fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load wingman reviews of Captains.' });
  }
});

// Triggered right after a payroll week is saved on the Labor Cost tile --
// checks whether that payroll week's month means an earlier Captain
// Metrics month has now fallen due to be locked, and locks it (and any
// others still overdue) if so. Safe to call anytime; a no-op when nothing
// is actually due.
app.post('/api/admin/captain-metrics/check-month-lock', requireAuth, requireAdmin, async (req, res) => {
  try {
    const settingsRaw = await redis.get(APP_SETTINGS_KEY);
    const settings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null);
    const { activeMonth, locks } = await getActiveCaptainMetricsMonth(settings.captainMetrics.weights, settings.captainMetrics.travelLineCheckStartDate);
    res.json({ ok: true, activeMonth, lockedMonths: locks.map(l => l.month) });
  } catch (err) {
    console.error('Captain Metrics month-lock check failed:', err.message);
    res.status(500).json({ error: 'Could not check Captain Metrics month lock.' });
  }
});

// Weekly overall-score trend for the admin Captain Metrics line graph --
// Monday-Sunday weeks, matching the payroll week convention used
// elsewhere in this app. Computed fresh on every request via the same
// scoring logic as the monthly figures (computeCaptainScoresForRange),
// just at week granularity -- this is for trend-spotting only, not tied
// to commission, so it needs no lock/snapshot system of its own.
// A single week's Captain Metrics scores, for commission calculation --
// distinct from the always-current-month "live" scores shown on the tile
// itself, and from the 12-week trend graph, since commission needs to be
// able to look at exactly one specific week regardless of how long ago it
// was. Reuses the identical scoring function both of those already use.
app.get('/api/admin/captain-metrics/for-week', requireAuth, async (req, res) => {
  const { weekStart } = req.query;
  if (!weekStart || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
    return res.status(400).json({ error: 'weekStart (YYYY-MM-DD) is required.' });
  }
  try {
    const settingsRaw = await redis.get(APP_SETTINGS_KEY);
    const settings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null);
    const weights = settings.captainMetrics.weights;
    const travelLineCheckStartDate = settings.captainMetrics.travelLineCheckStartDate;
    const data = await fetchCaptainMetricsRawData();

    const weekEndDate = new Date(weekStart + 'T00:00:00Z');
    weekEndDate.setUTCDate(weekEndDate.getUTCDate() + 7); // exclusive
    const weekEnd = weekEndDate.toISOString().slice(0, 10);

    const scores = computeCaptainScoresForRange(weekStart, weekEnd, data, weights, data.opsManagerNames, data.activeDriverNames, travelLineCheckStartDate);
    // Commission uses a rolling score: the last `rollingWeeks` weeks through
    // this one, and for anyone with no Captain jobs in that span, the last
    // 13 weeks. (The week-only scores above still feed the Ops Manager.)
    const rw = Math.max(1, Math.min(13, Number(req.query.rollingWeeks) || 0));
    let rolling = null, rollingFallback = null;
    if (rw) {
      const back = n => { const d = new Date(weekStart + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 7 * (n - 1)); return d.toISOString().slice(0, 10); };
      rolling = computeCaptainScoresForRange(back(rw), weekEnd, data, weights, data.opsManagerNames, data.activeDriverNames, travelLineCheckStartDate);
      const long = computeCaptainScoresForRange(back(13), weekEnd, data, weights, data.opsManagerNames, data.activeDriverNames, travelLineCheckStartDate);
      const have = new Set(Object.keys(rolling).filter(n => rolling[n] && rolling[n].overall != null).map(nameDedupKey));
      rollingFallback = {};
      Object.entries(long).forEach(([n, sc]) => { if (sc && sc.overall != null && !have.has(nameDedupKey(n))) rollingFallback[n] = { overall: sc.overall, weeks: 13 }; });
    }
    res.json({ weekStart, scores, rolling, rollingFallback, rollingWeeks: rw || null });
  } catch (err) {
    console.error('Captain Metrics for-week fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load Captain Metrics for that week.' });
  }
});

// A single week's Wingman scores, for commission calculation -- mirrors
// Captain Metrics' own for-week endpoint.
app.get('/api/admin/wingman-metrics/for-week', requireAuth, async (req, res) => {
  const { weekStart } = req.query;
  if (!weekStart || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
    return res.status(400).json({ error: 'weekStart (YYYY-MM-DD) is required.' });
  }
  try {
    const [ratingsRaw, activeDriverKeys] = await Promise.all([
      redis.get('wingman-ratings'),
      fetchNotWingmanKeys()
    ]);
    const ratings = ratingsRaw ? JSON.parse(ratingsRaw) : [];

    const weekEndDate = new Date(weekStart + 'T00:00:00Z');
    weekEndDate.setUTCDate(weekEndDate.getUTCDate() + 7); // exclusive
    const weekEnd = weekEndDate.toISOString().slice(0, 10);

    const scores = computeWingmanScoresForRange(weekStart, weekEnd, ratings, activeDriverKeys);
    // Each Wingman's score from the most recent earlier week he was rated
    // in -- commission uses it when no Captain rated him this week.
    const latestByKey = {};
    ratings.forEach(r => {
      if (!r.wingmanName || !r.date || r.date >= weekStart || !Array.isArray(r.answers) || !r.answers.length) return;
      const k = nameDedupKey(r.wingmanName);
      if (activeDriverKeys && activeDriverKeys.has(k)) return;
      if (!latestByKey[k] || r.date > latestByKey[k]) latestByKey[k] = r.date;
    });
    const lastKnown = {};
    Object.entries(latestByKey).forEach(([k, date]) => {
      const d = new Date(date.slice(0, 10) + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // Monday of that week
      const ws = d.toISOString().slice(0, 10);
      const we = new Date(d); we.setUTCDate(we.getUTCDate() + 7);
      const mine = ratings.filter(r => r.wingmanName && nameDedupKey(r.wingmanName) === k);
      Object.entries(computeWingmanScoresForRange(ws, we.toISOString().slice(0, 10), mine, activeDriverKeys)).forEach(([name, sc]) => {
        if (sc.overall !== null) lastKnown[name] = { overall: sc.overall, weekStart: ws };
      });
    });
    // Rolling score for commission: the last `rollingWeeks` weeks through
    // this one (lastKnown above covers anyone not rated in that span).
    const rw = Math.max(1, Math.min(13, Number(req.query.rollingWeeks) || 0));
    let rolling = null;
    if (rw) {
      const d = new Date(weekStart + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 7 * (rw - 1));
      rolling = computeWingmanScoresForRange(d.toISOString().slice(0, 10), weekEnd, ratings, activeDriverKeys);
    }
    res.json({ weekStart, scores, lastKnown, rolling, rollingWeeks: rw || null });
  } catch (err) {
    console.error('Wingman Metrics for-week fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load Wingman Metrics for that week.' });
  }
});

// Current (live, in-progress) month's Wingman scores -- same monthly
// cadence and month-locking as Captain Metrics, via the shared
// getActiveMetricsMonth mechanism. Plus each wingman's individual rating
// records for that same month, so the tile can show a full history, not
// just the aggregate score, for transparency into exactly why someone
// scored the way they did.
app.get('/api/admin/wingman-metrics/current', requireAuth, async (req, res) => {
  try {
    const { activeMonth } = await getActiveWingmanMetricsMonth();
    const [ratingsRaw, activeDriverKeys] = await Promise.all([
      redis.get('wingman-ratings'),
      fetchNotWingmanKeys()
    ]);
    const ratings = ratingsRaw ? JSON.parse(ratingsRaw) : [];
    const scores = computeWingmanScoresForMonth(activeMonth, ratings, activeDriverKeys);

    const monthStart = activeMonth + '-01';
    const monthEnd = monthAfter(activeMonth) + '-01';
    const ratingsByName = {};
    ratings.filter(r => r.date && r.date >= monthStart && r.date < monthEnd && !activeDriverKeys.has(nameDedupKey(r.wingmanName || ''))).forEach(r => {
      const key = nameDedupKey(r.wingmanName || '');
      if (!ratingsByName[key]) ratingsByName[key] = [];
      ratingsByName[key].push(r);
    });
    Object.keys(ratingsByName).forEach(key => {
      ratingsByName[key].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    });

    res.json({ month: activeMonth, scores, ratingsByName });
  } catch (err) {
    console.error('Wingman Metrics current fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load current Wingman Metrics.' });
  }
});

// Weekly overall-score trend for the admin Wingman Metrics line graph --
// mirrors Captain Metrics' own weekly-trend endpoint exactly: 12
// Monday-Sunday weeks, computed fresh via the identical range-scoring
// function at week granularity, for trend-spotting only.
app.get('/api/admin/wingman-metrics/weekly-trend', requireAuth, async (req, res) => {
  try {
    const [ratingsRaw, activeDriverKeys] = await Promise.all([
      redis.get('wingman-ratings'),
      fetchNotWingmanKeys()
    ]);
    const ratings = ratingsRaw ? JSON.parse(ratingsRaw) : [];

    const WEEKS_BACK = 12;
    const today = new Date();
    const day = today.getUTCDay();
    const diffToMonday = day === 0 ? -6 : 1 - day;
    const thisMonday = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    thisMonday.setUTCDate(thisMonday.getUTCDate() + diffToMonday);

    const weeks = [];
    for (let i = WEEKS_BACK - 1; i >= 0; i--) {
      const weekStart = new Date(thisMonday);
      weekStart.setUTCDate(weekStart.getUTCDate() - (i * 7));
      const weekStartStr = weekStart.toISOString().slice(0, 10);
      const weekEndDate = new Date(weekStart);
      weekEndDate.setUTCDate(weekEndDate.getUTCDate() + 7);
      const weekEndStr = weekEndDate.toISOString().slice(0, 10);
      const scores = computeWingmanScoresForRange(weekStartStr, weekEndStr, ratings, activeDriverKeys);
      weeks.push({ weekStart: weekStartStr, label: weekStartStr.slice(5), scores });
    }

    res.json({ weeks });
  } catch (err) {
    console.error('Wingman Metrics weekly trend fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load Wingman Metrics weekly trend.' });
  }
});

// Triggered right after a payroll week is saved -- checks whether a
// Wingman Metrics month has now fallen due to be locked, and locks it
// (and any others still overdue) if so. Mirrors Captain Metrics'
// identical check-month-lock endpoint.
app.post('/api/admin/wingman-metrics/check-month-lock', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { activeMonth, locks } = await getActiveWingmanMetricsMonth();
    res.json({ ok: true, activeMonth, lockedMonths: locks.map(l => l.month) });
  } catch (err) {
    console.error('Wingman Metrics month-lock check failed:', err.message);
    res.status(500).json({ error: 'Could not check Wingman Metrics month lock.' });
  }
});

// Same scoring as for-week, but for any explicit [rangeStart, rangeEnd)
// window rather than a fixed 7-day one -- needed by Ops Manager Metrics'
// monthly scoring, which needs a whole calendar month of Captain scores
// at once, not week by week.
app.get('/api/admin/captain-metrics/for-range', requireAuth, async (req, res) => {
  const { rangeStart, rangeEnd } = req.query;
  if (!rangeStart || !/^\d{4}-\d{2}-\d{2}$/.test(rangeStart) || !rangeEnd || !/^\d{4}-\d{2}-\d{2}$/.test(rangeEnd)) {
    return res.status(400).json({ error: 'rangeStart and rangeEnd (YYYY-MM-DD) are both required.' });
  }
  try {
    const settingsRaw = await redis.get(APP_SETTINGS_KEY);
    const settings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null);
    const weights = settings.captainMetrics.weights;
    const travelLineCheckStartDate = settings.captainMetrics.travelLineCheckStartDate;
    const data = await fetchCaptainMetricsRawData();

    const scores = computeCaptainScoresForRange(rangeStart, rangeEnd, data, weights, data.opsManagerNames, data.activeDriverNames, travelLineCheckStartDate);
    res.json({ rangeStart, rangeEnd, scores });
  } catch (err) {
    console.error('Captain Metrics for-range fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load Captain Metrics for that range.' });
  }
});

// Drill-down for one Captain's week on the trend chart: his score on each
// category, its weight, and the jobs / days / reviews behind it.
// One Captain's week: his score on each category, its weight, and the
// jobs / days / reviews behind it. Shared by the admin trend chart and the
// Captain's own view in the HUNK Portal.
async function captainWeekDetail(weekStart, captain) {
  const settingsRaw = await redis.get(APP_SETTINGS_KEY);
  const settings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null);
  const weights = settings.captainMetrics.weights;
  const data = await fetchCaptainMetricsRawData();
  const end = new Date(weekStart + 'T00:00:00Z'); end.setUTCDate(end.getUTCDate() + 7);
  const detail = {};
  const scores = computeCaptainScoresForRange(weekStart, end.toISOString().slice(0, 10), data, weights, data.opsManagerNames, data.activeDriverNames, settings.captainMetrics.travelLineCheckStartDate, detail);
  const key = nameDedupKey(captain);
  const name = Object.keys(scores).find(n => nameDedupKey(n) === key) || captain;
  const det = detail[Object.keys(detail).find(n => nameDedupKey(n) === key)] || {};
  const sc = scores[name] || {};
  const cats = ['completedPaperwork', 'attendance', 'ptiEod', 'movePhoto', 'underbilled', 'truckConditions', 'captainReviews', 'drivingSafety'];
  const totalW = cats.filter(k => sc[k] != null && Number(weights[k]) > 0).reduce((t, k) => t + Number(weights[k]), 0);
  return { weekStart, captain: name, overall: sc.overall == null ? null : sc.overall,
    categories: cats.map(k => ({ key: k, pct: sc[k] == null ? null : sc[k], weight: Number(weights[k]) || 0, share: sc[k] != null && Number(weights[k]) > 0 && totalW > 0 ? Math.round(Number(weights[k]) / totalW * 1000) / 10 : 0,
      items: (det[k] || []).sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))) })) };
}
app.get('/api/admin/captain-metrics/week-detail', requireAuth, async (req, res) => {
  const { weekStart, captain } = req.query;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart || '') || !captain) return res.status(400).json({ error: 'weekStart and captain are required.' });
  try { res.json(await captainWeekDetail(weekStart, captain)); }
  catch (err) { console.error('Captain Metrics week detail failed:', err.message); res.status(500).json({ error: 'Could not load that week.' }); }
});
// HUNK Portal: a Captain's own weekly scores and the same drill-down -- his
// data only. Wingman reviews stay anonymous here (no reviewer names).
const lastTwelveMondays = () => {
  const today = new Date(), day = today.getUTCDay();
  const m = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())); m.setUTCDate(m.getUTCDate() + (day === 0 ? -6 : 1 - day));
  const out = []; for (let i = 11; i >= 0; i--) { const w = new Date(m); w.setUTCDate(w.getUTCDate() - i * 7); out.push(w.toISOString().slice(0, 10)); } return out;
};
app.get('/api/driver/my-score-trend', requireDriverAuth, async (req, res) => {
  try {
    const settingsRaw = await redis.get(APP_SETTINGS_KEY);
    const settings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null);
    const data = await fetchCaptainMetricsRawData();
    const key = nameDedupKey(req.driverName);
    const weeks = lastTwelveMondays().map(ws => {
      const end = new Date(ws + 'T00:00:00Z'); end.setUTCDate(end.getUTCDate() + 7);
      const sc = computeCaptainScoresForRange(ws, end.toISOString().slice(0, 10), data, settings.captainMetrics.weights, data.opsManagerNames, data.activeDriverNames, settings.captainMetrics.travelLineCheckStartDate);
      const mine = sc[Object.keys(sc).find(n => nameDedupKey(n) === key)];
      return { weekStart: ws, overall: mine && mine.overall != null ? mine.overall : null };
    });
    res.json({ weeks });
  } catch (err) { console.error('My score trend failed:', err.message); res.status(500).json({ error: 'Could not load your scores.' }); }
});
app.get('/api/driver/my-week-detail', requireDriverAuth, async (req, res) => {
  const { weekStart } = req.query;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart || '')) return res.status(400).json({ error: 'weekStart is required.' });
  try {
    const d = await captainWeekDetail(weekStart, req.driverName);
    d.categories.forEach(c => c.items.forEach(it => { delete it.by; }));
    res.json(d);
  } catch (err) { console.error('My week detail failed:', err.message); res.status(500).json({ error: 'Could not load that week.' }); }
});

app.get('/api/admin/captain-metrics/weekly-trend', requireAuth, async (req, res) => {
  try {
    const settingsRaw = await redis.get(APP_SETTINGS_KEY);
    const settings = mergeAppSettings(settingsRaw ? JSON.parse(settingsRaw) : null);
    const weights = settings.captainMetrics.weights;
    const travelLineCheckStartDate = settings.captainMetrics.travelLineCheckStartDate;
    const data = await fetchCaptainMetricsRawData();

    const WEEKS_BACK = 12;
    const today = new Date();
    const day = today.getUTCDay();
    const diffToMonday = day === 0 ? -6 : 1 - day;
    const thisMonday = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    thisMonday.setUTCDate(thisMonday.getUTCDate() + diffToMonday);

    const weeks = [];
    for (let i = WEEKS_BACK - 1; i >= 0; i--) {
      const weekStart = new Date(thisMonday);
      weekStart.setUTCDate(weekStart.getUTCDate() - (i * 7));
      const weekStartStr = weekStart.toISOString().slice(0, 10);
      const weekEndDate = new Date(weekStart);
      weekEndDate.setUTCDate(weekEndDate.getUTCDate() + 7); // exclusive
      const weekEndStr = weekEndDate.toISOString().slice(0, 10);
      const scores = computeCaptainScoresForRange(weekStartStr, weekEndStr, data, weights, data.opsManagerNames, data.activeDriverNames, travelLineCheckStartDate);
      weeks.push({ weekStart: weekStartStr, label: weekStartStr.slice(5), scores });
    }

    res.json({ weeks });
  } catch (err) {
    console.error('Captain Metrics weekly trend fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load Captain Metrics weekly trend.' });
  }
});

// A direct list of employee names excluded from Captain Metrics scoring
// entirely -- independent of the Compliance tile's Driver checkbox, so
// excluding someone here (an owner or manager who drives trucks when
// needed, say) doesn't touch their Driver Portal access or anything else
// tied to being a driver.
app.get('/api/admin/captain-metrics-excluded-employees', requireAuth, async (req, res) => {
  try {
    const raw = await redis.get('settings-captain-metrics-excluded-employees');
    res.json({ names: raw ? JSON.parse(raw) : [] });
  } catch (err) {
    console.error('Get Captain Metrics exclusions failed:', err.message);
    res.status(500).json({ error: 'Could not load Captain Metrics exclusions.' });
  }
});

app.post('/api/admin/captain-metrics-excluded-employees', requireAuth, requireAdmin, async (req, res) => {
  const { names } = req.body || {};
  if (!Array.isArray(names)) {
    return res.status(400).json({ error: 'names must be an array.' });
  }
  try {
    await redis.set('settings-captain-metrics-excluded-employees', JSON.stringify(names.filter(n => typeof n === 'string' && n.trim())));
    res.json({ ok: true });
  } catch (err) {
    console.error('Save Captain Metrics exclusions failed:', err.message);
    res.status(500).json({ error: 'Could not save Captain Metrics exclusions.' });
  }
});

// Admin-only visibility into who currently has driver-portal login access --
// names only, never the SSN digits themselves, which live only in the
// unexposed DRIVER_AUTH_LOOKUP_KEY used internally at login time.
app.get('/api/admin/driver-login-status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const raw = await redis.get(DRIVER_AUTH_LOOKUP_KEY);
    const lookup = raw ? JSON.parse(raw) : {};
    const names = Object.values(lookup).sort();
    res.json({ names });
  } catch (err) {
    console.error('Get driver login status failed:', err.message);
    res.status(500).json({ error: 'Could not load driver login status.' });
  }
});

// Storage usage for the admin warning banner. Queries Redis directly (INFO
// memory) for the real, current figure rather than tracking an approximate
// running total in application code. maxBytes reflects the actual Key Value
// plan limit -- set STORAGE_LIMIT_BYTES if the plan is ever upgraded, since
// Redis's own maxmemory setting isn't reliably populated on managed
// instances and can't be trusted as the source of truth here.
const STORAGE_LIMIT_BYTES = parseInt(process.env.STORAGE_LIMIT_BYTES, 10) || (256 * 1024 * 1024); // 256MB Starter plan default
app.get('/api/admin/storage-stats', requireAuth, requireAdmin, async (req, res) => {
  try {
    const infoText = await redis.info('memory');
    const match = /used_memory:(\d+)/.exec(infoText);
    const usedBytes = match ? parseInt(match[1], 10) : null;
    if (usedBytes === null) {
      return res.status(502).json({ error: 'Could not read memory usage from the data store.' });
    }
    res.json({ usedBytes, maxBytes: STORAGE_LIMIT_BYTES, percentUsed: usedBytes / STORAGE_LIMIT_BYTES });
  } catch (err) {
    console.error('Storage stats fetch failed:', err.message);
    res.status(500).json({ error: 'Could not check storage usage.' });
  }
});

// ============ App Settings: admin-editable values used elsewhere in the app ============
// Grouped by which tile each setting belongs to. Defaults match whatever was
// previously hardcoded, so nothing changes in behavior until an admin edits
// something. Read is open to any logged-in staff (the Marketing and
// Paperwork tiles need these values regardless of who's using them); only
// admins can change them.
const APP_SETTINGS_KEY = 'settings-app-config';
const DEFAULT_APP_SETTINGS = {
  // Regulatory Compliance: where drivers go for a DOT physical when they
  // don't have a current one, and how many days they have to go.
  dotPhysical: {
    providerName: '',
    address: '',
    phone: '',
    link: '',
    notes: '',
    deadlineDays: 3
  },
  // Extra Pay: reimbursement rate for personal-vehicle work miles ($/mile,
  // entered by the owner -- e.g. the IRS standard rate). 0 = not set yet.
  extraPay: {
    mileageRate: 0
  },
  // Company Store (Printful, in the HUNK Portal). payrollMax: the most an
  // order paid by payroll deduction can be (0 = card only). autoApproveMax:
  // orders up to this total go through without the Owner's approval.
  // Safety Lessons (HUNK Portal): one approved lesson a week to every
  // active driver, and the matching lesson when a Motive event is failed.
  safetyLessons: {
    weeklyEnabled: false,
    assignOnMotiveFail: true
  },
  companyStore: {
    enabled: false,
    payrollMax: 0,
    autoApproveMax: 0,
    // Payroll orders always ship to shipAddress and are picked up at the
    // shop (so one can't go missing on a doorstep). Card orders: 'home' (the
    // employee's address) or 'all' (to shipAddress, picked up the same way).
    shipMode: 'home',
    shipAddress: { name: '', address1: '', address2: '', city: '', state: 'GA', zip: '', phone: '' }
  },
  // Fleet Maintenance: miles between services (compared with the live
  // Motive odometer and the mileage at the last logged service).
  fleet: {
    serviceIntervalMiles: 5000
  },
  // Monthly Financials: metrics switched off in Configuration -> Financials
  // (hidden from the chart and yearly tables; the data itself is kept).
  financials: {
    hiddenMetrics: [],
    // The Owner (a dashboard login). Only this person sees and uses the
    // owner time tracker; set in Configuration -> Financials.
    ownerEmail: '',
    ownerTimeCategories: ['Operations Activities', 'Scheduled Calls', 'Client Calls', 'Estimates', 'Marketing Activities', 'Networking', 'Finances', 'Insurance']
  },
  marketing: {
    redfinSouthCarolina: 'https://www.redfin.com/zipcode/29851/filter/sort=lo-days,property-type=house+townhouse+manufactured,min-price=250k,max-days-on-market=2wk,include=forsale+fsbo,status=active,mr=2:12302+2:12307+2:12308',
    redfinEvansMartinez: 'https://www.redfin.com/zipcode/30907/filter/sort=lo-days,property-type=house+townhouse+manufactured,min-price=250k,max-days-on-market=2wk,include=forsale+fsbo,status=active,mr=2:12903+2:12907+2:12922+2:12924',
    redfinAugusta: 'https://www.redfin.com/zipcode/30916/filter/sort=lo-days,property-type=house+townhouse+manufactured,min-price=250k,max-days-on-market=2wk,include=forsale+fsbo,status=active,mr=2:12928+2:12930'
  },
  paperwork: {
    completedPaperworkCc: LOCATION.completedPaperworkCc,
    googleReviewLink: LOCATION.googleReviewLink,
    workPackageMode: 'both'   // 'both', 'analog' (print only) or 'digital' (push to the Captain's app only)
  },
  materials: {
    supplierPhone: '',
    supplierAccountNumber: '',
    supplierEmail: '',
    shipDays: [],
    orderDeadlineDay: '',
    orderDeadlineTime: '',
    // Inventory Management: target profit margin for Suggested Price
    // (price = cost / (1 - margin)). Changed only with the override PIN.
    profitMarginPct: 0
  },
  damageClaims: {
    emailBodyTemplate: 'Hi there,\n\nWe\u2019re sorry to hear about the damage during your recent move. To help us process your claim quickly, please upload photos of the damage using the secure link below within the next 7 days:\n\n{{link}}\n\nOnce we receive your photos, our team will review your claim and follow up with next steps.\n\nThank you for your patience.\n\n- The College Hunks Team',
    finalEmailSubject: 'Your Damage Claim \u2014 Job {{jobNumber}}',
    finalEmailCc: '',
    finalEmailBody: 'Hi {{clientFirstName}},\n\nThank you for your patience while we reviewed your damage claim for job {{jobNumber}}. We\u2019ve completed our review using the photos provided and the valuation coverage you selected on your Bill of Lading: {{valuationOption}}.\n\nUnder Georgia Department of Public Safety Maximum Rate Tariff No. 7, the settlement amount for your claim is {{settlementAmount}}. The attached Settlement Summary explains how that amount was determined, item by item.\n\nThis will be refunded via the payment method you used for final billing. Please allow 5-7 business days for the refund to process.\n\nIf you have any questions, just reply to this email.\n\nThanks,\n' + LOCATION.emailSignature
  },
  teamTexts: {
    forwardRepliesTo: '',      // cell number(s), comma-separated, that also get every crew reply
    optOutNote: true,          // "Reply STOP to opt out." on each person's first text
    brandPrefix: 'College Hunks Hauling Junk and Moving Augusta GA:'   // starts every text (the registered A2P brand)
  },
  hiring: {
    emailSubject: 'Welcome to College Hunks Hauling Junk & Moving \u2014 Onboarding Paperwork',
    emailBody: 'Hi {{firstName}},\n\nWelcome aboard! Please complete your onboarding paperwork using the secure link below \u2014 it works great from your phone.\n\n{{link}}\n\nIf you have any questions, just reach out.\n\nThanks,\n' + LOCATION.emailSignature,
    emailCc: ''
  },
  captainMetrics: {
    weights: { completedPaperwork: 30, attendance: 10, ptiEod: 30, movePhoto: 20, underbilled: 10, truckConditions: 0, captainReviews: 0, drivingSafety: 0 },
    // Driving Safety (Motive): speeding only counts at this many mph over
    // the posted limit or more.
    speedingMinOverMph: 10,
    // Text alerts for new Motive events: 'all' counted events, 'serious'
    // only (crash, collision warning, phone, no seat belt, ...), or 'off'.
    motiveAlerts: 'all',
    // Motive events before this date are ignored everywhere (review list,
    // scores, the portal, alerts) -- a clean start when the feed came on.
    motiveStartDate: '2026-12-01',
    // The travel-line-item requirement (Underbilled Jobs, for Move/Move
    // Labor jobs) only applies to jobs on or after this date. Set to the
    // day after that check actually went live (2026-09-24), so Captains
    // aren't scored against invoices that predate the feature and could
    // never have had a confirmed travel line in the first place.
    travelLineCheckStartDate: '2026-09-25'
  },
  opsManagerMetrics: {},
  commission: {
    driverRate: 0,
    // Weeks a new employee is on payroll before commission starts (0 = off).
    newEmployeeWaitWeeks: 0,
    // Commission pool is capped at a % of the labor savings vs. target:
    // savings = (target labor % - actual labor %) x revenue for the week the
    // commission is based on. 0 = no cap. Over target = no savings = $0.
    targetLaborPct: 28,
    capPctOfLaborSavings: 0,
    // Revenue-based cap used when savings alone wouldn't pay (cap = the higher
    // of the two), as long as labor is no more than overTargetAllowancePts
    // above target. 0 = no revenue-based cap.
    revenueCapPct: 0,
    overTargetAllowancePts: 0,
    opsManagerRate: 0,
    opsManagerAssignment: '',
    wingmanRate: 0,
    // Dollars paid per Google review credited to an employee (Manager
    // Review -> Google Reviews). Every employee credited on a review gets
    // the full amount.
    reviewBonusPerReview: 0
  },
  junkRemoval: {
    pricing: [
      { tier: '1/8', label: '1/8 Truckload', price: 119 },
      { tier: '1/6', label: '1/6 Truckload', price: 179 },
      { tier: '1/4', label: '1/4 Truckload', price: 239 },
      { tier: '1/3', label: '1/3 Truckload', price: 289 },
      { tier: '3/8', label: '3/8 Truckload', price: 329 },
      { tier: '1/2', label: '1/2 Truckload', price: 379 },
      { tier: '5/8', label: '5/8 Truckload', price: 419 },
      { tier: '2/3', label: '2/3 Truckload', price: 459 },
      { tier: '3/4', label: '3/4 Truckload', price: 489 },
      { tier: '5/6', label: '5/6 Truckload', price: 519 },
      { tier: '7/8', label: '7/8 Truckload', price: 559 },
      { tier: 'full', label: 'Full Truckload', price: 579 }
    ]
  },
  longDistanceQuote: {
    ccEmails: '',
    emailBodyTemplate: 'Hi {{clientFirstName}}! It was a pleasure speaking with you and I appreciate the opportunity to serve you on your upcoming Move! Attached is our weight and distance quote based on an estimated weight of {{weight}} lbs. This quote includes Full Value Protection (FVP) which would reimburse for the full value of any item damaged beyond repair. There is a free option which would reimburse you at a rate of 60 cents per pound for any item damaged beyond repair. If the free option is chosen, the total cost would be reduced by {{valuationCost}}. Feel free to give me a call if you have any questions/concerns or want to book the HUNKS!\nThanks!'
  }
};

// Merges saved settings on top of the defaults, one group/field at a time,
// so a newly-added setting (in a future update) always has a sensible
// fallback even if the admin has never touched it.
function mergeAppSettings(saved){
  const merged = {};
  for (const group of Object.keys(DEFAULT_APP_SETTINGS)) {
    merged[group] = Object.assign({}, DEFAULT_APP_SETTINGS[group], (saved && saved[group]) || {});
  }
  return merged;
}

app.get('/api/app-settings', requireAuth, async (req, res) => {
  try {
    const raw = await redis.get(APP_SETTINGS_KEY);
    const saved = raw ? JSON.parse(raw) : null;
    res.json({ settings: mergeAppSettings(saved) });
  } catch (err) {
    console.error('Get app settings failed:', err.message);
    res.status(500).json({ error: 'Could not load settings.' });
  }
});

app.post('/api/admin/app-settings', requireAuth, requireAdmin, async (req, res) => {
  const { settings } = req.body || {};
  if (!settings || typeof settings !== 'object') {
    return res.status(400).json({ error: 'Settings object is required.' });
  }
  try {
    const raw = await redis.get(APP_SETTINGS_KEY);
    const existing = raw ? JSON.parse(raw) : {};
    // Merge group-by-group so saving one group's fields never wipes another group's saved values.
    const updated = Object.assign({}, existing);
    if (settings.paperwork && 'workPackageMode' in settings.paperwork && !['both', 'analog', 'digital'].includes(settings.paperwork.workPackageMode)) delete settings.paperwork.workPackageMode;
    for (const group of Object.keys(settings)) {
      if (!DEFAULT_APP_SETTINGS[group]) continue; // ignore unknown groups
      updated[group] = Object.assign({}, existing[group] || {}, settings[group]);
    }
    await redis.set(APP_SETTINGS_KEY, JSON.stringify(updated));
    res.json({ ok: true, settings: mergeAppSettings(updated) });
  } catch (err) {
    console.error('Save app settings failed:', err.message);
    res.status(500).json({ error: 'Could not save settings.' });
  }
});

// ============ Compliance e-sign (HUNK Portal) ============
// The office sends a driver his DOT Physical and/or DOT Driver Application
// to complete on his phone. Requests live in 'compliance-esign-requests';
// completing one saves the document into the same driver-file slot the
// Compliance page uses (compliance-doc-driver-<name>-physical/application)
// -- the physical also updates his expiration date.
const ESIGN_KEY = 'compliance-esign-requests';
// Driver documents are filed by name, ignoring punctuation, order and
// middle initials -- "Franklin, Thomas" and "Franklin, Thomas A" share one
// file, so a spelling change in payroll can't hide a driver's documents.
// (Same rule as nameCoreKey; the page uses the identical rule.)
const driverDocNameSlug = name => String(name || '').replace(/[^a-zA-Z0-9]+/g, ' ').split(/\s+/).filter(w => w.length > 1).map(w => w.toLowerCase()).sort().join('_');
const driverDocStoreKey = (name, docKey) => 'compliance-doc-driver-' + driverDocNameSlug(name) + '-' + docKey;
// One-time tidy-up (runs at startup, safe to repeat): moves documents filed
// under the old exact-spelling names to the new rule. If two spellings of
// the same person each have one, the newest upload is kept.
async function migrateDriverDocKeys() {
  const DOC_TYPES = ['license', 'physical', 'application', 'roadtest'];
  let cursor = '0'; const old = [];
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'compliance-doc-driver-*', 'COUNT', 500);
    cursor = next; old.push(...keys);
  } while (cursor !== '0');
  let moved = 0;
  for (const key of old) {
    const m = /^compliance-doc-driver-(.+)-([a-z]+)$/.exec(key);
    if (!m || !DOC_TYPES.includes(m[2])) continue;
    const slug = m[1].split('_').filter(w => w.length > 1).map(w => w.toLowerCase()).sort().join('_');
    const target = 'compliance-doc-driver-' + slug + '-' + m[2];
    if (target === key) continue;
    const [raw, existing] = await Promise.all([redis.get(key), redis.get(target)]);
    if (!raw) continue;
    let keep = raw;
    if (existing) {
      try { if (String(JSON.parse(existing).uploadedAt || '') >= String(JSON.parse(raw).uploadedAt || '')) keep = existing; } catch (e) {}
    }
    if (keep !== existing) await redis.set(target, keep);
    await redis.del(key);
    moved++;
    console.log(`[driver-docs] ${key} -> ${target}${keep === existing ? ' (kept the newer one already there)' : ''}`);
  }
  if (moved) console.log(`[driver-docs] moved ${moved} driver document(s) to name-tolerant filing`);
}
setTimeout(() => { migrateDriverDocKeys().catch(err => console.error('Driver doc tidy-up failed:', err.message)); }, 5000);
async function myEsignRequest(driverName, id) {
  const list = JSON.parse(await redis.get(ESIGN_KEY) || '[]');
  const r = list.find(x => x.id === id && x.status === 'pending' && nameCoreKey(x.driverName) === nameCoreKey(driverName));
  return { list, r };
}
async function completeEsign(list, r, extra) {
  Object.assign(r, { status: 'completed', completedAt: new Date().toISOString() }, extra);
  await redis.set(ESIGN_KEY, JSON.stringify(list));
}
app.get('/api/driver/esign', requireDriverAuth, async (req, res) => {
  try {
    const list = JSON.parse(await redis.get(ESIGN_KEY) || '[]');
    const mine = list.filter(x => nameCoreKey(x.driverName) === nameCoreKey(req.driverName));
    const openBundles = new Set(mine.filter(x => x.status === 'pending').map(x => x.bundleId || x.id));
    res.json({ requests: mine.filter(x => x.status === 'pending' || openBundles.has(x.bundleId))
      .map(x => ({ id: x.id, type: x.type, status: x.status, sentAt: x.sentAt, bundleId: x.bundleId || null, physicalDueBy: x.physicalDueBy || null })) });
  } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
// Driver's license photo (front + back, combined into one image on the
// phone). Saved to his driver file and shown to him in Truck Documents.
app.post('/api/driver/esign/:id/license', requireDriverAuth, async (req, res) => {
  const { image } = req.body || {};
  if (!/^data:image\/[a-zA-Z]+;base64,/.test(image || '')) return res.status(400).json({ error: 'Add a photo of your license first.' });
  if (image.length > 8 * 1024 * 1024) return res.status(400).json({ error: 'That photo is too large \u2014 try again.' });
  try {
    const { list, r } = await myEsignRequest(req.driverName, req.params.id);
    if (!r || r.type !== 'license') return res.status(404).json({ error: 'That request isn\u2019t open anymore.' });
    await redis.set(driverDocStoreKey(r.driverName, 'license'), JSON.stringify({ dataUri: image, fileName: 'Driver\u2019s License.jpg', uploadedAt: new Date().toISOString(), submittedByDriver: true }));
    await completeEsign(list, r, {});
    console.log(`[esign] ${req.driverName} uploaded his driver's license`);
    readLicenseIntoProfile(r.driverName, image).catch(err => console.error('License read failed:', err.message));
    res.json({ ok: true });
  } catch (err) { console.error('E-sign license failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});
// Truck Documents: the signed-in driver's own license, nobody else's.
app.get('/api/driver/my-license', requireDriverAuth, async (req, res) => {
  try {
    const drivers = JSON.parse(await redis.get('compliance-drivers') || '[]');
    const match = drivers.find(d => nameCoreKey(d.employeeName) === nameCoreKey(req.driverName));
    const who = match ? match.employeeName : req.driverName;
    const [licRaw, physRaw] = await Promise.all([redis.get(driverDocStoreKey(who, 'license')), redis.get(driverDocStoreKey(who, 'physical'))]);
    const lic = licRaw ? JSON.parse(licRaw) : null, phys = physRaw ? JSON.parse(physRaw) : null;
    // His own DOT medical card too, with the expiration date from Compliance.
    res.json({
      license: lic ? { dataUri: lic.dataUri, uploadedAt: lic.uploadedAt } : null,
      physical: phys ? { dataUri: phys.dataUri, uploadedAt: phys.uploadedAt, fileName: phys.fileName || '', expiration: (match && match.physicalExpiration) || null } : null
    });
  } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});

// ============ Person profiles: enter once, auto-fill everywhere ============
// One record per person (keyed by name, ignoring middle initials) holding
// details that several forms ask for. Filled from the license photo (AI),
// the new hire's Hiring answers, the DOT Driver Application, the Road Test,
// and the office's Driver Info box. Never holds an SSN or bank details.
const PERSON_PROFILES_KEY = 'person-profiles';
const PROFILE_FIELDS = ['licenseNumber', 'licenseState', 'licenseClass', 'licenseEndorsements', 'licenseExpiration', 'dob', 'phone', 'email', 'street', 'city', 'state', 'zip'];
function cleanProfileValue(k, v) {
  v = String(v == null ? '' : v).trim().slice(0, 120);
  if (!v) return '';
  if (k === 'licenseExpiration' || k === 'dob') return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '';
  if (k === 'licenseState' || k === 'state') return v.toUpperCase().slice(0, 2);
  if (k === 'licenseNumber') return v.toUpperCase().replace(/\s+/g, '');
  return v;
}
async function savePersonProfile(name, fields, source) {
  if (!name || !fields) return null;
  const all = JSON.parse(await redis.get(PERSON_PROFILES_KEY) || '{}');
  const key = nameCoreKey(name);
  const p = all[key] = all[key] || { name, fields: {}, sources: {} };
  let changed = false;
  PROFILE_FIELDS.forEach(k => {
    const v = cleanProfileValue(k, fields[k]);
    if (v && p.fields[k] !== v) { p.fields[k] = v; p.sources[k] = source; changed = true; }
  });
  if (changed) { p.name = name; p.updatedAt = new Date().toISOString(); await redis.set(PERSON_PROFILES_KEY, JSON.stringify(all)); }
  return p;
}
// Reads the details back out of a signed DOT Driver Application PDF made by
// the HUNK Portal (its text is stored plainly, one "(...) Tj" per line).
function parseApplicationPdf(dataUri) {
  try {
    const buf = Buffer.from(String(dataUri || '').split(',')[1] || '', 'base64').toString('latin1');
    const lines = [...buf.matchAll(/\(((?:[^()\\]|\\.)*)\)\s*Tj/g)].map(m => m[1].replace(/\\([()\\])/g, '$1').trim());
    const after = label => { const l = lines.find(x => x.startsWith(label)); return l ? l.slice(label.length).trim() : ''; };
    const out = { phone: after('Phone:'), email: after('Email:'), dob: after('Date of birth:'), ssn: after('Social Security #:').replace(/[^0-9]/g, '') };
    const cur = after('Current:');
    if (cur) {
      const addr = cur.replace(/\s*\S?\s*[?\d.]*\s*yr\(s\)\s*$/, '').trim().split(/\s*,\s*/);
      if (addr.length >= 4) Object.assign(out, { street: addr[0], city: addr[1], state: addr[2], zip: addr[3] });
      else if (addr[0]) out.street = addr.join(', ');
    }
    const lic = lines.map(l => /^(\S+)\s+#(\S+)\s+\u00b7\s+Class\s*(.*?)\s+\u00b7\s+Endorsements\s*(.*?)\s+\u00b7\s+Expires\s*(.*)$/.exec(l)).find(Boolean);
    if (lic) Object.assign(out, { licenseState: lic[1] === '?' ? '' : lic[1], licenseNumber: lic[2] === '?' ? '' : lic[2], licenseClass: lic[3] === '\u2014' ? '' : lic[3], licenseEndorsements: /^none$/i.test(lic[4]) ? '' : lic[4], licenseExpiration: lic[5] === '\u2014' ? '' : lic[5] });
    // Empty answers print as a dash (or "?") -- treat those as blank.
    Object.keys(out).forEach(k => { if (/^[\s\u0097\u2014\u2013?-]*$/.test(String(out[k] || ''))) out[k] = ''; });
    return out;
  } catch (err) { return {}; }
}
// Fills a profile's gaps from documents already in his driver file: the
// signed application (no AI), then the license photo (AI, once).
async function backfillProfileFromDocs(name) {
  const all = JSON.parse(await redis.get(PERSON_PROFILES_KEY) || '{}');
  const p = all[nameCoreKey(name)] || { fields: {}, sources: {} };
  const missing = PROFILE_FIELDS.filter(k => !p.fields[k]);
  if (!missing.length) return;
  const appRaw = await redis.get(driverDocStoreKey(name, 'application'));
  if (appRaw) {
    const { ssn, ...fromApp } = parseApplicationPdf(JSON.parse(appRaw).dataUri);   // the SSN is never saved
    const fill = {}; missing.forEach(k => { if (fromApp[k]) fill[k] = fromApp[k]; });
    if (Object.keys(fill).length) await savePersonProfile(name, fill, 'application');
  }
  const again = JSON.parse(await redis.get(PERSON_PROFILES_KEY) || '{}')[nameCoreKey(name)] || { fields: {} };
  if (!again.fields.licenseNumber && !again.licenseReadTried) {
    const licRaw = await redis.get(driverDocStoreKey(name, 'license'));
    if (licRaw) {
      await readLicenseIntoProfile(name, JSON.parse(licRaw).dataUri).catch(() => {});
      const all2 = JSON.parse(await redis.get(PERSON_PROFILES_KEY) || '{}');
      const k = nameCoreKey(name); all2[k] = all2[k] || { name, fields: {}, sources: {} }; all2[k].licenseReadTried = true;
      await redis.set(PERSON_PROFILES_KEY, JSON.stringify(all2));
    }
  }
}
// Saved profile first; anything missing comes from documents already on
// file, then from his Hiring answers.
async function getPersonProfile(name) {
  try { await backfillProfileFromDocs(name); } catch (err) { console.error('Profile backfill failed:', err.message); }
  const all = JSON.parse(await redis.get(PERSON_PROFILES_KEY) || '{}');
  const p = all[nameCoreKey(name)] || { fields: {}, sources: {} };
  const out = { fields: { ...p.fields }, sources: { ...p.sources } };
  try {
    const cands = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
    const c = cands.filter(x => nameCoreKey(`${x.lastName}, ${x.firstName}`) === nameCoreKey(name)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    if (c) {
      const sv = c.sharedFieldValues || {};
      const map = { phone: sv.employee_phone, email: sv.employee_email || c.email, dob: sv.employee_dob, street: sv.employee_address, city: sv.employee_city, state: sv.employee_state, zip: sv.employee_zip };
      Object.entries(map).forEach(([k, v]) => { const cv = cleanProfileValue(k, v); if (cv && !out.fields[k]) { out.fields[k] = cv; out.sources[k] = 'hiring'; } });
    }
  } catch (err) {}
  return out;
}
// AI reads the details printed on a driver's license photo.
const READ_LICENSE_TOOL = {
  name: 'read_license',
  description: 'Details printed on a U.S. driver\u2019s license.',
  input_schema: { type: 'object', properties: {
    found: { type: 'boolean' }, licenseNumber: { type: 'string' }, licenseState: { type: 'string', description: '2-letter issuing state' },
    licenseClass: { type: 'string' }, licenseEndorsements: { type: 'string', description: 'Endorsements, or empty' },
    licenseExpiration: { type: 'string', description: 'YYYY-MM-DD' }, dob: { type: 'string', description: 'YYYY-MM-DD' },
    street: { type: 'string' }, city: { type: 'string' }, state: { type: 'string' }, zip: { type: 'string' }, confident: { type: 'boolean' }
  }, required: ['found', 'confident'] }
};
async function readLicenseIntoProfile(name, image) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const m = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(image || '');
  if (!apiKey || !m) return null;
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 600, tools: [READ_LICENSE_TOOL], tool_choice: { type: 'tool', name: 'read_license' },
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }, { type: 'text', text: 'Read this driver\u2019s license (front and possibly back). Copy each value exactly as printed; dates as YYYY-MM-DD. Leave a field empty if it isn\u2019t readable.' }] }] }) });
  if (!r.ok) return null;
  const d = await r.json();
  const x = ((d.content || []).find(b => b.type === 'tool_use') || {}).input || {};
  if (!x.found || !x.confident) return null;
  return savePersonProfile(name, x, 'license photo');
}
app.get('/api/driver/my-profile', requireDriverAuth, async (req, res) => {
  try { res.json(await getPersonProfile(req.driverName)); } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.get('/api/person-profile', requireAuth, async (req, res) => {
  try { res.json(await getPersonProfile(String(req.query.name || ''))); } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/person-profile', requireAuth, async (req, res) => {
  const { name, fields } = req.body || {};
  if (!name || !fields) return res.status(400).json({ error: 'Name and details required.' });
  try { await savePersonProfile(String(name), fields, 'office'); res.json(await getPersonProfile(String(name))); }
  catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});
// Road Test Certification: the driver's SSN, read live from his signed
// application at the moment it's needed -- never saved anywhere new.
app.get('/api/person-profile/ssn', requireAuth, async (req, res) => {
  try {
    const raw = await redis.get(driverDocStoreKey(String(req.query.name || ''), 'application'));
    const ssn = raw ? parseApplicationPdf(JSON.parse(raw).dataUri).ssn : '';
    res.json({ ssn: /^\d{9}$/.test(ssn || '') ? ssn : null });
  } catch (err) { res.json({ ssn: null }); }
});

// After the office uploads a license photo in Compliance.
app.post('/api/person-profile/from-license', requireAuth, async (req, res) => {
  try {
    const name = String((req.body || {}).name || '');
    const raw = await redis.get(driverDocStoreKey(name, 'license'));
    if (raw) await readLicenseIntoProfile(name, JSON.parse(raw).dataUri);
    res.json(await getPersonProfile(name));
  } catch (err) { res.status(500).json({ error: 'Could not read.' }); }
});

// ---- Driver file completeness (Compliance "OK" + HUNK Portal nag) ----
// A driver's file is complete when his license, DOT physical, DOT Driver
// Application and Road Test Certification are all on file and the physical
// hasn't expired.
const DRIVER_FILE_DOCS = ['license', 'physical', 'application', 'roadtest'];
async function driverFileStatus(name, rec) {
  const has = await Promise.all(DRIVER_FILE_DOCS.map(k => redis.exists(driverDocStoreKey(name, k))));
  const onFile = {}; DRIVER_FILE_DOCS.forEach((k, i) => { onFile[k] = !!has[i]; });
  const exp = (rec && rec.physicalExpiration) || '';
  const today = easternDateFromMs(Date.now());
  const physicalExpired = !!exp && exp <= today;
  const missing = DRIVER_FILE_DOCS.filter(k => !onFile[k]);
  return { onFile, missing, physicalExpiration: exp || null, physicalExpired, complete: missing.length === 0 && !physicalExpired && !!exp };
}
app.get('/api/compliance/driver-files', requireAuth, async (req, res) => {
  try {
    const drivers = JSON.parse(await redis.get('compliance-drivers') || '[]').filter(d => d.active);
    const out = {};
    for (const d of drivers) out[d.employeeName] = await driverFileStatus(d.employeeName, d);
    res.json({ files: out });
  } catch (err) { console.error('Driver files failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});
// The signed-in driver's own file, plus what he can do about it now.
app.get('/api/driver/my-file', requireDriverAuth, async (req, res) => {
  try {
    const drivers = JSON.parse(await redis.get('compliance-drivers') || '[]');
    const rec = drivers.find(d => d.active && nameCoreKey(d.employeeName) === nameCoreKey(req.driverName));
    if (!rec) return res.json({ isDriver: false });
    const st = await driverFileStatus(rec.employeeName, rec);
    const reqs = JSON.parse(await redis.get(ESIGN_KEY) || '[]').filter(x => x.status === 'pending' && nameCoreKey(x.driverName) === nameCoreKey(req.driverName));
    res.json({ isDriver: true, ...st, openSteps: reqs.map(x => x.type) });
  } catch (err) { console.error('My file failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});

// DOT physical help: the provider set in Configuration -> Regulatory
// Compliance, for a driver with no current medical card.
app.get('/api/driver/dot-provider', requireDriverAuth, async (req, res) => {
  try {
    const st = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
    const p = st.dotPhysical || {};
    const days = Math.max(1, Math.min(30, Number(p.deadlineDays) || 3));
    const due = new Date(easternDateFromMs(Date.now()) + 'T12:00:00Z'); due.setUTCDate(due.getUTCDate() + days);
    res.json({ provider: { name: p.providerName || '', address: p.address || '', phone: p.phone || '', link: p.link || '', notes: p.notes || '' }, deadlineDays: days, dueBy: due.toISOString().slice(0, 10) });
  } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
// "I don't have a current DOT physical": recorded on his bundle step so the
// office sees he's going, and by when. The step stays open until he
// uploads the new certificate.
app.post('/api/driver/esign/:id/physical-needed', requireDriverAuth, async (req, res) => {
  try {
    const { list, r } = await myEsignRequest(req.driverName, req.params.id);
    if (!r || r.type !== 'physical') return res.status(404).json({ error: 'That request isn\u2019t open anymore.' });
    const st = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
    const days = Math.max(1, Math.min(30, Number((st.dotPhysical || {}).deadlineDays) || 3));
    if (!r.physicalDueBy) {
      const due = new Date(easternDateFromMs(Date.now()) + 'T12:00:00Z'); due.setUTCDate(due.getUTCDate() + days);
      r.needsNewPhysical = true; r.physicalDueBy = due.toISOString().slice(0, 10); r.needsNewPhysicalAt = new Date().toISOString();
      await redis.set(ESIGN_KEY, JSON.stringify(list));
      console.log(`[esign] ${req.driverName} needs a new DOT physical (due ${r.physicalDueBy})`);
    }
    res.json({ ok: true, dueBy: r.physicalDueBy });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

app.post('/api/driver/esign/:id/physical', requireDriverAuth, async (req, res) => {
  let { file, fileName, expiration } = req.body || {};
  file = String(file || '').replace(/^data:application\/pdf(;[^;,]*?)*;base64,/, 'data:application/pdf;base64,');
  if (!/^data:(image\/[a-zA-Z]+|application\/pdf);base64,/.test(file)) return res.status(400).json({ error: 'Add a photo or PDF of your medical certificate.' });
  if (file.length > 10 * 1024 * 1024) return res.status(400).json({ error: 'That file is too large \u2014 try a photo instead.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiration || '') || expiration <= easternDateFromMs(Date.now())) return res.status(400).json({ error: 'Enter the certificate\u2019s expiration date (a future date).' });
  try {
    const { list, r } = await myEsignRequest(req.driverName, req.params.id);
    if (!r || r.type !== 'physical') return res.status(404).json({ error: 'That request isn\u2019t open anymore.' });
    const docName = r.driverName;
    await redis.set(driverDocStoreKey(docName, 'physical'), JSON.stringify({ dataUri: file, fileName: String(fileName || 'Medical Examiner Certificate').slice(0, 120), uploadedAt: new Date().toISOString(), submittedByDriver: true }));
    const drivers = JSON.parse(await redis.get('compliance-drivers') || '[]');
    const d = drivers.find(x => nameCoreKey(x.employeeName) === nameCoreKey(docName));
    if (d) { d.physicalExpiration = expiration; await redis.set('compliance-drivers', JSON.stringify(drivers)); }
    await completeEsign(list, r, { expiration });
    console.log(`[esign] ${req.driverName} uploaded DOT physical (expires ${expiration})`);
    res.json({ ok: true });
  } catch (err) { console.error('E-sign physical failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});
app.post('/api/driver/esign/:id/application', requireDriverAuth, async (req, res) => {
  let { pdf, signedName, consent } = req.body || {};
  // The PDF library labels its output "data:application/pdf;filename=...;base64,";
  // normalize to the plain form before checking it.
  pdf = String(pdf || '').replace(/^data:application\/pdf(;[^;,]*?)*;base64,/, 'data:application/pdf;base64,');
  if (!consent) return res.status(400).json({ error: 'Agree to sign electronically first.' });
  if (!String(signedName || '').trim()) return res.status(400).json({ error: 'Type your full name to sign.' });
  if (!/^data:application\/pdf;base64,/.test(pdf || '') || pdf.length > 8 * 1024 * 1024) return res.status(400).json({ error: 'The signed application didn\u2019t come through \u2014 try again.' });
  try {
    const { list, r } = await myEsignRequest(req.driverName, req.params.id);
    if (!r || r.type !== 'application') return res.status(404).json({ error: 'That request isn\u2019t open anymore.' });
    const esign = { signedName: String(signedName).trim().slice(0, 120), signedAt: new Date().toISOString(), ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), userAgent: String(req.headers['user-agent'] || '').slice(0, 300), portalLogin: req.driverName };
    await redis.set(driverDocStoreKey(r.driverName, 'application'), JSON.stringify({ dataUri: pdf, fileName: 'DOT Driver Application (e-signed).pdf', uploadedAt: esign.signedAt, esign }));
    await completeEsign(list, r, { esign: { signedName: esign.signedName, signedAt: esign.signedAt, ip: esign.ip } });
    if (req.body.profile && typeof req.body.profile === 'object') { const { ssn, ...safe } = req.body.profile; await savePersonProfile(r.driverName, safe, 'application'); }
    console.log(`[esign] ${req.driverName} e-signed the DOT Driver Application`);
    res.json({ ok: true });
  } catch (err) { console.error('E-sign application failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});

// ============ Owner time in the app ============
// The dashboard counts minutes an admin is actively using it (tab on
// screen, interaction within the last 3 minutes; Configuration and the
// Truck Driver game excluded) and sends them here in small batches.
// Stored per person, per day, per screen in 'app-activity-log'.
const APP_ACTIVITY_KEY = 'app-activity-log';
// ---- The Owner ----
async function ownerEmailSetting() {
  const st = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
  return String((st.financials || {}).ownerEmail || '').toLowerCase();
}
async function requireOwner(req, res, next) {
  try {
    const owner = await ownerEmailSetting();
    if (!owner || owner !== String(req.userEmail || '').toLowerCase()) return res.status(403).json({ error: 'Only the Owner can see this.' });
    next();
  } catch (err) { res.status(500).json({ error: 'Could not check.' }); }
}
const isAdminUser = async email => { const u = (await getUsers())[email]; return !!(u && u.role === 'admin'); };
app.get('/api/owner/me', requireAuth, async (req, res) => {
  const owner = await ownerEmailSetting();
  res.json({ isOwner: !!owner && owner === String(req.userEmail || '').toLowerCase(), ownerSet: !!owner, canClaim: !owner && await isAdminUser(req.userEmail) });
});
// Set the Owner: any admin while none is set; afterwards only the Owner
// can hand it to someone else.
app.post('/api/owner/set', requireAuth, async (req, res) => {
  try {
    const email = String((req.body || {}).email || '').trim().toLowerCase();
    const me = String(req.userEmail || '').toLowerCase();
    const owner = await ownerEmailSetting();
    if (owner ? owner !== me : !(await isAdminUser(req.userEmail))) return res.status(403).json({ error: owner ? 'Only the current Owner can change this.' : 'Only an admin can set the Owner.' });
    const users = await getUsers();
    if (!email || !users[email]) return res.status(400).json({ error: 'That email isn\u2019t a dashboard login.' });
    const st = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
    st.financials.ownerEmail = email;
    await redis.set(APP_SETTINGS_KEY, JSON.stringify(st));
    console.log(`[owner] Owner set to ${email} by ${me}`);
    res.json({ ok: true, ownerEmail: email });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

app.post('/api/admin/activity', requireAuth, requireAdmin, async (req, res) => {
  const { date, minutes } = req.body || {};
  // Only the Owner's app time is tracked.
  const ownerNow = await ownerEmailSetting().catch(() => '');
  if (ownerNow && ownerNow !== String(req.userEmail || '').toLowerCase()) return res.json({ ok: true, ignored: true });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !minutes || typeof minutes !== 'object') return res.status(400).json({ error: 'Bad activity.' });
  try {
    const clean = {}; let total = 0;
    Object.entries(minutes).forEach(([view, n]) => {
      const v = String(view).replace(/[^a-z0-9-]/gi, '').slice(0, 40) || 'other';
      const m = Math.max(0, Math.min(60, Math.round(Number(n) || 0)));
      if (m) { clean[v] = (clean[v] || 0) + m; total += m; }
    });
    if (total === 0) return res.json({ ok: true });
    if (total > 90) return res.status(400).json({ error: 'Too many minutes in one batch.' });
    const log = JSON.parse(await redis.get(APP_ACTIVITY_KEY) || '{}');
    const me = String(req.userEmail || '').toLowerCase();
    log[me] = log[me] || {};
    const day = log[me][date] = log[me][date] || {};
    Object.entries(clean).forEach(([v, m]) => { day[v] = (day[v] || 0) + m; });
    // Keep about 13 months.
    const cutoff = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10);
    Object.keys(log[me]).forEach(d => { if (d < cutoff) delete log[me][d]; });
    await redis.set(APP_ACTIVITY_KEY, JSON.stringify(log));
    res.json({ ok: true });
  } catch (err) { console.error('Activity save failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});
// ---- Owner time: manual daily log by category, plus app time ----
const OWNER_TIME_KEY = 'owner-time-log';   // { email: { 'YYYY-MM-DD': { category: minutes } } }
app.get('/api/owner/time', requireAuth, requireOwner, async (req, res) => {
  try {
    const me = String(req.userEmail || '').toLowerCase();
    const st = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
    // One time: add Finances and Insurance to an already-saved category list
    // (they can still be renamed or removed in Configuration afterward).
    if (!st.financials.ownerTimeAdded2026_10) {
      const cats = st.financials.ownerTimeCategories || [];
      ['Finances', 'Insurance'].forEach(c => { if (!cats.some(x => x.toLowerCase() === c.toLowerCase())) cats.push(c); });
      st.financials.ownerTimeCategories = cats; st.financials.ownerTimeAdded2026_10 = true;
      await redis.set(APP_SETTINGS_KEY, JSON.stringify(st));
    }
    const manual = (JSON.parse(await redis.get(OWNER_TIME_KEY) || '{}'))[me] || {};
    const app = (JSON.parse(await redis.get(APP_ACTIVITY_KEY) || '{}'))[me] || {};
    const appByDay = {}; Object.entries(app).forEach(([d, v]) => { appByDay[d] = Object.values(v).reduce((t, m) => t + m, 0); });
    const appByView4 = {};
    const cutoff = new Date(Date.now() - 28 * 864e5).toISOString().slice(0, 10);
    Object.entries(app).forEach(([d, v]) => { if (d >= cutoff) Object.entries(v).forEach(([k, m]) => { appByView4[k] = (appByView4[k] || 0) + m; }); });
    res.json({ categories: st.financials.ownerTimeCategories || [], manual, appByDay, appByView4, today: easternDateFromMs(Date.now()) });
  } catch (err) { console.error('Owner time load failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});
// Save the manual entries for a set of days (replaces those days).
app.post('/api/owner/time', requireAuth, requireOwner, async (req, res) => {
  try {
    const days = (req.body || {}).days || {};
    const me = String(req.userEmail || '').toLowerCase();
    const log = JSON.parse(await redis.get(OWNER_TIME_KEY) || '{}');
    log[me] = log[me] || {};
    let n = 0;
    Object.entries(days).forEach(([d, cats]) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || n++ > 31) return;
      const clean = {};
      Object.entries(cats || {}).forEach(([c, m]) => { const v = Math.max(0, Math.min(24 * 60, Math.round(Number(m) || 0))); if (v) clean[String(c).slice(0, 60)] = v; });
      if (Object.keys(clean).length) log[me][d] = clean; else delete log[me][d];
    });
    await redis.set(OWNER_TIME_KEY, JSON.stringify(log));
    res.json({ ok: true });
  } catch (err) { console.error('Owner time save failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});
app.post('/api/owner/categories', requireAuth, requireOwner, async (req, res) => {
  try {
    const list = Array.isArray((req.body || {}).categories) ? req.body.categories : [];
    const clean = [...new Set(list.map(c => String(c || '').trim().slice(0, 60)).filter(Boolean))].slice(0, 30);
    if (!clean.length) return res.status(400).json({ error: 'Keep at least one category.' });
    const st = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
    st.financials.ownerTimeCategories = clean;
    await redis.set(APP_SETTINGS_KEY, JSON.stringify(st));
    res.json({ ok: true, categories: clean });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

app.get('/api/admin/activity-summary', requireAuth, requireOwner, async (req, res) => {
  try {
    const log = JSON.parse(await redis.get(APP_ACTIVITY_KEY) || '{}');
    const days = log[String(req.userEmail || '').toLowerCase()] || {};
    const monday = d => { const x = new Date(d + 'T00:00:00Z'); const w = x.getUTCDay(); x.setUTCDate(x.getUTCDate() + (w === 0 ? -6 : 1 - w)); return x.toISOString().slice(0, 10); };
    const thisWeek = monday(easternDateFromMs(Date.now()));
    const weeks = [];
    for (let i = 11; i >= 0; i--) { const x = new Date(thisWeek + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - 7 * i); weeks.push({ weekStart: x.toISOString().slice(0, 10), minutes: 0 }); }
    const byWeek = {}; weeks.forEach(w => byWeek[w.weekStart] = w);
    const fourWeeksAgo = weeks[8].weekStart;
    const byView = {};
    Object.entries(days).forEach(([d, views]) => {
      const total = Object.values(views).reduce((t, m) => t + m, 0);
      const w = byWeek[monday(d)]; if (w) w.minutes += total;
      if (d >= fourWeeksAgo) Object.entries(views).forEach(([v, m]) => { byView[v] = (byView[v] || 0) + m; });
    });
    const firstDay = Object.keys(days).sort()[0] || null;
    res.json({ weeks, byView, thisWeek, firstDay });
  } catch (err) { console.error('Activity summary failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});

// ============ D&A backfill (Monthly Financials) ============
// Reads depreciation and amortization for EVERY month a report shows (e.g.
// an ACUTE report's 12-month monthly detail), so past months can get their
// D&A filled in without touching any of their other figures.
const EXTRACT_DA_HISTORY_TOOL = {
  name: 'extract_da_history',
  description: 'Depreciation and amortization expense for every month shown in a financial report.',
  input_schema: {
    type: 'object',
    properties: {
      months: { type: 'array', items: { type: 'object', properties: {
        month: { type: 'string', description: 'YYYY-MM' },
        depreciation: { type: 'number', description: 'Total depreciation expense that month (sum of all depreciation lines), 0 if none.' },
        amortization: { type: 'number', description: 'Total amortization expense that month (sum of all amortization lines, e.g. franchise fee amortization), 0 if none.' },
        linesAsPrinted: { type: 'string', description: 'The labels of the lines used, exactly as printed.' }
      }, required: ['month', 'depreciation', 'amortization', 'linesAsPrinted'] },
      description: 'One entry per individual month column shown (not YTD or total columns).' },
      ytdDepreciationAmortization: { type: 'number', description: 'Year-to-date depreciation plus amortization from a YTD column, if the report has one; 0 otherwise.' },
      ytdThroughMonth: { type: 'string', description: 'YYYY-MM of the last month the YTD column covers (the report\u2019s month); empty if no YTD column.' },
      confident: { type: 'boolean' }
    },
    required: ['months', 'confident']
  }
};
app.post('/api/admin/extract-da-history', requireAuth, requireFinancialsAccess, async (req, res) => {
  const { images, pageTexts } = req.body || {};
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'AI is not configured on this server.' });
  if (!Array.isArray(images) || images.length === 0 || images.length > 80) return res.status(400).json({ error: 'Upload a report of 1\u201380 pages.' });
  try {
    const texts = Array.isArray(pageTexts) ? pageTexts.map(t => (typeof t === 'string' ? t : '')) : [];
    const useText = texts.length === images.length && texts.reduce((n, t) => n + t.length, 0) > 50;
    const content = useText
      ? [{ type: 'text', text: texts.map((t, i) => `--- PAGE ${i} ---\n${t}`).join('\n\n') }]
      : images.map(u => { const m = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(u || ''); return m ? { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } } : null; }).filter(Boolean);
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 4000, tools: [EXTRACT_DA_HISTORY_TOOL], tool_choice: { type: 'tool', name: 'extract_da_history' },
        messages: [{ role: 'user', content: [...content, { type: 'text', text: 'This is a monthly financial report for a small business. Find the income statement / P&L detail that shows individual month columns (management reports often include a trailing 12-month monthly detail). For EACH individual month column, add up every Depreciation line and every Amortization line (e.g. "Amortization - Franchise Fee", "Depreciation Expense"). Do not put YTD, quarter, total, budget, or prior-year comparison columns in the months list, but DO report the year-to-date depreciation + amortization (and the month it runs through) if a YTD column is shown. If the report only shows a single month, return just that month.' }] }] })
    });
    if (!r.ok) { console.error('D&A history read failed:', r.status, (await r.text().catch(() => '')).slice(0, 300)); return res.status(502).json({ error: 'Could not read the report right now \u2014 try again.' }); }
    const d = await r.json();
    const block = (d.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_da_history');
    const months = ((block && block.input && block.input.months) || [])
      .filter(m => /^\d{4}-\d{2}$/.test(m.month || ''))
      .map(m => ({ month: m.month, depreciation: Math.round(Math.max(0, Number(m.depreciation) || 0) * 100) / 100, amortization: Math.round(Math.max(0, Number(m.amortization) || 0) * 100) / 100, linesAsPrinted: String(m.linesAsPrinted || '').slice(0, 400) }));
    console.log(`[da-history] read ${months.length} month(s)`);
    const inp = (block && block.input) || {};
    res.json({ months, confident: !!inp.confident,
      ytd: /^\d{4}-\d{2}$/.test(inp.ytdThroughMonth || '') && Number(inp.ytdDepreciationAmortization) > 0 ? { total: Math.round(Number(inp.ytdDepreciationAmortization) * 100) / 100, through: inp.ytdThroughMonth } : null });
  } catch (err) {
    console.error('D&A history read failed:', err.message);
    res.status(500).json({ error: 'Could not read the report.' });
  }
});

// ============ Business valuation estimate (Monthly Financials) ============
// Trailing-12-month figures and Seller's Discretionary Earnings (SDE) are
// computed here from the saved monthly P&Ls; Claude only judges the SDE
// multiple (with reasons) from the numbers and the business's situation,
// including how little the owner is needed day-to-day. Each estimate is
// kept in 'business-valuations' so the trend can be followed over time.
const BUSINESS_VALUATIONS_KEY = 'business-valuations';
const VALUATION_TOOL = {
  name: 'business_valuation',
  description: 'An SDE-multiple valuation judgment for a small franchised service business.',
  input_schema: {
    type: 'object',
    properties: {
      multipleLow: { type: 'number', description: 'Conservative SDE multiple.' },
      multipleMid: { type: 'number', description: 'Most likely SDE multiple.' },
      multipleHigh: { type: 'number', description: 'Optimistic SDE multiple.' },
      summary: { type: 'string', description: '3-5 plain-English sentences: what the business is likely worth and why.' },
      factors: { type: 'array', items: { type: 'object', properties: {
        factor: { type: 'string' }, effect: { type: 'string', enum: ['raises', 'lowers', 'neutral'] }, explanation: { type: 'string' }
      }, required: ['factor', 'effect', 'explanation'] }, description: 'The main things that moved the multiple up or down.' },
      toRaiseValue: { type: 'array', items: { type: 'string' }, description: '3-6 concrete steps that would raise the value before a sale.' },
      caveats: { type: 'array', items: { type: 'string' }, description: 'Limits of this estimate (data gaps, assumptions).' }
    },
    required: ['multipleLow', 'multipleMid', 'multipleHigh', 'summary', 'factors', 'toRaiseValue', 'caveats']
  }
};

function valuationFigures(records, inputs) {
  const months = records.filter(r => /^\d{4}-\d{2}$/.test(r.month || '')).sort((a, b) => a.month.localeCompare(b.month));
  const last12 = months.slice(-12), prior12 = months.slice(-24, -12);
  const sum = (rows, k) => rows.reduce((t, r) => t + (Number(r[k]) || 0), 0);
  const scale = last12.length && last12.length < 12 ? 12 / last12.length : 1;   // annualize a short history
  const ttm = {};
  ['revenue', 'labor', 'grossProfit', 'operatingProfit', 'ebit', 'ownerWages', 'netIncome'].forEach(k => { ttm[k] = Math.round(sum(last12, k) * scale); });
  // D&A: the owner's override if entered, otherwise the saved months' own
  // D&A (filled in by the P&L reader or the D&A backfill).
  const monthsWithDA = last12.filter(r => r.depreciationAmortization != null && r.depreciationAmortization !== '');
  // D&A is steady month to month, so a year is the monthly average x 12
  // (covers months whose D&A hasn't been filled in yet).
  const daFromMonths = monthsWithDA.length ? Math.round(sum(monthsWithDA, 'depreciationAmortization') / monthsWithDA.length * 12) : 0;
  const daOverride = inputs.depreciationAmortization;
  const da = daOverride != null ? Math.max(0, Number(daOverride) || 0) : daFromMonths;
  const oneTime = Math.max(0, Number(inputs.oneTimeExpenses) || 0);
  const sde = ttm.ebit + ttm.ownerWages + da + oneTime;
  const priorRevenue = prior12.length === 12 ? sum(prior12, 'revenue') : null;
  const latest = months[months.length - 1] || null;
  return {
    monthsUsed: last12.length, firstMonth: last12[0] ? last12[0].month : null, lastMonth: latest ? latest.month : null, annualized: scale !== 1,
    ttm, addBacks: { ownerWages: ttm.ownerWages, depreciationAmortization: da, oneTimeExpenses: oneTime,
      daSource: daOverride != null ? 'entered' : !monthsWithDA.length ? 'none on file yet' : monthsWithDA.length === 12 ? 'saved P&Ls, 12 months' : `saved P&Ls, ${monthsWithDA.length}-month average \u00d7 12` },
    sde: Math.round(sde),
    revenueGrowthPct: priorRevenue ? Math.round((ttm.revenue - priorRevenue) / priorRevenue * 1000) / 10 : null,
    totalEquity: latest ? Number(latest.totalEquity) || 0 : null,
    monthsOnRecord: months.length,
    firstOnFile: months[0] ? months[0].month : null
  };
}

// Valuations are hidden behind the Administrator Override PIN (sent as the
// X-Valuation-Pin header) so they never reach the page while it's locked.
async function requireValuationPin(req, res, next) {
  try {
    const saved = await redis.get(MATERIALS_OVERRIDE_PIN_KEY);
    if (!saved) return next();   // no PIN set up yet -> nothing to lock with
    if (String(req.headers['x-valuation-pin'] || '') !== saved) return res.status(403).json({ error: 'Incorrect PIN.', locked: true });
    next();
  } catch (err) { res.status(500).json({ error: 'Could not check the PIN.' }); }
}
app.get('/api/admin/business-valuations', requireAuth, requireFinancialsAccess, requireValuationPin, async (req, res) => {
  try { res.json({ valuations: JSON.parse(await redis.get(BUSINESS_VALUATIONS_KEY) || '[]') }); }
  catch (err) { res.status(500).json({ error: 'Could not load valuations.' }); }
});

app.post('/api/admin/business-valuation', requireAuth, requireFinancialsAccess, requireValuationPin, async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'AI is not configured on this server.' });
  const b = req.body || {};
  const inputs = {
    ownerHoursPerWeek: Math.max(0, Math.min(100, Number(b.ownerHoursPerWeek) || 0)),
    managerRunsDayToDay: !!b.managerRunsDayToDay,
    franchiseExpiresYear: Number(b.franchiseExpiresYear) || null,
    openedMonth: /^\d{4}-\d{2}$/.test(b.openedMonth || '') ? b.openedMonth : '',
    // Blank = use the saved months' D&A; a number = an override.
    depreciationAmortization: (b.depreciationAmortization === '' || b.depreciationAmortization == null) ? null : Math.max(0, Number(b.depreciationAmortization) || 0),
    oneTimeExpenses: Math.max(0, Number(b.oneTimeExpenses) || 0),
    notes: String(b.notes || '').slice(0, 1500)
  };
  try {
    const records = JSON.parse(await redis.get('monthly-financials') || '[]');
    const f = valuationFigures(records, inputs);
    if (f.monthsUsed < 3) return res.status(400).json({ error: 'Add at least 3 months of P&L data in Monthly Financials first.' });
    if (!(f.sde > 0)) return res.status(400).json({ error: 'Trailing earnings (SDE) aren\u2019t positive yet, so an earnings-based value can\u2019t be estimated.' });
    const context = [
      `Business: ${LOCATION.name} \u2014 a single-territory College HUNKS Hauling Junk & Moving franchise (residential moving and junk removal) with its own trucks and crews, using the franchisor\u2019s booking system.`,
      `${inputs.openedMonth ? 'Opened ' + inputs.openedMonth + '; ' : ''}${f.monthsOnRecord} months of P&L on file (first ${f.firstOnFile}).`,
      `Trailing ${f.monthsUsed} months (${f.firstMonth} to ${f.lastMonth})${f.annualized ? ', annualized to 12 months' : ''}: revenue $${f.ttm.revenue.toLocaleString()}, crew payroll $${f.ttm.labor.toLocaleString()}, gross profit $${f.ttm.grossProfit.toLocaleString()}, operating profit $${f.ttm.operatingProfit.toLocaleString()}, EBIT $${f.ttm.ebit.toLocaleString()}, owner wages $${f.ttm.ownerWages.toLocaleString()}, net income $${f.ttm.netIncome.toLocaleString()}.`,
      `Revenue growth vs the prior 12 months: ${f.revenueGrowthPct === null ? 'not enough history' : f.revenueGrowthPct + '%'}.`,
      `SDE (computed): $${f.sde.toLocaleString()} = EBIT + owner wages + depreciation/amortization ($${f.addBacks.depreciationAmortization.toLocaleString()}, from ${f.addBacks.daSource}) + one-time expenses ($${inputs.oneTimeExpenses.toLocaleString()}).`,
      `Owner involvement: about ${inputs.ownerHoursPerWeek} hours/week. ${inputs.managerRunsDayToDay ? 'A paid Operations Manager (already in the expenses) runs day-to-day operations, so a buyer would not need to replace the owner\u2019s labor.' : 'The owner still runs day-to-day operations.'}`,
      `Systems: a custom operations platform built for this business \u2014 a crew mobile app (pre-trip and end-of-day inspections, materials checkout, damage photos, weight tickets, tips/expenses/mileage), DOT/driver compliance tracking, automated weekly commission and extra-pay calculation tied to labor efficiency, damage-claim workflow with AI reimbursement recommendations, AI work-order paperwork generation, captain/wingman/ops-manager performance scorecards, materials inventory with shrinkage tracking, and monthly financial tracking. It documents the operation so a manager or new owner can run it with little owner involvement.`,
      inputs.franchiseExpiresYear ? `Franchise agreement expires ${inputs.franchiseExpiresYear} (about ${inputs.franchiseExpiresYear - new Date().getFullYear()} years left); a buyer would need franchisor approval and likely a transfer fee.` : 'Franchise agreement term not provided.',
      inputs.notes ? `Owner\u2019s notes: ${inputs.notes}` : ''
    ].filter(Boolean).join('\n');
    const prompt = `You are an experienced business broker who values small franchised home-service businesses (moving, junk removal) for sale. Using ONLY the facts below, choose a realistic SDE multiple range for this business as it would be priced to a typical buyer today (main street / lower middle market). Be candid: weigh the short operating history, seasonality, franchise term and transfer requirements, and how profitable it is, against strengths like growth and low owner dependence. Explain specifically how the manager-run operation and the documented systems affect the multiple versus a typical owner-operated franchise of this size. Do not invent figures not given.\n\n${context}`;
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 2500, tools: [VALUATION_TOOL], tool_choice: { type: 'tool', name: 'business_valuation' }, messages: [{ role: 'user', content: prompt }] })
    });
    if (!r.ok) { console.error('Valuation AI failed:', r.status, (await r.text().catch(() => '')).slice(0, 300)); return res.status(502).json({ error: 'The valuation service didn\u2019t respond \u2014 try again in a moment.' }); }
    const d = await r.json();
    const block = (d.content || []).find(x => x.type === 'tool_use' && x.name === 'business_valuation');
    if (!block) return res.status(502).json({ error: 'Could not produce an estimate \u2014 try again.' });
    const v = block.input || {};
    const clampM = n => Math.max(0.5, Math.min(8, Number(n) || 0));
    const mLow = clampM(v.multipleLow), mMid = Math.max(mLow, clampM(v.multipleMid)), mHigh = Math.max(mMid, clampM(v.multipleHigh));
    const valuation = {
      id: 'val_' + Date.now(), createdAt: new Date().toISOString(), createdBy: req.userEmail || '', inputs, figures: f,
      multiples: { low: mLow, mid: mMid, high: mHigh },
      value: { low: Math.round(f.sde * mLow / 1000) * 1000, mid: Math.round(f.sde * mMid / 1000) * 1000, high: Math.round(f.sde * mHigh / 1000) * 1000 },
      summary: String(v.summary || '').slice(0, 2000),
      factors: (Array.isArray(v.factors) ? v.factors : []).slice(0, 12).map(x => ({ factor: String(x.factor || '').slice(0, 120), effect: ['raises', 'lowers', 'neutral'].includes(x.effect) ? x.effect : 'neutral', explanation: String(x.explanation || '').slice(0, 600) })),
      toRaiseValue: (Array.isArray(v.toRaiseValue) ? v.toRaiseValue : []).slice(0, 8).map(x => String(x).slice(0, 400)),
      caveats: (Array.isArray(v.caveats) ? v.caveats : []).slice(0, 8).map(x => String(x).slice(0, 400))
    };
    const list = JSON.parse(await redis.get(BUSINESS_VALUATIONS_KEY) || '[]');
    list.unshift(valuation);
    await redis.set(BUSINESS_VALUATIONS_KEY, JSON.stringify(list.slice(0, 36)));
    console.log(`[valuation] SDE $${f.sde} x ${mMid} = $${valuation.value.mid}`);
    res.json({ valuation });
  } catch (err) {
    console.error('Business valuation failed:', err.message);
    res.status(500).json({ error: 'Could not estimate the value.' });
  }
});

// ============ Damage claim: AI reimbursement recommendation ============
// Looks at a claim's photos (the client's, the crew's crew-caused photos,
// and the crew's pre-existing-damage photos for comparison), reads the
// valuation option the client signed on the bill of lading addendum in the
// job's scanned paperwork, and recommends a reimbursement under Georgia DPS
// Maximum Rate Tariff No. 7, Section V. Claude identifies the damaged
// articles and estimates each one's weight and repair/replacement cost;
// the tariff math itself is done here, so the dollar figure always follows
// the tariff's rules exactly.
const GA_TARIFF_7_VALUATION = `Georgia Department of Public Safety Maximum Rate Tariff No. 7 (effective January 13, 2026), Section V - Valuation and Declaration:
- Option 1, Released Value Protection: coverage at $0.60 per pound per article, based solely on the weight of the lost or damaged article(s). No additional charge. Carrier has the option of repairing and/or restoring to original condition.
- Option 2(a), Full Value Protection, no deductible: coverage based on current replacement value at the time of loss or damage, up to the dollar amount of valuation declared by the shipper. Carrier has the option of repairing and/or restoring to original condition.
- Option 2(b), Full Value Protection, $300.00 deductible: same as 2(a), less a $300 deductible.
- If the carrier fails to secure the shipper's signed declaration before the move, the shipper is considered to have chosen Option 2(a).
- Declared value must be at least $5,000 per room (excluding halls, attics, garages, closets and baths).
Bill of lading terms (Section 1): the carrier is not liable for damage resulting from an act, omission or order of the shipper; insects, moth, vermin and ordinary wear and tear; defect or inherent vice of the article (including susceptibility to temperature/humidity); acts of God; or for documents, currency, money, jewelry, watches, precious stones or articles of extraordinary value not specifically listed on the bill of lading. Claims must be filed in writing within 90 days.`;

const DAMAGE_REC_TOOL = {
  name: 'damage_claim_assessment',
  description: 'Assessment of a household-goods moving damage claim.',
  input_schema: {
    type: 'object',
    properties: {
      valuationFromPaperwork: { type: 'string', enum: ['1', '2a', '2b', 'not_found'], description: 'Which option is selected/signed on the "Addendum to Uniform Household Goods Bill of Lading - Shipper Declaration of Value" in the paperwork, or not_found if no signed selection can be seen.' },
      declaredValueFromPaperwork: { type: 'number', description: 'Declared dollar value written on the addendum for Option 2(a)/2(b), or 0 if none.' },
      paperworkEvidence: { type: 'string', description: 'Briefly, where/what you saw on the addendum (e.g. "Option 1 line signed and dated 10/3"), or why it could not be determined.' },
      items: {
        type: 'array',
        description: 'One entry per distinct physical article that is damaged. Never list the same article twice -- several photos of one article (close-up, wide shot, other angle, client vs crew) are ONE entry.',
        items: {
          type: 'object',
          properties: {
            article: { type: 'string', description: 'What the article is, e.g. "Oak dresser, 6-drawer".' },
            photoNumbers: { type: 'array', items: { type: 'integer' }, description: 'Every photo number that shows THIS physical article (close-ups and wide shots of the same thing all belong here).' },
            damage: { type: 'string', description: 'What the damage is and how severe.' },
            estimatedWeightLbs: { type: 'number', description: 'Estimated weight of the whole article in pounds (Released Value is per pound of the article).' },
            estimatedRepairOrReplaceCost: { type: 'number', description: 'Reasonable cost in dollars to repair the damage, or the current replacement value if repair is not practical.' },
            repairOrReplace: { type: 'string', enum: ['repair', 'replace'] },
            preExistingOverlap: { type: 'string', description: 'Whether the crew\'s pre-existing-damage photos show this same damage before the move. Start with exactly "none", "partial" or "same damage", then a few words. Only "partial" or "same damage" makes the customer\'s Settlement Summary say the damage was documented before the move.' },
            exclusionConcern: { type: 'string', description: 'Any tariff exclusion that may apply (wear and tear, inherent vice, shipper-packed, extraordinary value not listed), or "none".' },
            covered: { type: 'boolean', description: 'False if the damage appears pre-existing or excluded, so it should not be paid.' }
          },
          required: ['article', 'photoNumbers', 'damage', 'estimatedWeightLbs', 'estimatedRepairOrReplaceCost', 'repairOrReplace', 'preExistingOverlap', 'exclusionConcern', 'covered']
        }
      },
      confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
      concerns: { type: 'array', items: { type: 'string' }, description: 'Things the owner should verify before paying (unclear photos, missing receipts, possible pre-existing damage, etc.).' },
      writtenRecommendation: { type: 'string', description: 'A plain-language recommendation for the business owner, 2-4 short paragraphs: what was damaged, which valuation option applies and why, how the amount was reached under Tariff No. 7, and anything to verify. Do not invent dollar totals different from the item estimates.' },
      settlementNotes: { type: 'string', description: 'Client-facing notes for the Settlement Summary the CUSTOMER receives: 0-3 short, courteous sentences explaining any special circumstances behind the amounts — e.g. a receipt they provided, an item repaired rather than replaced, damage confirmed as pre-existing, an item excluded and why. Plain language, no internal or AI wording, no confidence levels. Empty string if nothing beyond the itemized list needs explaining.' },
    },
    required: ['valuationFromPaperwork', 'declaredValueFromPaperwork', 'paperworkEvidence', 'items', 'confidence', 'concerns', 'writtenRecommendation']
  }
};

function dataUriParts(uri) {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(String(uri || ''));
  return m ? { mediaType: m[1], data: m[2] } : null;
}

function damageClaimTariffResult(a, chosen, declaredValue, extra) {
  const items = (a.items || []).map(it => {
    const weight = Math.max(0, Number(it.estimatedWeightLbs) || 0);
    const cost = Math.max(0, Number(it.estimatedRepairOrReplaceCost) || 0);
    const covered = it.covered !== false;
    const releasedCap = Math.round(weight * 0.60 * 100) / 100;
    return { ...it, estimatedWeightLbs: weight, estimatedRepairOrReplaceCost: cost, covered,
      releasedValueAmount: covered ? Math.min(cost, releasedCap) : 0, releasedValueCap: releasedCap,
      fullValueAmount: covered ? cost : 0 };
  });
  const round2 = n => Math.round(n * 100) / 100;
  const releasedTotal = round2(items.reduce((t, i) => t + i.releasedValueAmount, 0));
  const fullCostTotal = round2(items.reduce((t, i) => t + i.fullValueAmount, 0));
  const option = chosen || (['1', '2a', '2b'].includes(a.valuationFromPaperwork) ? a.valuationFromPaperwork : null);
  const declared = Number(chosen ? declaredValue : a.declaredValueFromPaperwork) || 0;
  const cap = v => declared > 0 ? Math.min(v, declared) : v;
  const totals = { '1': releasedTotal, '2a': round2(cap(fullCostTotal)), '2b': round2(cap(Math.max(0, fullCostTotal - 300))) };
  return {
    generatedAt: new Date().toISOString(), by: extra.by || '',
    option, optionSource: extra.optionSource || (chosen ? 'entered' : (option ? 'paperwork' : 'not_found')),
    declaredValue: declared, paperworkIncluded: !!extra.paperworkIncluded, paperworkEvidence: a.paperworkEvidence || '',
    items, totals, recommendedTotal: option ? totals[option] : null,
    confidence: a.confidence || 'low', concerns: a.concerns || [], writtenRecommendation: a.writtenRecommendation || '', settlementNotes: String(a.settlementNotes || '').trim(),
    photoCounts: extra.counts || {}
  };
}

async function damageClaimEvidence(claim, report, uploadsRaw, valuation) {
    // Photos, labeled by source, up to 18 in all.
    const groups = [
      { label: 'CLIENT CLAIM PHOTO (uploaded by the client after the move)', keys: (claim.photos || []).map(p => `damage-claim-photo-${claim.id}-${p.id}`) },
      { label: 'CREW-CAUSED DAMAGE PHOTO (taken by the crew, documenting damage they caused)', keys: report.causedPhotoKeys || [] },
      { label: 'PRE-EXISTING DAMAGE PHOTO (taken by the crew BEFORE the move -- damage here was already present and is not the carrier\'s responsibility)', keys: report.preExistingPhotoKeys || [] }
    ];
    const content = [];
    const counts = {};
    let total = 0;
    for (const g of groups) {
      counts[g.label.split(' (')[0]] = 0;
      for (const key of g.keys) {
        if (total >= 18) break;
        const raw = await redis.get(key);
        let uri = null; try { uri = raw ? JSON.parse(raw) : null; } catch (e) { uri = raw; }
        const parts = dataUriParts(uri);
        if (!parts || !parts.mediaType.startsWith('image/')) continue;
        content.push({ type: 'text', text: `Photo ${total + 1} \u2014 ${g.label}:` });
        content.push({ type: 'image', source: { type: 'base64', media_type: parts.mediaType, data: parts.data } });
        counts[g.label.split(' (')[0]]++;
        total++;
      }
    }

    // The job's scanned paperwork packet, to read the signed valuation addendum.
    let paperworkIncluded = false;
    if (!valuation || valuation === 'paperwork') {
      const upload = (uploadsRaw ? JSON.parse(uploadsRaw) : []).filter(u => String(u.jobNumber) === String(claim.jobNumber))
        .sort((a, b) => (b.invoiceUploadedAt || b.uploadedAt || '').localeCompare(a.invoiceUploadedAt || a.uploadedAt || ''))[0];
      if (upload) {
        const raw = await redis.get('paperwork-upload-' + upload.id);
        let uri = null; try { uri = raw ? JSON.parse(raw) : null; } catch (e) { uri = raw; }
        const parts = dataUriParts(uri);
        if (parts && parts.mediaType === 'application/pdf') {
          content.unshift({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: parts.data } });
          content.unshift({ type: 'text', text: 'THE JOB\'S SCANNED PAPERWORK PACKET (find the "Addendum to Uniform Household Goods Bill of Lading - Shipper Declaration of Value" page and read which option the client signed):' });
          paperworkIncluded = true;
        } else if (parts && parts.mediaType.startsWith('image/')) {
          content.unshift({ type: 'image', source: { type: 'base64', media_type: parts.mediaType, data: parts.data } });
          content.unshift({ type: 'text', text: 'THE JOB\'S SCANNED PAPERWORK (look for the signed valuation addendum):' });
          paperworkIncluded = true;
        }
      }
    }

  return { content, counts, total, paperworkIncluded };
}

// ---- Discuss the recommendation: questions and added context ----
// The office asks questions or adds facts (receipts, the signed valuation,
// what the crew said...). The AI answers with the same photos and paperwork
// in view, and -- only when the new information changes the assessment --
// returns a full revised assessment; the tariff math is redone here.
const DAMAGE_DISCUSS_TOOL = {
  name: 'damage_claim_discussion',
  description: 'Answer the owner about the damage claim assessment, and revise it if warranted.',
  input_schema: {
    type: 'object',
    properties: {
      reply: { type: 'string', description: 'Direct, plain-language answer to the owner (a few sentences). If you revised the assessment, say exactly what changed and why.' },
      revise: { type: 'boolean', description: 'True only if the owner\u2019s information or a closer look changes the items, weights, costs, coverage, or valuation option.' },
      assessment: Object.assign({}, DAMAGE_REC_TOOL.input_schema, { description: 'Required when revise is true: the COMPLETE revised assessment (every item, not only the changed ones).' })
    },
    required: ['reply', 'revise']
  }
};
app.post('/api/admin/damage-claim/discuss', requireAuth, async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(400).json({ error: 'AI needs a Claude key (ANTHROPIC_API_KEY in Render).' });
  const { claimId } = req.body || {};
  const message = String((req.body || {}).message || '').trim().slice(0, 4000);
  if (!message) return res.status(400).json({ error: 'Type a question or some context first.' });
  try {
    const [claimsRaw, reportsRaw, uploadsRaw, archiveRaw] = await Promise.all([
      redis.get('damage-claims'), redis.get('moving-damage-reports'), redis.get('paperwork-uploads'), redis.get(JOB_ARCHIVE_KEY)
    ]);
    const claim = (claimsRaw ? JSON.parse(claimsRaw) : []).find(c => c.id === claimId);
    if (!claim) return res.status(404).json({ error: 'Claim not found.' });
    const rec = claim.aiRecommendation;
    if (!rec) return res.status(400).json({ error: 'Run the recommendation first.' });
    const report = (reportsRaw ? JSON.parse(reportsRaw) : []).find(r => String(r.jobNumber) === String(claim.jobNumber)) || {};
    const job = (archiveRaw ? JSON.parse(archiveRaw) : []).find(j => String(j.jobNumber) === String(claim.jobNumber)) || {};
    const { content, counts, paperworkIncluded } = await damageClaimEvidence(claim, report, uploadsRaw, rec.optionSource === 'entered' ? rec.option : 'paperwork');
    const current = {
      valuationOption: rec.option, optionSource: rec.optionSource, declaredValue: rec.declaredValue, paperworkEvidence: rec.paperworkEvidence,
      items: (rec.items || []).map(i => ({ article: i.article, photoNumbers: i.photoNumbers, damage: i.damage, estimatedWeightLbs: i.estimatedWeightLbs,
        estimatedRepairOrReplaceCost: i.estimatedRepairOrReplaceCost, repairOrReplace: i.repairOrReplace, preExistingOverlap: i.preExistingOverlap,
        exclusionConcern: i.exclusionConcern, covered: i.covered, removedByOffice: !!i.removedByOffice })),
      totals: rec.totals, recommendedTotal: rec.recommendedTotal, confidence: rec.confidence, concerns: rec.concerns, writtenRecommendation: rec.writtenRecommendation,
      settlementNotes: rec.settlementNotes || ''
    };
    const history = (claim.aiChat || []).slice(-20).map(m => `${m.role === 'user' ? 'OWNER' : 'YOU'}: ${m.text}`).join('\n\n');
    content.push({ type: 'text', text:
      `You are helping a College Hunks Hauling Junk & Moving franchise owner in Georgia evaluate a customer's moving damage claim, and you already gave the assessment below. The owner is now asking questions or adding context.\n\n${GA_TARIFF_7_VALUATION}\n\n` +
      `Job ${claim.jobNumber}${job.jobType ? ' (' + job.jobType + ')' : ''}, client ${claim.clientName || job.clientName || 'unknown'}.\n\n` +
      `CURRENT ASSESSMENT (items marked removedByOffice were struck by the office; keep them out unless the owner says otherwise):\n${JSON.stringify(current, null, 1)}\n\n` +
      (history ? `CONVERSATION SO FAR:\n${history}\n\n` : '') +
      `OWNER'S NEW MESSAGE:\n${message}\n\n` +
      `Answer directly and honestly, referring to photo numbers where useful. Facts the owner provides (receipts, the signed valuation option and declared value, what the crew reported, an item being shipper-packed, etc.) take precedence over your estimates -- but if the photos clearly contradict something, say so. ` +
      `Set revise=true if this changes the assessment (items, damage descriptions, weights, costs, coverage, or valuation) OR if the context the owner gave should be explained to the customer; then return the COMPLETE revised assessment with every item, counting each physical article once, with item descriptions updated to match the owner's context. ` +
      `How each item prints on the CUSTOMER's Settlement Summary: an item with covered=false says "this damage was documented before the move" when its preExistingOverlap starts with "partial" or "same damage"; otherwise it shows its exclusionConcern (unless that starts with "none"). So if the owner says the damage was NOT documented before the move, set that item's preExistingOverlap to start with "none" (and fix covered/exclusionConcern as needed) and set revise=true -- don't just reword settlementNotes. Never tell the owner something is fixed unless you set revise=true with the change. ` +
      `Keep settlementNotes current: they print on the Settlement Summary the CUSTOMER receives, so explain in 1-3 courteous plain sentences any context that shaped the settlement (receipts, repairs instead of replacement, pre-existing damage, exclusions), with no internal or AI wording. Otherwise set revise=false and do not include an assessment. Do not do the tariff dollar math yourself -- it is calculated for you from the items.` });
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 4096, tools: [DAMAGE_DISCUSS_TOOL], tool_choice: { type: 'tool', name: 'damage_claim_discussion' }, messages: [{ role: 'user', content }] })
    });
    if (!r.ok) { console.error('[damage-discuss] Claude call failed:', r.status, (await r.text().catch(() => '')).slice(0, 300)); return res.status(502).json({ error: 'The AI service returned an error \u2014 try again in a minute.' }); }
    const d = await r.json();
    const out = ((d.content || []).find(b => b.type === 'tool_use') || {}).input || {};
    const reply = String(out.reply || '').trim() || 'Sorry \u2014 I couldn\u2019t answer that. Try rephrasing.';
    let revised = null;
    if (out.revise === true && out.assessment && Array.isArray(out.assessment.items)) {
      // Keep the valuation the office entered, unless the owner just told us otherwise.
      const said = ['1', '2a', '2b'].includes(out.assessment.valuationFromPaperwork) ? out.assessment.valuationFromPaperwork : null;
      const keepEntered = rec.optionSource === 'entered' && (!said || said === rec.option);
      revised = damageClaimTariffResult(out.assessment, keepEntered ? rec.option : null, keepEntered ? rec.declaredValue : 0,
        { by: req.userEmail || '', paperworkIncluded, counts, optionSource: keepEntered ? 'entered' : (said && said !== rec.option ? 'discussion' : undefined) });
      revised.revisedFromDiscussion = true;
    }
    const now = new Date().toISOString();
    const claims = JSON.parse(await redis.get('damage-claims') || '[]');
    const c = claims.find(x => x.id === claimId);
    if (!c) return res.status(404).json({ error: 'Claim not found.' });
    c.aiChat = (c.aiChat || []).concat([
      { role: 'user', text: message, at: now, by: req.userEmail || '' },
      { role: 'assistant', text: reply, at: new Date().toISOString(), revised: !!revised, from: revised ? rec.recommendedTotal : null, to: revised ? revised.recommendedTotal : null }
    ]).slice(-60);
    if (revised) { c.aiRecommendationHistory = (c.aiRecommendationHistory || []).concat([c.aiRecommendation]).slice(-10); c.aiRecommendation = revised; }
    await redis.set('damage-claims', JSON.stringify(claims));
    console.log(`[damage-discuss] claim ${claimId}: ${revised ? `revised ${rec.recommendedTotal} -> ${revised.recommendedTotal}` : 'answered'}`);
    res.json({ reply, revised: !!revised, recommendation: c.aiRecommendation, chat: c.aiChat });
  } catch (err) { console.error('[damage-discuss] failed:', err.message); res.status(500).json({ error: 'Could not get an answer.' }); }
});

app.post('/api/admin/damage-claim/recommend', requireAuth, async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(400).json({ error: 'AI recommendations need a Claude key (ANTHROPIC_API_KEY in Render).' });
  const { claimId, valuation, declaredValue, notes } = req.body || {};
  try {
    const [claimsRaw, reportsRaw, uploadsRaw, archiveRaw] = await Promise.all([
      redis.get('damage-claims'), redis.get('moving-damage-reports'), redis.get('paperwork-uploads'), redis.get(JOB_ARCHIVE_KEY)
    ]);
    const claim = (claimsRaw ? JSON.parse(claimsRaw) : []).find(c => c.id === claimId);
    if (!claim) return res.status(404).json({ error: 'Claim not found.' });
    const report = (reportsRaw ? JSON.parse(reportsRaw) : []).find(r => String(r.jobNumber) === String(claim.jobNumber)) || {};
    const job = (archiveRaw ? JSON.parse(archiveRaw) : []).find(j => String(j.jobNumber) === String(claim.jobNumber)) || {};

    const { content, counts, total, paperworkIncluded } = await damageClaimEvidence(claim, report, uploadsRaw, valuation);
    if (total === 0) return res.status(400).json({ error: 'This claim has no photos to analyze yet.' });

    const chosen = ['1', '2a', '2b'].includes(valuation) ? valuation : null;
    content.push({ type: 'text', text:
      `You are helping a College Hunks Hauling Junk & Moving franchise owner in Georgia evaluate a customer's moving damage claim.\n\n${GA_TARIFF_7_VALUATION}\n\n` +
      `Job ${claim.jobNumber}${job.jobType ? ' (' + job.jobType + ')' : ''}, client ${claim.clientName || job.clientName || 'unknown'}.\n` +
      (chosen ? `The owner states the client chose Option ${chosen}${Number(declaredValue) > 0 ? ' with a declared value of $' + Number(declaredValue) : ''}. Use that.\n` : (paperworkIncluded ? 'Read the client\'s valuation choice from the signed addendum in the paperwork.\n' : 'No paperwork is available; report valuationFromPaperwork as not_found.\n')) +
      (notes ? `Owner's notes about the claim: ${String(notes).slice(0, 2000)}\n` : '') +
      `\nIMPORTANT -- count each damaged ARTICLE once, not each photo. Clients and crews often send several photos of the same item: a zoomed-in close-up of the damage plus a wider shot, the same spot from another angle, or the client's photo and the crew's photo of the same piece. Before listing items, decide which photos show the same physical article (same color, material, shape, finish, setting) and group them into one entry, listing all of its photo numbers. Only list separate entries for articles that are clearly different objects. When unsure whether two photos show the same article, treat them as the same and say so in concerns.` +
      `\nIdentify each damaged article shown in the claim and crew-caused photos. Compare against the pre-existing-damage photos: damage that was already there before the move is not covered. Estimate each article's full weight in pounds and a reasonable current repair or replacement cost in US dollars. Be conservative and realistic, not generous. Then write the recommendation.` });

    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 4096, tools: [DAMAGE_REC_TOOL], tool_choice: { type: 'tool', name: 'damage_claim_assessment' }, messages: [{ role: 'user', content }] })
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      console.error('[damage-rec] Claude call failed:', r.status, body.slice(0, 400));
      return res.status(502).json({ error: 'The AI service returned an error \u2014 try again in a minute.' });
    }
    const d = await r.json();
    const block = (d.content || []).find(b => b.type === 'tool_use');
    if (!block) return res.status(502).json({ error: 'The AI didn\u2019t return an assessment \u2014 try again.' });
    const a = block.input || {};

    // Tariff math, done here.
    const result = damageClaimTariffResult(a, chosen, declaredValue, { by: req.userEmail || '', paperworkIncluded, counts });
    const items = result.items, option = result.option;
    // Kept on the claim so it can be reopened without re-running.
    const claims = JSON.parse(await redis.get('damage-claims') || '[]');
    const c = claims.find(x => x.id === claimId);
    if (c) { c.aiRecommendation = result; await redis.set('damage-claims', JSON.stringify(claims)); }
    console.log(`[damage-rec] claim ${claimId} job ${claim.jobNumber}: option ${option || 'unknown'} (${result.optionSource}), ${items.length} item(s), recommended ${result.recommendedTotal}`);
    res.json(result);
  } catch (err) {
    console.error('[damage-rec] failed:', err.message);
    res.status(500).json({ error: 'Could not prepare the recommendation.' });
  }
});

// ============ Google Reviews (Places API) ============
// Pulls the business's Google reviews so Manager Review can credit each
// one to the employees it's about. Google only ever returns the 5 newest
// reviews, so the server checks every hour and keeps every review it has
// ever seen -- nothing is missed unless more than 5 arrive within an hour.
// Needs GOOGLE_PLACES_API_KEY in Render's environment; GOOGLE_PLACE_ID is
// optional (looked up once by name and location, then remembered).
const GOOGLE_REVIEWS_KEY = 'google-reviews';
const GOOGLE_REVIEWS_META_KEY = 'google-reviews-meta';
const GOOGLE_PLACES_QUERY = LOCATION.googleListingQuery;
const GOOGLE_PLACES_CENTER = { latitude: LOCATION.officeLat, longitude: LOCATION.officeLng };
const GOOGLE_REVIEWS_POLL_MS = 60 * 60 * 1000;

function easternDateFromMs(ms) {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: LOCATION.timeZone });
}
// Stable across both of Google's API formats (and across text edits), so
// the same review is never stored twice.
function googleReviewId(authorName, unixSeconds) {
  return 'gr_' + crypto.createHash('sha1').update(String(authorName || '') + '|' + String(unixSeconds || '')).digest('hex').slice(0, 16);
}

async function resolveGooglePlaceId(apiKey, meta) {
  if (process.env.GOOGLE_PLACE_ID) return process.env.GOOGLE_PLACE_ID;
  if (meta.placeId) return meta.placeId;
  const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress' },
    body: JSON.stringify({ textQuery: GOOGLE_PLACES_QUERY, locationBias: { circle: { center: GOOGLE_PLACES_CENTER, radius: 3000 } } })
  });
  const d = await r.json();
  if (!r.ok) throw new Error((d.error && d.error.message) || 'Google place search failed.');
  const place = (d.places || [])[0];
  if (!place) throw new Error('Could not find the business on Google Maps.');
  meta.placeId = place.id;
  meta.placeName = place.displayName ? place.displayName.text : '';
  meta.placeAddress = place.formattedAddress || '';
  return place.id;
}

// Tries the classic Place Details API first, since it can sort by newest;
// falls back to the current Places API, which newer Google Cloud projects
// are limited to. Both are normalized to the same shape.
async function fetchGoogleReviewsFromApi(apiKey, placeId) {
  let classicProblem = null;
  try {
    const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(placeId)}&fields=rating,user_ratings_total,reviews&reviews_sort=newest&reviews_no_translations=true&key=${encodeURIComponent(apiKey)}`;
    const r = await fetch(url);
    const d = await r.json();
    if (d.status !== 'OK' || !d.result) {
      classicProblem = `${d.status || 'no status'}${d.error_message ? ': ' + d.error_message : ''}`;
      console.error('[google-reviews] legacy Places API unavailable, falling back to the new API (most-relevant reviews only) --', classicProblem);
    }
    if (d.status === 'OK' && d.result) {
      return {
        source: 'places-classic',
        rating: d.result.rating ?? null,
        total: d.result.user_ratings_total ?? null,
        reviews: (d.result.reviews || []).map(v => ({
          authorName: v.author_name || 'Google user', authorUrl: v.author_url || '', photoUrl: v.profile_photo_url || '',
          rating: Number(v.rating) || null, text: v.text || '', unix: Number(v.time) || 0
        }))
      };
    }
  } catch (err) {
    classicProblem = err.message;
    console.error('[google-reviews] classic Places request failed, trying the current API:', err.message);
  }
  const r = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
    headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': 'rating,userRatingCount,reviews' }
  });
  const d = await r.json();
  if (!r.ok) throw new Error((d.error && d.error.message) || 'Google place details failed.');
  return {
    source: 'places-new',
    classicProblem,
    rating: d.rating ?? null,
    total: d.userRatingCount ?? null,
    reviews: (d.reviews || []).map(v => ({
      authorName: (v.authorAttribution && v.authorAttribution.displayName) || 'Google user',
      authorUrl: (v.authorAttribution && v.authorAttribution.uri) || '',
      photoUrl: (v.authorAttribution && v.authorAttribution.photoUri) || '',
      rating: Number(v.rating) || null,
      text: (v.originalText && v.originalText.text) || (v.text && v.text.text) || '',
      unix: v.publishTime ? Math.floor(Date.parse(v.publishTime) / 1000) : 0
    }))
  };
}

// ---- Google Business Profile (complete review history) ----
// The Places API above only ever returns 5 reviews. Once the listing's
// owner/manager connects their Google account here (one-time OAuth
// consent), the Business Profile API returns every review the listing has
// ever had, and becomes the source for the hourly check. Needs
// GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in Render, and
// Google's approval of the project for Business Profile API access.
// GBP_LOCATION_NAME (e.g. "locations/123...") is optional -- by default it
// picks the listing whose name includes LOCATION.googleListingMatch.
const GBP_TOKEN_KEY = 'google-business-oauth';
const GBP_OAUTH_STATE_PREFIX = 'auth:gbp-oauth-state:';
const GBP_SCOPE = 'https://www.googleapis.com/auth/business.manage';
const GBP_STAR_RATINGS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

function gbpRedirectUri(req) {
  return `https://${req.get('host')}/api/google-business/oauth-callback`;
}
function gbpConfigured() {
  return !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET);
}

async function gbpAccessToken() {
  const raw = await redis.get(GBP_TOKEN_KEY);
  const stored = raw ? JSON.parse(raw) : null;
  if (!stored || !stored.refreshToken) return null;
  if (stored.accessToken && stored.expiresAt && Date.now() < stored.expiresAt - 60 * 1000) return stored.accessToken;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_OAUTH_CLIENT_ID, client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
      refresh_token: stored.refreshToken, grant_type: 'refresh_token'
    })
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`Google sign-in expired or was revoked (${d.error_description || d.error || r.status}) \u2014 reconnect Google Business Profile.`);
  stored.accessToken = d.access_token;
  stored.expiresAt = Date.now() + (Number(d.expires_in) || 3600) * 1000;
  await redis.set(GBP_TOKEN_KEY, JSON.stringify(stored));
  return stored.accessToken;
}

async function gbpGet(url, token) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (d.error && d.error.message) || `HTTP ${r.status}`;
    throw new Error(r.status === 429 || /quota/i.test(msg)
      ? `Google hasn\u2019t approved Business Profile API access for this project yet (${msg}).`
      : msg);
  }
  return d;
}

// Finds the account + listing to read reviews from, remembering it after
// the first lookup.
async function gbpResolveLocation(token, meta) {
  if (meta.gbpAccount && meta.gbpLocation) return { account: meta.gbpAccount, location: meta.gbpLocation };
  const accounts = (await gbpGet('https://mybusinessaccountmanagement.googleapis.com/v1/accounts', token)).accounts || [];
  const wanted = process.env.GBP_LOCATION_NAME || '';
  let fallback = null;
  for (const acct of accounts) {
    let pageToken = '';
    do {
      const d = await gbpGet(`https://mybusinessbusinessinformation.googleapis.com/v1/${acct.name}/locations?readMask=name,title,storefrontAddress&pageSize=100${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`, token);
      for (const loc of (d.locations || [])) {
        const hit = wanted ? loc.name === wanted : (loc.title || '').toLowerCase().includes(LOCATION.googleListingMatch.toLowerCase());
        if (hit) {
          Object.assign(meta, { gbpAccount: acct.name, gbpLocation: loc.name, gbpLocationTitle: loc.title || '' });
          return { account: acct.name, location: loc.name };
        }
        if (!fallback) fallback = { account: acct.name, location: loc.name, title: loc.title || '' };
      }
      pageToken = d.nextPageToken || '';
    } while (pageToken);
  }
  if (!fallback) throw new Error('The connected Google account doesn\u2019t manage any Business Profile listings.');
  Object.assign(meta, { gbpAccount: fallback.account, gbpLocation: fallback.location, gbpLocationTitle: fallback.title });
  return fallback;
}

// The full history on the first run, then just the newest page each hour.
async function gbpFetchReviews(token, meta) {
  const { account, location } = await gbpResolveLocation(token, meta);
  const locationId = location.split('/').pop();
  const out = [];
  let pageToken = '';
  let total = null, rating = null;
  do {
    const d = await gbpGet(`https://mybusiness.googleapis.com/v4/${account}/locations/${locationId}/reviews?pageSize=50&orderBy=updateTime%20desc${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`, token);
    if (total === null) { total = d.totalReviewCount ?? null; rating = d.averageRating ?? null; }
    (d.reviews || []).forEach(v => out.push({
      gbpReviewId: v.reviewId,
      authorName: (v.reviewer && v.reviewer.displayName) || 'Google user',
      authorUrl: '', photoUrl: (v.reviewer && v.reviewer.profilePhotoUrl) || '',
      rating: GBP_STAR_RATINGS[v.starRating] || null,
      text: v.comment || '',
      unix: v.createTime ? Math.floor(Date.parse(v.createTime) / 1000) : 0
    }));
    pageToken = d.nextPageToken || '';
  } while (pageToken && !meta.gbpBackfilledAt);
  meta.gbpBackfilledAt = meta.gbpBackfilledAt || new Date().toISOString();
  return { source: 'business-profile', rating, total, reviews: out };
}

app.get('/api/admin/google-business/auth-url', requireAuth, requireAdmin, async (req, res) => {
  if (!gbpConfigured()) {
    return res.status(400).json({ error: 'GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET need to be added in Render first.' });
  }
  const state = crypto.randomBytes(24).toString('hex');
  await redis.set(GBP_OAUTH_STATE_PREFIX + state, '1', 'EX', 15 * 60);
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: process.env.GOOGLE_OAUTH_CLIENT_ID, redirect_uri: gbpRedirectUri(req), response_type: 'code',
    scope: GBP_SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state
  });
  res.json({ url });
});

app.get('/api/google-business/oauth-callback', async (req, res) => {
  const page = (title, msg) => res.send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;line-height:1.5"><h2>${title}</h2><p>${msg}</p><p>You can close this tab and go back to the dashboard.</p></body>`);
  const { code, state, error } = req.query;
  if (error) return page('Not connected', `Google said: ${String(error).replace(/[<>&]/g, '')}`);
  if (!code || !state || !(await redis.get(GBP_OAUTH_STATE_PREFIX + state))) return page('Not connected', 'This sign-in link expired or was already used \u2014 start again from the Google Reviews tab.');
  await redis.del(GBP_OAUTH_STATE_PREFIX + state);
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code), client_id: process.env.GOOGLE_OAUTH_CLIENT_ID, client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
        redirect_uri: gbpRedirectUri(req), grant_type: 'authorization_code'
      })
    });
    const d = await r.json();
    if (!r.ok || !d.refresh_token) throw new Error(d.error_description || d.error || 'Google didn\u2019t return a long-term sign-in.');
    await redis.set(GBP_TOKEN_KEY, JSON.stringify({
      refreshToken: d.refresh_token, accessToken: d.access_token,
      expiresAt: Date.now() + (Number(d.expires_in) || 3600) * 1000, connectedAt: new Date().toISOString()
    }));
    // Pull the full history right away.
    const metaRaw = await redis.get(GOOGLE_REVIEWS_META_KEY);
    const meta = metaRaw ? JSON.parse(metaRaw) : {};
    delete meta.gbpBackfilledAt; delete meta.gbpAccount; delete meta.gbpLocation;
    await redis.set(GOOGLE_REVIEWS_META_KEY, JSON.stringify(meta));
    refreshGoogleReviews().catch(() => {});
    page('Connected \u2713', 'Google Business Profile is connected. Every review on the listing is being pulled in now \u2014 refresh the Google Reviews tab in a minute.');
  } catch (err) {
    console.error('[google-business] OAuth exchange failed:', err.message);
    page('Not connected', `Google returned an error: ${String(err.message).replace(/[<>&]/g, '')}`);
  }
});

app.post('/api/admin/google-business/disconnect', requireAuth, requireAdmin, async (req, res) => {
  await redis.del(GBP_TOKEN_KEY);
  res.json({ ok: true });
});

let googleReviewsRefreshInFlight = null;
function refreshGoogleReviews() {
  if (googleReviewsRefreshInFlight) return googleReviewsRefreshInFlight;
  googleReviewsRefreshInFlight = (async () => {
    let gbpTokenError = null;
    const apiKey = process.env.GOOGLE_PLACES_API_KEY;
    const gbpToken = gbpConfigured() ? await gbpAccessToken().catch(err => { gbpTokenError = err.message; return null; }) : null;
    if (!apiKey && !gbpToken) return { added: 0, configured: false };
    const [reviewsRaw, metaRaw] = await Promise.all([redis.get(GOOGLE_REVIEWS_KEY), redis.get(GOOGLE_REVIEWS_META_KEY)]);
    const reviews = reviewsRaw ? JSON.parse(reviewsRaw) : [];
    const meta = metaRaw ? JSON.parse(metaRaw) : {};
    try {
      let result = null;
      meta.gbpError = gbpTokenError;
      if (gbpToken) {
        try { result = await gbpFetchReviews(gbpToken, meta); }
        catch (err) {
          // Keep reviews flowing from Places while Business Profile is
          // unavailable (e.g. still waiting on Google's approval).
          meta.gbpError = err.message;
          console.error('[google-business] review fetch failed, using Places instead:', err.message);
        }
      }
      if (!result) {
        if (!apiKey) throw new Error(meta.gbpError || 'No Google review source is available.');
        const placeId = await resolveGooglePlaceId(apiKey, meta);
        result = await fetchGoogleReviewsFromApi(apiKey, placeId);
      } else {
        meta.gbpError = null;
      }
      const byId = new Map(reviews.map(r => [r.id, r]));
      // The same review reaches us from Places and from Business Profile
      // with slightly different details, so a Business Profile review is
      // matched to one already on file by reviewer and time -- keeping its
      // id, and any credit already given for it.
      const norm = n => String(n || '').trim().toLowerCase();
      const findExisting = (v, id) => {
        if (byId.has(id)) return byId.get(id);
        if (v.gbpReviewId) {
          const sameGbp = [...byId.values()].find(r => r.gbpReviewId === v.gbpReviewId);
          if (sameGbp) return sameGbp;
          return [...byId.values()].find(r => !r.gbpReviewId && norm(r.authorName) === norm(v.authorName) &&
            Math.abs(Date.parse(r.publishedAt) / 1000 - v.unix) <= 36 * 60 * 60);
        }
        return null;
      };
      let added = 0;
      result.reviews.forEach(v => {
        if (!v.unix) return;
        const id = googleReviewId(v.authorName, v.unix);
        const normalized = {
          authorName: v.authorName, authorUrl: v.authorUrl, photoUrl: v.photoUrl,
          rating: v.rating, text: v.text,
          publishedAt: new Date(v.unix * 1000).toISOString(),
          date: easternDateFromMs(v.unix * 1000),
          ...(v.gbpReviewId ? { gbpReviewId: v.gbpReviewId } : {})
        };
        const existing = findExisting(v, id);
        if (existing) Object.assign(existing, normalized); // a reviewer can edit their text or stars
        else { byId.set(id, Object.assign({ id }, normalized, { firstSeenAt: new Date().toISOString() })); added++; }
      });
      // The first check ever sets where crediting starts: reviews from the
      // previous week onward, so older reviews already on the listing
      // don't all turn into back pay.
      if (!meta.trackingStartDate) meta.trackingStartDate = easternDateFromMs(Date.now() - 7 * 24 * 60 * 60 * 1000);
      Object.assign(meta, { rating: result.rating, total: result.total, source: result.source, classicProblem: result.classicProblem || null, lastCheckedAt: new Date().toISOString(), lastError: null });
      console.log(`[google-reviews] checked via ${result.source}: ${result.reviews.length} returned, ${added} new, newest posted ${result.reviews.map(v => v.unix).sort((a, b) => b - a).map(u => easternDateFromMs(u * 1000))[0] || 'n/a'}`);
      const merged = [...byId.values()].sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
      await Promise.all([redis.set(GOOGLE_REVIEWS_KEY, JSON.stringify(merged)), redis.set(GOOGLE_REVIEWS_META_KEY, JSON.stringify(meta))]);
      if (added > 0) console.log(`[google-reviews] ${added} new review(s) via ${result.source}`);
      return { added, configured: true };
    } catch (err) {
      console.error('[google-reviews] refresh failed:', err.message);
      Object.assign(meta, { lastCheckedAt: new Date().toISOString(), lastError: err.message });
      await redis.set(GOOGLE_REVIEWS_META_KEY, JSON.stringify(meta));
      throw err;
    }
  })().finally(() => { googleReviewsRefreshInFlight = null; });
  return googleReviewsRefreshInFlight;
}

async function googleReviewsPayload() {
  const [reviewsRaw, metaRaw] = await Promise.all([redis.get(GOOGLE_REVIEWS_KEY), redis.get(GOOGLE_REVIEWS_META_KEY)]);
  const gbpRaw = await redis.get(GBP_TOKEN_KEY);
  const gbp = gbpRaw ? JSON.parse(gbpRaw) : null;
  return {
    configured: !!process.env.GOOGLE_PLACES_API_KEY || !!gbp,
    businessProfile: { available: gbpConfigured(), connected: !!(gbp && gbp.refreshToken), connectedAt: gbp ? gbp.connectedAt : null },
    reviews: reviewsRaw ? JSON.parse(reviewsRaw) : [],
    meta: metaRaw ? JSON.parse(metaRaw) : {}
  };
}

app.get('/api/admin/google-reviews', requireAuth, async (req, res) => {
  try {
    const payload = await googleReviewsPayload();
    // Opportunistic top-up if the hourly check is overdue (e.g. the
    // server was asleep) -- doesn't hold up this response.
    const last = payload.meta.lastCheckedAt ? Date.parse(payload.meta.lastCheckedAt) : 0;
    if (payload.configured && Date.now() - last > GOOGLE_REVIEWS_POLL_MS) refreshGoogleReviews().catch(() => {});
    res.json(payload);
  } catch (err) {
    console.error('Google reviews fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load Google reviews.' });
  }
});

app.post('/api/admin/google-reviews/refresh', requireAuth, async (req, res) => {
  if (!process.env.GOOGLE_PLACES_API_KEY && !(await redis.get(GBP_TOKEN_KEY))) {
    return res.status(400).json({ error: 'Google reviews aren\u2019t connected yet \u2014 GOOGLE_PLACES_API_KEY needs to be added in Render.' });
  }
  try {
    const result = await refreshGoogleReviews();
    res.json(Object.assign(await googleReviewsPayload(), { added: result.added }));
  } catch (err) {
    res.status(502).json({ error: `Google returned an error: ${err.message}` });
  }
});

setTimeout(() => refreshGoogleReviews().catch(() => {}), 20 * 1000);
setInterval(() => refreshGoogleReviews().catch(() => {}), GOOGLE_REVIEWS_POLL_MS);

// ============ Materials: Balance Due Override PIN ============
// Kept out of the general settings-app-config blob (and its requireAuth-only
// GET) on purpose -- the PIN value itself should never reach the frontend
// in plaintext, even to an authenticated non-admin user viewing settings.
// Only whether a PIN is currently set is exposed; verification happens
// entirely server-side.
const MATERIALS_OVERRIDE_PIN_KEY = 'settings-materials-override-pin';

app.get('/api/admin/override-pin-status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const pin = await redis.get(MATERIALS_OVERRIDE_PIN_KEY);
    res.json({ isSet: !!pin });
  } catch (err) {
    console.error('Override PIN status check failed:', err.message);
    res.status(500).json({ error: 'Could not check PIN status.' });
  }
});

app.post('/api/admin/override-pin', requireAuth, requireAdmin, async (req, res) => {
  const { pin } = req.body || {};
  if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) {
    return res.status(400).json({ error: 'PIN must be exactly 4 digits.' });
  }
  try {
    await redis.set(MATERIALS_OVERRIDE_PIN_KEY, pin);
    res.json({ ok: true });
  } catch (err) {
    console.error('Save override PIN failed:', err.message);
    res.status(500).json({ error: 'Could not save PIN.' });
  }
});

app.post('/api/verify-override-pin', requireAuth, async (req, res) => {
  const { pin } = req.body || {};
  if (typeof pin !== 'string') {
    return res.status(400).json({ error: 'PIN is required.' });
  }
  try {
    const savedPin = await redis.get(MATERIALS_OVERRIDE_PIN_KEY);
    if (!savedPin) {
      return res.status(400).json({ error: 'No override PIN has been set up yet \u2014 ask an administrator to set one in Settings.' });
    }
    res.json({ valid: pin === savedPin });
  } catch (err) {
    console.error('Verify override PIN failed:', err.message);
    res.status(500).json({ error: 'Could not verify PIN.' });
  }
});

// Inventory Management: set the target profit margin. Any signed-in user
// can do this, but only with the Administrator Override PIN (checked here,
// on the server).
app.post('/api/materials/profit-margin', requireAuth, async (req, res) => {
  const { pin, pct } = req.body || {};
  const margin = Number(pct);
  if (typeof pin !== 'string' || !pin) return res.status(400).json({ error: 'PIN is required.' });
  if (!(margin >= 0 && margin < 95)) return res.status(400).json({ error: 'Enter a profit margin from 0 to 94%.' });
  try {
    const savedPin = await redis.get(MATERIALS_OVERRIDE_PIN_KEY);
    if (!savedPin) return res.status(400).json({ error: 'No override PIN has been set up yet.' });
    if (pin !== savedPin) return res.status(403).json({ error: 'Incorrect PIN.' });
    const current = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
    current.materials.profitMarginPct = Math.round(margin * 10) / 10;
    await redis.set(APP_SETTINGS_KEY, JSON.stringify(current));
    console.log(`[inventory] profit margin set to ${current.materials.profitMarginPct}% by ${req.userEmail || 'unknown'}`);
    res.json({ ok: true, profitMarginPct: current.materials.profitMarginPct });
  } catch (err) {
    console.error('Profit margin save failed:', err.message);
    res.status(500).json({ error: 'Could not save.' });
  }
});

// ============ Completed Paperwork: Client Invoice Extraction ============
// Reads the Balance Due and billed material line items off a HunkWare
// completed invoice -- the "concrete source of truth" for both the payment
// reconciliation gate and the materials-billed reconciliation, replacing
// manual entry when available.
// Step 1 of a two-step extraction: identify which pages (if any) are a
// genuine invoice/receipt BEFORE extracting any dollar figures. The actual
// figure-extraction call (below) then only ever sees those specific pages
// -- removing work order/contract/estimate pages from its context entirely,
// rather than just instructing it to ignore them, since instruction alone
// proved insufficient to stop it pulling a real number from the wrong page.
const IDENTIFY_INVOICE_PAGES_TOOL = {
  name: 'identify_invoice_pages',
  description: 'Identify which pages of this multi-page document, if any, are a genuine invoice or receipt, as opposed to a work order, contract, estimate, or signature page.',
  input_schema: {
    type: 'object',
    properties: {
      invoicePageIndices: {
        type: 'array',
        items: { type: 'integer' },
        description: '0-indexed page numbers (matching the order pages were provided, first page is 0) that are a genuine HunkWare invoice or receipt page -- has a Balance Due, Subtotal, or Tax line explicitly printed and labeled as such on that specific page. A work order, contract, estimate, or signature page is NOT an invoice, even if it shows a dollar total. Empty array if no such page exists anywhere in the document.'
      },
      jobType: { type: 'string', enum: ['move', 'movelabor', 'longdistance'], description: 'If any page is a work order showing a job type, report it: a full move ("move"), labor-only ("movelabor"), or long distance ("longdistance"). If the document contains work orders for more than one job number, report the type for the specific job number given in the prompt, not any other job that happens to appear. Omit this field entirely if no work order page with this info is present.' },
      originAddress: { type: 'string', description: 'If any page is a work order showing a "FROM" / Origin Address field, report it exactly as printed. If the document contains work orders for more than one job number, report the address for the specific job number given in the prompt, not any other job that happens to appear. Omit this field entirely if no such page is present.' }
    },
    required: ['invoicePageIndices']
  }
};

// Shared grounding utilities -- proven across the invoice extraction work,
// reused by any endpoint that needs to verify a model-claimed dollar figure
// actually has a basis in the real document rather than trusting it outright.
//
// Layer 1: a claimed dollar figure is only trusted if its quoted "as
// printed" line actually contains the right keyword AND a dollar amount
// that numerically matches (within rounding) what was reported -- catches
// an internally inconsistent fabrication.
//
// Numbers are matched with an OPTIONAL decimal part: some documents always
// print cents ("$3,993.23"), but others (e.g. Fathom-style management
// reports) print whole dollars with no decimal point at all ("$182") for
// every figure, cents or not. Requiring a decimal previously meant every
// single figure on that second document type silently failed to ground,
// regardless of how correct the reading was.
// Some documents' text comes through with spaces inside numbers --
// "$ 0 . 88", "$ 1 , 250 . 00" -- which would otherwise be read as separate
// numbers (0 and 88). Close those gaps before comparing amounts.
function closeUpSpacedNumbers(str) {
  return String(str || '')
    .replace(/\$\s+(?=\d)/g, '$')
    .replace(/(\d)\s*\.\s*(\d)/g, '$1.$2')
    .replace(/(\d)\s*,\s*(\d{3})(?!\d)/g, '$1,$2');
}
function validateAgainstQuote(amount, quotedLine, keyword) {
  const amt = Number(amount) || 0;
  if (amt <= 0) return amt;
  const quote = closeUpSpacedNumbers(quotedLine).trim();
  if (!quote) return 0;
  if (!new RegExp(keyword, 'i').test(quote)) return 0;
  const numbersInQuote = (quote.match(/[\d,]+(?:\.\d{1,2})?/g) || []).map(s => parseFloat(s.replace(/,/g, '')));
  const matchesReportedAmount = numbersInQuote.some(n => Math.abs(n - amt) < 0.01);
  return matchesReportedAmount ? amt : 0;
}

// Layer 2 (only possible in text mode, and much stronger): search the
// server's OWN independently-extracted text for the claimed dollar amount
// appearing near the relevant keyword -- not just checking the model's
// self-reported quote for internal consistency, but verifying against
// ground truth the model never got to author. Catches a figure that has
// zero basis anywhere on the real document at all, which a self-consistency
// check alone cannot. sourceText must already be lowercased, whitespace-
// collapsed, and comma-stripped (comma-stripping matters: a printed
// "$3,993.23" would otherwise never match amt.toFixed(2)'s comma-free
// "3993.23", silently rejecting every real amount of $1,000 or more).
//
// Tries both a cents-formatted search ("182.00") and, when the amount is a
// whole number, a plain whole-dollar search ("182") too -- some documents
// never print cents at all. The whole-number search uses word boundaries
// so it can never match as a false substring inside a larger number (e.g.
// "182" must never match inside "1820.00").
//
// Checks EVERY occurrence of the amount in the text, not just the first --
// a P&L can print the identical figure on several consecutive lines under
// different labels (e.g. "Earnings Before Tax $182", "Earnings After Tax
// $182", "Net Income $182" all in a row when nothing further adjusts the
// number between them). Stopping at the first occurrence risks landing on
// the wrong line and never reaching the correct one just below it.
function verifyAgainstSourceText(sourceText, amount, keyword) {
  const amt = Number(amount) || 0;
  if (amt <= 0) return amt;
  sourceText = closeUpSpacedNumbers(sourceText).replace(/,/g, '');
  const candidates = [amt.toFixed(2)];
  if (Number.isInteger(amt)) candidates.push(String(amt));
  for (const amountStr of candidates) {
    const escaped = amountStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp('\\b' + escaped + '\\b', 'g');
    let match;
    while ((match = regex.exec(sourceText)) !== null) {
      const idx = match.index;
      // Asymmetric on purpose: a label always precedes its value in every
      // document type seen so far, so 40 chars behind covers a real label
      // reliably, while only 15 chars ahead avoids reaching past this
      // row's own trailing text (a percentage, a stray character) into
      // the START of the NEXT row -- which matters when a short sub-total
      // row sits immediately before the row actually wanted (e.g. "Total
      // Other Equity $121,566 Total Equity $69,255"): a wide "after"
      // window let the wrong amount's search pick up the next row's
      // correctly-labeled text and falsely pass.
      const window = sourceText.slice(Math.max(0, idx - 40), idx + 15);
      if (new RegExp(keyword, 'i').test(window)) return amt;
    }
  }
  return 0; // the claimed amount doesn't appear anywhere in the real text with the keyword nearby, in any occurrence
}

// A fixed, shared vocabulary of field meanings that repeat across hiring
// documents -- letting a value entered once (or known up front, like the
// candidate's name) carry across every document that needs it, instead of
// a new hire retyping their name and SSN on all eleven forms. null means
// the field is genuinely specific to that one document.
const HIRING_CANONICAL_FIELD_KEYS = [
  'employee_full_name', 'employee_first_name', 'employee_last_name',
  'employee_address', 'employee_city', 'employee_state', 'employee_zip',
  'employee_phone', 'employee_email', 'employee_dob',
  'ssn', 'bank_name', 'account_number', 'routing_number', 'account_type',
  'today_date', 'start_date', 'starting_pay', 'position_title', 'work_location'
];
const HIRING_SENSITIVE_FIELD_TYPES = new Set(['ssn', 'account_number', 'routing_number']);

const EXTRACT_HIRING_DOCUMENT_FIELDS_TOOL = {
  name: 'extract_hiring_document_fields',
  description: 'Identify every blank a new hire must personally fill in on this onboarding document (not fields an employer/HR person fills in, like Form I-9 Section 2), plus whether the new hire needs to sign it.',
  input_schema: {
    type: 'object',
    properties: {
      requiresSignature: { type: 'boolean', description: 'True if this document has a line for the new hire (not the employer) to sign and/or date as their own acknowledgment/signature.' },
      fields: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', description: 'A short, human-readable label for this blank, as a new hire would understand it, e.g. "Routing Number", "Apartment/Unit Number". Do not include the word "blank" or field numbering from the form.' },
            type: { type: 'string', enum: ['text', 'ssn', 'routing_number', 'account_number', 'date', 'phone', 'email', 'address', 'checkbox', 'number', 'select'], description: 'The kind of input this is. Use ssn/routing_number/account_number specifically for those exact values (not just anything numeric) so they can be masked correctly. Use select whenever the form asks the new hire to pick exactly ONE option from a set of choices (a checkbox group, a lettered/numbered list of statuses, or an explicit "choose one" instruction) -- e.g. citizenship/immigration status, tax filing status, a marital-status letter code. Use checkbox only for a single, independent yes/no box (e.g. "check here if..."), never for one option within a group of mutually-exclusive choices -- that whole group is one select field, not several checkboxes.' },
            options: { type: 'array', items: { type: 'string' }, description: 'Required when type is select, omitted otherwise. Every choice exactly as printed on the form, in the same order, e.g. ["A citizen of the United States", "A noncitizen national of the United States", "A lawful permanent resident", "A noncitizen authorized to work"]. Keep each option\u2019s own wording intact rather than summarizing it, since a new hire needs to recognize which one matches their situation.' },
            canonicalKey: { type: ['string', 'null'], enum: [...HIRING_CANONICAL_FIELD_KEYS, null], description: 'If this blank means the same thing as one of the canonical keys (the new hire\u2019s own name, address, SSN, bank info, etc.), the matching key -- so a value entered once can fill the same blank on other documents. null if this blank is specific to this one document only (e.g. a document-specific checkbox or a value only this form asks for). A select field is almost always document-specific (null) -- different forms rarely share the exact same set of options.' },
            required: { type: 'boolean', description: 'True unless the form itself marks this as optional/conditional (e.g. "if any").' }
          },
          required: ['label', 'type', 'required']
        },
        description: 'Every blank the new hire (not the employer) must fill in. Do not include employer-only sections (e.g. Form I-9 Section 2, "Employer Review and Verification"), the document title, or purely informational text. Do not include a field for the new hire\u2019s signature itself -- that is covered by requiresSignature, not a field.'
      }
    },
    required: ['requiresSignature', 'fields']
  }
};

const EXTRACT_CLIENT_INVOICE_TOOL = {
  name: 'extract_client_invoice',
  description: 'Extract the balance due, total sale, tax, and billed line items from a HunkWare completed job invoice or receipt page specifically -- never from a work order, contract, or estimate page, even if one is included alongside it.',
  input_schema: {
    type: 'object',
    properties: {
      invoicePageFound: { type: 'boolean', description: 'True only if at least one of the provided pages is clearly a HunkWare invoice or receipt (has a Balance Due, Subtotal, or Tax line explicitly printed and labeled as such). False if the provided pages are only a work order, contract, estimate, or signature page with no actual invoice/receipt page present. All the dollar fields below must be 0 and confident must be false when this is false.' },
      // Travel fields deliberately sit up front, ahead of the line-item
      // rules: as the last field the model sometimes skipped it entirely,
      // and the line-item rules' "never include fees" wording was bleeding
      // into this separate question.
      hasTravelLineItem: { type: 'boolean', description: 'True if ANY billed line anywhere on the invoice has a description containing the word "travel" (case-insensitive) -- e.g. "Travel Fee", "Truck and Travel Fee", "Travel Time". This is a separate question from lineItems below: fee and labor lines that are excluded from lineItems still count here. False only if no such line exists, or if invoicePageFound is false.' },
      travelLineAsPrinted: { type: 'string', description: 'The complete text of the travel line found above, exactly as printed, e.g. "Truck and Travel Fee    $149.00". Literal transcription only. Empty string if hasTravelLineItem is false.' },
      balanceDue: { type: 'number', description: 'The Balance Due amount, in dollars, but ONLY if read directly from a line explicitly labeled "Balance Due" on a genuine invoice/receipt page. Never estimate, calculate, or infer this. Report 0 if invoicePageFound is false, or if the invoice shows the balance is fully paid.' },
      totalSale: { type: 'number', description: 'The Total Sale / Subtotal amount, in dollars, but ONLY if read directly from a line explicitly labeled "Total Sale", "Subtotal", or "Product Total" on a genuine invoice/receipt page. Never estimate, calculate, or infer this -- and never pull this from a work order\u2019s estimated total or an unrelated dollar figure elsewhere on the page. Report 0 if invoicePageFound is false, or if totalSaleLineAsPrinted is empty.' },
      totalSaleLineAsPrinted: { type: 'string', description: 'The complete text of the line showing the Total Sale/Subtotal/Product Total, exactly as printed, e.g. "Subtotal    $412.00" or "Product Total    $753.25". This must be a literal transcription of text visible on the page -- copy it, do not summarize or compute it. Leave as an empty string if no such line exists; in that case totalSale must be 0.' },
      tax: { type: 'number', description: 'The Tax amount, in dollars, but ONLY if read directly from a line explicitly labeled "Tax" or "Sales Tax" on a genuine invoice/receipt page. Never estimate, calculate, or infer this from any other number on the page or on a different page. Report 0 if invoicePageFound is false, if the invoice explicitly shows no tax was charged, or if taxLineAsPrinted is empty.' },
      taxLineAsPrinted: { type: 'string', description: 'The complete text of the line showing the Tax amount, exactly as printed, e.g. "Tax    $0.00" or "Sales Tax  $12.00". This must be a literal transcription of text visible on the page -- copy it, do not summarize or compute it. Leave as an empty string if no line explicitly labeled Tax/Sales Tax exists anywhere on the page; in that case tax must be 0.' },
      lineItems: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            description: { type: 'string', description: 'The line item description exactly as printed, e.g. "Small Box", "Shrink Wrap".' },
            quantity: { type: 'number', description: 'The quantity billed for this line.' },
            lineTotal: { type: 'number', description: 'The dollar amount billed to the client for this specific line (quantity x rate, or however it is totaled on the invoice), read directly from that line. Never estimate, calculate, or infer this from a unit rate -- read the printed line total itself. Report 0 if lineTotalAsPrinted is empty.' },
            lineTotalAsPrinted: { type: 'string', description: 'The complete text of this specific line exactly as printed, including its dollar amount, e.g. "TV Crate    $50.00    3    $150.00". This must be a literal transcription of text visible on the page. Leave as an empty string if the line has no legible dollar amount; in that case lineTotal must be 0.' }
          },
          required: ['description', 'quantity']
        },
        description: 'Every billed line item that looks like a packing/moving material or physical good (boxes, tape, wrap, crates, etc.) -- not labor, mileage, or other service fees. Include unusual or one-off items too (e.g. "TV Crate", "Wardrobe Box") even if they look uncommon -- do not skip a line just because it seems unfamiliar. Empty array if invoicePageFound is false.'
      },
      confident: { type: 'boolean', description: 'True only if invoicePageFound is true AND the Balance Due, Total Sale, and Tax lines were all read clearly and unambiguously from that genuine invoice/receipt page. False otherwise, including whenever invoicePageFound is false.' }
    },
    required: ['invoicePageFound', 'hasTravelLineItem', 'travelLineAsPrinted', 'balanceDue', 'lineItems', 'confident']
  }
};

app.post('/api/admin/extract-client-invoice', requireAuth, async (req, res) => {
  const { images, pageTexts, jobNumber, materialsNicknames } = req.body || {};
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'At least one image is required.' });
  }
  if (images.length > 80) {
    return res.status(400).json({ error: 'Please split this into invoices of 80 pages or fewer.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Invoice extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Extraction is not configured on the server yet.' });
  }

  try {
    const reqId = Math.random().toString(36).slice(2, 8);
    const imageBlocks = images.map(dataUri => {
      const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(dataUri || '');
      if (!match) return null;
      return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
    }).filter(Boolean);
    if (imageBlocks.length === 0) {
      return res.status(400).json({ error: 'No valid images were provided.' });
    }

    // A real text layer (from a machine-generated PDF, as opposed to a
    // scanned image with nothing embedded) lets the AI read exact
    // characters instead of visually guessing at them, and lets the server
    // independently verify any claimed figure against ground-truth text it
    // extracted itself. Falls back to image/vision mode when there's no
    // usable text (e.g. a photographed paper document).
    const texts = Array.isArray(pageTexts) ? pageTexts.map(t => (typeof t === 'string' ? t : '')) : [];
    const combinedTextLength = texts.reduce((sum, t) => sum + t.length, 0);
    const hasUsableText = texts.length === imageBlocks.length && combinedTextLength > 50;
    console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] start: pages=${imageBlocks.length} pageTextsProvided=${texts.length} combinedTextLength=${combinedTextLength} mode=${hasUsableText ? 'TEXT' : 'VISION'}`);
    if (hasUsableText) {
      texts.forEach((t, i) => console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] page ${i} text (${t.length} chars): ${t.slice(0, 500).replace(/\n/g, ' | ')}`));
    }

    function pageContentBlocks(indices) {
      if (hasUsableText) {
        return [{ type: 'text', text: indices.map(i => `--- PAGE ${i} ---\n${texts[i]}`).join('\n\n') }];
      }
      return indices.map(i => imageBlocks[i]);
    }

    async function callClaude(tools, toolName, content) {
      const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 2048,
          tools,
          tool_choice: { type: 'tool', name: toolName },
          messages: [{ role: 'user', content }]
        })
      });
      if (!anthropicRes.ok) {
        const errBody = await anthropicRes.text().catch(() => '');
        console.error('Client invoice extraction call failed:', anthropicRes.status, errBody);
        let detail = '';
        try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
        const err = new Error(`Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}`);
        err.status = 502;
        throw err;
      }
      const data = await anthropicRes.json();
      const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === toolName);
      if (!toolUseBlock) {
        console.error(`Client invoice extraction: no ${toolName} tool_use block. stop_reason=`, data.stop_reason);
        const err = new Error('Could not read a structured response from the extraction service.');
        err.status = 502;
        throw err;
      }
      return toolUseBlock.input || {};
    }

    const allIndices = imageBlocks.map((_, i) => i);

    // Step 1: classify which pages (if any) are a genuine invoice, and pull
    // job type / origin address from any work order page found -- BEFORE
    // any dollar figure is extracted.
    const classification = await callClaude([IDENTIFY_INVOICE_PAGES_TOOL], 'identify_invoice_pages', [
      ...pageContentBlocks(allIndices),
      { type: 'text', text: `These are ${imageBlocks.length} page(s) from a moving/junk removal job's paperwork -- this may be ONLY the invoice, or it may be the invoice merged together with the job's work order, contract, and signature pages.${hasUsableText ? ' Each page\u2019s text is labeled "--- PAGE n ---" above, using the same 0-indexed page numbers you should report.' : ''} Identify exactly which page(s), if any, are a genuine HunkWare invoice or receipt (has Balance Due / Subtotal / Tax lines explicitly printed and labeled on that specific page). A work order, contract, or estimate page is NOT an invoice, even if it shows a dollar total -- do not include those page numbers.${jobNumber ? ` The specific job you are looking for is Job ${jobNumber} -- if the document contains paperwork for more than one job (a merged multi-job packet), only report the job type and Origin Address that are printed alongside Job ${jobNumber} specifically, not any other job number that happens to appear.` : ''} Separately, if a work order page is present, report the job type and Origin Address ("FROM") shown on it.` }
    ]);
    console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] step1 classification: ${JSON.stringify(classification)}`);
    const invoicePageIndices = (Array.isArray(classification.invoicePageIndices) ? classification.invoicePageIndices : [])
      .filter(i => Number.isInteger(i) && i >= 0 && i < imageBlocks.length);

    const baseResult = {
      jobType: classification.jobType,
      originAddress: classification.originAddress
    };

    if (invoicePageIndices.length === 0) {
      // No genuine invoice page found -- nothing to extract, and no second
      // call needed. jobType/originAddress from step 1 still carry through,
      // since those can come from a work order page even with no invoice.
      console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] no invoice page found -- returning early with all-zero financials`);
      return res.json({ ...baseResult, invoicePageFound: false, balanceDue: 0, totalSale: 0, tax: 0, lineItems: [], confident: false, hasTravelLineItem: false });
    }

    // Step 2: extract financial figures using ONLY the pages step 1
    // classified as a genuine invoice -- the model literally cannot see
    // (let alone pull a number from) any work order/estimate page here,
    // rather than just being told to ignore pages it can still see.
    const validNicknames = Array.isArray(materialsNicknames)
      ? materialsNicknames.map(n => (typeof n === 'string' ? n.trim() : '')).filter(Boolean)
      : [];
    const lineItemInstruction = validNicknames.length > 0
      ? `For line items, ONLY look for and report items whose description matches one of these exact names from the materials catalog: ${validNicknames.map(n => `"${n}"`).join(', ')}. Do not report ANY other billed item, even if it looks like a physical good -- labor, hourly rates, truckload/shipping charges, fees, discounts, tips, and anything else not on this list must never appear in lineItems, regardless of how it's labeled on the invoice.`
      : `Find every billed line item that represents a physical good sold -- not labor, mileage, or other service fees.`;
    const extraction = await callClaude([EXTRACT_CLIENT_INVOICE_TOOL], 'extract_client_invoice', [
      ...pageContentBlocks(invoicePageIndices),
      { type: 'text', text: `${hasUsableText ? 'This is the exact text from' : 'These are'} the page(s) already confirmed to be a genuine HunkWare invoice/receipt for this job. FIRST, before anything else: check every billed line on the invoice -- fees, labor, and service charges included -- for one whose description contains the word "travel" (e.g. "Travel Fee", "Truck and Travel Fee"). Report that in hasTravelLineItem and copy that line word for word into travelLineAsPrinted. The line-item rules that follow do NOT apply to this travel check. THEN: find the Balance Due amount, the Total Sale/Subtotal/Product Total amount, and the Tax amount. ${lineItemInstruction} For each reported line item, include the exact dollar amount billed for it, since that is what was actually charged to the client and is what matters for sales tax, not any catalog or cost price. Before reporting the Total Sale, Tax, and each line item's dollar amount, transcribe the exact line each was read from, word for word, in totalSaleLineAsPrinted, taxLineAsPrinted, and lineTotalAsPrinted -- if you can't point to a specific printed line for one of them, report that figure as 0 and leave its "as printed" field blank rather than guessing.` }
    ]);
    console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] step2 RAW extraction (before any validation): tax=${extraction.tax} taxLineAsPrinted=${JSON.stringify(extraction.taxLineAsPrinted)} totalSale=${extraction.totalSale} totalSaleLineAsPrinted=${JSON.stringify(extraction.totalSaleLineAsPrinted)} balanceDue=${extraction.balanceDue} lineItems=${JSON.stringify(extraction.lineItems)}`);

    // The invoice reading should only ever look for items that are
    // actually in the materials catalog -- everything else (labor,
    // shipping/truckload charges, fees, discounts, tips, and anything
    // else) is excluded from Total Sales, no matter how it's labeled on
    // the invoice. The prompt above already scopes the model's search to
    // this closed list, but this is the authoritative, guaranteed check:
    // hard-filter to only descriptions that exactly match a real
    // materials Nickname, rather than trusting the model's judgment about
    // what "looks like" a good.
    if (Array.isArray(extraction.lineItems)) {
      const before = extraction.lineItems.length;
      if (validNicknames.length > 0) {
        const nicknameSet = new Set(validNicknames.map(n => n.toLowerCase()));
        extraction.lineItems = extraction.lineItems.filter(li => nicknameSet.has((li.description || '').trim().toLowerCase()));
      } else {
        // No materials catalog was provided at all -- fall back to a
        // pattern-based exclusion of obvious non-goods lines as a
        // last-resort safety net, rather than trusting every line item.
        const NON_GOODS_PATTERN = /per\s*hour|\bhour(s)?\b|\bhunk(s)?\b|\blabor\b|\btravel\b|mileage|\bfee\b|\btruck(load)?\b/i;
        extraction.lineItems = extraction.lineItems.filter(li => !NON_GOODS_PATTERN.test(li.description || ''));
      }
      if (extraction.lineItems.length !== before) {
        console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] step2b filtered out ${before - extraction.lineItems.length} line item(s) not in the materials catalog`);
      }
    }

    // Server-side validation, Layer 1: see the shared validateAgainstQuote
    // utility near the top of this file.
    const taxAfterLayer1 = validateAgainstQuote(extraction.tax, extraction.taxLineAsPrinted, 'tax');
    const totalSaleAfterLayer1 = validateAgainstQuote(extraction.totalSale, extraction.totalSaleLineAsPrinted, 'sub\\s*total|total\\s*sale|product\\s*total');
    console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] step3 after layer 1 (quote self-consistency): tax ${extraction.tax} -> ${taxAfterLayer1}${extraction.tax !== taxAfterLayer1 ? ' REJECTED' : ''}, totalSale ${extraction.totalSale} -> ${totalSaleAfterLayer1}${extraction.totalSale !== totalSaleAfterLayer1 ? ' REJECTED' : ''}`);
    extraction.tax = taxAfterLayer1;
    extraction.totalSale = totalSaleAfterLayer1;

    // Same layer-1 grounding, applied per line item: a claimed lineTotal is
    // only trusted if its own quoted line actually mentions that specific
    // item (by description) AND contains a dollar figure matching what was
    // reported. This is what Total Sales is actually built from now, since
    // the Materials catalog price is the vendor cost, not what was billed.
    if (Array.isArray(extraction.lineItems)) {
      extraction.lineItems = extraction.lineItems.map(li => {
        const descKeyword = (li.description || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const lineTotalAfterLayer1 = descKeyword ? validateAgainstQuote(li.lineTotal, li.lineTotalAsPrinted, descKeyword) : 0;
        return { ...li, lineTotal: lineTotalAfterLayer1 };
      });
      console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] step3b line items after layer 1: ${JSON.stringify(extraction.lineItems.map(li => ({ description: li.description, lineTotal: li.lineTotal })))}`);
    }

    // Layer 2 (only possible in text mode, and much stronger): search the
    // server's OWN independently-extracted text for the claimed dollar
    // amount appearing near the relevant keyword -- not just checking the
    // model's self-reported quote for internal consistency, but verifying
    // against ground truth the model never got to author. Catches a figure
    // that has zero basis anywhere on the real document at all, which a
    // self-consistency check alone cannot.
    if (hasUsableText) {
      const invoiceText = invoicePageIndices.map(i => texts[i]).join(' ').toLowerCase().replace(/\s+/g, ' ').replace(/,/g, '');
      // Server-side validation, Layer 2: see the shared verifyAgainstSourceText
      // utility near the top of this file.
      const taxAfterLayer2 = verifyAgainstSourceText(invoiceText, extraction.tax, 'tax');
      const totalSaleAfterLayer2 = verifyAgainstSourceText(invoiceText, extraction.totalSale, 'sub\\s*total|total\\s*sale|product\\s*total');
      console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] step4 after layer 2 (ground-truth text search): tax ${extraction.tax} -> ${taxAfterLayer2}${extraction.tax !== taxAfterLayer2 ? ' REJECTED' : ''}, totalSale ${extraction.totalSale} -> ${totalSaleAfterLayer2}${extraction.totalSale !== totalSaleAfterLayer2 ? ' REJECTED' : ''}`);
      extraction.tax = taxAfterLayer2;
      extraction.totalSale = totalSaleAfterLayer2;

      if (Array.isArray(extraction.lineItems)) {
        extraction.lineItems = extraction.lineItems.map(li => {
          const descKeyword = (li.description || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const lineTotalAfterLayer2 = descKeyword ? verifyAgainstSourceText(invoiceText, li.lineTotal, descKeyword) : 0;
          return { ...li, lineTotal: lineTotalAfterLayer2 };
        });
        console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] step4b line items after layer 2: ${JSON.stringify(extraction.lineItems.map(li => ({ description: li.description, lineTotal: li.lineTotal })))}`);
      }
    }

    // The model occasionally omits the confident field from its tool_use
    // response entirely, even though the schema marks it required. That's
    // a model quirk, not a real signal of low confidence -- and the two
    // grounding layers above have already independently verified every
    // dollar figure against the actual printed text, zeroing out anything
    // that didn't check out. So a missing field defaults to true rather
    // than discarding an otherwise well-grounded extraction; an explicit
    // confident:false from the model is still respected as-is.
    if (extraction.confident === undefined) extraction.confident = true;
    // Travel line: decided from the document itself wherever possible,
    // not from the model's yes/no alone. In text mode the invoice pages'
    // own extracted text is ground truth -- if "travel" is printed on an
    // invoice page the line is there, whatever the model answered, and if
    // it isn't printed the model can't have seen it either. In vision mode
    // there is no ground-truth text, so the model's answer is accepted if
    // it said true OR transcribed a line that actually contains "travel".
    // An omitted answer still counts as not confirmed.
    const TRAVEL_WORD = /\btravel\b/i;
    const modelTravelAnswer = extraction.hasTravelLineItem;
    const quotedTravel = TRAVEL_WORD.test(extraction.travelLineAsPrinted || '');
    if (hasUsableText) {
      extraction.hasTravelLineItem = TRAVEL_WORD.test(invoicePageIndices.map(i => texts[i]).join(' '));
      extraction.travelCheckSource = 'text';
      // Some invoice PDFs come through with the services table missing from
      // their text. Before calling the line missing, look at the page images.
      if (!extraction.hasTravelLineItem && imageBlocks.length) {
        try {
          const look = await callClaude([{ name: 'report_travel_line', description: 'Whether the invoice shows a travel line.',
            input_schema: { type: 'object', properties: {
              hasTravelLine: { type: 'boolean', description: 'True only if a billed line item on the invoice has the word "travel" in its description (e.g. "Truck and Travel Fee").' },
              lineAsPrinted: { type: 'string', description: 'That line exactly as printed, or empty.' } }, required: ['hasTravelLine', 'lineAsPrinted'] } }],
            'report_travel_line', [ ...invoicePageIndices.map(i => imageBlocks[i]), { type: 'text', text: 'Look at the billed line items on this invoice. Is there a line whose description contains the word "travel" (for example "Truck and Travel Fee")? Copy it exactly as printed.' } ]);
          if (look && look.hasTravelLine === true && TRAVEL_WORD.test(look.lineAsPrinted || '')) {
            extraction.hasTravelLineItem = true; extraction.travelLineAsPrinted = look.lineAsPrinted; extraction.travelCheckSource = 'text+image';
          }
        } catch (err) { console.log(`[TAX-EXTRACT ${reqId}] travel image check failed: ${err.message}`); }
      }
    } else {
      extraction.hasTravelLineItem = modelTravelAnswer === true || quotedTravel;
      extraction.travelCheckSource = 'vision';
    }
    console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] travel check (${extraction.travelCheckSource}): model=${modelTravelAnswer === undefined ? 'OMITTED' : modelTravelAnswer} quoted=${JSON.stringify(extraction.travelLineAsPrinted || '')} -> ${extraction.hasTravelLineItem}`);

    console.log(`[TAX-EXTRACT ${reqId} job=${jobNumber || "unknown"}] FINAL result: ${JSON.stringify({ ...baseResult, invoicePageFound: true, ...extraction })}`);
    res.json({ ...baseResult, invoicePageFound: true, ...extraction });
  } catch (err) {
    console.error('Client invoice extraction failed:', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : ('Extraction failed: ' + err.message) });
  }
});

// ============ Hiring: Document Field Extraction ============
// Accepts either a PDF (sent to Claude natively as a document block, which
// reads both a real text layer and a scanned/flat PDF) or plain text
// (for docx files, which aren't a Claude-native document type -- the
// frontend extracts their text client-side via mammoth.js first).
app.post('/api/admin/hiring/extract-fields', requireAuth, async (req, res) => {
  const { pdfBase64, text, fileName } = req.body || {};
  if (!pdfBase64 && !text) {
    return res.status(400).json({ error: 'Provide either pdfBase64 or text.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Hiring field extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Extraction is not configured on the server yet.' });
  }
  try {
    const content = pdfBase64
      ? [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 } }]
      : [{ type: 'text', text }];
    content.push({ type: 'text', text: `This is an onboarding document${fileName ? ` named "${fileName}"` : ''} a new hire at a moving/junk removal company must fill in and, if applicable, sign. Identify every blank the new hire themself must fill in, and whether they need to sign it.` });

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 4096,
        tools: [EXTRACT_HIRING_DOCUMENT_FIELDS_TOOL],
        tool_choice: { type: 'tool', name: 'extract_hiring_document_fields' },
        messages: [{ role: 'user', content }]
      })
    });
    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('Hiring field extraction call failed:', anthropicRes.status, errBody);
      let detail = '';
      try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
      return res.status(502).json({ error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` });
    }
    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_hiring_document_fields');
    if (!toolUseBlock) {
      console.error('Hiring field extraction: no tool_use block. stop_reason=', data.stop_reason);
      return res.status(502).json({ error: 'Could not read a structured response from the extraction service.' });
    }
    const result = toolUseBlock.input || {};
    // Belt-and-suspenders: never trust the model's type/canonicalKey pairing
    // blindly for the sensitive types -- if it labels something ssn/
    // account_number/routing_number but hands it a non-matching or missing
    // canonical key, correct the canonical key so downstream masking still
    // applies correctly regardless of the model's own consistency.
    const TYPE_TO_CANONICAL = { ssn: 'ssn', account_number: 'account_number', routing_number: 'routing_number' };
    const fields = (Array.isArray(result.fields) ? result.fields : []).map((f, i) => {
      const fixedCanonical = TYPE_TO_CANONICAL[f.type] || f.canonicalKey || null;
      const cleanOptions = Array.isArray(f.options)
        ? f.options.map(o => String(o || '').slice(0, 300)).filter(Boolean).slice(0, 20)
        : [];
      // A select field with no usable options is broken, not a dropdown
      // worth showing -- falls back to a plain text field instead.
      const isValidSelect = f.type === 'select' && cleanOptions.length > 0;
      const type = HIRING_SENSITIVE_FIELD_TYPES.has(f.type) || ['text','date','phone','email','address','checkbox','number'].includes(f.type)
        ? f.type
        : (isValidSelect ? 'select' : 'text');
      return {
        id: 'fld_' + i + '_' + Math.random().toString(36).slice(2, 8),
        label: String(f.label || '').slice(0, 200),
        type,
        ...(type === 'select' ? { options: cleanOptions } : {}),
        canonicalKey: HIRING_CANONICAL_FIELD_KEYS.includes(fixedCanonical) ? fixedCanonical : null,
        required: f.required !== false
      };
    });
    res.json({ requiresSignature: !!result.requiresSignature, fields });
  } catch (err) {
    console.error('Hiring field extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

// ============ Hiring: Candidates & Public Onboarding Flow ============
const HIRING_LINK_VALID_DAYS = 14; // longer than Damage Claims' 7 -- gathering bank/ID info can take a new hire longer
const HIRING_CANDIDATES_KEY = 'hiring-candidates';
const HIRING_DOCUMENTS_KEY = 'hiring-documents';

function isHiringLinkExpired(candidate) {
  if (!candidate.tokenCreatedAt) return false;
  const ageMs = Date.now() - new Date(candidate.tokenCreatedAt).getTime();
  return ageMs > HIRING_LINK_VALID_DAYS * 24 * 60 * 60 * 1000;
}

// Last 4 only, consistent regardless of the original value's length -- a
// masked view is what every admin sees by default; only the explicit,
// logged reveal endpoint below ever returns the real value.
function maskHiringValue(value) {
  const s = String(value || '');
  if (s.length <= 4) return '\u2022'.repeat(s.length);
  return '\u2022'.repeat(s.length - 4) + s.slice(-4);
}
const HIRING_SENSITIVE_TYPES = new Set(['ssn', 'account_number', 'routing_number']);

async function getHiringDocumentsList() {
  const raw = await redis.get(HIRING_DOCUMENTS_KEY);
  return raw ? JSON.parse(raw) : [];
}

function maskCandidateForAdmin(candidate, documents) {
  // Builds a type lookup across every document's extracted fields (shared
  // canonical fields carry one type; document-specific fields are looked
  // up per document) so masking is correct regardless of which field or
  // document a value came from.
  const typeByCanonicalKey = {};
  const typeByDocField = {}; // `${documentId}:${fieldId}` -> type
  (documents || []).forEach(doc => {
    (doc.fields || []).forEach(f => {
      if (f.canonicalKey) typeByCanonicalKey[f.canonicalKey] = f.type;
      typeByDocField[`${doc.id}:${f.id}`] = f.type;
    });
  });

  const maskedShared = {};
  Object.keys(candidate.sharedFieldValues || {}).forEach(key => {
    const value = candidate.sharedFieldValues[key];
    maskedShared[key] = HIRING_SENSITIVE_TYPES.has(typeByCanonicalKey[key]) ? maskHiringValue(value) : value;
  });

  const maskedDocProgress = {};
  Object.keys(candidate.documentProgress || {}).forEach(docId => {
    const prog = candidate.documentProgress[docId] || {};
    const maskedFields = {};
    Object.keys(prog.fieldValues || {}).forEach(fieldId => {
      const value = prog.fieldValues[fieldId];
      const type = typeByDocField[`${docId}:${fieldId}`];
      maskedFields[fieldId] = HIRING_SENSITIVE_TYPES.has(type) ? maskHiringValue(value) : value;
    });
    maskedDocProgress[docId] = { ...prog, fieldValues: maskedFields };
  });

  return { ...candidate, sharedFieldValues: maskedShared, documentProgress: maskedDocProgress };
}

app.get('/api/admin/hiring/candidates', requireAuth, async (req, res) => {
  try {
    const [candidatesRaw, documents] = await Promise.all([redis.get(HIRING_CANDIDATES_KEY), getHiringDocumentsList()]);
    const candidates = candidatesRaw ? JSON.parse(candidatesRaw) : [];
    res.json({ candidates: candidates.map(c => maskCandidateForAdmin(c, documents)) });
  } catch (err) {
    console.error('GET /api/admin/hiring/candidates failed:', err.message);
    res.status(500).json({ error: 'Could not load candidates.' });
  }
});

app.post('/api/admin/hiring/candidates', requireAuth, async (req, res) => {
  const { firstName, lastName, email, startingPay, startingDate, positionTitle } = req.body || {};
  if (!firstName || !lastName || !email || !startingDate) {
    return res.status(400).json({ error: 'First name, last name, email, and start date are required.' });
  }
  try {
    const raw = await redis.get(HIRING_CANDIDATES_KEY);
    const candidates = raw ? JSON.parse(raw) : [];
    const now = new Date().toISOString();
    const candidate = {
      id: 'cand_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      firstName: String(firstName).trim().slice(0, 100),
      lastName: String(lastName).trim().slice(0, 100),
      email: String(email).trim().slice(0, 200),
      startingPay: startingPay || '',
      startingDate: String(startingDate).slice(0, 10),
      positionTitle: (positionTitle || 'General Laborer').slice(0, 100),
      createdAt: now,
      createdBy: req.userEmail || '',
      token: crypto.randomBytes(32).toString('hex'),
      tokenCreatedAt: now,
      status: 'draft',
      sharedFieldValues: {},
      documentProgress: {},
      sentAt: null,
      completedAt: null
    };
    candidates.push(candidate);
    await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(candidates));
    res.json({ candidate });
  } catch (err) {
    console.error('POST /api/admin/hiring/candidates failed:', err.message);
    res.status(500).json({ error: 'Could not create this candidate.' });
  }
});

// Edit a package's details after it's created/sent: the same fields that
// were needed to send it. The link (token) and anything the new hire has
// already filled in are untouched -- they see the change next time they
// open it.
app.patch('/api/admin/hiring/candidates/:id', requireAuth, async (req, res) => {
  const b = req.body || {};
  const firstName = String(b.firstName || '').trim(), lastName = String(b.lastName || '').trim(), email = String(b.email || '').trim(), startingDate = String(b.startingDate || '').slice(0, 10);
  if (!firstName || !lastName || !email || !startingDate) return res.status(400).json({ error: 'First name, last name, email, and start date are required.' });
  try {
    const candidates = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
    const c = candidates.find(x => x.id === req.params.id);
    if (!c) return res.status(404).json({ error: 'Candidate not found.' });
    const before = { firstName: c.firstName, lastName: c.lastName, email: c.email, startingPay: c.startingPay, startingDate: c.startingDate, positionTitle: c.positionTitle };
    Object.assign(c, { firstName: firstName.slice(0, 100), lastName: lastName.slice(0, 100), email: email.slice(0, 200), startingPay: String(b.startingPay || '').slice(0, 60), startingDate,
      positionTitle: (String(b.positionTitle || '').trim() || c.positionTitle || 'General Laborer').slice(0, 100), editedAt: new Date().toISOString(), editedBy: req.userEmail || '' });
    await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(candidates));
    const changed = Object.keys(before).filter(k => String(before[k] || '') !== String(c[k] || ''));
    console.log(`[hiring] ${c.firstName} ${c.lastName}: details edited by ${req.userEmail || ''} (${changed.join(', ') || 'no changes'})`);
    res.json({ candidate: c, changed, emailChanged: changed.includes('email') });
  } catch (err) { console.error('PATCH hiring candidate failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});

// Marks a candidate as sent, and (re)issues a fresh link -- called right
// before the admin's mailto: link opens, same "generate link, admin's own
// email client sends it" pattern Damage Claims already uses. Re-sending
// later (link expired, or a typo in the email) issues a new token and
// resets the expiry window, without touching anything the candidate has
// already filled in.
app.post('/api/admin/hiring/candidates/:id/send', requireAuth, async (req, res) => {
  try {
    const raw = await redis.get(HIRING_CANDIDATES_KEY);
    const candidates = raw ? JSON.parse(raw) : [];
    const candidate = candidates.find(c => c.id === req.params.id);
    if (!candidate) return res.status(404).json({ error: 'Candidate not found.' });
    const now = new Date().toISOString();
    candidate.token = crypto.randomBytes(32).toString('hex');
    candidate.tokenCreatedAt = now;
    candidate.sentAt = now;
    if (candidate.status === 'draft') candidate.status = 'sent';
    await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(candidates));
    res.json({ token: candidate.token });
  } catch (err) {
    console.error('POST /api/admin/hiring/candidates/:id/send failed:', err.message);
    res.status(500).json({ error: 'Could not prepare this link.' });
  }
});

app.delete('/api/admin/hiring/candidates/:id', requireAuth, async (req, res) => {
  try {
    const raw = await redis.get(HIRING_CANDIDATES_KEY);
    const candidates = raw ? JSON.parse(raw) : [];
    const filtered = candidates.filter(c => c.id !== req.params.id);
    await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(filtered));
    await redis.del(HIRING_COMPLETED_PDF_KEY(req.params.id));   // the stored package goes with them
    console.log(`[hiring] candidate ${req.params.id} removed by ${req.userEmail || ''}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/admin/hiring/candidates/:id failed:', err.message);
    res.status(500).json({ error: 'Could not remove this candidate.' });
  }
});

// Reveals one field's true value. Not re-gated by PIN server-side -- same
// established pattern as every other PIN-protected action in this app
// (the frontend verifies via /api/verify-override-pin first, then calls
// this). What this endpoint alone provides is the audit trail: every
// reveal is logged, regardless of where the request came from.
app.post('/api/admin/hiring/candidates/:id/reveal', requireAuth, async (req, res) => {
  const { scope, documentId, fieldKey } = req.body || {}; // scope: 'shared' | 'document'
  if (!fieldKey || (scope === 'document' && !documentId)) {
    return res.status(400).json({ error: 'fieldKey (and documentId, for a document-specific field) is required.' });
  }
  try {
    const raw = await redis.get(HIRING_CANDIDATES_KEY);
    const candidates = raw ? JSON.parse(raw) : [];
    const candidate = candidates.find(c => c.id === req.params.id);
    if (!candidate) return res.status(404).json({ error: 'Candidate not found.' });

    const value = scope === 'document'
      ? ((candidate.documentProgress[documentId] || {}).fieldValues || {})[fieldKey]
      : (candidate.sharedFieldValues || {})[fieldKey];

    const logRaw = await redis.get('hiring-reveal-log');
    const log = logRaw ? JSON.parse(logRaw) : [];
    log.push({
      candidateId: candidate.id, candidateName: `${candidate.firstName} ${candidate.lastName}`,
      scope, documentId: documentId || null, fieldKey,
      revealedBy: req.userEmail || '', revealedAt: new Date().toISOString()
    });
    await redis.set('hiring-reveal-log', JSON.stringify(log.slice(-1000))); // capped -- an audit trail, not an unbounded log

    res.json({ value: value || '' });
  } catch (err) {
    console.error('POST /api/admin/hiring/candidates/:id/reveal failed:', err.message);
    res.status(500).json({ error: 'Could not reveal this value.' });
  }
});

// ---- Public onboarding flow -- no login, reached only via the unique link ----

// The candidate's own token is the only authorization here -- same as
// every other endpoint in this flow -- but it's still scoped to a
// specific document that's actually part of THIS candidate's package,
// rather than trusting any fileKey the client might send.
app.get('/api/hiring/package/:token/document/:documentId/file', async (req, res) => {
  try {
    const [candidatesRaw, documents] = await Promise.all([redis.get(HIRING_CANDIDATES_KEY), getHiringDocumentsList()]);
    const candidates = candidatesRaw ? JSON.parse(candidatesRaw) : [];
    const candidate = candidates.find(c => c.token === req.params.token);
    if (!candidate) return res.status(404).json({ error: 'This link could not be found.' });
    if (isHiringLinkExpired(candidate)) return res.status(410).json({ error: 'This link has expired.', expired: true });

    const doc = documents.find(d => d.id === req.params.documentId);
    if (!doc || !doc.fileKey) return res.status(404).json({ error: 'This document could not be found.' });
    const fileRaw = await redis.get(doc.fileKey);
    if (!fileRaw) return res.status(404).json({ error: 'This document\u2019s file could not be found.' });
    res.json({ dataUri: JSON.parse(fileRaw) });
  } catch (err) {
    console.error('GET /api/hiring/package/:token/document/:documentId/file failed:', err.message);
    res.status(500).json({ error: 'Could not load this document.' });
  }
});

app.get('/api/hiring/package/:token', async (req, res) => {
  try {
    const [candidatesRaw, documents] = await Promise.all([redis.get(HIRING_CANDIDATES_KEY), getHiringDocumentsList()]);
    const candidates = candidatesRaw ? JSON.parse(candidatesRaw) : [];
    const candidate = candidates.find(c => c.token === req.params.token);
    if (!candidate) return res.json({ found: false });
    if (isHiringLinkExpired(candidate)) return res.json({ found: false, expired: true });

    // This is the candidate's own in-progress data, in their own active
    // session -- not masked, the same way a web form doesn't mask what you
    // just typed into it.
    // The EIN from Regulatory Compliance -> Business, for the employer
    // section of forms like the W-4 (filled in and locked for the new hire).
    let employerEin = '';
    try {
      const auths = JSON.parse(await redis.get('compliance-business-authorizations') || '[]');
      const row = (Array.isArray(auths) ? auths : []).find(a => a && /\bEIN\b|employer identification/i.test(a.name || ''));
      employerEin = String((row && row.number) || '').trim();
    } catch (e) {}
    res.json({
      found: true,
      employerEin,
      firstName: candidate.firstName, lastName: candidate.lastName,
      startingDate: candidate.startingDate, startingPay: candidate.startingPay,
      positionTitle: candidate.positionTitle,
      status: candidate.status,
      sharedFieldValues: candidate.sharedFieldValues || {},
      documentProgress: candidate.documentProgress || {},
      documents: documents
        .slice().sort((a, b) => (a.order || 0) - (b.order || 0))
        .map(d => ({ id: d.id, name: d.name, fileName: d.fileName, fields: d.fields || [], requiresSignature: !!d.requiresSignature }))
    });
  } catch (err) {
    console.error('GET /api/hiring/package/:token failed:', err.message);
    res.status(500).json({ error: 'Could not load this link.' });
  }
});

async function loadCandidateByToken(token) {
  const raw = await redis.get(HIRING_CANDIDATES_KEY);
  const candidates = raw ? JSON.parse(raw) : [];
  const candidate = candidates.find(c => c.token === token);
  return { candidates, candidate };
}

// Saved progressively as the new hire moves through each document -- so
// leaving and coming back (this needs to work well on a phone, where
// getting interrupted mid-form is routine) never loses what they already
// entered. sharedFieldValues are merged in, not replaced, since different
// documents contribute different shared fields over time.
// When the onboarding page won't let a new hire past a document, it reports
// what it thinks is missing and the state of that page's boxes (types,
// required, filled or not -- never the answers themselves) so we can see why.
app.post('/api/hiring/package/:token/blocked', async (req, res) => {
  try {
    const candidates = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
    const c = candidates.find(x => x.token === req.params.token);
    if (!c) return res.status(404).json({ error: 'not found' });
    const b = req.body || {};
    const fields = (Array.isArray(b.fields) ? b.fields : []).slice(0, 60).map(f => `${String(f.label || '').slice(0, 40)}(${String(f.type || '').slice(0, 12)}${f.required ? ',req' : ''}${f.placed ? ',placed' : ''}${f.group ? ',group' : ''}:${f.filled ? 'filled' : 'empty'}${f.onScreen != null ? (f.onScreen ? '/onscreen-checked' : '/onscreen-unchecked') : ''})`);
    console.log(`[hiring-blocked] ${c.firstName} ${c.lastName} on "${String(b.document || '').slice(0, 60)}" (page ${String(b.version || '?').slice(0, 20)}, ${String(b.ua || '').slice(0, 80)}): missing [${(b.missing || []).slice(0, 10).join('; ')}] | ${fields.join(' ')}`);
    res.json({ ok: true });
  } catch (err) { res.json({ ok: false }); }
});

app.post('/api/hiring/package/:token/save', async (req, res) => {
  const { documentId, fieldValues, sharedFieldValues } = req.body || {};
  try {
    const { candidates, candidate } = await loadCandidateByToken(req.params.token);
    if (!candidate) return res.status(404).json({ error: 'This link could not be found.' });
    if (isHiringLinkExpired(candidate)) return res.status(410).json({ error: 'This link has expired. Please contact us for a new one.', expired: true });
    if (candidate.status === 'completed') return res.status(409).json({ error: 'This onboarding package has already been submitted.' });

    if (sharedFieldValues && typeof sharedFieldValues === 'object') {
      candidate.sharedFieldValues = { ...(candidate.sharedFieldValues || {}), ...sharedFieldValues };
    }
    if (documentId && fieldValues && typeof fieldValues === 'object') {
      candidate.documentProgress = candidate.documentProgress || {};
      const existing = candidate.documentProgress[documentId] || { fieldValues: {} };
      candidate.documentProgress[documentId] = { ...existing, fieldValues: { ...existing.fieldValues, ...fieldValues } };
    }
    if (candidate.status === 'sent') candidate.status = 'in_progress';
    await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(candidates));
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /api/hiring/package/:token/save failed:', err.message);
    res.status(500).json({ error: 'Could not save your progress \u2014 please check your connection and try again.' });
  }
});

app.post('/api/hiring/package/:token/signature', async (req, res) => {
  const { documentId, signatureDataUri } = req.body || {};
  if (!documentId || typeof signatureDataUri !== 'string' || !signatureDataUri.startsWith('data:image/')) {
    return res.status(400).json({ error: 'A signature image and document are required.' });
  }
  try {
    const { candidates, candidate } = await loadCandidateByToken(req.params.token);
    if (!candidate) return res.status(404).json({ error: 'This link could not be found.' });
    if (isHiringLinkExpired(candidate)) return res.status(410).json({ error: 'This link has expired. Please contact us for a new one.', expired: true });
    if (candidate.status === 'completed') return res.status(409).json({ error: 'This onboarding package has already been submitted.' });

    const signatureKey = `hiring-signature-${candidate.id}-${documentId}`;
    await redis.set(signatureKey, JSON.stringify(signatureDataUri));
    candidate.documentProgress = candidate.documentProgress || {};
    const existing = candidate.documentProgress[documentId] || { fieldValues: {} };
    candidate.documentProgress[documentId] = { ...existing, signatureKey, completedAt: new Date().toISOString() };
    if (candidate.status === 'sent') candidate.status = 'in_progress';
    await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(candidates));
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /api/hiring/package/:token/signature failed:', err.message);
    res.status(500).json({ error: 'Could not save your signature \u2014 please check your connection and try again.' });
  }
});

app.post('/api/hiring/package/:token/submit', async (req, res) => {
  try {
    const { candidates, candidate } = await loadCandidateByToken(req.params.token);
    if (!candidate) return res.status(404).json({ error: 'This link could not be found.' });
    if (isHiringLinkExpired(candidate)) return res.status(410).json({ error: 'This link has expired. Please contact us for a new one.', expired: true });
    if (candidate.status === 'completed') return res.json({ ok: true }); // already done -- idempotent, not an error

    const documents = await getHiringDocumentsList();
    const missing = [];
    documents.forEach(doc => {
      const prog = (candidate.documentProgress || {})[doc.id] || { fieldValues: {} };
      // Same rules as the onboarding page:
      //  - checkboxes sharing a label ("Filing Status" x3) are ONE choose-one
      //    question: if any of them is Required, one of them must be checked;
      //  - a lone checkbox's Required just means it's on the form;
      //  - employer signature spots are the Administrator's, not the new hire's.
      const cbKey = f => String(f.label || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const valueOf = f => f.canonicalKey ? (candidate.sharedFieldValues || {})[f.canonicalKey] : (prog.fieldValues || {})[f.id];
      const filled = v => !(v === undefined || v === null || v === false || String(v).trim() === '' || String(v) === 'false');
      const isEmployerSig = f => f.type === 'employer_signature' || /\b(employer|company|supervisor|manager|authorized|representative|hr)\b.*\bsignature\b|\bsignature\b.*\b(employer|company|supervisor|manager|authorized|representative)\b/i.test(f.label || '');
      const groupsDone = new Set();
      (doc.fields || []).forEach(f => {
        if (isEmployerSig(f)) return;
        if (f.type === 'checkbox') {
          const group = (doc.fields || []).filter(x => x.type === 'checkbox' && cbKey(x) === cbKey(f));
          if (group.length < 2) return;
          const k = cbKey(f); if (groupsDone.has(k)) return; groupsDone.add(k);
          if (group.some(x => x.required) && !group.some(x => filled(valueOf(x)))) missing.push(`${doc.name}: ${f.label} (choose one)`);
          return;
        }
        if (!f.required) return;
        if (!filled(valueOf(f)) && String(valueOf(f)) !== 'false') missing.push(`${doc.name}: ${f.label}`);
      });
      if (doc.requiresSignature && !prog.signatureKey) missing.push(`${doc.name}: signature`);
    });
    if (missing.length > 0) {
      console.log(`[hiring-submit-blocked] ${candidate.firstName} ${candidate.lastName}: ${missing.join('; ')}`);
      return res.status(400).json({ error: 'A few things still need to be filled in before this can be submitted.', missing });
    }

    candidate.status = 'completed';
    candidate.completedAt = new Date().toISOString();
    await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(candidates));
    res.json({ ok: true });
    // The finished PDF, stored for good (after replying, so it never slows the new hire down).
    setImmediate(() => storeCompletedPackagePdf(candidate.id).catch(err => console.error('Completed package PDF failed:', err.message)));
  } catch (err) {
    console.error('POST /api/hiring/package/:token/submit failed:', err.message);
    res.status(500).json({ error: 'Could not submit \u2014 please check your connection and try again.' });
  }
});

// ============ Completed onboarding package -> one stored PDF ============
// Built when the new hire submits (and again after the employer signs): a
// cover page with every detail needed for HunkWare / ADP, then each document
// filled in as completed -- answers, checkmarks and signatures drawn on PDF
// forms; an answers page for Word documents. Stored for good under
// hiring-completed-pdf-<candidate id>, so later edits to the Hiring documents
// never change a completed package.
let pdfLib = null;
try { pdfLib = require('pdf-lib'); } catch (e) { console.log('[hiring] pdf-lib not installed -- completed-package PDFs unavailable'); }
const HIRING_COMPLETED_PDF_KEY = id => `hiring-completed-pdf-${id}`;
const HIRING_PACKAGE_SERVER_MAX = 3.5 * 1024 * 1024;   // stored characters
const HIRING_FIELD_TITLES = {
  employee_full_name: 'Full name', employee_first_name: 'First name', employee_last_name: 'Last name', employee_address: 'Street address',
  employee_city: 'City', employee_state: 'State', employee_zip: 'ZIP', employee_phone: 'Phone', employee_email: 'Email', employee_dob: 'Date of birth',
  ssn: 'Social Security number', bank_name: 'Bank name', account_number: 'Account number', routing_number: 'Routing number', account_type: 'Account type',
  start_date: 'Start date', starting_pay: 'Starting pay', position_title: 'Position', work_location: 'Work location'
};
const pdfSafe = t => String(t == null ? '' : t).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '');
function dataUriBytes(uri) { const m = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/.exec(uri || ''); return m ? { mime: m[1] || '', bytes: Buffer.from(m[2], 'base64') } : null; }
async function buildCompletedPackagePdf(candidate) {
  if (!pdfLib) throw new Error('PDF builder not installed on the server.');
  const { PDFDocument, StandardFonts, rgb } = pdfLib;
  const docs = (await getHiringDocumentsList()).slice().sort((a, b) => (a.order || 0) - (b.order || 0));
  const out = await PDFDocument.create();
  const font = await out.embedFont(StandardFonts.Helvetica), bold = await out.embedFont(StandardFonts.HelveticaBold);
  const shared = candidate.sharedFieldValues || {};
  const fmtVal = v => v === true ? 'Yes' : v === false ? '' : pdfSafe(v);
  // A simple text page writer that flows onto new pages.
  const W = 612, H = 792, M = 50;
  let page = null, y = 0;
  const newPage = () => { page = out.addPage([W, H]); y = H - M; };
  const line = (text, opts = {}) => {
    const size = opts.size || 10.5, f = opts.bold ? bold : font, words = pdfSafe(text).split(' '), maxW = W - 2 * M - (opts.indent || 0);
    let cur = '';
    const flush = () => { if (y < M + 20) newPage(); page.drawText(cur, { x: M + (opts.indent || 0), y, size, font: f, color: opts.color || rgb(0.1, 0.1, 0.1) }); y -= size + 5; cur = ''; };
    words.forEach(w => { const t = cur ? cur + ' ' + w : w; if (f.widthOfTextAtSize(t, size) > maxW && cur) { flush(); cur = w; } else cur = t; });
    flush();
  };
  const embedImg = async uri => { const d = dataUriBytes(uri); if (!d) return null; try { return /png/i.test(d.mime) ? await out.embedPng(d.bytes) : await out.embedJpg(d.bytes); } catch (e) { return null; } };
  // ---- cover page ----
  newPage();
  line('College Hunks Augusta - Onboarding Package', { size: 18, bold: true }); y -= 6;
  line(`${candidate.firstName} ${candidate.lastName}`, { size: 15, bold: true });
  line(`Position: ${candidate.positionTitle || ''}    Start date: ${candidate.startingDate || ''}    Starting pay: ${candidate.startingPay || ''}`);
  line(`Email on file: ${candidate.email || ''}    Package completed: ${candidate.completedAt ? new Date(candidate.completedAt).toLocaleString('en-US', { timeZone: 'America/New_York' }) : ''}`);
  y -= 8; line('Details for HunkWare / ADP', { size: 13, bold: true });
  const titleOf = {};
  docs.forEach(d => (d.fields || []).forEach(f => { if (f.canonicalKey && !titleOf[f.canonicalKey]) titleOf[f.canonicalKey] = f.label; }));
  Object.keys(HIRING_FIELD_TITLES).forEach(k => { const v = k === 'start_date' ? (shared[k] || candidate.startingDate) : k === 'starting_pay' ? (shared[k] || candidate.startingPay) : k === 'position_title' ? (shared[k] || candidate.positionTitle) : shared[k];
    if (v) line(`${HIRING_FIELD_TITLES[k]}: ${fmtVal(v)}`, { indent: 10 }); });
  // Other answers that repeat across documents (emergency contact etc.), once each.
  const seen = new Set();
  docs.forEach(d => { const fv = ((candidate.documentProgress || {})[d.id] || {}).fieldValues || {};
    (d.fields || []).forEach(f => { if (f.canonicalKey || f.type === 'checkbox' || f.type === 'signature' || f.type === 'employer_signature') return;
      const label = String(f.label || '').trim(), v = fv[f.id]; if (!label || !v || /signature|date signed|^date$/i.test(label)) return;
      const k = label.toLowerCase(); if (seen.has(k) || !/emergency|contact|relationship|t-?shirt|shirt size|license|dependents|marital|filing/i.test(label)) return;
      seen.add(k); line(`${label}: ${fmtVal(v)}`, { indent: 10 }); }); });
  // ---- each document ----
  for (const doc of docs) {
    const prog = (candidate.documentProgress || {})[doc.id] || {};
    const fv = prog.fieldValues || {};
    const valueOf = f => f.canonicalKey ? (f.canonicalKey === 'start_date' ? (shared.start_date || candidate.startingDate) : shared[f.canonicalKey]) : fv[f.id];
    const sigRaw = await redis.get(`hiring-signature-${candidate.id}-${doc.id}`); const sigUri = sigRaw ? JSON.parse(sigRaw) : null;
    const empRaw = await redis.get(`hiring-employer-signature-${candidate.id}-${doc.id}`); const empUri = empRaw ? JSON.parse(empRaw) : null;
    const fileRaw = doc.fileKey ? await redis.get(doc.fileKey) : null;
    const file = fileRaw ? dataUriBytes(JSON.parse(fileRaw)) : null;
    const leftover = []; let sigPlaced = false, empPlaced = false;
    if (file && /pdf/i.test(file.mime)) {
      let src = null; try { src = await PDFDocument.load(file.bytes, { ignoreEncryption: true }); } catch (e) { src = null; }
      if (src) {
        const pages = await out.copyPages(src, src.getPageIndices());
        pages.forEach(pg => out.addPage(pg));
        for (const f of (doc.fields || [])) {
          const pos = f.position, v = valueOf(f);
          if (!pos || pos.page >= pages.length) { if (f.type !== 'employer_signature' && f.type !== 'signature' && v != null && v !== '' && v !== false) leftover.push([f.label, fmtVal(v)]); continue; }
          const pg = pages[pos.page], { width: pw, height: ph } = pg.getSize();
          const x = pos.xPct / 100 * pw, top = pos.yPct / 100 * ph, w = pos.widthPct / 100 * pw, h = pos.heightPct / 100 * ph, yb = ph - top - h;
          if (f.type === 'signature' || f.type === 'employer_signature') {
            const img = await embedImg(f.type === 'signature' ? sigUri : empUri); if (!img) continue;
            const sc = Math.min(w / img.width, h / img.height); pg.drawImage(img, { x, y: yb, width: img.width * sc, height: img.height * sc });
            if (f.type === 'signature') sigPlaced = true; else empPlaced = true; continue;
          }
          if (v == null || v === '' || v === false || v === 'false') continue;
          if (f.type === 'checkbox' || v === true) { pg.drawText('X', { x: x + Math.max(0, w / 2 - 4), y: yb + Math.max(1, h / 2 - 4), size: Math.min(11, Math.max(7, h)), font: bold, color: rgb(0, 0, 0) }); continue; }
          let size = Math.max(6, Math.min(11, h * 0.75)); const t = fmtVal(v);
          while (size > 6 && font.widthOfTextAtSize(t, size) > w) size -= 0.5;
          pg.drawText(t, { x: x + 2, y: yb + Math.max(1, (h - size) / 2), size, font, color: rgb(0.05, 0.1, 0.45) });
        }
      } else leftover.push(['(The original document could not be attached)', '']);
    } else if (file && /^image\//i.test(file.mime)) {
      const img = await embedImg(JSON.parse(fileRaw));
      if (img) { const pg = out.addPage([W, H]); const sc = Math.min((W - 40) / img.width, (H - 40) / img.height); pg.drawImage(img, { x: 20, y: H - 20 - img.height * sc, width: img.width * sc, height: img.height * sc }); }
      (doc.fields || []).forEach(f => { const v = valueOf(f); if (f.type !== 'signature' && f.type !== 'employer_signature' && v != null && v !== '' && v !== false) leftover.push([f.label, fmtVal(v)]); });
    } else {
      // Word documents are written out in full by the dashboard (it can read
      // them; the server can't) -- hand the whole package over to it.
      if (file) throw new Error('Word documents are built in the dashboard');
      (doc.fields || []).forEach(f => { const v = valueOf(f); if (f.type !== 'signature' && f.type !== 'employer_signature' && v != null && v !== '' && v !== false && v !== 'false') leftover.push([f.label, fmtVal(v)]); });
    }
    // Answers / signatures that had no spot on the form.
    const needSigPage = leftover.length || (sigUri && !sigPlaced) || (empUri && !empPlaced) || !(file && /pdf|image/i.test(file.mime));
    if (needSigPage) {
      newPage();
      line(doc.name || 'Document', { size: 15, bold: true });
      line(`${candidate.firstName} ${candidate.lastName} - completed ${prog.completedAt ? new Date(prog.completedAt).toLocaleDateString('en-US', { timeZone: 'America/New_York' }) : ''}`, { color: rgb(0.4, 0.4, 0.4) });
      y -= 6;
      leftover.forEach(([l, v]) => line(`${l}: ${v}`));
      for (const [uri, placed, who] of [[sigUri, sigPlaced, 'Employee signature'], [empUri, empPlaced, 'Employer signature']]) {
        if (!uri || placed) continue;
        const img = await embedImg(uri); if (!img) continue;
        if (y < M + 90) newPage();
        y -= 6; line(who, { bold: true });
        const sc = Math.min(220 / img.width, 70 / img.height); page.drawImage(img, { x: M, y: y - img.height * sc, width: img.width * sc, height: img.height * sc }); y -= img.height * sc + 10;
      }
    }
  }
  return 'data:application/pdf;base64,' + Buffer.from(await out.save()).toString('base64');
}
async function storeCompletedPackagePdf(candidateId) {
  const candidates = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
  const c = candidates.find(x => x.id === candidateId);
  if (!c || c.status !== 'completed') return null;
  const uri = await buildCompletedPackagePdf(c);
  // Copying the original form files whole makes a large package (the sum of
  // every form). Over the limit, leave it for the dashboard, which draws the
  // pages at a compact size and stores that instead.
  if (uri.length > HIRING_PACKAGE_SERVER_MAX) {
    console.log(`[hiring] server-built package for ${c.firstName} ${c.lastName} is ${Math.round(uri.length / 1024)} KB -- not stored; the dashboard will build a smaller one`);
    return null;
  }
  await redis.set(HIRING_COMPLETED_PDF_KEY(c.id), JSON.stringify(uri));
  const fresh = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
  const fc = fresh.find(x => x.id === candidateId); if (fc) { fc.completedPdfAt = new Date().toISOString(); fc.completedPdfStale = false; fc.completedPdfV2 = true; delete fc.completedPdfBuiltBy; await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(fresh)); }
  console.log(`[hiring] completed package PDF stored for ${c.firstName} ${c.lastName} (${Math.round(uri.length / 1024)} KB)`);
  return uri;
}
// The dashboard-built PDF, stored (same Administrator / PIN rule).
app.post('/api/admin/hiring/candidates/:id/completed-package', requireAuth, async (req, res) => {
  try {
    const role = (JSON.parse(await redis.get(USERS_KEY) || '{}')[req.userEmail] || {}).role;
    if (role !== 'admin') {
      const saved = await redis.get(MATERIALS_OVERRIDE_PIN_KEY);
      if (!saved || String(req.headers['x-override-pin'] || '') !== saved) return res.status(403).json({ error: 'Enter the Administrator Override PIN.', needPin: true });
    }
    const uri = String((req.body || {}).dataUri || '');
    if (!/^data:application\/pdf;base64,/.test(uri)) return res.status(400).json({ error: 'No PDF was sent.' });
    const candidates = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
    const c = candidates.find(x => x.id === req.params.id);
    if (!c || c.status !== 'completed') return res.status(404).json({ error: 'Not found.' });
    await redis.set(HIRING_COMPLETED_PDF_KEY(c.id), JSON.stringify(uri));
    c.completedPdfAt = new Date().toISOString(); c.completedPdfStale = false; c.completedPdfV2 = true; c.completedPdfBuiltBy = req.userEmail || '';
    await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(candidates));
    console.log(`[hiring] completed package PDF for ${c.firstName} ${c.lastName} built in the dashboard and stored (${Math.round(uri.length / 1024)} KB)`);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not store the package.' }); }
});

// Opening it: the Administrator directly; anyone else with the Override PIN.
// Every opening is logged (it holds the SSN and bank details).
app.get('/api/admin/hiring/candidates/:id/completed-package', requireAuth, async (req, res) => {
  try {
    const role = (JSON.parse(await redis.get(USERS_KEY) || '{}')[req.userEmail] || {}).role;
    if (role !== 'admin') {
      const saved = await redis.get(MATERIALS_OVERRIDE_PIN_KEY);
      if (!saved || String(req.headers['x-override-pin'] || '') !== saved) return res.status(403).json({ error: 'Enter the Administrator Override PIN to open this package.', needPin: true });
    }
    const candidates = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
    const c = candidates.find(x => x.id === req.params.id);
    if (!c || c.status !== 'completed') return res.status(404).json({ error: 'This package hasn\u2019t been submitted yet.' });
    // Rebuilt if out of date, or built before Word documents were written out in full.
    let raw = (c.completedPdfStale || !c.completedPdfV2) ? null : await redis.get(HIRING_COMPLETED_PDF_KEY(c.id));
    if (raw && raw.length > (c.completedPdfBuiltBy ? 8 * 1024 * 1024 : HIRING_PACKAGE_SERVER_MAX)) { console.log(`[hiring] stored package for ${c.firstName} ${c.lastName} is oversized (${Math.round(raw.length / 1024)} KB) -- rebuilding smaller`); raw = null; }
    let uri = raw ? JSON.parse(raw) : null;
    if (!uri) { try { uri = await storeCompletedPackagePdf(c.id); } catch (e) { console.log(`[hiring] server PDF build failed for ${c.firstName} ${c.lastName} (${e.message}) -- the dashboard will build it`); } }
    if (!uri) {
      // Some forms (e.g. encrypted government PDFs) can't be copied here, so the
      // dashboard draws the package with pdf.js and sends it back to be stored.
      const docs = await getHiringDocumentsList(), files = {}, signatures = {}, employerSignatures = {};
      for (const d of docs) {
        if (d.fileKey) { const f = await redis.get(d.fileKey); if (f) files[d.id] = JSON.parse(f); }
        const sg = await redis.get(`hiring-signature-${c.id}-${d.id}`); if (sg) signatures[d.id] = JSON.parse(sg);
        const es = await redis.get(`hiring-employer-signature-${c.id}-${d.id}`); if (es) employerSignatures[d.id] = JSON.parse(es);
      }
      const build = { candidate: { id: c.id, firstName: c.firstName, lastName: c.lastName, email: c.email, positionTitle: c.positionTitle, startingDate: c.startingDate, startingPay: c.startingPay, completedAt: c.completedAt, sharedFieldValues: c.sharedFieldValues || {}, documentProgress: c.documentProgress || {} },
        documents: docs.map(d => ({ id: d.id, name: d.name, order: d.order, fields: d.fields || [], requiresSignature: !!d.requiresSignature })), files, signatures, employerSignatures, fieldTitles: HIRING_FIELD_TITLES };
      const log0 = JSON.parse(await redis.get('hiring-reveal-log') || '[]');
      log0.push({ candidateId: c.id, candidateName: `${c.firstName} ${c.lastName}`, scope: 'completed-package', fieldKey: 'package-build', revealedBy: req.userEmail || '', revealedAt: new Date().toISOString() });
      await redis.set('hiring-reveal-log', JSON.stringify(log0.slice(-1000)));
      return res.json({ needsBuild: true, build, fileName: `Onboarding Package - ${c.lastName}, ${c.firstName}.pdf` });
    }
    const log = JSON.parse(await redis.get('hiring-reveal-log') || '[]');
    log.push({ candidateId: c.id, candidateName: `${c.firstName} ${c.lastName}`, scope: 'completed-package', fieldKey: req.query.purpose === 'shrink' ? 'package-shrink' : 'package-pdf', revealedBy: req.userEmail || '', revealedAt: new Date().toISOString() });
    await redis.set('hiring-reveal-log', JSON.stringify(log.slice(-1000)));
    console.log(`[hiring] completed package for ${c.firstName} ${c.lastName} opened by ${req.userEmail || ''}`);
    res.json({ dataUri: uri, fileName: `Onboarding Package - ${c.lastName}, ${c.firstName}.pdf` });
  } catch (err) { console.error('Completed package open failed:', err.message); res.status(500).json({ error: 'Could not build the package \u2014 ' + err.message }); }
});

// ============ Safety Lessons (HUNK Portal) ============
// Short driving-safety lessons with a quiz. The Owner reviews and approves
// each lesson (Compliance -> Drivers -> Safety Lessons). Approved lessons go
// out to every active driver one a week (if turned on) and automatically
// when a Motive event is marked Fail (the lesson whose motiveTypes match).
// 'safety-lessons': [lesson]   'safety-lesson-assignments': [{ id,
// lessonId, employeeName, reason: weekly|motive|manual, eventId, assignedAt,
// completedAt, attempts, firstTryCorrect, questions }]
const SAFETY_LESSONS_KEY = 'safety-lessons';
const SAFETY_ASSIGN_KEY = 'safety-lesson-assignments';
// Starter safety lessons, drafted from public-domain U.S. government guidance
// (NIOSH Center for Motor Vehicle Safety, FMCSA, NHTSA) and written for a
// crew driving box trucks on moves and junk jobs. They start as drafts: the
// Owner reviews, edits and approves each one before it goes to anyone.
const SAFETY_LESSON_DEFAULTS = [
  { id: 'sl_phone', title: 'Phone Down, Eyes Up', topic: 'Distracted driving', order: 1,
    motiveTypes: ['cell_phone', 'distraction', 'driver_eating', 'smoking'],
    source: 'FMCSA mobile phone and texting rules (49 CFR 392.80, 392.82); NHTSA distracted driving guidance; Georgia Hands-Free law',
    screens: [
      { heading: 'Two seconds is a long way', body: 'At 45 mph a truck covers about 66 feet every second. Glance at a text for two seconds and you have driven half a basketball court with nobody steering. A loaded box truck can’t stop or swerve fast enough to make up for that.' },
      { heading: 'What the rules say', body: 'Commercial drivers may not text or hold a phone to talk while driving. Georgia’s hands-free law also bans holding or supporting a phone with any part of your body while driving. A ticket on a company truck goes on your record and on ours.' },
      { heading: 'Our rule', body: 'Set the GPS before you put the truck in gear. Phone goes in the mount or out of reach. If a call or text can’t wait, pull over somewhere safe and park first. Eating, smoking and reaching for things on the floor are distractions too — do them parked.' },
      { heading: 'Let the Wingman help', body: 'Your Wingman can read directions, answer the office and call the customer. Use them. That’s part of the job.' }
    ],
    quiz: [
      { q: 'You need to check the address for the next stop while driving. What do you do?', options: ['Glance at it quickly at a red light', 'Ask your Wingman, or pull over and park first', 'Hold the phone low so no one sees'], correct: 1, why: 'Hand the phone to your Wingman or park. A red light still counts as driving.' },
      { q: 'Is talking on a hands-free mount allowed while driving in Georgia?', options: ['Yes, hands-free voice calls are allowed, but you can’t hold the phone', 'No phone use at all, ever', 'Yes, holding it is fine if you’re on speaker'], correct: 0, why: 'Georgia allows hands-free voice use; holding or supporting the phone is the violation. Our rule is still: keep calls short and pull over for anything that needs your eyes.' },
      { q: 'Which of these is also a distraction that the dashcam can flag?', options: ['Eating a sandwich while driving', 'Checking your mirrors', 'Using your turn signal'], correct: 0, why: 'Eating and smoking take your hands and eyes off the road. Do them parked.' }
    ] },
  { id: 'sl_follow', title: 'Space Cushion: Following Distance', topic: 'Following distance', order: 2,
    motiveTypes: ['tailgating', 'forward_collision_warning', 'hard_brake', 'near_miss'],
    source: 'FMCSA / state CDL manual guidance on following distance and stopping',
    screens: [
      { heading: 'Heavy trucks need more room', body: 'A loaded box truck weighs several times more than a car and takes much longer to stop. Most rear-end crashes happen because the driver was too close to react — not because the brakes failed.' },
      { heading: 'Count the seconds', body: 'Pick a sign or shadow the vehicle ahead passes. Count “one-thousand-one, one-thousand-two…” until you reach it. Truck-driver rule: at least 1 second for every 10 feet of truck length below 40 mph, plus 1 more second above 40. For a 26-foot box truck that means at least 4 seconds on the highway.' },
      { heading: 'Add more when it’s harder', body: 'Rain, night, heavy traffic, a full load or a trailer: add seconds. If someone cuts in front of you, ease off and rebuild your space.' },
      { heading: 'Hard braking is a warning sign', body: 'If you’re braking hard, you were too close or not looking far enough ahead. Look 12–15 seconds down the road so you see trouble before you’re in it.' }
    ],
    quiz: [
      { q: 'You’re in a 26-foot box truck going 55 mph. What is the minimum following distance?', options: ['2 seconds', 'At least 4 seconds', 'One truck length'], correct: 1, why: '26 feet is about 3 seconds, plus 1 second above 40 mph = at least 4 seconds.' },
      { q: 'A car cuts in front of you on the interstate. What do you do?', options: ['Close the gap so it doesn’t happen again', 'Ease off the gas and rebuild your space', 'Flash your lights and stay put'], correct: 1, why: 'Back off and rebuild your cushion. Your space is what keeps you out of a crash.' },
      { q: 'Your dashcam flagged a hard-braking event. What does that usually mean?', options: ['The brakes are too strong', 'You were following too close or not looking far enough ahead', 'Nothing — it happens'], correct: 1, why: 'Hard braking usually means the space cushion was too small.' }
    ] },
  { id: 'sl_speed', title: 'Speed, Weight and Stopping', topic: 'Speeding', order: 3,
    motiveTypes: ['speeding', 'hard_accel', 'hard_corner'],
    source: 'NHTSA speeding guidance; FMCSA / CDL manual stopping distance and curve guidance',
    screens: [
      { heading: 'Speed adds up fast', body: 'Stopping distance grows much faster than speed. Going a little faster means needing a lot more road to stop — and a loaded truck already needs more than a car.' },
      { heading: 'The posted limit is a maximum', body: 'Ramps, curves and turns have safe speeds well below the limit for a tall, top-heavy truck. A box truck can tip on an exit ramp taken at car speed. Slow down before the curve, not in it.' },
      { heading: 'Smooth is safe', body: 'Hard acceleration and hard cornering shift the load, wear the truck, and are flagged by the dashcam. Accelerate gently and brake early.' },
      { heading: 'Work zones and neighborhoods', body: 'Most of our jobs end on residential streets with kids, pets and parked cars. Drive like your family lives there.' }
    ],
    quiz: [
      { q: 'Where should you slow down for an exit ramp curve?', options: ['Before you enter the curve', 'In the middle of the curve', 'Once you see the truck leaning'], correct: 0, why: 'Brake before the curve, then hold a steady speed through it.' },
      { q: 'The posted speed limit is 55. Is 55 always a safe speed for our truck?', options: ['Yes, the limit is set for all vehicles', 'No, it’s a maximum — weather, load and curves can call for less', 'Only at night'], correct: 1, why: 'The limit is the most you may go in perfect conditions, not a target.' },
      { q: 'Why does the dashcam flag hard acceleration and hard cornering?', options: ['They shift the load and increase crash and rollover risk', 'They use too much fuel, nothing else', 'They don’t matter'], correct: 0, why: 'Smooth driving protects the crew, the truck and the customer’s belongings.' }
    ] },
  { id: 'sl_intersections', title: 'Intersections, Stops and Turns', topic: 'Intersections and turns', order: 4,
    motiveTypes: ['stop_sign_violation', 'unsafe_lane_change'],
    source: 'FMCSA / CDL manual guidance on stops, turns and lane changes',
    screens: [
      { heading: 'A full stop means wheels stopped', body: 'At a stop sign, stop completely behind the line. Then look left, right, and left again before you go. Rolling stops are one of the most common dashcam flags — and one of the most common ways trucks hit pedestrians.' },
      { heading: 'Right turns in a big truck', body: 'Keep the back of the truck close to the curb so cars can’t squeeze in on your right. Go straight into the intersection until you can make the turn, then turn wide as you finish. Don’t swing left first — that invites someone to pass on your right.' },
      { heading: 'Lane changes', body: 'Signal early, check mirrors twice, and watch your blind spots — a box truck has big ones on both sides and directly behind. Change lanes slowly so other drivers can see you coming.' }
    ],
    quiz: [
      { q: 'What does a complete stop at a stop sign look like?', options: ['Slowing to a crawl past the line', 'Wheels fully stopped behind the line, then look left-right-left', 'Stopping only if another car is coming'], correct: 1, why: 'Wheels stopped, behind the line, look both ways twice.' },
      { q: 'Making a right turn in the box truck, you should:', options: ['Swing left first to get more room', 'Keep the rear close to the curb, go straight in, then turn wide as you finish', 'Turn sharply from the right lane'], correct: 1, why: 'Swinging left first lets cars slip in on your right.' },
      { q: 'Before changing lanes you should:', options: ['Signal, check mirrors twice, and move over slowly', 'Speed up and move quickly', 'Trust that other drivers will let you in'], correct: 0, why: 'Signal early and move slowly so others can see you.' }
    ] },
  { id: 'sl_fatigue', title: 'Drowsy Driving', topic: 'Fatigue', order: 5,
    motiveTypes: ['drowsiness', 'driver_fatigue', 'driver_microsleep', 'yawning', 'individual_lane_swerving', 'aggregated_lane_swerving'],
    source: 'NIOSH Center for Motor Vehicle Safety fatigue guidance; NHTSA drowsy driving guidance',
    screens: [
      { heading: 'Moving is hard work', body: 'A full day of lifting, then a long drive home, is a recipe for drowsy driving. Tired drivers react slowly, drift out of their lane and can fall asleep for a few seconds without knowing it.' },
      { heading: 'Know the warning signs', body: 'Yawning, heavy eyelids, missing an exit, drifting over the lines, not remembering the last few miles. If you notice any of these, you’re already too tired to drive safely.' },
      { heading: 'What actually works', body: 'Only sleep fixes fatigue. Coffee and loud music buy a little time at best. If you’re drowsy, tell your Captain or the office, pull over somewhere safe and rest, or switch drivers if your Wingman is cleared to drive.' },
      { heading: 'Before the shift', body: 'Get a full night’s sleep before a job day. Speak up if you’re scheduled for a long drive after a long day — we would rather adjust the plan than lose a driver.' }
    ],
    quiz: [
      { q: 'Which is a warning sign you’re too tired to drive?', options: ['Drifting over the lane lines', 'Checking your mirrors often', 'Feeling hungry'], correct: 0, why: 'Lane drifting, yawning and missed exits all mean stop and rest.' },
      { q: 'What is the only real fix for fatigue?', options: ['Coffee', 'Rolling the window down', 'Sleep'], correct: 2, why: 'Caffeine and cold air only mask it for a short time.' },
      { q: 'You’re getting drowsy on the drive back from a long job. What do you do?', options: ['Push through, you’re almost back', 'Tell your Captain or the office, pull over safely and rest or switch to a cleared driver', 'Drive faster to get back sooner'], correct: 1, why: 'Speak up and stop. Getting back late is fine; not getting back is not.' }
    ] },
  { id: 'sl_belt', title: 'Buckle Up, Every Ride', topic: 'Seat belts', order: 6,
    motiveTypes: ['seat_belt_violation'],
    source: 'FMCSA seat belt rule for CMV drivers and passengers (49 CFR 392.16); NHTSA seat belt guidance',
    screens: [
      { heading: 'The law covers everyone in the cab', body: 'Federal rules require the driver and every passenger in a commercial truck to wear a seat belt. That includes your Wingman, every trip, even across the street.' },
      { heading: 'Why it matters', body: 'In a crash, the belt keeps you in the seat and behind the wheel so you can still control the truck. Unbelted people get thrown into the windshield, the dash, or out of the cab.' },
      { heading: 'Our rule', body: 'Nobody rides in the cargo box — ever. Everyone in a seat, everyone belted, before the truck moves.' }
    ],
    quiz: [
      { q: 'Who has to wear a seat belt in the company truck?', options: ['Only the driver', 'The driver and every passenger', 'Only on the highway'], correct: 1, why: 'Federal rules cover the driver and every passenger in a CMV.' },
      { q: 'You’re moving the truck 200 feet to the other end of the lot. Seat belt?', options: ['Yes, every time the truck moves', 'No, it’s too short a trip', 'Only if it’s raining'], correct: 0, why: 'Every trip, every distance.' },
      { q: 'Can a crew member ride in the cargo box for a short trip?', options: ['Yes, if they hold on', 'No, never', 'Only with the door open'], correct: 1, why: 'There are no seats or belts in the box. Nobody rides there.' }
    ] },
  { id: 'sl_backing', title: 'Backing Up Safely', topic: 'Backing', order: 7,
    motiveTypes: [],
    source: 'NIOSH and CDL manual backing guidance',
    screens: [
      { heading: 'Avoid it when you can', body: 'A large share of truck damage claims happen while backing at low speed. The safest back-up is the one you didn’t have to make: park so you can pull forward to leave.' },
      { heading: 'G.O.A.L. — Get Out And Look', body: 'Before you back, walk around the truck. Look for kids, pets, low branches, wires, mailboxes, cars and anything that wasn’t there when you arrived.' },
      { heading: 'Use your Wingman as a spotter', body: 'Your Wingman stands where you can see them in the mirror. Agree on hand signals first. If you lose sight of them, STOP until you see them again.' },
      { heading: 'Slow and to the driver’s side', body: 'Back slowly, use your flashers and horn, and back toward the driver’s side when possible so you can see more out the window.' }
    ],
    quiz: [
      { q: 'What does G.O.A.L. stand for?', options: ['Go On And Leave', 'Get Out And Look', 'Glance Over At Lights'], correct: 1, why: 'Get out and walk around before you back.' },
      { q: 'While backing, you lose sight of your spotter in the mirror. What do you do?', options: ['Keep going slowly', 'Stop until you can see them again', 'Honk and keep going'], correct: 1, why: 'No spotter in sight means stop.' },
      { q: 'When parking at a job, it’s best to:', options: ['Park so you can pull forward to leave', 'Back in as far as possible every time', 'Park on the lawn'], correct: 0, why: 'Avoiding a back-up is the safest back-up.' }
    ] },
  { id: 'sl_clearance', title: 'Know Your Height: Low Clearance', topic: 'Overhead clearance', order: 8,
    motiveTypes: [],
    source: 'FMCSA / state CDL manual guidance on overhead clearance; NIOSH Center for Motor Vehicle Safety',
    screens: [
      { heading: 'Cars fit. Your truck might not.', body: 'A box truck is usually 11 to 13½ feet tall. Drive-thrus, parking garages, hotel and gas station canopies, low bridges and apartment carports are built for cars. Hitting one tears the roof off the box, and it happens at low speed.' },
      { heading: 'Know your number', body: 'Your truck’s height should be on a sticker in the cab. Know it before you leave the shop. If you can’t find the sticker, ask the office.' },
      { heading: 'Don’t trust the sign — or the GPS', body: 'Posted clearances can be off after repaving or snow. Phone GPS apps are made for cars and will route you under a low bridge or into a garage. If it looks close, stop, get out and look, or send your Wingman to check.' },
      { heading: 'Watch above you on jobs', body: 'Tree limbs, power and cable lines, gutters, porch roofs and carports are just as dangerous at a customer’s house. Have your Wingman spot you whenever you pull in close.' }
    ],
    quiz: [
      { q: 'A drive-thru sign says the clearance is 10 feet. Your truck is 12½ feet. What do you do?', options: ['Go slow and see if it fits', 'Don’t go through — park and walk in', 'Let some air out of the tires'], correct: 1, why: 'If the number is under your height, don’t try it. Park and walk in.' },
      { q: 'Your phone GPS is sending you under a bridge marked 11\'8". Your truck is 12\'6". What do you do?', options: ['Trust the GPS — it knows the route', 'Find another way around before you reach the bridge', 'Duck down and go slow'], correct: 1, why: 'Car GPS doesn’t know how tall you are. The sign wins. Re-route early.' },
      { q: 'At a customer’s house there are low tree limbs over the driveway. What’s the safest move?', options: ['Back in quickly before they notice', 'Have your Wingman spot you, or park on the street', 'Drive through — branches bend'], correct: 1, why: 'Use a spotter, or don’t pull in. Branches can crack the box and the customer’s tree.' }
    ] },
  { id: 'sl_load', title: 'Secure the Load', topic: 'Cargo securement', order: 9,
    motiveTypes: [],
    source: 'FMCSA cargo securement rules (49 CFR 393 Subpart I); Georgia unsecured load law',
    screens: [
      { heading: 'Loose loads cause crashes', body: 'Things that fall or blow out of a truck hit the cars behind you. Georgia law requires every load to be secured so nothing drops, shifts, leaks or blows off. The driver gets the ticket — and the company owns the damage.' },
      { heading: 'Moves: load tight, strap every tier', body: 'Heavy items go on the floor against the front wall. Build tight tiers, fill the gaps with pads or boxes, and strap every section to the rails. Nothing should be able to slide, tip or fall when the doors open.' },
      { heading: 'Junk: tarp it or close it', body: 'Open loads get a tarp, strapped down tight. Loose trash, insulation, branches and boxes are what blow out first. Put heavy items low and toward the front.' },
      { heading: 'Check before you roll', body: 'Walk around the truck before you leave every stop: door latched, ramp stowed, straps tight, tarp holding. Recheck after the first few miles — loads settle.' }
    ],
    quiz: [
      { q: 'Where should the heaviest items go when loading a move?', options: ['On top so they hold everything down', 'On the floor, against the front wall', 'Near the doors so they unload first'], correct: 1, why: 'Heavy and low, at the front, keeps the truck stable and the load from shifting.' },
      { q: 'Your open junk load has loose insulation and branches on top. What do you do before driving?', options: ['Drive slower', 'Tarp it and strap the tarp tight', 'Nothing — it’s heavy enough'], correct: 1, why: 'Light debris blows out first. Tarp and strap it.' },
      { q: 'When should you check your straps and doors?', options: ['Only at the start of the day', 'Before leaving every stop, and again after the first few miles', 'Only if something sounds loose'], correct: 1, why: 'Loads settle and straps loosen. Check every stop and recheck early in the drive.' }
    ] },
  { id: 'sl_blindspots', title: 'Blind Spots and Right Turns', topic: 'Mirrors and turning', order: 10,
    motiveTypes: [],
    source: 'FMCSA “No-Zone” guidance; state CDL manual guidance on turning and mirrors',
    screens: [
      { heading: 'Your truck has big blind spots', body: 'Right behind the truck, right in front of the hood, and along both sides — especially the right side — are No-Zones. A whole car can sit there and you won’t see it in a glance.' },
      { heading: 'Check mirrors constantly', body: 'Scan your mirrors every 5–8 seconds, and every time before you change lanes, turn, slow down or merge. Signal early, then look again before you move.' },
      { heading: 'Right turns: go straight, then turn', body: 'Stay in the right lane and keep the back of the truck close to the curb so no one can squeeze in on your right. Go a little further into the intersection before you start the turn. Don’t swing left first — that opens a gap for a car or bike to slip in.' },
      { heading: 'Watch for people', body: 'Bikes, scooters and people walking can be right beside you at a turn. Take the turn slowly and check the right mirror all the way through.' }
    ],
    quiz: [
      { q: 'You’re making a tight right turn. What’s the right way to do it?', options: ['Swing into the left lane first to make room', 'Stay in the right lane, pull further into the intersection, then turn', 'Turn fast to get it over with'], correct: 1, why: 'Swinging left opens a gap on your right. Stay right, go deeper, then turn.' },
      { q: 'How often should you check your mirrors while driving?', options: ['Every 5–8 seconds and before every lane change or turn', 'Only when changing lanes', 'Once a minute'], correct: 0, why: 'Traffic around a truck changes constantly. Keep scanning.' },
      { q: 'Where is the biggest blind spot on your truck?', options: ['Directly in front of the bumper only', 'Along the right side and directly behind', 'There isn’t one if the mirrors are set right'], correct: 1, why: 'The right side and the area behind the truck are the largest No-Zones. Mirrors help but don’t cover everything.' }
    ] },
  { id: 'sl_neighborhoods', title: 'Neighborhoods and Job Sites', topic: 'Residential driving', order: 11,
    motiveTypes: [],
    source: 'NIOSH Center for Motor Vehicle Safety; NHTSA pedestrian and child safety guidance',
    screens: [
      { heading: 'Slow down where people live', body: 'Most of our stops are on narrow streets with parked cars, kids, pets, mailboxes and people backing out of driveways. Drive below the limit and be ready to stop.' },
      { heading: 'Kids and pets move fast', body: 'A ball in the street means a kid is coming next. Before you pull away from any stop, walk around the truck or have your Wingman check — kids and pets like to hide behind and under trucks.' },
      { heading: 'Park smart', body: 'Park where you don’t block driveways, mailboxes or fire hydrants, and keep the truck off soft grass and septic areas unless the customer says it’s OK. Set the parking brake and use your flashers.' },
      { heading: 'You represent us', body: 'Neighbors watch the truck. Driving slow and parking right is the best advertising we have.' }
    ],
    quiz: [
      { q: 'A ball rolls into the street ahead of you. What should you expect?', options: ['Nothing — keep going', 'A child may run out after it — slow down and get ready to stop', 'Honk so they know you’re coming'], correct: 1, why: 'Where there’s a ball there’s usually a kid. Slow down and be ready to stop.' },
      { q: 'What should happen before you pull away from a customer’s house?', options: ['A walk-around, or your Wingman checks around the truck', 'Just check the mirrors', 'Honk twice'], correct: 0, why: 'Mirrors can’t see under or right behind the truck. Walk around or have someone check.' },
      { q: 'The customer’s yard is soft after rain. Where do you park?', options: ['On the lawn closest to the door', 'On the street or driveway unless the customer OKs the yard', 'Wherever is fastest'], correct: 1, why: 'Ruts in a lawn or a cracked septic tank are on us. Stay on hard surfaces unless they say it’s fine.' }
    ] },
  { id: 'sl_crash', title: 'If You Have a Crash', topic: 'Crash procedure', order: 12,
    motiveTypes: ['crash'],
    source: 'Georgia crash reporting law (O.C.G.A. 40-6-270 to 40-6-273); NHTSA and insurance industry guidance',
    screens: [
      { heading: '1. Stop and get safe', body: 'Always stop — leaving the scene is a crime. Turn on your flashers. If you can move the truck out of traffic safely, do. Check yourself, your Wingman, and the other people involved.' },
      { heading: '2. Call 911, then the office', body: 'Call 911 if anyone is hurt or a vehicle can’t be driven. Georgia requires police to be notified when anyone is hurt or damage is over $500 — that’s almost every crash with a truck. Then call the office right away.' },
      { heading: '3. Take photos and get info', body: 'Photograph every vehicle, the damage, the plates, the road, and the scene from several angles. Get the other driver’s name, phone, license, insurance and plate. Get names and numbers of witnesses.' },
      { heading: '4. Stay calm. Don’t argue or admit fault.', body: 'Be polite and stick to the facts with police. Don’t say “it was my fault” or promise to pay — let the insurance companies sort it out. If you hit a parked car or property and no one is there, leave a note with your name and the company number, and call the office.' }
    ],
    quiz: [
      { q: 'You bump a parked car in a lot and nobody is around. What do you do?', options: ['Drive away — it was just a scratch', 'Leave a note with your name and the company number, take photos, and call the office', 'Wait 5 minutes, then leave'], correct: 1, why: 'Leaving without a note is hit-and-run. Leave a note, photograph it, call the office.' },
      { q: 'After a crash, the other driver asks if it was your fault. What do you say?', options: ['“Yes, I’m sorry, I’ll pay for it.”', 'Stick to the facts and let police and insurance decide fault', 'Argue that it was their fault'], correct: 1, why: 'Stay calm and factual. Fault is decided by police and insurance, not at the scene.' },
      { q: 'What is the first thing to do right after a crash?', options: ['Call the office', 'Stop, turn on your flashers, and make sure everyone is safe', 'Take photos'], correct: 1, why: 'Safety first. Then 911 if needed, then the office, then photos and info.' }
    ] },
  { id: 'sl_weather', title: 'Rain, Fog and Bad Weather', topic: 'Weather', order: 13,
    motiveTypes: [],
    source: 'FMCSA / state CDL manual guidance on adverse conditions; Georgia headlight law (O.C.G.A. 40-8-20)',
    screens: [
      { heading: 'Wet roads double the risk', body: 'Rain lifts oil off the road — the first few minutes of a shower are the slickest. A loaded truck needs much more room to stop on wet pavement. Slow down by about a third and double your following distance.' },
      { heading: 'Hydroplaning', body: 'At higher speeds, standing water can lift your tires off the road. If the steering suddenly feels light, ease off the gas, keep the wheel straight and don’t slam the brakes. Slow down before you reach big puddles.' },
      { heading: 'Lights on', body: 'Georgia law requires headlights whenever it’s raining. In fog, use low beams — high beams reflect back and blind you.' },
      { heading: 'Wind and storms', body: 'A tall empty box truck catches wind like a sail. In strong crosswinds or heavy storms, slow way down, keep both hands on the wheel, and pull over somewhere safe if you can’t see. Call the office — no job is worth it.' }
    ],
    quiz: [
      { q: 'It just started raining after a dry week. When is the road the slickest?', options: ['After an hour of rain', 'In the first few minutes', 'It doesn’t matter'], correct: 1, why: 'The first rain lifts oil and grime off the road. Be extra careful early.' },
      { q: 'Your steering suddenly feels light on a wet highway. What do you do?', options: ['Slam the brakes', 'Ease off the gas, keep the wheel straight, don’t brake hard', 'Turn the wheel sharply'], correct: 1, why: 'That’s hydroplaning. Let the truck slow down until the tires grip again.' },
      { q: 'Which lights should you use in thick fog?', options: ['High beams', 'Low beams', 'Just your flashers'], correct: 1, why: 'High beams reflect off fog and make it harder to see.' }
    ] },
  { id: 'sl_weight', title: 'Don’t Overload the Truck', topic: 'Weight limits', order: 14,
    motiveTypes: [],
    source: 'FMCSA vehicle weight rating guidance (GVWR, 49 CFR 390.5); tire and brake load guidance',
    screens: [
      { heading: 'Every truck has a limit', body: 'The Gross Vehicle Weight Rating (GVWR) is on the sticker in the driver’s door jamb. That’s the most the truck can weigh — truck, fuel, crew and load together. Over it, the brakes, tires and springs aren’t built for the weight.' },
      { heading: 'Some junk is very heavy', body: 'Concrete, brick, dirt, roofing shingles, tile and wet yard waste are much heavier than they look. A cubic yard of concrete weighs around 4,000 pounds. A truck that looks half full can already be overweight.' },
      { heading: 'Heavy changes how it drives', body: 'An overloaded truck takes longer to stop, leans more in turns, and can blow a tire. Load heavy material low and spread it over the axles, not all at the back.' },
      { heading: 'When in doubt, call', body: 'If a job has a lot of heavy material, call the office before loading it all. Splitting it into two trips costs less than a crash or a blown tire.' }
    ],
    quiz: [
      { q: 'Where do you find the truck’s weight limit (GVWR)?', options: ['On the sticker in the driver’s door jamb', 'On the registration only', 'There isn’t one for box trucks'], correct: 0, why: 'The GVWR is on the door-jamb sticker. Know it.' },
      { q: 'A customer has a big pile of broken concrete. What do you do?', options: ['Fill the truck to the top', 'Call the office first — it may need more than one trip', 'Put it all at the very back'], correct: 1, why: 'Concrete is extremely heavy. Check before loading so the truck isn’t overweight.' },
      { q: 'What does an overloaded truck do?', options: ['Drives the same', 'Takes longer to stop and can blow a tire', 'Gets better traction'], correct: 1, why: 'Extra weight means longer stopping, more lean in turns and more stress on the tires.' }
    ] },
  { id: 'sl_rail_workzones', title: 'Railroad Crossings and Work Zones', topic: 'Crossings and work zones', order: 15,
    motiveTypes: [],
    source: 'FMCSA / Operation Lifesaver railroad crossing guidance; Georgia Move Over law (O.C.G.A. 40-6-16); FHWA work zone guidance',
    screens: [
      { heading: 'A train always wins', body: 'A train can take a mile or more to stop. Never go around lowered gates, and never stop on the tracks. Before you cross, make sure there’s room on the other side for the whole truck.' },
      { heading: 'Cross in one move', body: 'Don’t shift gears while on the tracks. If the truck ever stalls on the tracks, get everyone out and away right away, then call the emergency number posted on the blue sign at the crossing.' },
      { heading: 'Work zones: slow down, stay alert', body: 'Lanes narrow, traffic stops suddenly and workers are close to the road. Obey the work-zone speed limit, add extra following distance and put the phone away. Fines are higher in work zones.' },
      { heading: 'Move over', body: 'Georgia law: when police, ambulances, tow trucks, or utility and road crews are stopped with flashing lights, move over a lane if you safely can. If you can’t, slow down below the limit and be ready to stop.' }
    ],
    quiz: [
      { q: 'Traffic is backed up just past a railroad crossing. What do you do?', options: ['Cross and stop just past the tracks', 'Wait before the tracks until there’s room for the whole truck on the other side', 'Stop on the tracks — the train will see you'], correct: 1, why: 'Never stop on the tracks. Wait until the whole truck can clear.' },
      { q: 'A tow truck is on the shoulder with flashing lights. What does Georgia law require?', options: ['Nothing if you stay in your lane', 'Move over a lane if safe, or slow down below the limit', 'Honk to let them know you’re passing'], correct: 1, why: 'That’s the Move Over law. Move over or slow down.' },
      { q: 'Your truck stalls on the tracks. What’s the first thing to do?', options: ['Keep trying to start it', 'Get everyone out and away from the tracks', 'Call the office'], correct: 1, why: 'Get out and away first. Then call the number on the blue sign.' }
    ] },
  { id: 'sl_pretrip', title: 'Why the Pre-Trip Matters', topic: 'Pre-trip inspection', order: 16,
    motiveTypes: [],
    source: 'FMCSA inspection, repair and maintenance rules (49 CFR 396); tire tread minimums (49 CFR 393.75)',
    screens: [
      { heading: 'Five minutes that matter', body: 'The pre-trip catches problems before they become a breakdown, a ticket or a crash. It’s also the law for commercial trucks — and DOT officers check.' },
      { heading: 'Tires, brakes, lights', body: 'Look for low or bulging tires and worn tread — front tires need at least 4/32", others at least 2/32". Test the brakes before you leave the lot. Check every light: headlights, brake lights, turn signals and flashers.' },
      { heading: 'Mirrors, wipers, horn, fluids', body: 'Mirrors clean and set, wipers working, horn working, no leaks under the truck. Check that the ramp or liftgate and the box door are latched.' },
      { heading: 'If something is wrong, report it', body: 'Mark it on the pre-trip in the app and tell the office. Never drive a truck with bad brakes, a bad tire or broken lights. Reporting a problem never gets you in trouble — driving on it can.' }
    ],
    quiz: [
      { q: 'During the pre-trip you notice a bulge on the side of a tire. What do you do?', options: ['Drive carefully and check it later', 'Mark it on the pre-trip and tell the office before driving', 'Add air and go'], correct: 1, why: 'A bulging tire can blow out. Report it and don’t drive on it.' },
      { q: 'What is the minimum tread depth for front (steer) tires?', options: ['2/32"', '4/32"', 'Any tread is fine'], correct: 1, why: 'Steer tires need at least 4/32"; other tires at least 2/32".' },
      { q: 'One brake light is out. Can you take the truck on a job?', options: ['Yes, the other one works', 'No — report it and get it fixed first', 'Yes, if it’s only a short trip'], correct: 1, why: 'Lights are required safety equipment. Report it and get it fixed.' }
    ] }
];

async function loadSafetyLessons() {
  const raw = await redis.get(SAFETY_LESSONS_KEY);
  let list = raw ? JSON.parse(raw) : null;
  if (!Array.isArray(list)) list = SAFETY_LESSON_DEFAULTS.map(l => Object.assign({ status: 'draft', builtIn: true }, l));
  else SAFETY_LESSON_DEFAULTS.forEach(d => { if (!list.some(l => l.id === d.id)) list.push(Object.assign({ status: 'draft', builtIn: true }, d)); });
  return list.sort((a, b) => (a.order || 99) - (b.order || 99));
}
async function loadSafetyAssignments() { return JSON.parse(await redis.get(SAFETY_ASSIGN_KEY) || '[]'); }
async function saveSafetyAssignments(list) { await redis.set(SAFETY_ASSIGN_KEY, JSON.stringify(list.slice(-3000))); }
async function activeDriverRoster() {
  const [driversRaw, weeksRaw, manualRaw] = await Promise.all([redis.get('compliance-drivers'), redis.get('labor-weeks'), redis.get('roster-manual-additions')]);
  const weeks = JSON.parse(weeksRaw || '[]');
  await loadRosterRemoved(weeks);
  const onRoster = new Set(computeRosterNames(weeks, JSON.parse(manualRaw || '[]')).map(nameCoreKey));   // no one who's left
  return JSON.parse(driversRaw || '[]').filter(d => d && d.active && d.employeeName && onRoster.has(nameCoreKey(d.employeeName))).map(d => d.employeeName);
}
// Adds an assignment unless the same person already has that lesson open.
function safetyAssign(list, lesson, employeeName, reason, extra) {
  const k = nameDedupKey(employeeName);
  if (list.some(a => a.lessonId === lesson.id && nameDedupKey(a.employeeName) === k && !a.completedAt)) return null;
  const a = Object.assign({ id: 'sla' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36), lessonId: lesson.id, employeeName, reason, assignedAt: new Date().toISOString(), completedAt: null, attempts: 0 }, extra || {});
  list.push(a);
  return a;
}
// A Motive event marked Fail -> the matching approved lesson for that driver.
async function assignLessonForMotiveFail(event) {
  try {
    const cfg = (await getAppSettings()).safetyLessons || {};
    if (cfg.assignOnMotiveFail === false || !event || !event.driver) return;
    const lesson = (await loadSafetyLessons()).find(l => l.status === 'approved' && (l.motiveTypes || []).includes(event.type));
    if (!lesson) return;
    const list = await loadSafetyAssignments();
    if (safetyAssign(list, lesson, event.driver, 'motive', { eventId: event.id, eventLabel: event.label || event.type, eventAt: event.at })) {
      await saveSafetyAssignments(list);
      console.log(`[safety-lessons] "${lesson.title}" assigned to ${event.driver} after a failed ${event.type} event`);
    }
  } catch (err) { console.error('Safety lesson assign (Motive) failed:', err.message); }
}
// Monday mornings: the next approved lesson each active driver hasn't done.
async function weeklySafetyLessons() {
  try {
    const cfg = (await getAppSettings()).safetyLessons || {};
    if (!cfg.weeklyEnabled) return;
    const now = new Date(), et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    if (et.getDay() !== 1 || et.getHours() < 7) return;
    const week = easternDateFromMs(now.getTime());
    if ((await redis.get('safety-lessons-weekly-ran')) === week) return;
    await redis.set('safety-lessons-weekly-ran', week);
    const lessons = (await loadSafetyLessons()).filter(l => l.status === 'approved');
    if (!lessons.length) return;
    const list = await loadSafetyAssignments();
    let n = 0;
    for (const name of await activeDriverRoster()) {
      const k = nameDedupKey(name), mine = list.filter(a => nameDedupKey(a.employeeName) === k);
      if (mine.some(a => a.reason === 'weekly' && !a.completedAt)) continue;   // still has last week's
      const lastDone = l => Math.max(0, ...mine.filter(a => a.lessonId === l.id).map(a => Date.parse(a.assignedAt) || 0));
      const next = [...lessons].sort((a, b) => lastDone(a) - lastDone(b) || (a.order || 99) - (b.order || 99))[0];
      if (safetyAssign(list, next, name, 'weekly')) n++;
    }
    if (n) { await saveSafetyAssignments(list); console.log(`[safety-lessons] weekly: ${n} assigned`); }
  } catch (err) { console.error('Weekly safety lessons failed:', err.message); }
}
setInterval(weeklySafetyLessons, 30 * 60e3);
setTimeout(weeklySafetyLessons, 60e3);
// Answer order is shuffled per assignment (the same every time he opens
// it), so the right answer isn't always in the same spot. perm[i] = the
// original option shown in position i.
function safetyPerm(seed, n) {
  let h = 2166136261; for (const c of String(seed)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  const p = [...Array(n).keys()];
  for (let i = n - 1; i > 0; i--) { h = (Math.imul(h, 1103515245) + 12345) >>> 0; const j = h % (i + 1); [p[i], p[j]] = [p[j], p[i]]; }
  return p;
}
const safetyLessonForCrew = (l, aid) => ({ id: l.id, title: l.title, topic: l.topic, screens: l.screens || [],
  quiz: (l.quiz || []).map((q, qi) => { const perm = safetyPerm(aid + ':' + qi, q.options.length); return { q: q.q, options: perm.map(k => q.options[k]) }; }) });

app.get('/api/admin/safety-lessons', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [lessons, assignments, settings, drivers] = await Promise.all([loadSafetyLessons(), loadSafetyAssignments(), getAppSettings(), activeDriverRoster()]);
    res.json({ lessons, assignments: assignments.slice(-400).reverse(), settings: settings.safetyLessons || {}, drivers, motiveLabels: SAFETY_LABELS, canApprove: await storeIsOwner(req) });
  } catch (err) { console.error('Safety lessons load failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/safety-lessons/save', requireAuth, requireAdmin, async (req, res) => {
  try {
    const l = (req.body || {}).lesson || {};
    const clean = s => String(s || '').trim();
    const screens = (Array.isArray(l.screens) ? l.screens : []).map(s => ({ heading: clean(s.heading).slice(0, 120), body: clean(s.body).slice(0, 2000) })).filter(s => s.heading || s.body);
    // Blank answers are dropped; the correct one keeps pointing at the same text.
    const quiz = (Array.isArray(l.quiz) ? l.quiz : []).map(q => { const all = (q.options || []).map(o => clean(o).slice(0, 200)), c = Number(q.correct) || 0;
      return all[c] ? { q: clean(q.q).slice(0, 300), options: all.filter(Boolean).slice(0, 5), correct: all.slice(0, c).filter(Boolean).length, why: clean(q.why).slice(0, 400) } : null; })
      .filter(q => q && q.q && q.options.length >= 2 && q.correct < q.options.length);
    if (!clean(l.title) || !screens.length || !quiz.length) return res.status(400).json({ error: 'A lesson needs a title, at least one screen and at least one complete quiz question.' });
    const list = await loadSafetyLessons();
    const i = list.findIndex(x => x.id === l.id);
    const base = i >= 0 ? list[i] : { id: 'sl_' + Date.now().toString(36), order: list.length + 1, status: 'draft' };
    const motiveTypes = (Array.isArray(l.motiveTypes) ? l.motiveTypes : []).filter(t => SAFETY_LABELS[t]);
    let status = ['draft', 'approved'].includes(l.status) ? l.status : base.status;
    const owner = await storeIsOwner(req);
    if (status === 'approved' && base.status !== 'approved' && !owner) return res.status(403).json({ error: 'Only the Owner can approve a lesson.' });
    // A non-Owner edit to an approved lesson sends it back for review.
    if (base.status === 'approved' && !owner) status = 'draft';
    const next = Object.assign({}, base, { title: clean(l.title).slice(0, 120), topic: clean(l.topic).slice(0, 80), source: clean(l.source).slice(0, 300), motiveTypes, screens, quiz, status,
      updatedAt: new Date().toISOString(), updatedBy: req.userEmail || '' }, status === 'approved' && base.status !== 'approved' ? { approvedAt: new Date().toISOString(), approvedBy: req.userEmail || '' } : {});
    if (i >= 0) list[i] = next; else list.push(next);
    await redis.set(SAFETY_LESSONS_KEY, JSON.stringify(list));
    res.json({ ok: true, lesson: next });
  } catch (err) { console.error('Safety lesson save failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});
app.post('/api/admin/safety-lessons/assign', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { lessonId, employees } = req.body || {};
    const lesson = (await loadSafetyLessons()).find(l => l.id === lessonId);
    if (!lesson) return res.status(404).json({ error: 'Lesson not found.' });
    if (lesson.status !== 'approved') return res.status(400).json({ error: 'Approve the lesson before sending it.' });
    const names = (Array.isArray(employees) && employees.length ? employees : await activeDriverRoster()).map(String).slice(0, 60);
    const list = await loadSafetyAssignments();
    let n = 0; names.forEach(nm => { if (safetyAssign(list, lesson, nm, 'manual', { assignedBy: req.userEmail || '' })) n++; });
    await saveSafetyAssignments(list);
    res.json({ ok: true, assigned: n, skipped: names.length - n });
  } catch (err) { res.status(500).json({ error: 'Could not assign.' }); }
});
app.post('/api/admin/safety-lessons/assignments/:id/cancel', requireAuth, requireAdmin, async (req, res) => {
  try {
    const list = await loadSafetyAssignments();
    const i = list.findIndex(a => a.id === req.params.id && !a.completedAt);
    if (i < 0) return res.status(400).json({ error: 'Not an open assignment.' });
    list.splice(i, 1); await saveSafetyAssignments(list); res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not cancel.' }); }
});

[['/api/driver', requireDriverAuth, req => req.driverName],
 ['/api/wingman', requireWingmanAuth, req => req.wingmanName]].forEach(([base, auth, who]) => {
  app.get(base + '/safety-lessons', auth, async (req, res) => {
    try {
      const k = nameDedupKey(who(req));
      const [list, lessons] = await Promise.all([loadSafetyAssignments(), loadSafetyLessons()]);
      const mine = list.filter(a => nameDedupKey(a.employeeName) === k);
      const byId = Object.fromEntries(lessons.map(l => [l.id, l]));
      res.json({ open: mine.filter(a => !a.completedAt && byId[a.lessonId]).map(a => ({ id: a.id, reason: a.reason, eventLabel: a.eventLabel || '', eventAt: a.eventAt || null, assignedAt: a.assignedAt, lesson: safetyLessonForCrew(byId[a.lessonId], a.id) })),
        done: mine.filter(a => a.completedAt && byId[a.lessonId]).slice(-20).reverse().map(a => ({ id: a.id, title: byId[a.lessonId].title, completedAt: a.completedAt })) });
    } catch (err) { res.status(500).json({ error: 'Could not load your lessons.' }); }
  });
  // Grades the quiz. Done once every answer is right; wrong ones come back
  // with the explanation so he can try again.
  app.post(base + '/safety-lessons/:id/answer', auth, async (req, res) => {
    try {
      const list = await loadSafetyAssignments();
      const a = list.find(x => x.id === req.params.id && nameDedupKey(x.employeeName) === nameDedupKey(who(req)));
      if (!a) return res.status(404).json({ error: 'Lesson not found.' });
      if (a.completedAt) return res.json({ done: true, results: [] });
      const lesson = (await loadSafetyLessons()).find(l => l.id === a.lessonId);
      const answers = Array.isArray((req.body || {}).answers) ? req.body.answers : [];
      const results = (lesson.quiz || []).map((q, i) => { const perm = safetyPerm(a.id + ':' + i, q.options.length); return { correct: perm[Number(answers[i])] === q.correct, why: q.why || '' }; });
      const right = results.filter(r => r.correct).length;
      a.attempts = (a.attempts || 0) + 1;
      if (a.attempts === 1) { a.firstTryCorrect = right; a.questions = results.length; }
      const done = right === results.length;
      if (done) { a.completedAt = new Date().toISOString(); console.log(`[safety-lessons] ${a.employeeName} finished "${lesson.title}" (${a.firstTryCorrect}/${a.questions} first try)`); }
      await saveSafetyAssignments(list);
      res.json({ done, results });
    } catch (err) { console.error('Safety lesson answer failed:', err.message); res.status(500).json({ error: 'Could not save your answers.' }); }
  });
});

// ============ Compliance: a year's mileage per truck (MCS-150) ============
// The MCS-150 biennial update asks for total miles driven last calendar
// year (to the nearest 10,000). Motive's IFTA summary has miles per truck
// per state; this adds them up month by month and, for the year still
// under way, projects the full year from the miles so far.
app.get('/api/admin/fleet/annual-mileage', requireAuth, requireAdmin, async (req, res) => {
  try {
    const year = Math.min(2100, Math.max(2015, parseInt(req.query.year, 10) || new Date().getFullYear()));
    const today = easternDateFromMs(Date.now());
    const yStart = `${year}-01-01`, yEnd = `${year}-12-31`;
    if (yStart > today) return res.status(400).json({ error: 'That year hasn’t started.' });
    const through = yEnd < today ? yEnd : easternDateFromMs(Date.now() - 864e5);   // full days only
    const vehicles = {};
    const months = [];
    for (let m = 1; m <= 12; m++) {
      const s = `${year}-${String(m).padStart(2, '0')}-01`; if (s > through) break;
      const last = new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
      const e = last < through ? last : through;
      const rows = await motiveGetAll('/v1/ifta/summary', { start_date: s, end_date: e }, 'ifta_summaries');
      let monthMiles = 0;
      rows.forEach(r => {
        const id = String(r.id || r.vehicle_id || (r.vehicle && r.vehicle.id) || r.number || '?');
        let d = Number(r.distance) || 0; if (r.metric_units === true) d = d / 1.609344;
        const v = vehicles[id] = vehicles[id] || { id, number: r.number || (r.vehicle && r.vehicle.number) || '', vin: r.vin || '', year: r.year || '', make: r.make || '', model: r.model || '', miles: 0, byMonth: {} };
        v.miles += d; v.byMonth[m] = (v.byMonth[m] || 0) + d; monthMiles += d;
      });
      months.push({ month: m, miles: Math.round(monthMiles) });
    }
    const daysIn = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 864e5;
    const daysSoFar = Math.round((Date.parse(through + 'T12:00:00Z') - Date.parse(yStart + 'T12:00:00Z')) / 864e5) + 1;
    const scale = daysSoFar > 0 && daysSoFar < daysIn ? daysIn / daysSoFar : 1;
    const list = Object.values(vehicles).map(v => ({ id: v.id, number: v.number, vin: v.vin, year: v.year, make: v.make, model: v.model, miles: Math.round(v.miles), projected: Math.round(v.miles * scale) }))
      .sort((a, b) => String(a.number).localeCompare(String(b.number), undefined, { numeric: true }));
    console.log(`[mileage] ${year}: ${list.length} vehicles, ${list.reduce((t, v) => t + v.miles, 0)} miles through ${through}`);
    res.json({ year, through, daysSoFar, daysIn, complete: scale === 1, vehicles: list, months });
  } catch (err) {
    console.error('Annual mileage failed:', err.message);
    res.status(err.status === 403 ? 403 : 502).json({ error: err.status === 403 || /out of scope/i.test(err.message) ? 'Motive won’t share IFTA mileage with this API key — add the IFTA permission to the key in Motive.' : 'Could not get mileage from Motive — ' + err.message });
  }
});

// ============ Compliance -> Business: read a requirement's evidence ============
// The office uploads the current document for an authorization (a UCR
// receipt, a DPS certificate, an MCS-150 confirmation...). AI reads it and
// returns the ID number, its dates and a short description, which replace
// that row's Number, Next Renewal Due and Notes.
const READ_COMPLIANCE_EVIDENCE_TOOL = {
  name: 'compliance_evidence',
  description: 'What this compliance document shows for the requirement it was uploaded under.',
  input_schema: { type: 'object', properties: {
    matchesRequirement: { type: 'boolean', description: 'True if this document is evidence for the named requirement (the same registration, certificate, filing or authority). False if it is clearly some other document.' },
    documentType: { type: 'string', description: 'What the document is, in a few words (e.g. "UCR 2027 registration receipt", "MCS-150 filing confirmation").' },
    number: { type: 'string', description: 'The registration / certificate / USDOT / MC / account number for this requirement as printed, or empty if none is shown.' },
    issuedDate: { type: 'string', description: 'Date the document was issued, filed, paid or became effective, YYYY-MM-DD, or empty.' },
    expirationDate: { type: 'string', description: 'Date it expires or the coverage period ends, YYYY-MM-DD, or empty if it does not expire.' },
    nextDueDate: { type: 'string', description: 'The date the next renewal / refiling is due, YYYY-MM-DD. Use a renewal or due date printed on the document; otherwise the expiration date; otherwise work it out from the renewal cycle given and the issued date (e.g. a biennial MCS-150 filed 2025-02-18 is next due 2027-02-28). Empty if it never renews.' },
    description: { type: 'string', description: 'One or two plain sentences for the Notes column: what this document confirms, the coverage period, and anything that still needs doing. No speculation.' },
    confident: { type: 'boolean', description: 'False if the document is hard to read or the dates are uncertain.' }
  }, required: ['matchesRequirement', 'documentType', 'number', 'issuedDate', 'expirationDate', 'nextDueDate', 'description', 'confident'] }
};
app.post('/api/admin/compliance/read-evidence', requireAuth, async (req, res) => {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return res.status(500).json({ error: 'AI is not set up on the server.' });
    const { file, requirement } = req.body || {};
    const m = /^data:(image\/[a-zA-Z]+|application\/pdf);base64,(.+)$/.exec(file || '');
    if (!m) return res.status(400).json({ error: 'Upload a PDF or a photo of the document.' });
    const rq = requirement || {};
    const content = [m[1] === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: m[2] } } : { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } },
      { type: 'text', text: `This document was uploaded as evidence for a moving company's compliance requirement.\nRequirement: ${String(rq.name || '').slice(0, 200)}\nRenewal cycle: ${String(rq.cycle || '').slice(0, 200)}\nNumber on file: ${String(rq.number || '').slice(0, 60)}\nToday is ${easternDateFromMs(Date.now())}.\nRead the document and report what it shows for this requirement.` }];
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 1200, tools: [READ_COMPLIANCE_EVIDENCE_TOOL], tool_choice: { type: 'tool', name: 'compliance_evidence' }, messages: [{ role: 'user', content }] }) });
    if (!r.ok) { console.error('Compliance evidence read failed:', r.status, (await r.text().catch(() => '')).slice(0, 300)); return res.status(502).json({ error: 'Could not read that document — try a clearer copy.' }); }
    const d = await r.json();
    const out = ((d.content || []).find(b => b.type === 'tool_use') || {}).input;
    if (!out) return res.status(502).json({ error: 'Could not read that document.' });
    const day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : '';
    res.json({ matchesRequirement: out.matchesRequirement !== false, documentType: String(out.documentType || '').slice(0, 120), number: String(out.number || '').slice(0, 60),
      issuedDate: day(out.issuedDate), expirationDate: day(out.expirationDate), nextDueDate: day(out.nextDueDate), description: String(out.description || '').slice(0, 600), confident: out.confident !== false });
  } catch (err) { console.error('Compliance evidence read failed:', err.message); res.status(500).json({ error: 'Could not read that document.' }); }
});

// ============ Hiring -> Interviews: read an Indeed screenshot / email ============
// No Indeed API is available to individual employers, so the office uploads
// a screenshot of Indeed's upcoming interviews, an interview confirmation
// email (PDF/image), or pastes its text; AI lists the candidates in it.
const READ_INTERVIEWS_TOOL = {
  name: 'list_interview_candidates',
  description: 'Every job candidate shown, with their interview details if present.',
  input_schema: { type: 'object', properties: { candidates: { type: 'array', items: { type: 'object', properties: {
    firstName: { type: 'string' }, lastName: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' },
    interviewAt: { type: 'string', description: 'Interview date/time as YYYY-MM-DDTHH:MM (24h, local), or YYYY-MM-DD if no time, or empty' },
    job: { type: 'string', description: 'Job title applied for, if shown' } }, required: ['firstName', 'lastName'] } } }, required: ['candidates'] }
};
app.post('/api/admin/hiring/read-interviews', requireAuth, async (req, res) => {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return res.status(500).json({ error: 'AI is not set up on the server.' });
    const { file, text } = req.body || {};
    const content = [];
    const m = /^data:(image\/[a-zA-Z]+|application\/pdf);base64,(.+)$/.exec(file || '');
    if (m) content.push(m[1] === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: m[2] } } : { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
    if (text) content.push({ type: 'text', text: 'Pasted text:\n' + String(text).slice(0, 20000) });
    if (!content.length) return res.status(400).json({ error: 'Upload a screenshot or PDF, or paste the email text.' });
    content.push({ type: 'text', text: `This is from an employer's Indeed account (upcoming interviews, candidate list, or an interview confirmation email). List every candidate with their name, email, phone, interview date/time and job if shown. Today is ${easternDateFromMs(Date.now())}; assume this year for dates without a year. Leave anything not shown empty.` });
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 2000, tools: [READ_INTERVIEWS_TOOL], tool_choice: { type: 'tool', name: 'list_interview_candidates' }, messages: [{ role: 'user', content }] }) });
    if (!r.ok) return res.status(502).json({ error: 'Could not read that \u2014 try a clearer screenshot.' });
    const d = await r.json();
    const out = (((d.content || []).find(b => b.type === 'tool_use') || {}).input || {}).candidates || [];
    res.json({ candidates: out.filter(c => c && (c.firstName || c.lastName)).slice(0, 100) });
  } catch (err) { console.error('Read interviews failed:', err.message); res.status(500).json({ error: 'Could not read that.' }); }
});

// ============ Interview Materials -> electronic interview forms ============
// AI reads an uploaded interview document (questions, scorecard...) and
// lays out everything it asks the interviewer to fill in as a form.
const BUILD_IV_FORM_TOOL = {
  name: 'interview_form',
  description: 'Everything this interview document asks the interviewer to fill in or mark, in order.',
  input_schema: { type: 'object', properties: {
    title: { type: 'string' },
    sections: { type: 'array', items: { type: 'object', properties: {
      heading: { type: 'string' },
      items: { type: 'array', items: { type: 'object', properties: {
        label: { type: 'string', description: 'The question or field exactly as printed (short).' },
        type: { type: 'string', enum: ['text', 'longtext', 'yesno', 'score', 'checkbox', 'date', 'number', 'select'], description: 'text = short answer; longtext = an open interview question; yesno = YES/NO boxes; score = a numeric rating scale; checkbox = a single tick box; select = pick one of printed options.' },
        scaleMax: { type: 'number', description: 'For score: the top of the scale (e.g. 5 for "Score 0-5" or "1-5").' },
        scaleMin: { type: 'number', description: 'For score: the bottom of the scale (0 or 1).' },
        options: { type: 'array', items: { type: 'string' }, description: 'For select: the printed choices.' },
        withNotes: { type: 'boolean', description: 'True if the row also has a Notes/Comments column.' },
        autoFill: { type: 'string', enum: ['none', 'candidate_name', 'interview_date', 'interviewer', 'phone_email', 'phone', 'email'], description: 'If this blank is the candidate name, the interview date, the interviewer, or the candidate phone/email.' }
      }, required: ['label', 'type'] } }
    }, required: ['heading', 'items'] } }
  }, required: ['title', 'sections'] }
};
app.post('/api/admin/hiring/build-interview-form', requireAuth, async (req, res) => {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return res.status(500).json({ error: 'AI is not set up on the server.' });
    const { file, text, name } = req.body || {};
    const content = [];
    const m = /^data:(image\/[a-zA-Z]+|application\/pdf);base64,(.+)$/.exec(file || '');
    if (m) content.push(m[1] === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: m[2] } } : { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
    if (text) content.push({ type: 'text', text: 'Document text:\n' + String(text).slice(0, 30000) });
    if (!content.length) return res.status(400).json({ error: 'That material has no file to read.' });
    content.push({ type: 'text', text: `This is an interview document ("${String(name || '').slice(0, 100)}") for a moving / junk-removal company. Turn EVERYTHING the interviewer is meant to fill in, tick, rate or answer into form items, in the printed order and grouped under the printed section headings. Include header blanks (candidate name, date, phone/email, interviewer) and mark them with autoFill. Every interview question gets type longtext. YES/NO box rows are yesno (withNotes if there is a Notes column). Score rows use type score with the printed scale. Do not invent items that aren't on the document.` });
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 6000, tools: [BUILD_IV_FORM_TOOL], tool_choice: { type: 'tool', name: 'interview_form' }, messages: [{ role: 'user', content }] }) });
    if (!r.ok) return res.status(502).json({ error: 'Could not read that document \u2014 try again.' });
    const d = await r.json();
    const form = ((d.content || []).find(b => b.type === 'tool_use') || {}).input || null;
    if (!form || !Array.isArray(form.sections) || !form.sections.some(sec => (sec.items || []).length)) return res.status(422).json({ error: 'No fill-in items were found in that document.' });
    let n = 0;
    form.sections.forEach(sec => (sec.items || []).forEach(it => { it.id = 'q' + (++n); if (it.type === 'score'){ it.scaleMax = Number(it.scaleMax) || 5; it.scaleMin = Number.isFinite(Number(it.scaleMin)) ? Number(it.scaleMin) : 1; } }));
    res.json({ form });
  } catch (err) { console.error('Build interview form failed:', err.message); res.status(500).json({ error: 'Could not build the form.' }); }
});

// ============ Employee Roster -> phone & email ============
// From completed onboarding packages automatically; anyone else (or a
// correction) typed in by the Administrator. Visible to every manager.
const EMPLOYEE_CONTACTS_KEY = 'employee-contacts';
async function getEmployeeContactsMap() {
    const out = {};
    const candidates = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]').filter(c => c.status === 'completed')
      .sort((a, b) => String(a.completedAt || '').localeCompare(String(b.completedAt || '')));
    candidates.forEach(c => {
      const sv = c.sharedFieldValues || {};
      const phone = String(sv.employee_phone || '').trim(), email = String(sv.employee_email || c.email || '').trim();
      if (phone || email) out[nameCoreKey(`${c.firstName} ${c.lastName}`)] = { phone, email, source: 'package' };
    });
    const manual = JSON.parse(await redis.get(EMPLOYEE_CONTACTS_KEY) || '{}');
    Object.entries(manual).forEach(([k, m]) => {
      const base = out[k] || {};
      out[k] = { phone: m.phone || base.phone || '', email: m.email || base.email || '', source: 'manual', packagePhone: base.phone || '', packageEmail: base.email || '' };
    });
    return out;
}
app.get('/api/employee-contacts', requireAuth, async (req, res) => {
  try { res.json({ contacts: await getEmployeeContactsMap() }); }
  catch (err) { res.status(500).json({ error: 'Could not load contacts.' }); }
});
app.post('/api/admin/employee-contacts', requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String((req.body || {}).name || '').trim();
    let phone = String((req.body || {}).phone || '').trim(), email = String((req.body || {}).email || '').trim();
    if (!name) return res.status(400).json({ error: 'Missing name.' });
    if (phone) {
      const digits = phone.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
      if (digits.length !== 10) return res.status(400).json({ error: 'Enter a 10-digit phone number.' });
      phone = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'That email address doesn\u2019t look right.' });
    const manual = JSON.parse(await redis.get(EMPLOYEE_CONTACTS_KEY) || '{}');
    const k = nameCoreKey(name);
    if (!phone && !email) delete manual[k];
    else manual[k] = { name, phone, email: email.toLowerCase(), updatedAt: new Date().toISOString(), by: req.userEmail || '' };
    await redis.set(EMPLOYEE_CONTACTS_KEY, JSON.stringify(manual));
    res.json({ ok: true, phone, email: email.toLowerCase() });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

// ============ Team Messages: texts to the crew through Twilio ============
// Recipients come from the Employee Roster + its phone numbers. Twilio
// settings live in Render's environment (never in the app's data):
//   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_MESSAGING_SERVICE_SID
//   (preferred) or TWILIO_FROM_NUMBER.
const getAppSettings = async () => mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
const TT_LOG_KEY = 'team-text-log', TT_INBOX_KEY = 'team-text-inbox', TT_OPTOUT_KEY = 'team-text-optouts', TT_NOTICED_KEY = 'team-text-noticed';
const twilioCfg = () => ({ sid: process.env.TWILIO_ACCOUNT_SID || '', token: process.env.TWILIO_AUTH_TOKEN || '', svc: process.env.TWILIO_MESSAGING_SERVICE_SID || '', from: process.env.TWILIO_FROM_NUMBER || '' });
const twilioReady = () => { const c = twilioCfg(); return !!(c.sid && c.token && (c.svc || c.from)); };
function toE164(phone) { const d = String(phone || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); return d.length === 10 ? '+1' + d : ''; }
const prettyPhone = e => { const d = String(e || '').replace(/\D/g, '').slice(-10); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(e || ''); };
const publicBase = req => `${(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0]}://${req.get('host')}`;
async function twilioSend(to, body, statusCallback, mediaUrls) {
  const c = twilioCfg();
  const params = new URLSearchParams({ To: to, Body: body });
  (mediaUrls || []).forEach(u => params.append('MediaUrl', u));   // picture message (MMS)
  if (c.svc) params.set('MessagingServiceSid', c.svc); else params.set('From', c.from);
  if (statusCallback) params.set('StatusCallback', statusCallback);
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${c.sid}/Messages.json`, { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(c.sid + ':' + c.token).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString() });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.message || `Twilio error ${r.status}`); e.code = d.code; throw e; }
  return d;   // { sid, status, ... }
}
// Only accept webhook calls genuinely signed by Twilio with our Auth Token.
function twilioSignatureOk(req) {
  const token = twilioCfg().token, sig = String(req.headers['x-twilio-signature'] || '');
  if (!token || !sig) return false;
  const url = publicBase(req) + req.originalUrl;
  const data = url + Object.keys(req.body || {}).sort().map(k => k + req.body[k]).join('');
  const expected = crypto.createHmac('sha1', token).update(Buffer.from(data, 'utf-8')).digest('base64');
  try { return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig)); } catch (e) { return false; }
}
// Everyone on the roster, with phone, role and opt-out status.
// ======================================================================
// EMPLOYEE INBOX: email sent to the company's employee addresses (e.g.
// crew.jsmith@hensonhauling.com, used for Amazon Seller Central) arrives
// here from a Cloudflare Email Worker, is kept for the dashboard, and a
// text alert goes to the office's forwarding numbers.
// ======================================================================
const EMP_INBOX_KEY = 'employee-inbox';
function mimeDecodeWords(s) {
  return String(s || '').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (m, cs, enc, txt) => {
    try {
      const buf = /b/i.test(enc) ? Buffer.from(txt, 'base64') : Buffer.from(txt.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (x, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
      return new TextDecoder(cs.toLowerCase()).decode(buf);
    } catch (e) { return txt; }
  }).replace(/\?=\s+=\?/g, '');
}
function mimeHeaders(block) {
  const h = {};
  block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).forEach(line => { const i = line.indexOf(':'); if (i > 0) { const k = line.slice(0, i).trim().toLowerCase(); if (!(k in h)) h[k] = line.slice(i + 1).trim(); } });
  return h;
}
function mimeParam(v, name) { const m = new RegExp(name + '\\s*=\\s*"?([^";]+)"?', 'i').exec(v || ''); return m ? m[1] : ''; }
function mimeBodyToText(body, headers) {
  const te = String(headers['content-transfer-encoding'] || '').toLowerCase(), cs = (mimeParam(headers['content-type'], 'charset') || 'utf-8').toLowerCase();
  let buf;
  if (te === 'base64') buf = Buffer.from(body.replace(/\s+/g, ''), 'base64');
  else if (te === 'quoted-printable') buf = Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (x, hh) => String.fromCharCode(parseInt(hh, 16))), 'latin1');
  else buf = Buffer.from(body, 'latin1');
  try { return new TextDecoder(cs).decode(buf); } catch (e) { return buf.toString('utf8'); }
}
// Collects the first text/plain and text/html parts (walks multipart).
function mimeParse(raw, out = { text: '', html: '' }, depth = 0) {
  const sep = raw.search(/\r?\n\r?\n/);
  const headerBlock = sep < 0 ? raw : raw.slice(0, sep), body = sep < 0 ? '' : raw.slice(sep).replace(/^\r?\n\r?\n/, '');
  const h = mimeHeaders(headerBlock), ct = String(h['content-type'] || 'text/plain').toLowerCase();
  if (depth === 0) out.headers = h;
  if (/^multipart\//.test(ct) && depth < 6) {
    const b = mimeParam(h['content-type'], 'boundary');
    if (b) body.split('--' + b).slice(1).forEach(part => { if (!/^--/.test(part)) mimeParse(part.replace(/^\r?\n/, ''), out, depth + 1); });
  } else if (/^text\/html/.test(ct) && !out.html && !/attachment/i.test(h['content-disposition'] || '')) out.html = mimeBodyToText(body, h);
  else if (/^text\/plain/.test(ct) && !out.text && !/attachment/i.test(h['content-disposition'] || '')) out.text = mimeBodyToText(body, h);
  return out;
}
const htmlToText = html => String(html || '').replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(n))
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
// A verification / one-time code, if the email has one.
function findEmailCode(subject, text) {
  const s = `${subject}\n${text}`;
  const near = /(code|passcode|verification|verify|one[- ]time|OTP|PIN)[^0-9]{0,120}?\b([0-9]{4,8})\b/i.exec(s) || /\b([0-9]{4,8})\b[^0-9\n]{0,40}(is your|is the|code)/i.exec(s);
  if (!near) return '';
  const code = /^[0-9]+$/.test(near[2] || '') ? near[2] : near[1];
  return /^(19|20)\d\d$/.test(code) ? '' : code;   // not a year
}
app.post('/api/inbound-email', async (req, res) => {
  try {
    const token = process.env.INBOUND_EMAIL_TOKEN;
    const given = String(req.headers['x-inbound-token'] || '');
    if (!token || given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) return res.status(401).json({ error: 'Not allowed.' });
    const { to, from, raw } = req.body || {};
    if (!raw) return res.status(400).json({ error: 'No message.' });
    const rawStr = Buffer.from(String(raw), 'base64').toString('latin1').slice(0, 6_000_000);
    const p = mimeParse(rawStr), hd = p.headers || {};
    const subject = mimeDecodeWords(hd.subject || '(no subject)').slice(0, 300);
    const text = (p.text || htmlToText(p.html)).slice(0, 20000);
    const msg = { id: 'em_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'), at: new Date().toISOString(),
      to: String(to || hd.to || '').toLowerCase().slice(0, 200), from: mimeDecodeWords(hd.from || from || '').slice(0, 200),
      subject, text, html: String(p.html || '').slice(0, 250000), code: findEmailCode(subject, text), read: false };
    const list = JSON.parse(await redis.get(EMP_INBOX_KEY) || '[]');
    list.push(msg);
    await redis.set(EMP_INBOX_KEY, JSON.stringify(list.slice(-300)));
    console.log(`[employee-inbox] ${msg.to} <- ${msg.from}: ${subject}${msg.code ? ' (code)' : ''}`);
    res.json({ ok: true });
    // Text alert to the office's forwarding numbers.
    try {
      const st = await getAppSettings();
      if ((st.employeeInbox || {}).textAlerts === false || !twilioReady()) return;
      const nums = [...new Set(String((st.teamTexts || {}).forwardRepliesTo || '').split(/[,;\n]+/).map(x => toE164(x)).filter(Boolean))].slice(0, 5);
      const who = msg.to.split('@')[0] || 'employee';
      const body = msg.code ? `Amazon Service: email for ${who} \u2014 code ${msg.code} (${subject.slice(0, 60)})` : `Amazon Service: email for ${who} \u2014 ${subject.slice(0, 100)}`;
      for (const n of nums) await twilioSend(n, body).catch(e => console.error('Inbox alert failed:', e.message));
    } catch (e) {}
  } catch (err) { console.error('Inbound email failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});
app.get('/api/admin/employee-inbox', requireAuth, requireAdmin, async (req, res) => {
  try { const list = JSON.parse(await redis.get(EMP_INBOX_KEY) || '[]'); res.json({ messages: list.slice().reverse(), configured: !!process.env.INBOUND_EMAIL_TOKEN }); }
  catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/employee-inbox/read', requireAuth, requireAdmin, async (req, res) => {
  try {
    const ids = new Set(((req.body || {}).ids || []).map(String)), all = !!(req.body || {}).all;
    const list = JSON.parse(await redis.get(EMP_INBOX_KEY) || '[]'); list.forEach(m => { if (all || ids.has(m.id)) m.read = true; });
    await redis.set(EMP_INBOX_KEY, JSON.stringify(list)); res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});
app.post('/api/admin/employee-inbox/delete', requireAuth, requireAdmin, async (req, res) => {
  try {
    const ids = new Set(((req.body || {}).ids || []).map(String));
    const list = JSON.parse(await redis.get(EMP_INBOX_KEY) || '[]').filter(m => !ids.has(m.id));
    await redis.set(EMP_INBOX_KEY, JSON.stringify(list)); res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not delete.' }); }
});

// ---- Links sent to an employee's HUNK Portal (e.g. an Amazon background-check link) ----
const CREW_LINKS_KEY = 'crew-link-pushes';
app.post('/api/admin/employee-inbox/:id/push', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { employee, url, label, note } = req.body || {};
    if (!employee || !/^https?:\/\//i.test(String(url || ''))) return res.status(400).json({ error: 'Choose an employee and a link.' });
    const msg = JSON.parse(await redis.get(EMP_INBOX_KEY) || '[]').find(m => m.id === req.params.id);
    const links = JSON.parse(await redis.get(CREW_LINKS_KEY) || '[]');
    const item = { id: 'lk_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'), at: new Date().toISOString(), by: req.userEmail || '',
      name: String(employee).slice(0, 120), url: String(url).slice(0, 2000), label: String(label || 'Open link').slice(0, 120), note: String(note || '').trim().slice(0, 500),
      subject: msg ? msg.subject : '', emailId: req.params.id, openedAt: null, doneAt: null };
    links.push(item);
    await redis.set(CREW_LINKS_KEY, JSON.stringify(links.slice(-500)));
    console.log(`[crew-links] sent to ${item.name}: ${item.subject || item.label}`);
    res.json({ ok: true, item });
  } catch (err) { console.error('Send link failed:', err.message); res.status(500).json({ error: 'Could not send.' }); }
});
app.get('/api/admin/crew-links', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ links: JSON.parse(await redis.get(CREW_LINKS_KEY) || '[]') }); } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.get('/api/crew/links', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const k = nameCoreKey(me);
    res.json({ links: JSON.parse(await redis.get(CREW_LINKS_KEY) || '[]').filter(l => nameCoreKey(l.name) === k && !l.doneAt)
      .map(l => ({ id: l.id, at: l.at, url: l.url, label: l.label, note: l.note, subject: l.subject, opened: !!l.openedAt })) });
  } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/crew/links/:id/:what', async (req, res) => {
  try {
    if (!['opened', 'done'].includes(req.params.what)) return res.status(404).json({ error: 'Not found.' });
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const links = JSON.parse(await redis.get(CREW_LINKS_KEY) || '[]');
    const l = links.find(x => x.id === req.params.id && nameCoreKey(x.name) === nameCoreKey(me));
    if (!l) return res.status(404).json({ error: 'Not found.' });
    if (req.params.what === 'opened') { if (!l.openedAt) l.openedAt = new Date().toISOString(); }
    else { l.doneAt = new Date().toISOString(); if (!l.openedAt) l.openedAt = l.doneAt; }
    await redis.set(CREW_LINKS_KEY, JSON.stringify(links));
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

// ======================================================================
// EMPLOYEE BIO & PHOTO (for HunkWare's bio page and Amazon's technician
// photo). The office requests it (or it's requested automatically 3 days
// after a new hire's start date); the employee answers three questions and
// uploads a photo in the HUNK Portal; AI writes the bio; the office approves.
// ======================================================================
const BIOS_KEY = 'employee-bios';
const BIO_PHOTO_PREFIX = 'employee-bio-photo-';          // + key  (background replaced)
const BIO_PHOTO_ORIG_PREFIX = 'employee-bio-photo-orig-'; // + key  (as taken)
const BIO_QUESTIONS = [
  'Where are you from, and what do you enjoy doing when you\u2019re not on a job?',
  'What do you like most about working at College Hunks, or what made you want to join the team?',
  'What\u2019s a fun fact about you, or a goal you\u2019re working toward?'
];
const bioKey = name => nameCoreKey(name).replace(/[^a-z0-9]+/g, '-');
async function loadBios() { return JSON.parse(await redis.get(BIOS_KEY) || '{}'); }
async function saveBios(b) { await redis.set(BIOS_KEY, JSON.stringify(b)); }
function bioRequest(bios, name, by, auto) {
  const k = bioKey(name);
  const cur = bios[k];
  if (cur && (cur.status === 'requested' || cur.status === 'submitted' || cur.status === 'approved')) return false;
  bios[k] = Object.assign({}, cur || {}, { key: k, name, status: 'requested', requestedAt: new Date().toISOString(), requestedBy: by || '', auto: !!auto });
  return true;
}
async function writeBio(firstName, answers) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const fallback = () => answers.filter(Boolean).map(a => a.trim().replace(/([^.!?])$/, '$1.')).join(' ');
  if (!apiKey) return fallback();
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 400, messages: [{ role: 'user', content:
        `Write a short, friendly bio (3 to 5 sentences) for a College Hunks Hauling Junk & Moving team member in Augusta, GA, for the company's website and customer-facing profiles. ` +
        `Write in the third person using only the first name "${firstName}". Warm, upbeat and professional; plain language; no exaggeration or invented facts -- use only what is in the answers below. ` +
        `Leave out anything inappropriate for customers. Reply with the bio text only.\n\n` +
        BIO_QUESTIONS.map((q, i) => `Q: ${q}\nA: ${answers[i] || '(no answer)'}`).join('\n\n') }] })
    });
    if (!r.ok) return fallback();
    const d = await r.json();
    const text = ((d.content || []).find(c => c.type === 'text') || {}).text || '';
    return text.trim() || fallback();
  } catch (e) { return fallback(); }
}
const bioPublic = b => ({ key: b.key, name: b.name, status: b.status, requestedAt: b.requestedAt, auto: !!b.auto, submittedAt: b.submittedAt || null, approvedAt: b.approvedAt || null, answersSavedAt: b.answersSavedAt || null,
  answers: b.answers || [], bio: b.bio || '', bgReplaced: b.bgReplaced !== false, hasPhoto: !!b.hasPhoto, photoFlags: b.photoFlags || [],
  photoRedo: b.photoRedo || null, photoRedoneAt: b.photoRedoneAt || null });
// Office
app.get('/api/admin/bios', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ bios: Object.values(await loadBios()).map(bioPublic), questions: BIO_QUESTIONS }); } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/bios/request', requireAuth, requireAdmin, async (req, res) => {
  try {
    const names = ((req.body || {}).names || []).map(String).filter(Boolean).slice(0, 200), again = !!(req.body || {}).again;
    const photoOnly = !!(req.body || {}).photoOnly, reason = String((req.body || {}).reason || '').trim().slice(0, 500);
    const bios = await loadBios(); let n = 0;
    names.forEach(name => {
      const k = bioKey(name);
      // "Ask for a new photo": the written answers and bio stay; only the photo is redone.
      if (photoOnly && bios[k]) {
        Object.assign(bios[k], { status: 'requested', requestedAt: new Date().toISOString(), requestedBy: req.userEmail || '', auto: false,
          photoRedo: { reason, at: new Date().toISOString(), by: req.userEmail || '' } });
        n++; return;
      }
      // "Ask again": a fresh bio & photo, any number of times. Their last
      // answers come back pre-filled so they can edit instead of retyping.
      if (again && bios[k]) { bios[k].status = 'none'; delete bios[k].photoRedo; bios[k].askAgain = true; }
      if (bioRequest(bios, name, req.userEmail, false)) n++;
    });
    await saveBios(bios); res.json({ ok: true, requested: n });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});
app.get('/api/admin/bios/:key/photo', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ photo: await redis.get((req.query.orig ? BIO_PHOTO_ORIG_PREFIX : BIO_PHOTO_PREFIX) + req.params.key) }); } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/bios/:key', requireAuth, requireAdmin, async (req, res) => {
  try {
    const bios = await loadBios(), b = bios[req.params.key];
    if (!b) return res.status(404).json({ error: 'Not found.' });
    const { bio, approve, photo, cancel } = req.body || {};
    if (cancel) { delete bios[req.params.key]; await saveBios(bios); return res.json({ ok: true }); }
    if (typeof bio === 'string') b.bio = bio.trim().slice(0, 2000);
    if (photo && /^data:image\/(jpeg|png);base64,/.test(photo) && photo.length < 6_000_000) { await redis.set(BIO_PHOTO_PREFIX + b.key, photo); b.bgReplaced = true; b.hasPhoto = true; }
    if (approve) { b.status = 'approved'; b.approvedAt = new Date().toISOString(); b.approvedBy = req.userEmail || ''; }
    await saveBios(bios); res.json({ ok: true, bio: bioPublic(b) });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});
// Employee (HUNK Portal)
app.get('/api/crew/bio', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const b = (await loadBios())[bioKey(me)];
    res.json({ pending: !!(b && b.status === 'requested'), status: b ? b.status : 'none', questions: BIO_QUESTIONS, answers: b ? (b.answers || []) : [],
      photoRedo: b && b.status === 'requested' && b.photoRedo ? { reason: b.photoRedo.reason || '' } : null,
      askAgain: !!(b && b.status === 'requested' && b.askAgain) });
  } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/crew/bio', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const { answers, photo, photoOriginal, bgReplaced, saveAnswersOnly, photoFlags } = req.body || {};
    const ans = (Array.isArray(answers) ? answers : []).slice(0, 3).map(a => String(a || '').trim().slice(0, 800));
    // "Save -- I'll do the photo later": keep the answers; the request stays open (and the reminders keep coming).
    if (saveAnswersOnly) {
      if (!ans.some(Boolean)) return res.status(400).json({ error: 'Answer at least one question first.' });
      const bios0 = await loadBios(), k0 = bioKey(me);
      const b0 = bios0[k0] || (bios0[k0] = { key: k0, name: me, status: 'requested', requestedAt: new Date().toISOString(), requestedBy: 'self' });
      b0.answers = ans; b0.answersSavedAt = new Date().toISOString(); delete b0.askAgain;
      await saveBios(bios0);
      return res.json({ ok: true, saved: true });
    }
    if (ans.filter(Boolean).length < 3) return res.status(400).json({ error: 'Please answer all three questions.' });
    if (!/^data:image\/(jpeg|png);base64,/.test(String(photo || '')) || photo.length > 6_000_000) return res.status(400).json({ error: 'Please add your photo.' });
    const bios = await loadBios(), k = bioKey(me);
    const b = bios[k] || (bios[k] = { key: k, name: me, requestedAt: new Date().toISOString(), requestedBy: 'self' });
    await redis.set(BIO_PHOTO_PREFIX + k, photo);
    if (/^data:image\/(jpeg|png);base64,/.test(String(photoOriginal || '')) && photoOriginal.length < 6_000_000) await redis.set(BIO_PHOTO_ORIG_PREFIX + k, photoOriginal);
    const parts = String(me).split(','), first = ((parts[1] || parts[0] || '').trim().split(/\s+/)[0]) || me;
    // A photo-only redo keeps the bio as it was (including any office edits).
    const keepBio = !!(b.photoRedo && b.bio);
    if (b.photoRedo) { b.photoRedoneAt = new Date().toISOString(); b.lastPhotoRedo = b.photoRedo; delete b.photoRedo; }
    delete b.askAgain;
    Object.assign(b, { name: b.name || me, answers: ans, bio: keepBio ? b.bio : await writeBio(first, ans), status: 'submitted', submittedAt: new Date().toISOString(), bgReplaced: bgReplaced !== false, hasPhoto: true,
      photoFlags: (Array.isArray(photoFlags) ? photoFlags : []).map(String).filter(k => BIO_PHOTO_ISSUES[k] || /^(dark|small|blurry|noface)$/.test(k)).slice(0, 8) });
    await saveBios(bios);
    console.log(`[bio] ${me} submitted bio & photo`);
    res.json({ ok: true, bio: b.bio });
  } catch (err) { console.error('Bio submit failed:', err.message); res.status(500).json({ error: 'Could not save \u2014 try again.' }); }
});
// AI look at a bio photo before it's submitted: sunglasses, hat, other
// people, no College Hunks shirt, face hidden. Friendly reasons come back to
// the HUNK Portal; anything sent anyway is flagged for the office.
const BIO_PHOTO_ISSUES = {
  sunglasses: 'Please take off your sunglasses \u2014 customers like to see your eyes.',
  hat: 'Please take off your hat for this one.',
  others: 'Only you in the photo, please \u2014 no one else in the shot.',
  no_shirt: 'Please wear your College Hunks shirt for this photo.',
  face: 'We can\u2019t see your face clearly \u2014 face the camera and try again.',
  not_photo: 'That doesn\u2019t look like a photo of you \u2014 please take a new one.'
};
async function reviewBioPhoto(dataUri) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const m = /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(String(dataUri || ''));
  if (!apiKey || !m) return { issues: [], checked: false };
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 300, messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } },
        { type: 'text', text: 'This is meant to be a professional profile photo of one College Hunks Hauling Junk & Moving employee (the company colors are green and orange; any College Hunks shirt, polo or tank top counts as their shirt). ' +
          'Reply with JSON only, no other text: {"sunglasses":bool,"hat":bool,"others":bool,"no_shirt":bool,"face":bool,"not_photo":bool}. ' +
          'sunglasses = wearing sunglasses or tinted glasses (clear eyeglasses are fine). hat = wearing a hat or cap. others = another person (or part of one, like an arm or face) is clearly visible. ' +
          'no_shirt = not wearing a College Hunks shirt (green/orange company shirt). face = the face is not clearly visible (turned away, covered, very blurry). not_photo = not a real photo of a person. ' +
          'Only mark something true when you are fairly sure.' }
      ] }] })
    });
    if (!r.ok) return { issues: [], checked: false };
    const d = await r.json();
    const text = ((d.content || []).find(c => c.type === 'text') || {}).text || '';
    const j = JSON.parse((text.match(/\{[\s\S]*\}/) || ['{}'])[0]);
    const issues = Object.keys(BIO_PHOTO_ISSUES).filter(k => j[k] === true);
    return { issues, checked: true };
  } catch (e) { return { issues: [], checked: false }; }
}
app.post('/api/crew/bio/check', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const photo = String((req.body || {}).photo || '');
    if (!/^data:image\/(jpeg|png);base64,/.test(photo) || photo.length > 6_000_000) return res.status(400).json({ error: 'No photo.' });
    const r = await reviewBioPhoto(photo);
    res.json({ issues: r.issues.map(k => ({ code: k, message: BIO_PHOTO_ISSUES[k] })), checked: r.checked });
  } catch (err) { res.json({ issues: [], checked: false }); }
});
// New hires: requested automatically 3 days after the scheduled start date.
async function autoRequestNewHireBios() {
  try {
    const cands = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
    const cutoff = new Date(Date.now() - 3 * 864e5).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const earliest = new Date(Date.now() - 45 * 864e5).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });   // don't sweep up old hires
    const bios = await loadBios(); let n = 0;
    cands.filter(c => c.startingDate && c.startingDate <= cutoff && c.startingDate >= earliest && !/withdrawn|declined|cancel/i.test(String(c.status || '')) && c.firstName && c.lastName)
      .forEach(c => { const name = `${c.lastName}, ${c.firstName}`; if (!bios[bioKey(name)] && bioRequest(bios, name, 'automatic', true)) n++; });
    if (n) { await saveBios(bios); console.log(`[bio] requested automatically for ${n} new hire(s)`); }
  } catch (e) { console.error('Auto bio request failed:', e.message); }
}
setTimeout(autoRequestNewHireBios, 60 * 1000);
setInterval(autoRequestNewHireBios, 6 * 3600 * 1000);

// ---- Text-message consent (opt-in), collected in the HUNK Portal ----
// The exact wording each employee agreed to is kept with their answer.
const TT_CONSENT_KEY = 'team-text-consents';
const SMS_CONSENT_VERSION = '2026-11-02';
const SMS_CONSENT_TEXT = 'I agree to receive work-related text messages from College Hunks Hauling Junk & Moving (Henson Hauling, LLC) at the mobile number above, including schedule and job updates, safety and weather alerts, and company announcements. Message frequency varies. Message and data rates may apply. Reply STOP to opt out at any time, or HELP for help. Consent is not a condition of employment.';
async function teamTextConsents() { return JSON.parse(await redis.get(TT_CONSENT_KEY) || '{}'); }
app.get('/api/crew/sms-consent', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const c = (await teamTextConsents())[nameCoreKey(me)] || null;
    const contacts = await getEmployeeContactsMap();
    const phone = (contacts[nameCoreKey(me)] || {}).phone || '';
    res.json({ answered: !!c, agree: c ? !!c.agree : null, phone: (c && c.phone) || phone, text: SMS_CONSENT_TEXT, version: SMS_CONSENT_VERSION });
  } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/crew/sms-consent', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const agree = (req.body || {}).agree === true;
    const digits = String((req.body || {}).phone || '').replace(/\D/g, '').replace(/^1(\d{10})$/, '$1');
    if (agree && digits.length !== 10) return res.status(400).json({ error: 'Enter your 10-digit mobile number.' });
    const phone = agree ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : '';
    const all = await teamTextConsents();
    all[nameCoreKey(me)] = { name: me, agree, phone, at: new Date().toISOString(), version: SMS_CONSENT_VERSION, text: agree ? SMS_CONSENT_TEXT : '',
      ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(), ua: String(req.headers['user-agent'] || '').slice(0, 200) };
    await redis.set(TT_CONSENT_KEY, JSON.stringify(all));
    if (agree) {   // keep the roster's phone in step with the number they confirmed
      const contacts = JSON.parse(await redis.get('employee-contacts') || '{}');
      const k = nameCoreKey(me); contacts[k] = Object.assign({}, contacts[k] || {}, { name: (contacts[k] || {}).name || me, phone, updatedAt: new Date().toISOString(), by: 'self (text consent)' });
      await redis.set('employee-contacts', JSON.stringify(contacts));
    }
    console.log(`[sms-consent] ${me} ${agree ? 'agreed' : 'declined'}`);
    res.json({ ok: true });
  } catch (err) { console.error('SMS consent failed:', err.message); res.status(500).json({ error: 'Could not save \u2014 try again.' }); }
});

async function teamTextPeople() {
  const rules = await loadRoleRules();
  const [weeksRaw, manualRaw] = await Promise.all([redis.get('labor-weeks'), redis.get('roster-manual-additions')]);
  const contacts = await getEmployeeContactsMap();
  const optouts = new Set(JSON.parse(await redis.get(TT_OPTOUT_KEY) || '[]'));
  const consents = await teamTextConsents();
  return computeRosterNames(JSON.parse(weeksRaw || '[]'), JSON.parse(manualRaw || '[]')).map(name => {
    const phone = toE164((contacts[nameCoreKey(name)] || {}).phone);
    const c = consents[nameCoreKey(name)];
    return { name, phone, phoneDisplay: phone ? prettyPhone(phone) : '', captain: rules.isCaptain(name), wingman: rules.isWingman(name), optedOut: !!phone && optouts.has(phone),
      consent: c ? (c.agree ? 'agreed' : 'declined') : 'none', consentAt: c ? c.at : null };
  }).sort((a, b) => a.name.localeCompare(b.name));
}
app.get('/api/admin/team-texts/people', requireAuth, requireAdmin, async (req, res) => {
  try { res.json({ configured: twilioReady(), people: await teamTextPeople() }); }
  catch (err) { res.status(500).json({ error: 'Could not load the roster.' }); }
});
app.get('/api/admin/team-texts', requireAuth, requireAdmin, async (req, res) => {
  try {
    const sent = JSON.parse(await redis.get(TT_LOG_KEY) || '[]').slice(-60).reverse();
    for (const e of sent) if (e.survey) { const sv = e.survey; e.survey = { type: sv.type, options: ttSurveyChoices(sv), anonymous: !!sv.anonymous, closed: !!sv.closed, noteLabel: sv.noteLabel || '' }; e.results = await ttSurveyResults({ ...e, survey: sv }, true); }
    const inbox = JSON.parse(await redis.get(TT_INBOX_KEY) || '[]').slice(-200).reverse();
    res.json({ configured: twilioReady(), sent, inbox, unread: inbox.filter(m => !m.read).length });
  } catch (err) { res.status(500).json({ error: 'Could not load messages.' }); }
});
// Team Messages photos, at a public address (Twilio fetches them to deliver
// the picture message; the HUNK Portal and dashboard show them). The id is
// 36 random hex characters, so the address can't be guessed.
const TT_MEDIA_PREFIX = 'team-text-media-';
app.get('/api/tt-media/:id', async (req, res) => {
  try {
    const id = String(req.params.id || '');
    if (!/^[a-f0-9]{36}$/.test(id)) return res.status(404).end();
    const uri = await redis.get(TT_MEDIA_PREFIX + id);
    const m = /^data:(image\/[a-z]+);base64,(.*)$/s.exec(uri || '');
    if (!m) return res.status(404).end();
    res.set('Content-Type', m[1]); res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(Buffer.from(m[2], 'base64'));
  } catch (err) { res.status(500).end(); }
});
// A phone reaction (tapback) arrives as text that repeats the whole message,
// like 'Liked "..."' or '[emoji] to "..."'. Returns just the emoji, or null.
function ttReaction(text){
  const t = String(text || '').trim(), Q = '["\u201c\u201d\u201e\u00ab\u00bb\u2018\u2019\']';
  const words = { 'liked': '\ud83d\udc4d', 'loved': '\u2764\ufe0f', 'laughed at': '\ud83d\ude02', 'emphasized': '\u203c\ufe0f', 'questioned': '\u2753', 'disliked': '\ud83d\udc4e' };
  let m = new RegExp('^(liked|loved|laughed at|emphasized|questioned|disliked)\\s+' + Q + '[\\s\\S]*' + Q + '\\s*$', 'i').exec(t);
  if(m) return words[m[1].toLowerCase()];
  m = new RegExp('^(?:reacted\\s+)?(\\S{1,8})\\s+to\\s+' + Q + '[\\s\\S]*' + Q + '\\s*$', 'i').exec(t);
  if(m && !/[a-z0-9]/i.test(m[1])) return m[1];
  return null;
}
// ---- Quick surveys (Team Messages) ----
// A survey is a sent message with entry.survey = { type: 'yn' | 'choice',
// options: [{ key: 'A', label }], anonymous, closed, salt }. Answers live in a
// Redis hash (one field per person, so simultaneous answers can't overwrite
// each other). Anonymous surveys store a salted hash instead of the name and
// only totals ever leave the server.
const TT_SURVEY_PREFIX = 'team-text-survey-';
function ttSurveyTail(sv) {
  if (!sv) return '';
  const anon = sv.anonymous ? ' Your answer is anonymous.' : '';
  if (sv.type === 'yn') return `\n\nReply Y for Yes or N for No.${anon}`;
  if (sv.type === 'signup') return `\n\nFirst come, first served \u2014 each one can only be taken once. Reply with a letter${sv.noteLabel ? ', then ' + sv.noteLabel : ''} (e.g. "B${sv.noteLabel ? ' \u2026' : ''}"), or pick in the HUNK Portal to see what\u2019s still open:\n${(sv.options || []).map(o => `${o.key}) ${o.label}`).join('\n')}`;
  return `\n\nReply with a letter:\n${(sv.options || []).map(o => `${o.key}) ${o.label}`).join('\n')}${anon ? '\n' + anon.trim() : ''}`;
}
function ttSurveyChoices(sv) { return sv.type === 'yn' ? [{ key: 'Y', label: 'Yes' }, { key: 'N', label: 'No' }] : (sv.options || []); }
// A reply's answer, or null if it isn't one. Reads the first word ("No, but
// ..." is No; "b" is B) or an exact option label.
function ttSurveyParse(sv, text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const first = t.split(/[\s,.!?:;)\-]+/).filter(Boolean)[0] || '';
  const w = first.replace(/^\(/, '').toUpperCase();
  if (sv.type === 'yn') {
    if (/^(Y|YES|YEP|YEAH|YEA|YUP|SURE)$/.test(w)) return 'Y';
    if (/^(N|NO|NOPE|NAH)$/.test(w)) return 'N';
    if (/^\ud83d\udc4d/.test(t)) return 'Y';
    if (/^\ud83d\udc4e/.test(t)) return 'N';
    return null;
  }
  const opts = sv.options || [];
  if (/^[A-Z]$/.test(w) && opts.some(o => o.key === w)) return w;
  const exact = opts.find(o => o.label.trim().toLowerCase() === t.toLowerCase());
  return exact ? exact.key : null;
}
// ---- Sign-up surveys ----
// type 'signup': each choice can be claimed by one person (first come, first
// served) plus an optional note (instructions in sv.noteLabel). Claims live
// in a Redis hash, option key -> person; HSETNX makes the claim atomic so two
// people can't take the same spot at once.
const TT_SIGNUP_PREFIX = 'team-text-signup-';
// A texted answer: the letter (first word) and the rest as the note.
function ttSignupParse(sv, text) {
  const t = String(text || '').trim();
  const m = /^\(?([A-Za-z])(?:\)|\b)[\s,.:;\-)]*([\s\S]*)$/.exec(t);
  const opts = sv.options || [];
  if (m && opts.some(o => o.key === m[1].toUpperCase())) return { key: m[1].toUpperCase(), note: m[2].trim() };
  const exact = opts.find(o => o.label.trim().toLowerCase() === t.toLowerCase());
  return exact ? { key: exact.key, note: '' } : null;
}
async function ttSignupClaims(entry) {
  const raw = await redis.hgetall(TT_SIGNUP_PREFIX + entry.id) || {};
  const out = {}; for (const k of Object.keys(raw)) { try { out[k] = JSON.parse(raw[k]); } catch (e) {} }
  return out;
}
// Claims (or changes to) a spot, or gives it up when choice is null.
// Returns { ok } or { taken: true }.
async function ttSignupClaim(entry, name, phone, choice, note, via) {
  const sv = entry.survey, who = ttSurveyWho(sv, name, phone), hk = TT_SIGNUP_PREFIX + entry.id;
  const prevRaw = await redis.hget(TT_SURVEY_PREFIX + entry.id, who);
  const prev = prevRaw ? JSON.parse(prevRaw) : null;
  const release = async key => { const cur = await redis.hget(hk, key); if (cur && JSON.parse(cur).who === who) await redis.hdel(hk, key); };
  if (!choice) {
    if (prev && prev.choice) await release(prev.choice);
    await redis.hdel(TT_SURVEY_PREFIX + entry.id, who);
    return { ok: true };
  }
  if (!prev || prev.choice !== choice) {
    const got = await redis.hsetnx(hk, choice, JSON.stringify({ who, name: name || '', at: new Date().toISOString() }));
    if (!got) { const cur = await redis.hget(hk, choice); if (!cur || JSON.parse(cur).who !== who) return { taken: true }; }
    if (prev && prev.choice) await release(prev.choice);
  }
  const rec = { choice, note: String(note || '').trim().slice(0, 500), at: new Date().toISOString(), via, name: name || '', phone: phone || '' };
  await redis.hset(TT_SURVEY_PREFIX + entry.id, who, JSON.stringify(rec));
  return { ok: true };
}
// What one person sees: the open spots plus their own.
async function ttSignupForCrew(entry, name, phone) {
  const sv = entry.survey, who = ttSurveyWho(sv, name, phone), claims = await ttSignupClaims(entry);
  const v = await redis.hget(TT_SURVEY_PREFIX + entry.id, who); const my = v ? JSON.parse(v) : null;
  return { type: 'signup', noteLabel: sv.noteLabel || '', closed: !!sv.closed, anonymous: false, myAnswer: my ? my.choice : null, myNote: my ? my.note || '' : '',
    options: ttSurveyChoices(sv).filter(o => !claims[o.key] || claims[o.key].who === who), total: (sv.options || []).length };
}
function ttSurveyWho(sv, name, phone) {
  const id = name ? 'n:' + nameCoreKey(name) : 'p:' + String(phone || '');
  return sv.anonymous ? 'h:' + crypto.createHash('sha256').update(String(sv.salt || '') + '|' + id).digest('hex').slice(0, 32) : id;
}
async function ttSurveyRecord(entry, name, phone, choice, via) {
  const sv = entry.survey;
  const rec = { choice, at: new Date().toISOString(), via };
  if (!sv.anonymous) { rec.name = name || ''; rec.phone = phone || ''; }
  await redis.hset(TT_SURVEY_PREFIX + entry.id, ttSurveyWho(sv, name, phone), JSON.stringify(rec));
}
// Totals for the office. Anonymous: counts only. Otherwise also who picked
// what and who hasn't answered.
async function ttSurveyResults(entry, withNames) {
  const sv = entry.survey, raw = await redis.hgetall(TT_SURVEY_PREFIX + entry.id) || {};
  const answers = Object.values(raw).map(v => { try { return JSON.parse(v); } catch (e) { return null; } }).filter(Boolean);
  const choices = ttSurveyChoices(sv);
  const counts = choices.map(c => ({ key: c.key, label: c.label, count: answers.filter(a => a.choice === c.key).length, names: [] }));
  const recips = (entry.recipients || []).filter(r => !/failed|undelivered/.test(r.status || ''));
  const out = { type: sv.type, anonymous: !!sv.anonymous, closed: !!sv.closed, counts, answered: answers.length, sentTo: recips.length };
  if (sv.type === 'signup') { out.noteLabel = sv.noteLabel || ''; out.open = counts.filter(c => !c.count).length; }
  if (!sv.anonymous && withNames) {
    answers.slice().sort((a, b) => String(a.at).localeCompare(String(b.at))).forEach(a => { const c = counts.find(x => x.key === a.choice); if (c) c.names.push({ name: a.name || prettyPhone(a.phone || ''), at: a.at, via: a.via, note: a.note || '' }); });
    const done = new Set(answers.map(a => a.name ? 'n:' + nameCoreKey(a.name) : 'p:' + a.phone));
    out.waiting = recips.filter(r => !done.has('n:' + nameCoreKey(r.name || '')) && !done.has('p:' + r.phone)).map(r => r.name);
  }
  return out;
}
// The open survey a texted reply answers: the latest message sent to that
// number (in the last 14 days) when it's a survey.
function ttSurveyForPhone(log, phone) {
  const cutoff = new Date(Date.now() - 14 * 864e5).toISOString();
  const latest = log.slice().sort((a, b) => String(b.at).localeCompare(String(a.at))).find(e => String(e.at) >= cutoff && (e.recipients || []).some(r => r.phone === phone && !/failed/.test(r.status || '')));
  return latest && latest.survey && !latest.survey.closed ? latest : null;
}
// ---- Team Messages threads in the HUNK Portal ----
// Messages this crew member received (last 60 days), each with the replies
// to it -- a reply belongs to the latest message sent to that person before
// it arrived (the same rule as the office's view).
app.get('/api/crew/team-threads', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const myKey = nameCoreKey(me);
    const sent = JSON.parse(await redis.get(TT_LOG_KEY) || '[]').slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const inbox = JSON.parse(await redis.get(TT_INBOX_KEY) || '[]');
    const cutoff = new Date(Date.now() - 60 * 864e5).toISOString();
    const firstName = n => { const [last, rest] = String(n || '').split(','); const first = (rest || '').trim().split(/\s+/)[0] || String(n || '').trim(); return rest ? `${first} ${String(last || '').trim().charAt(0)}.` : first; };
    const replies = new Map();
    inbox.forEach(m => {
      const e = m.threadId ? sent.find(x => x.id === m.threadId) : sent.find(x => String(x.at) <= String(m.at) && (x.recipients || []).some(r => r.phone && r.phone === m.from));
      if (!e) return;
      const name = m.name || '';
      (replies.get(e.id) || replies.set(e.id, []).get(e.id)).push({ at: m.at, text: m.text, from: name ? firstName(name) : 'Teammate', mine: !!name && nameCoreKey(name) === myKey });
    });
    const threads = sent.filter(e => String(e.at) >= cutoff && (e.recipients || []).some(r => nameCoreKey(r.name || '') === myKey && !/failed/.test(r.status || '')))
      .map(e => ({ id: e.id, at: e.at, message: e.message, photos: (e.media || []).map(id => publicBase(req) + '/api/tt-media/' + id), replies: (replies.get(e.id) || []).sort((a, b) => String(a.at).localeCompare(String(b.at))) }));
    for (const th of threads) {
      const e = sent.find(x => x.id === th.id);
      if (!e || !e.survey) continue;
      const mine = (e.recipients || []).find(r => nameCoreKey(r.name || '') === myKey) || {};
      if (e.survey.type === 'signup') { try { th.survey = await ttSignupForCrew(e, me, mine.phone); } catch (err) {} continue; }
      let my = null;
      try { const v = await redis.hget(TT_SURVEY_PREFIX + e.id, ttSurveyWho(e.survey, me, mine.phone)); my = v ? JSON.parse(v).choice : null; } catch (err) {}
      th.survey = { type: e.survey.type, options: ttSurveyChoices(e.survey), anonymous: !!e.survey.anonymous, closed: !!e.survey.closed, myAnswer: my };
    }
    const c = (await teamTextConsents())[myKey] || null;
    res.json({ threads, number: process.env.TWILIO_FROM_DISPLAY || '(706) 556-7066', optedIn: !!(c && c.agree) });
  } catch (err) { console.error('Team threads failed:', err.message); res.status(500).json({ error: 'Could not load messages.' }); }
});
// A crew member replies to a thread from inside the HUNK Portal.
app.post('/api/crew/team-threads/:id/reply', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const text = String((req.body || {}).text || '').trim().slice(0, 1000);
    if (!text) return res.status(400).json({ error: 'Type a reply first.' });
    const entry = JSON.parse(await redis.get(TT_LOG_KEY) || '[]').find(x => x.id === req.params.id);
    const mine = entry && (entry.recipients || []).find(r => nameCoreKey(r.name || '') === nameCoreKey(me));
    if (!mine) return res.status(404).json({ error: 'That message wasn\u2019t sent to you.' });
    const inbox = JSON.parse(await redis.get(TT_INBOX_KEY) || '[]');
    inbox.push({ id: 'in_' + Date.now(), at: new Date().toISOString(), from: mine.phone || '', fromDisplay: mine.phone ? prettyPhone(mine.phone) : '', name: me, text, read: false, via: 'app', threadId: entry.id });
    await redis.set(TT_INBOX_KEY, JSON.stringify(inbox.slice(-1000)));
    console.log(`[team-texts] app reply from ${me} on ${entry.id}`);
    res.json({ ok: true });
    // Forward to the office's forwarding numbers, like a texted reply.
    try {
      const fwds = [...new Set(String(((await getAppSettings()).teamTexts || {}).forwardRepliesTo || '').split(/[,;\n]+/).map(x => toE164(x)).filter(Boolean))].filter(n => n !== mine.phone).slice(0, 5);
      if (fwds.length && twilioReady()) for (const f of fwds) await twilioSend(f, `Team reply from ${me} (in app): ${text}`.slice(0, 600)).catch(e => console.error('Reply forward failed:', e.message));
    } catch (e) {}
  } catch (err) { console.error('App reply failed:', err.message); res.status(500).json({ error: 'Could not send \u2014 try again.' }); }
});
// A crew member answers a survey from the HUNK Portal.
app.post('/api/crew/team-threads/:id/answer', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const entry = JSON.parse(await redis.get(TT_LOG_KEY) || '[]').find(x => x.id === req.params.id);
    const mine = entry && (entry.recipients || []).find(r => nameCoreKey(r.name || '') === nameCoreKey(me));
    if (!mine || !entry.survey) return res.status(404).json({ error: 'That survey wasn\u2019t sent to you.' });
    if (entry.survey.closed) return res.status(400).json({ error: 'This survey is closed.' });
    if (entry.survey.type === 'signup') {
      const b = req.body || {}, key = b.cancel ? null : String(b.choice || '').toUpperCase();
      if (key && !ttSurveyChoices(entry.survey).some(c => c.key === key)) return res.status(400).json({ error: 'Pick one of the choices.' });
      const r = await ttSignupClaim(entry, me, mine.phone, key, b.note, 'app');
      if (r.taken) return res.status(409).json({ error: 'Someone just took that one \u2014 pick another.' });
      console.log(`[team-texts] sign-up on ${entry.id} from ${me}: ${key || 'gave up spot'} (app)`);
      return res.json({ ok: true });
    }
    const choice = String((req.body || {}).choice || '').toUpperCase();
    if (!ttSurveyChoices(entry.survey).some(c => c.key === choice)) return res.status(400).json({ error: 'Pick one of the answers.' });
    await ttSurveyRecord(entry, me, mine.phone, choice, 'app');
    console.log(`[team-texts] survey answer on ${entry.id}${entry.survey.anonymous ? '' : ' from ' + me} (app)`);
    res.json({ ok: true });
  } catch (err) { console.error('Survey answer failed:', err.message); res.status(500).json({ error: 'Could not save \u2014 try again.' }); }
});
// The office closes (or reopens) a survey. Closed surveys take no more answers.
app.post('/api/admin/team-texts/:id/survey', requireAuth, requireAdmin, async (req, res) => {
  try {
    const log = JSON.parse(await redis.get(TT_LOG_KEY) || '[]');
    const entry = log.find(x => x.id === req.params.id);
    if (!entry || !entry.survey) return res.status(404).json({ error: 'Survey not found.' });
    entry.survey.closed = !!(req.body || {}).closed;
    await redis.set(TT_LOG_KEY, JSON.stringify(log));
    res.json({ ok: true, closed: entry.survey.closed });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});
// The office frees a sign-up spot (someone can't make it).
app.post('/api/admin/team-texts/:id/signup-release', requireAuth, requireAdmin, async (req, res) => {
  try {
    const entry = JSON.parse(await redis.get(TT_LOG_KEY) || '[]').find(x => x.id === req.params.id);
    if (!entry || !entry.survey || entry.survey.type !== 'signup') return res.status(404).json({ error: 'Sign-up not found.' });
    const key = String((req.body || {}).key || '').toUpperCase();
    const cur = await redis.hget(TT_SIGNUP_PREFIX + entry.id, key);
    if (cur) { await redis.hdel(TT_SIGNUP_PREFIX + entry.id, key); await redis.hdel(TT_SURVEY_PREFIX + entry.id, JSON.parse(cur).who); }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});
app.post('/api/admin/team-texts/read', requireAuth, requireAdmin, async (req, res) => {
  try { const inbox = JSON.parse(await redis.get(TT_INBOX_KEY) || '[]'); inbox.forEach(m => { m.read = true; }); await redis.set(TT_INBOX_KEY, JSON.stringify(inbox)); res.json({ ok: true }); }
  catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});
app.post('/api/admin/team-texts/send', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (!twilioReady()) return res.status(400).json({ error: 'Texting isn\u2019t connected yet \u2014 the Twilio account details still need to be added.' });
    const message = String((req.body || {}).message || '').trim();
    const audience = String((req.body || {}).audience || 'everyone');
    // Photos (picture message): saved under long random ids and served at a
    // public address so Twilio can fetch them.
    const photos = ((req.body || {}).photos || []).filter(x => /^data:image\/(jpeg|png|gif|webp);base64,/.test(String(x))).slice(0, 3);
    if (photos.some(x => x.length > 2_000_000)) return res.status(400).json({ error: 'A photo is too large \u2014 try a smaller one.' });
    const picked = new Set(((req.body || {}).names || []).map(String));
    if (!message && !photos.length) return res.status(400).json({ error: 'Type a message first.' });
    if (message.length > 1200) return res.status(400).json({ error: 'That message is too long (1,200 characters max).' });
    // Quick survey: the message is the question.
    let survey = null;
    const sIn = (req.body || {}).survey;
    if (sIn) {
      if (!message) return res.status(400).json({ error: 'Type the survey question first.' });
      const type = ['choice', 'signup'].includes(sIn.type) ? sIn.type : 'yn';
      const labels = type !== 'yn' ? (Array.isArray(sIn.options) ? sIn.options : []).map(x => String(x || '').trim().slice(0, 80)).filter(Boolean) : [];
      if (type === 'choice' && labels.length < 2) return res.status(400).json({ error: 'Add at least two answer choices.' });
      if (type === 'signup' && !labels.length) return res.status(400).json({ error: 'Add at least one choice to sign up for.' });
      if (labels.length > 26) return res.status(400).json({ error: 'Up to 26 answer choices (A\u2013Z).' });
      survey = { type, options: labels.map((label, i) => ({ key: String.fromCharCode(65 + i), label })), anonymous: type !== 'signup' && !!sIn.anonymous, closed: false, salt: crypto.randomBytes(16).toString('hex') };
      if (type === 'signup') survey.noteLabel = String(sIn.noteLabel || '').trim().slice(0, 200);
    }
    const people = (await teamTextPeople()).filter(p => audience === 'captains' ? p.captain : audience === 'wingmen' ? p.wingman : audience === 'custom' ? picked.has(p.name) : true);
    // Only employees who agreed to texts in the HUNK Portal.
    const sendable = people.filter(p => p.phone && !p.optedOut && p.consent === 'agreed');
    if (!sendable.length) return res.status(400).json({ error: 'No one in that group has agreed to receive texts yet — they’re asked in the HUNK Portal.' });
    const settings = await getAppSettings();
    const noted = new Set(JSON.parse(await redis.get(TT_NOTICED_KEY) || '[]'));
    const cb = publicBase(req) + '/api/twilio/status';
    const media = [];
    for (const ph of photos) { const id = crypto.randomBytes(18).toString('hex'); await redis.set(TT_MEDIA_PREFIX + id, ph); media.push(id); }
    const mediaUrls = media.map(id => publicBase(req) + '/api/tt-media/' + id);
    const entry = { id: 'tt_' + Date.now(), at: new Date().toISOString(), by: req.userEmail || '', audience, message, media, prefix: String((settings.teamTexts || {}).brandPrefix || '').trim(), recipients: [] };
    if (survey) entry.survey = survey;
    for (const p of sendable) {
      const firstTime = !noted.has(p.phone);
      // Every text identifies the business by its registered brand name.
      const prefix = String((settings.teamTexts || {}).brandPrefix || '').trim();
      const branded = prefix && !message.toLowerCase().startsWith(prefix.toLowerCase()) ? `${prefix} ${message}` : message;
      const body = branded + ttSurveyTail(survey) + (firstTime && (settings.teamTexts || {}).optOutNote !== false ? '\n\nReply STOP to opt out.' : '');
      try {
        const d = await twilioSend(p.phone, body, cb, mediaUrls);
        entry.recipients.push({ name: p.name, phone: p.phone, sid: d.sid, status: d.status || 'queued' });
        noted.add(p.phone);
      } catch (e) {
        entry.recipients.push({ name: p.name, phone: p.phone, status: 'failed', error: e.message });
        if (e.code === 21610) { const o = new Set(JSON.parse(await redis.get(TT_OPTOUT_KEY) || '[]')); o.add(p.phone); await redis.set(TT_OPTOUT_KEY, JSON.stringify([...o])); }
      }
      await new Promise(r => setTimeout(r, 120));
    }
    entry.skipped = people.filter(p => !p.phone || p.optedOut).map(p => ({ name: p.name, reason: p.optedOut ? 'opted out' : 'no phone number' }));
    const log = JSON.parse(await redis.get(TT_LOG_KEY) || '[]'); log.push(entry);
    await redis.set(TT_LOG_KEY, JSON.stringify(log.slice(-300)));
    await redis.set(TT_NOTICED_KEY, JSON.stringify([...noted]));
    const failed = entry.recipients.filter(r => r.status === 'failed').length;
    console.log(`[team-texts] ${req.userEmail || ''} sent to ${entry.recipients.length - failed} (${failed} failed, ${entry.skipped.length} skipped)`);
    res.json({ ok: true, sent: entry.recipients.length - failed, failed, skipped: entry.skipped });
  } catch (err) { console.error('Team text send failed:', err.message); res.status(500).json({ error: 'Could not send \u2014 ' + err.message }); }
});
// Twilio -> us: delivery updates for sent texts.
app.post('/api/twilio/status', async (req, res) => {
  if (!twilioSignatureOk(req)) return res.status(403).end();
  try {
    const sid = req.body.MessageSid, status = req.body.MessageStatus;
    const log = JSON.parse(await redis.get(TT_LOG_KEY) || '[]');
    for (let i = log.length - 1; i >= 0 && i >= log.length - 40; i--) {
      const r = (log[i].recipients || []).find(x => x.sid === sid);
      if (r) { r.status = status; if (req.body.ErrorCode) r.error = 'Error ' + req.body.ErrorCode; await redis.set(TT_LOG_KEY, JSON.stringify(log)); break; }
    }
    res.status(204).end();
  } catch (err) { res.status(500).end(); }
});
// Twilio -> us: a reply from someone on the crew.
app.post('/api/twilio/inbound', async (req, res) => {
  if (!twilioSignatureOk(req)) return res.status(403).end();
  res.type('text/xml').send('<Response></Response>');
  try {
    const from = toE164(req.body.From), text = String(req.body.Body || '').trim();
    const person = (await teamTextPeople()).find(p => p.phone === from);
    const word = text.toUpperCase();
    const o = new Set(JSON.parse(await redis.get(TT_OPTOUT_KEY) || '[]'));
    // An answer to an open survey (Y / N / a letter) is recorded as the
    // answer, not as a reply -- and a "YES" answer isn't treated as the
    // opt-in keyword for someone who's already receiving texts.
    if (!o.has(from) && !/^(STOP|STOPALL|UNSUBSCRIBE|CANCEL|END|QUIT|REVOKE|OPTOUT|START|UNSTOP|HELP|INFO)$/.test(word)) {
      const sEntry = ttSurveyForPhone(JSON.parse(await redis.get(TT_LOG_KEY) || '[]'), from);
      // Sign-up: claim the spot and text back whether they got it.
      const su = sEntry && sEntry.survey.type === 'signup' ? ttSignupParse(sEntry.survey, text) : null;
      if (su) {
        const r = await ttSignupClaim(sEntry, person ? person.name : '', from, su.key, su.note, 'text');
        const label = ((sEntry.survey.options || []).find(o => o.key === su.key) || {}).label || su.key;
        let back;
        if (r.taken) {
          const claims = await ttSignupClaims(sEntry), open = (sEntry.survey.options || []).filter(o => !claims[o.key]);
          back = open.length ? `Sorry, ${su.key}) ${label} is already taken. Still open:\n${open.map(o => `${o.key}) ${o.label}`).join('\n')}\nReply with another letter.` : `Sorry, ${su.key}) ${label} is already taken, and everything else is taken too.`;
        } else back = `You\u2019re signed up: ${su.key}) ${label}.${su.note ? `\nNoted: ${su.note.slice(0, 200)}` : ''}\nTo change it, reply with another letter.`;
        console.log(`[team-texts] sign-up on ${sEntry.id} from ${person ? person.name : prettyPhone(from)}: ${su.key}${r.taken ? ' (taken)' : ''} (text)`);
        if (twilioReady()) twilioSend(from, back).catch(e => console.error('Sign-up reply failed:', e.message));
        return;
      }
      const choice = sEntry && sEntry.survey.type !== 'signup' ? ttSurveyParse(sEntry.survey, text) : null;
      if (choice) {
        await ttSurveyRecord(sEntry, person ? person.name : '', from, choice, 'text');
        console.log(`[team-texts] survey answer on ${sEntry.id}${sEntry.survey.anonymous ? '' : ' from ' + (person ? person.name : prettyPhone(from))} (text)`);
        return;
      }
    }
    if (/^(STOP|STOPALL|UNSUBSCRIBE|CANCEL|END|QUIT|REVOKE|OPTOUT)$/.test(word)) o.add(from);
    if (/^(START|UNSTOP|YES)$/.test(word)) o.delete(from);
    await redis.set(TT_OPTOUT_KEY, JSON.stringify([...o]));
    // Opting in (or out) by text: START / YES from a roster employee's
    // number records their consent -- the keywords registered with the
    // Campaign. STOP records them as declined.
    const kwIn = /^(START|UNSTOP|YES)$/.test(word), kwOut = /^(STOP|STOPALL|UNSUBSCRIBE|CANCEL|END|QUIT|REVOKE|OPTOUT)$/.test(word);
    if (person && (kwIn || kwOut)) {
      const all = await teamTextConsents();
      all[nameCoreKey(person.name)] = { name: person.name, agree: kwIn, phone: prettyPhone(from), at: new Date().toISOString(), version: SMS_CONSENT_VERSION,
        text: kwIn ? `Opted in by texting "${word}" to the company number. ${SMS_CONSENT_TEXT}` : '', method: kwIn ? 'text-keyword' : 'text-stop' };
      await redis.set(TT_CONSENT_KEY, JSON.stringify(all));
      console.log(`[sms-consent] ${person.name} ${kwIn ? 'opted in' : 'opted out'} by text (${word})`);
    }
    const inbox = JSON.parse(await redis.get(TT_INBOX_KEY) || '[]');
    inbox.push({ id: 'in_' + Date.now(), at: new Date().toISOString(), from, fromDisplay: prettyPhone(from), name: person ? person.name : '', text, read: false });
    await redis.set(TT_INBOX_KEY, JSON.stringify(inbox.slice(-1000)));
    // Forward to every number on the list (except whoever sent the reply).
    const fwds = [...new Set(String(((await getAppSettings()).teamTexts || {}).forwardRepliesTo || '').split(/[,;\n]+/).map(x => toE164(x)).filter(Boolean))].filter(n => n !== from).slice(0, 5);
    if (fwds.length && twilioReady()) {
      const rx = ttReaction(text);
      const msg = `Team reply from ${person ? person.name : prettyPhone(from)}: ${rx ? 'reacted ' + rx : text}`.slice(0, 600);
      for (const fwd of fwds) await twilioSend(fwd, msg).catch(e => console.error('Reply forward failed:', e.message));
    }
  } catch (err) { console.error('Team text inbound failed:', err.message); }
});

// ============ Broker Info Packet: AI helpers ============
async function brokerClaude(tool, content, maxTokens) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('AI is not configured on the server.');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: maxTokens || 2000, tools: [tool], tool_choice: { type: 'tool', name: tool.name }, messages: [{ role: 'user', content }] })
  });
  if (!r.ok) throw new Error('AI request failed (' + r.status + ')');
  const d = await r.json();
  const out = (d.content || []).find(c => c.type === 'tool_use');
  if (!out) throw new Error('AI returned nothing.');
  return out.input;
}
// Typical used market value for each truck.
app.post('/api/admin/broker/estimate-truck-values', requireAuth, async (req, res) => {
  try {
    const trucks = ((req.body || {}).trucks || []).slice(0, 20);
    if (!trucks.length) return res.status(400).json({ error: 'No trucks.' });
    const list = trucks.map((t, i) => `${i}. ${[t.year, t.make, t.model].filter(Boolean).join(' ') || 'unknown'}${t.style ? ', ' + t.style : ''}${t.length ? ', ' + t.length + ' ft box' : ''}${t.isDiesel ? ', diesel' : ''}`).join('\n');
    const out = await brokerClaude({ name: 'report_truck_values', description: 'Estimated current used market value of each truck.',
      input_schema: { type: 'object', properties: { values: { type: 'array', items: { type: 'object', properties: {
        index: { type: 'integer' }, estimate: { type: 'number', description: 'Typical current US used retail value in dollars for this truck in average condition and mileage for its age.' },
        basis: { type: 'string', description: 'A few words, e.g. "typical for a 2019 F-550 with a 16 ft box".' } }, required: ['index', 'estimate', 'basis'] } } }, required: ['values'] } },
      `Estimate the current used market value (US dollars, average condition and typical mileage for the age) of each of these commercial moving trucks owned by a moving company. Use typical dealer/auction prices for comparable box trucks. If a truck's details are too vague, still give your best typical estimate.\n\n${list}`, 1500);
    const values = (out.values || []).filter(v => Number.isInteger(v.index) && v.index >= 0 && v.index < trucks.length && v.estimate > 0)
      .map(v => ({ index: v.index, estimate: Math.round(v.estimate / 500) * 500, basis: String(v.basis || '').slice(0, 160) }));
    console.log(`[broker] estimated ${values.length} truck value(s) for ${req.userEmail || ''}`);
    res.json({ values });
  } catch (err) { console.error('Truck value estimate failed:', err.message); res.status(500).json({ error: 'Could not estimate values \u2014 ' + err.message }); }
});
// Coverages and limits read off the COIs (ACORD certificates).
app.post('/api/admin/broker/read-cois', requireAuth, async (req, res) => {
  try {
    const images = ((req.body || {}).images || []).filter(u => /^data:image\/(png|jpe?g|webp);base64,/.test(u)).slice(0, 12);
    if (!images.length) return res.status(400).json({ error: 'No COI pages to read.' });
    const content = images.map(u => { const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(u); return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }; });
    content.push({ type: 'text', text: 'These are Certificates of Insurance for a moving company. List every coverage shown with its limits, combining the same coverage across certificates. Write limits the way a broker would read them, e.g. "$1,000,000 each occurrence / $2,000,000 aggregate", "$1,000,000 combined single limit", "$100,000 per load". Include insurer, policy number and expiration when shown.' });
    const out = await brokerClaude({ name: 'report_coverages', description: 'Coverages and limits from the certificates.',
      input_schema: { type: 'object', properties: { coverages: { type: 'array', items: { type: 'object', properties: {
        coverage: { type: 'string', description: 'e.g. Commercial General Liability, Automobile Liability, Motor Truck Cargo, Physical Damage, Umbrella Liability, Workers Compensation and Employers Liability' },
        limit: { type: 'string' }, insurer: { type: 'string' }, policyNumber: { type: 'string' }, expires: { type: 'string', description: 'YYYY-MM-DD if shown' } }, required: ['coverage', 'limit'] } } }, required: ['coverages'] } },
      content, 2500);
    const coverages = (out.coverages || []).filter(c => c.coverage).map(c => ({ coverage: String(c.coverage).slice(0, 120), limit: String(c.limit || '').slice(0, 200), insurer: String(c.insurer || '').slice(0, 120), policyNumber: String(c.policyNumber || '').slice(0, 60), expires: String(c.expires || '').slice(0, 10) }));
    console.log(`[broker] read ${coverages.length} coverage(s) from ${images.length} COI page(s) for ${req.userEmail || ''}`);
    res.json({ coverages });
  } catch (err) { console.error('COI read failed:', err.message); res.status(500).json({ error: 'Could not read the COIs \u2014 ' + err.message }); }
});

// ============ Manager Review -> New Hires ============
// A completed onboarding package waits here until (1) the Administrator has
// signed every spot that calls for the employer's signature and (2) a
// manager confirms the new hire was added to HunkWare -- which also adds
// them to the Employee Roster (name + last 4 of SSN from the package).
const employerSignDocs = docs => docs.filter(d => d.requiresEmployerSignature || (d.fields || []).some(f => f.type === 'employer_signature'));
function newHireRosterName(c) {
  const sv = c.sharedFieldValues || {};
  const first = String(sv.employee_first_name || c.firstName || '').trim();
  const last = String(sv.employee_last_name || c.lastName || '').trim();
  return last && first ? `${last}, ${first}` : `${last}${first}`.trim();
}
app.get('/api/admin/new-hires', requireAuth, async (req, res) => {
  try {
    const [candidates, docs] = await Promise.all([redis.get(HIRING_CANDIDATES_KEY).then(r => JSON.parse(r || '[]')), getHiringDocumentsList()]);
    const signDocs = employerSignDocs(docs);
    const cutoff = new Date(Date.now() - 30 * 864e5).toISOString();
    const out = candidates.filter(c => c.status === 'completed').map(c => {
      const sigs = c.employerSignatures || {};
      const needs = signDocs.map(d => ({ id: d.id, name: d.name, signed: !!sigs[d.id], signedBy: (sigs[d.id] || {}).by || '', signedAt: (sigs[d.id] || {}).at || '' }));
      const done = needs.every(n => n.signed) && !!c.hunkwareAddedAt;
      const sv = c.sharedFieldValues || {};
      return { id: c.id, name: `${c.firstName || ''} ${c.lastName || ''}`.trim(), rosterName: newHireRosterName(c),
        phone: String(sv.employee_phone || '').trim(), email: String(sv.employee_email || c.email || '').trim(),   // basic contact info: visible to every manager completedAt: c.completedAt, startingDate: c.startingDate,
        positionTitle: c.positionTitle, employerSignatures: needs, hunkware: c.hunkwareAddedAt ? { at: c.hunkwareAddedAt, by: c.hunkwareAddedBy, roster: c.rosterResult || null } : null, done };
    }).filter(x => !x.done || (x.hunkware && x.hunkware.at >= cutoff)).sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)));
    res.json({ newHires: out });
  } catch (err) { console.error('New hires list failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/new-hires/:id/employer-sign', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { documentId, signatureDataUri } = req.body || {};
    if (!documentId || !/^data:image\//.test(signatureDataUri || '')) return res.status(400).json({ error: 'A signature is required.' });
    const candidates = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
    const c = candidates.find(x => x.id === req.params.id);
    if (!c || c.status !== 'completed') return res.status(404).json({ error: 'That package isn\u2019t waiting for a signature.' });
    await redis.set(`hiring-employer-signature-${c.id}-${documentId}`, JSON.stringify(signatureDataUri));
    c.employerSignatures = c.employerSignatures || {};
    c.employerSignatures[documentId] = { by: req.userEmail || '', at: new Date().toISOString() };
    c.completedPdfStale = true;   // rebuilt with the employer's signature
    await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(candidates));
    console.log(`[new-hires] employer signed ${documentId} for ${c.firstName} ${c.lastName} (${req.userEmail || ''})`);
    res.json({ ok: true });
    setImmediate(() => storeCompletedPackagePdf(c.id).catch(err => console.error('Completed package PDF rebuild failed:', err.message)));
  } catch (err) { res.status(500).json({ error: 'Could not save the signature.' }); }
});
app.post('/api/admin/new-hires/:id/hunkware', requireAuth, async (req, res) => {
  try {
    const candidates = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
    const c = candidates.find(x => x.id === req.params.id);
    if (!c || c.status !== 'completed') return res.status(404).json({ error: 'That package isn\u2019t completed.' });
    if (c.hunkwareAddedAt) return res.json({ ok: true, already: true, roster: c.rosterResult || null });
    // Employee Roster: name from the package, last 4 of SSN for sign-in.
    const rosterName = newHireRosterName(c);
    const result = { name: rosterName, added: false, signIn: false, note: '' };
    if (rosterName) {
      const [manualRaw, ssnRaw, weeksRaw] = await Promise.all([redis.get('roster-manual-additions'), redis.get(MANUAL_SSN_KEY), redis.get('labor-weeks')]);
      const manual = JSON.parse(manualRaw || '[]'), manualSsn = JSON.parse(ssnRaw || '{}');
      const weeks = JSON.parse(weeksRaw || '[]');
      const onRoster = computeRosterNames(weeks, manual).some(n => nameCoreKey(n) === nameCoreKey(rosterName));
      if (!onRoster) { manual.push(rosterName); await redis.set('roster-manual-additions', JSON.stringify(manual)); result.added = true; }
      else result.note = 'Already on the Employee Roster.';
      const last4 = String((c.sharedFieldValues || {}).ssn || '').replace(/\D/g, '').slice(-4);
      if (/^\d{4}$/.test(last4)) {
        const recent = weeks.slice().sort((a, b) => (b.weekStart || '').localeCompare(a.weekStart || '')).slice(0, 2).flatMap(w => w.employees || []);
        const holder = recent.find(e => e && e.ssnLast4 === last4 && nameCoreKey(e.name || '') !== nameCoreKey(rosterName))
          || Object.keys(manualSsn).find(n => manualSsn[n] === last4 && nameCoreKey(n) !== nameCoreKey(rosterName));
        if (holder) result.note = `HUNK Portal sign-in not set: those SSN digits already belong to ${holder.name || holder}. Set them by hand on the Employee Roster.`;
        else { Object.keys(manualSsn).forEach(n => { if (nameCoreKey(n) === nameCoreKey(rosterName)) delete manualSsn[n]; }); manualSsn[rosterName] = last4; await redis.set(MANUAL_SSN_KEY, JSON.stringify(manualSsn)); result.signIn = true; }
      } else result.note = (result.note ? result.note + ' ' : '') + 'No SSN in the package \u2014 set HUNK Portal sign-in by hand.';
      await rebuildDriverAuthLookup();
    }
    c.hunkwareAddedAt = new Date().toISOString(); c.hunkwareAddedBy = req.userEmail || ''; c.rosterResult = result;
    await redis.set(HIRING_CANDIDATES_KEY, JSON.stringify(candidates));
    console.log(`[new-hires] ${rosterName} added to HunkWare by ${req.userEmail || ''}; roster ${result.added ? 'added' : 'unchanged'}, sign-in ${result.signIn ? 'set' : 'not set'}`);
    res.json({ ok: true, roster: result });
  } catch (err) { console.error('New hire HunkWare step failed:', err.message); res.status(500).json({ error: 'Could not save.' }); }
});

// ============ Monthly Financials: Extraction ============
// One uploaded file = one month's financial statement (a P&L/income
// statement export, typically from accounting software). Unlike the
// invoice extraction above, there's no multi-page paperwork bundle to
// search through -- the whole file IS the statement -- so this skips the
// page-classification step entirely and reads straight through.
const EXTRACT_MONTHLY_FINANCIALS_TOOL = {
  name: 'extract_monthly_financials',
  description: 'Extract monthly summary financial figures (Total Revenue, Total Hunk Team Payroll Cost, Gross Profit, Operating Profit, EBIT, Owner Wages, Net Income, and Total Equity from the Balance Sheet) from a financial statement or P&L/Balance Sheet report for a single month -- built to handle multi-page management reports (e.g. Fathom-style "Monthly Performance Report" PDFs) that repeat the same line item across several tables and several months\u2019 columns.',
  input_schema: {
    type: 'object',
    properties: {
      periodFound: { type: 'boolean', description: 'True if this document is a financial statement/P&L/income statement showing figures for a single, identifiable period. False if this document has no such financial statement content at all -- in that case every dollar field below must be 0 and confident must be false.' },
      month: { type: 'string', description: 'The single month this statement covers, in YYYY-MM format. On a multi-page management report, this is almost always stated once, clearly, on the cover page or in the document title (e.g. "Monthly Performance Report ... August 2026", or a header reading "For the Month Ended July 31, 2026") -- that cover-page/title date is the ONLY acceptable source for this field. CRITICAL: the rest of the document will mention many OTHER months too -- "Last Month" columns, a "YTD" column, and especially a long trailing table near the END of the document listing a full 12 months side by side (e.g. Sep 2025 through Aug 2026 all in one wide table). None of those are the reporting month, even though one of them will coincidentally match it. If you cannot find a clear cover-page or title date, do not guess based on a month seen elsewhere in the document -- leave this as an empty string instead, since a wrong guess here is worse than admitting the month couldn\u2019t be determined.' },
      periodAsPrinted: { type: 'string', description: 'The exact period/date text as printed on the document\u2019s cover page or title, verbatim, e.g. "July 2026" or "07/01/2026 through 07/31/2026" -- the same source the month field above was read from, never a date pulled from a trailing multi-month table. Empty string if no such header text is found.' },
      revenue: { type: 'number', description: 'Total revenue for the reporting month specifically, in dollars, read from a line labeled "Total Revenue" or a plain "Revenue" total row (not a subcategory like "Move Job Revenue" or "Junk Job Revenue"). A report with a "Financial Summary" and/or "P&L Financial Summary" section usually states this cleanly near the top -- use the reporting month\u2019s own column there, not a "Last Month"/prior-month column, not a "YTD" column, and not a repeated appearance of the same row further down in a longer table covering many months at once. Never estimate, calculate, or sum this yourself from individual income lines. Report 0 if revenueLineAsPrinted is empty.' },
      revenueLineAsPrinted: { type: 'string', description: 'The complete text of the line the revenue figure was read from, exactly as printed, including enough surrounding text (e.g. a nearby column header) to show which month\u2019s figure this is. Literal transcription only, not a summary. Empty string if no such line exists; in that case revenue must be 0.' },
      labor: { type: 'number', description: 'Total labor/payroll cost for the reporting month, read from the line labeled "Total Hunk Team Payroll Cost" or "Total Hunk Team Payroll Costs" -- this is a SUBTOTAL, usually appearing inside a "Cost of Goods Sold" section after several individual sub-lines (things like Regular Wages, Overtime Wages, Bonuses & Commissions, Payroll Taxes, Payroll Processing) -- use that subtotal, never one individual sub-line and never sum them yourself. Do not confuse this with a differently-named payroll line elsewhere in the report, such as "Total Office Staff Payroll Expenses" (office/management staff, not the Hunk Team) -- that is a different line entirely. If the exact label "Total Hunk Team Payroll Cost(s)" truly isn\u2019t present anywhere, fall back to "Total Labor" or "Payroll Expenses" instead. Report 0 if laborLineAsPrinted is empty.' },
      laborLineAsPrinted: { type: 'string', description: 'The complete text of the line the labor/payroll figure was read from, exactly as printed (the label may be visually truncated with an ellipsis, e.g. "Total Hunk Team Payroll Co\u2026" -- that is still the right line, transcribe it as printed). Empty string if no such line exists; in that case labor must be 0.' },
      grossProfit: { type: 'number', description: 'Gross profit for the reporting month, read ONLY from a line explicitly labeled "Gross Profit" (or "Gross Margin") -- use the reporting month\u2019s own column, not a prior-month or YTD column even on the same row. Never calculate this yourself as Revenue minus Labor or minus COGS -- report 0 if no such explicitly labeled line is present, even if it seems computable from other figures on the page.' },
      grossProfitLineAsPrinted: { type: 'string', description: 'The complete text of the line the gross profit figure was read from, exactly as printed. Empty string if no such line exists; in that case grossProfit must be 0.' },
      operatingProfit: { type: 'number', description: 'Operating profit for the reporting month, read ONLY from a line explicitly labeled "Operating Profit" -- this is a distinct summary line, usually appearing below "Expenses" and above any "Other Income"/"Other Expenses" section, in the same "Financial Summary" or "P&L Financial Summary" table as Revenue and Gross Profit. Never confuse this with Gross Profit, EBIT, or Net Income -- they are different figures even though all four can appear close together in the same table. Never calculate this yourself as Gross Profit minus Expenses -- report 0 if no such explicitly labeled line is present. Use the reporting month\u2019s own column, not a prior-month or YTD column.' },
      operatingProfitLineAsPrinted: { type: 'string', description: 'The complete text of the line the operating profit figure was read from, exactly as printed. Empty string if no such line exists; in that case operatingProfit must be 0.' },
      ebit: { type: 'number', description: 'EBIT (Earnings Before Interest and Taxes) for the reporting month, read from a line labeled exactly "EBIT" if one is present anywhere on the page (a "P&L Financial Summary"-style section often states it this way, cleanly, as its own row). If no line says "EBIT" but one says "Earnings Before Interest & Tax" (the same metric spelled out, sometimes appearing in a more detailed section further down the report), that is an acceptable substitute and the same figure -- use it. This is NOT the same figure as EBITDA (which also adds back depreciation and amortization) -- if the only labeled line on the page says "EBITDA" rather than one of the two labels above, that is a different metric and must NOT be reported here; report 0 instead. Use the reporting month\u2019s own column, not a prior-month or YTD column. Never calculate, estimate, or derive this yourself from other figures on the page.' },
      ebitLineAsPrinted: { type: 'string', description: 'The complete text of the line the EBIT figure was read from, exactly as printed -- whichever of "EBIT" or "Earnings Before Interest & Tax" was actually used. Empty string if no such line exists (including if the only such line says EBITDA instead); in that case ebit must be 0.' },
      ownerWages: { type: 'number', description: 'Owner compensation for the reporting month, read from a line labeled something like "Owner Wages", "Owner\u2019s Draw", "Officer Compensation", or "Owner Salary". On a longer management report this often sits inside an "Other Expenses" section well below the main summary, separate from and not to be confused with any office/operations staff payroll line (a manager\u2019s wages are a different person from the owner). Use the reporting month\u2019s own column. Report 0 if ownerWagesLineAsPrinted is empty.' },
      ownerWagesLineAsPrinted: { type: 'string', description: 'The complete text of the line the owner wages figure was read from, exactly as printed. Empty string if no such line exists; in that case ownerWages must be 0.' },
      netIncome: { type: 'number', description: 'Net income for the reporting month specifically -- typically the final bottom-line figure on a P&L, labeled "Net Income", "Net Profit", or "Net Ordinary Income". This exact label often repeats more than once in a longer report (once in a monthly summary table, again in a year-to-date column on the very same row, and again inside a many-months trailing table near the end that sums a full year) -- these can be very different numbers under the identical label. Use ONLY the figure in the reporting month\u2019s own column of the main monthly summary table, never a YTD total and never a figure from a multi-month trailing table. Report 0 if netIncomeLineAsPrinted is empty.' },
      netIncomeLineAsPrinted: { type: 'string', description: 'The complete text of the line the net income figure was read from, exactly as printed, including enough surrounding text (e.g. a nearby column header) to show this is the reporting month\u2019s own figure and not a YTD or trailing-table total. Empty string if no such line exists; in that case netIncome must be 0.' },
      totalEquity: { type: 'number', description: 'Total equity as of the end of the reporting month, in dollars, read from a "Balance Sheet" or "Balance Sheet Detailed" section -- a completely different statement from the Income Statement/P&L that the other fields above come from, usually appearing later in the document. Read ONLY from a line explicitly labeled "Total Equity" (it typically appears as the last line of an "EQUITY" section, just above a "Total Liabilities & Equity" line that should equal Total Assets). Do NOT confuse this with "Total Other Equity", a smaller sub-total that often appears just one or two lines above it in the same section -- that is a different, smaller figure, not the one wanted here. Unlike the P&L fields above, this is a point-in-time balance, not a monthly flow -- use the reporting month\u2019s own column (usually the first/leftmost dollar column in that table). Never calculate this yourself as Total Assets minus Total Liabilities -- report 0 if no explicitly labeled "Total Equity" line is present.' },
      totalEquityLineAsPrinted: { type: 'string', description: 'The complete text of the line the total equity figure was read from, exactly as printed. Empty string if no such line exists; in that case totalEquity must be 0.' },
      depreciationAmortization: { type: 'number', description: 'Depreciation PLUS amortization expense for the reporting month, in dollars: add together every expense line for the reporting month labeled Depreciation, Amortization, "Depreciation & Amortization", or similar (e.g. "Amortization - Franchise Fee", "Depreciation Expense - Vehicles"). Reporting month\u2019s own column only. 0 if no such lines.' },
      depreciationAmortizationLinesAsPrinted: { type: 'string', description: 'The complete text of every line added into depreciationAmortization, exactly as printed. Empty string if none.' },
      otherMonthsDA: { type: 'array', items: { type: 'object', properties: { month: { type: 'string', description: 'YYYY-MM' }, depreciationAmortization: { type: 'number' } }, required: ['month', 'depreciationAmortization'] },
        description: 'Depreciation PLUS amortization for each OTHER individual month column the same P&L detail shows (e.g. the two prior months printed beside the reporting month). Same lines as above, that month\u2019s own column. Not YTD, budget or prior-year columns. Empty array if none.' },
      ytdDepreciationAmortization: { type: 'number', description: 'Year-to-date depreciation PLUS amortization through the reporting month, from a YTD column on the same lines. 0 if no YTD column is shown.' },
      confident: { type: 'boolean', description: 'True only if periodFound is true, the month/period was clearly identifiable, AND at least Revenue and Net Income were both read clearly from explicitly labeled lines for the correct reporting month specifically (not a YTD or other-month figure mistaken for it). False otherwise, including whenever periodFound is false or the month couldn\u2019t be determined.' }
    },
    required: ['periodFound', 'month', 'revenue', 'labor', 'grossProfit', 'operatingProfit', 'ebit', 'ownerWages', 'netIncome', 'totalEquity', 'confident']
  }
};

app.post('/api/admin/extract-monthly-financials', requireAuth, requireFinancialsAccess, async (req, res) => {
  const { images, pageTexts } = req.body || {};
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'At least one image is required.' });
  }
  if (images.length > 80) {
    return res.status(400).json({ error: 'Please split this into files of 80 pages or fewer.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Monthly financials extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Extraction is not configured on the server yet.' });
  }

  try {
    const reqId = Math.random().toString(36).slice(2, 8);
    const imageBlocks = images.map(dataUri => {
      const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(dataUri || '');
      if (!match) return null;
      return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
    }).filter(Boolean);
    if (imageBlocks.length === 0) {
      return res.status(400).json({ error: 'No valid images were provided.' });
    }

    const texts = Array.isArray(pageTexts) ? pageTexts.map(t => (typeof t === 'string' ? t : '')) : [];
    const combinedTextLength = texts.reduce((sum, t) => sum + t.length, 0);
    const hasUsableText = texts.length === imageBlocks.length && combinedTextLength > 50;
    console.log(`[MONTHLY-FIN-EXTRACT ${reqId}] start: pages=${imageBlocks.length} pageTextsProvided=${texts.length} combinedTextLength=${combinedTextLength} mode=${hasUsableText ? 'TEXT' : 'VISION'}`);
    if (hasUsableText) {
      texts.forEach((t, i) => console.log(`[MONTHLY-FIN-EXTRACT ${reqId}] page ${i} text (${t.length} chars): ${t.slice(0, 500).replace(/\n/g, ' | ')}`));
    }

    const content = hasUsableText
      ? [{ type: 'text', text: texts.map((t, i) => `--- PAGE ${i} ---\n${t}`).join('\n\n') }]
      : imageBlocks;

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 2048,
        tools: [EXTRACT_MONTHLY_FINANCIALS_TOOL],
        tool_choice: { type: 'tool', name: 'extract_monthly_financials' },
        messages: [{
          role: 'user',
          content: [
            ...content,
            { type: 'text', text: `${hasUsableText ? 'This is the exact text from' : 'These are'} a financial statement -- possibly a short single-page P&L, or possibly a longer multi-page management report (e.g. a Fathom-style "Monthly Performance Report") -- for a single month, uploaded for a business's monthly financial tracking. First find the reporting month itself -- it is stated clearly, once, on the cover page or in the document title (e.g. "Monthly Performance Report ... August 2026"). Do not pick a month from anywhere else in the document, including a long trailing table further down that lists many months side by side (e.g. the last 12 months) -- if the cover page/title date genuinely can't be found, leave the month blank rather than guessing from one of those other months. Then find Total Revenue, Total Hunk Team Payroll Cost, Gross Profit, Operating Profit, EBIT, Owner Wages, and Net Income -- each ONLY from a line explicitly labeled as such (see each field's own description for the exact labels to look for, including fallback labels and where that line tends to sit in a longer report). If the document also includes a Balance Sheet (a separate statement from the P&L/Income Statement, usually appearing later in the document), also find Total Equity there. IMPORTANT: a longer report typically shows the SAME row label more than once -- once in a compact summary table near the top (this is usually what you want), and again repeated inside a much longer table further down that covers many months side by side (this is usually NOT what you want, since it will contain the reporting month buried among many others, and its own column headers must be checked carefully). When a row appears in more than one place, prefer the earlier, simpler summary table over a later one covering many months at once, and always double-check which month's column you're actually reading from -- never a "Last Month", "YTD", "Budget", or any other month's column, even when it sits right next to the correct one on the same row. Before reporting each dollar figure, transcribe the exact line it was read from, word for word, in its matching "...LineAsPrinted" field -- if you can't point to a specific printed line for one of them, report that figure as 0 and leave its "as printed" field blank rather than guessing or calculating it from other numbers on the page.` }
          ]
        }]
      })
    });

    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error(`Monthly financials extraction ${reqId} failed:`, anthropicRes.status, errBody);
      let detail = '';
      try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
      return res.status(502).json({ error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` });
    }

    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_monthly_financials');
    if (!toolUseBlock) {
      console.error(`Monthly financials extraction ${reqId}: no tool_use block. stop_reason=`, data.stop_reason);
      return res.status(502).json({ error: 'Could not read a structured response from the extraction service.' });
    }
    const extraction = toolUseBlock.input;
    console.log(`[MONTHLY-FIN-EXTRACT ${reqId}] step1 RAW extraction (before validation): ${JSON.stringify(extraction)}`);

    if (!extraction.periodFound) {
      return res.json({ periodFound: false, month: '', revenue: 0, labor: 0, grossProfit: 0, operatingProfit: 0, ebit: 0, ownerWages: 0, netIncome: 0, totalEquity: 0, confident: false });
    }

    // Same two-layer grounding as invoice extraction: Layer 1 checks each
    // claimed figure against its own quoted line for self-consistency;
    // Layer 2 (text mode only) checks it against the server's own
    // independently-extracted text -- ground truth the model never
    // authored, catching a figure with zero basis anywhere on the real page.
    const fields = [
      ['revenue', 'revenueLineAsPrinted', 'total\\s*revenue|total\\s*income|total\\s*sales|net\\s*sales|(?<!% of )\\brevenue\\b'],
      ['labor', 'laborLineAsPrinted', 'total\\s*hunk\\s*team\\s*payroll|hunk\\s*team\\s*payroll|total\\s*labor|\\blabor\\b|\\bwages\\b|salaries'],
      ['grossProfit', 'grossProfitLineAsPrinted', 'gross\\s*profit|gross\\s*margin'],
      ['operatingProfit', 'operatingProfitLineAsPrinted', 'operating\\s*profit'],
      ['ebit', 'ebitLineAsPrinted', '\\bebit\\b|earnings\\s*before\\s*interest\\s*(?:&|and)?\\s*tax\\b'],
      ['ownerWages', 'ownerWagesLineAsPrinted', 'owner.{0,10}(wages|draw|salary|compensation)|officer\\s*compensation'],
      ['netIncome', 'netIncomeLineAsPrinted', 'net\\s*income|net\\s*profit|net\\s*ordinary\\s*income'],
      ['totalEquity', 'totalEquityLineAsPrinted', 'total\\s*equity']
    ];
    fields.forEach(([field, printedField, keyword]) => {
      extraction[field] = validateAgainstQuote(extraction[field], extraction[printedField], keyword);
    });
    console.log(`[MONTHLY-FIN-EXTRACT ${reqId}] step2 after layer 1 (quote self-consistency): ${JSON.stringify(Object.fromEntries(fields.map(([f]) => [f, extraction[f]])))}`);

    if (hasUsableText) {
      const sourceText = texts.join(' ').toLowerCase().replace(/\s+/g, ' ').replace(/,/g, '');
      fields.forEach(([field, , keyword]) => {
        extraction[field] = verifyAgainstSourceText(sourceText, extraction[field], keyword);
      });
      console.log(`[MONTHLY-FIN-EXTRACT ${reqId}] step3 after layer 2 (ground-truth text search): ${JSON.stringify(Object.fromEntries(fields.map(([f]) => [f, extraction[f]])))}`);
    }

    // Same reasoning as the invoice endpoint's missing-confident-field fix:
    // the grounding layers above already independently verify every dollar
    // figure, so a model that omits this field entirely shouldn't have an
    // otherwise well-grounded extraction thrown out over it.
    if (extraction.confident === undefined) extraction.confident = true;

    console.log(`[MONTHLY-FIN-EXTRACT ${reqId}] FINAL result: ${JSON.stringify(extraction)}`);
    res.json(extraction);
  } catch (err) {
    console.error('Monthly financials extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

// Lets an admin drag-reorder the home screen tiles; everyone sees the same
// resulting order, since this is a shared dashboard layout, not a personal
// preference.
const TILE_ORDER_KEY = 'dashboard-tile-order';

app.get('/api/tile-order', requireAuth, async (req, res) => {
  try {
    const raw = await redis.get(TILE_ORDER_KEY);
    const order = raw ? JSON.parse(raw) : [];
    res.json({ order });
  } catch (err) {
    console.error('Get tile order failed:', err.message);
    res.status(500).json({ error: 'Could not load tile order.' });
  }
});

app.post('/api/admin/tile-order', requireAuth, requireAdmin, async (req, res) => {
  const { order } = req.body || {};
  if (!Array.isArray(order) || !order.every(id => typeof id === 'string')) {
    return res.status(400).json({ error: 'Order must be an array of tile IDs.' });
  }
  try {
    await redis.set(TILE_ORDER_KEY, JSON.stringify(order));
    res.json({ ok: true, order });
  } catch (err) {
    console.error('Save tile order failed:', err.message);
    res.status(500).json({ error: 'Could not save tile order.' });
  }
});

// Employee names (not the financial payroll details) are needed by
// Attendance Tracking and Regulatory Compliance's Drivers section, which
// aren't restricted to admins -- so this computes just the name list from
// the most recent payroll week, without exposing gross pay, taxes, or hours.
// Shared by /api/roster and /api/driver/roster. Looks back across the two
// most recent payroll weeks (not just the latest one) and takes the union
// of everyone who appears in either -- an employee who happened to be off
// the most recent week (and so wasn't paid, and so wasn't in that week's
// export) still shows up as a selectable option everywhere the roster is
// used. Manually-added names (for someone new enough that no payroll run
// has included them yet) are merged in on top of that.
// Order-independent so "Gilbert Holland" and "Holland, Gilbert" compare
// equal regardless of which format a manual roster addition was typed in --
// ADP payroll reports use "Last, First", but a manual entry is easy to type
// as "First Last" instead, and without this the same person shows up twice
// once they actually appear on a payroll report. Mirrors the identical
// nameDedupKey() in the frontend.
function nameDedupKey(name){
  return name.replace(/,/g, ' ').split(/\s+/).filter(Boolean).map(w => w.toLowerCase()).sort().join(' ');
}

// Matches a person by first and last name only, ignoring middle initials
// ("Breed, Charlie" == "Breed, Charlie E") -- used wherever a manually
// added name is matched to payroll. Safe because two employees never share
// a first and last name at the same time.
function nameCoreKey(name){
  return String(name || '').replace(/[,.]/g, ' ').split(/\s+/).filter(w => w.length > 1).map(w => w.toLowerCase()).sort().join(' ');
}

// ---- Employees removed from the roster (terminated) ----
// { coreKey: { name, removedAt (ISO), by } }. Someone removed drops off the
// roster everywhere and loses HUNK Portal sign-in -- unless they show up
// again on a payroll week that starts AFTER the removal (rehired).
const ROSTER_REMOVED_KEY = 'roster-removed';
let rosterRemoved = {}, rosterRemovedActive = new Set();
async function loadRosterRemoved(weeks){
  try {
    rosterRemoved = JSON.parse(await redis.get(ROSTER_REMOVED_KEY) || '{}');
    if (!weeks) weeks = JSON.parse(await redis.get('labor-weeks') || '[]');
    const active = new Set();
    Object.entries(rosterRemoved).forEach(([k, r]) => {
      const day = String(r.removedAt || '').slice(0, 10);
      const rehired = (weeks || []).some(w => (w.weekStart || '') > day && (w.employees || []).some(e => nameCoreKey(e.name) === k));
      if (!rehired) active.add(k);
    });
    rosterRemovedActive = active;
  } catch (err) { console.error('Roster removals load failed:', err.message); }
}
const isRosterRemoved = name => rosterRemovedActive.has(nameCoreKey(name));
function computeRosterNames(weeks, manualAdditions){
  const sorted = [...(weeks || [])].sort((a, b) => (b.weekStart || '').localeCompare(a.weekStart || ''));
  const recentTwo = sorted.slice(0, 2);
  const fromPayroll = recentTwo.flatMap(w => (w.employees || []).map(e => e.name)).filter(Boolean);
  const combined = [...fromPayroll, ...(manualAdditions || [])];
  const seen = new Set();
  const deduped = [];
  combined.forEach(name => {
    const trimmed = (name || '').trim();
    if(!trimmed) return;
    const key = nameCoreKey(trimmed);
    if(seen.has(key)) return;
    seen.add(key);
    if(rosterRemovedActive.has(key)) return;   // removed (terminated)
    deduped.push(trimmed);
  });
  return deduped.sort((a, b) => a.localeCompare(b));
}

// Employee Roster -> Remove (terminated) / Undo.
app.get('/api/admin/roster/removed', requireAuth, requireAdmin, async (req, res) => {
  try { await loadRosterRemoved(); res.json({ removed: Object.entries(rosterRemoved).map(([k, r]) => Object.assign({ key: k, active: rosterRemovedActive.has(k) }, r)).sort((a, b) => String(b.removedAt).localeCompare(String(a.removedAt))) }); }
  catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/roster/remove', requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String((req.body || {}).name || '').trim();
    if (!name) return res.status(400).json({ error: 'Which employee?' });
    const removed = JSON.parse(await redis.get(ROSTER_REMOVED_KEY) || '{}');
    removed[nameCoreKey(name)] = { name, removedAt: new Date().toISOString(), by: req.userEmail || '' };
    await redis.set(ROSTER_REMOVED_KEY, JSON.stringify(removed));
    // A manual addition is taken off Roster Additions too.
    const manual = JSON.parse(await redis.get('roster-manual-additions') || '[]');
    const kept = manual.filter(n => nameCoreKey(n) !== nameCoreKey(name));
    if (kept.length !== manual.length) await redis.set('roster-manual-additions', JSON.stringify(kept));
    await rebuildDriverAuthLookup();   // also refreshes the removed list
    console.log(`[roster] ${name} removed (terminated) by ${req.userEmail || ''}`);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not remove.' }); }
});
app.post('/api/admin/roster/restore', requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String((req.body || {}).name || '').trim();
    const removed = JSON.parse(await redis.get(ROSTER_REMOVED_KEY) || '{}');
    const entry = removed[nameCoreKey(name)];
    delete removed[nameCoreKey(name)];
    await redis.set(ROSTER_REMOVED_KEY, JSON.stringify(removed));
    // Someone who was only on Roster Additions goes back on it.
    if (entry) {
      const weeks = JSON.parse(await redis.get('labor-weeks') || '[]');
      const recent = weeks.slice().sort((a, b) => (b.weekStart || '').localeCompare(a.weekStart || '')).slice(0, 2);
      const onPayroll = recent.some(w => (w.employees || []).some(e => nameCoreKey(e.name) === nameCoreKey(entry.name)));
      if (!onPayroll) { const manual = JSON.parse(await redis.get('roster-manual-additions') || '[]'); if (!manual.some(n => nameCoreKey(n) === nameCoreKey(entry.name))) { manual.push(entry.name); await redis.set('roster-manual-additions', JSON.stringify(manual)); } }
    }
    await rebuildDriverAuthLookup();
    console.log(`[roster] ${name} restored by ${req.userEmail || ''}`);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not restore.' }); }
});
// ---- Former employees: list and Reactivate (Employee Roster) ----
// Anyone who was on a payroll week, a Compliance driver, or removed, and
// isn't on the roster now. Reactivating puts them back on the roster (Roster
// Additions until they show up on payroll again, with their last-4 from
// their last payroll week so HUNK Portal sign-in works right away) and, if
// they drive, turns their Compliance driver record back on -- their driver
// documents are filed by name, so the old ones come back with them.
const DRIVER_DOC_KINDS = ['license', 'physical', 'application', 'roadtest'];
app.get('/api/admin/roster/former', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [weeksRaw, manualRaw, driversRaw, rolesRaw] = await Promise.all([redis.get('labor-weeks'), redis.get('roster-manual-additions'), redis.get('compliance-drivers'), redis.get(EMPLOYEE_ROLES_KEY)]);
    const weeks = JSON.parse(weeksRaw || '[]'), drivers = JSON.parse(driversRaw || '[]'), roles = JSON.parse(rolesRaw || '{}');
    await loadRosterRemoved(weeks);
    const current = new Set(computeRosterNames(weeks, JSON.parse(manualRaw || '[]')).map(nameCoreKey));
    const people = {};
    const add = (name, extra) => {
      const k = nameCoreKey(name); if (!k || current.has(k)) return;
      const p = people[k] = people[k] || { name, key: k };
      Object.assign(p, extra);
    };
    weeks.slice().sort((a, b) => (a.weekStart || '').localeCompare(b.weekStart || '')).forEach(w => (w.employees || []).forEach(e => { if (e && e.name) add(e.name, { name: e.name, lastPaidWeek: w.weekStart }); }));
    drivers.forEach(d => { if (d && d.employeeName) add(d.employeeName, { wasDriver: true, physicalExpiration: d.physicalExpiration || '' }); });
    Object.entries(rosterRemoved).forEach(([k, r]) => { if (rosterRemovedActive.has(k)) add(r.name, { removedAt: r.removedAt }); });
    const list = Object.values(people);
    // Which driver documents are on file for each.
    const docKeys = list.flatMap(p => DRIVER_DOC_KINDS.map(t => driverDocStoreKey(p.name, t)));
    const exists = docKeys.length ? await Promise.all(docKeys.map(k => redis.exists(k))) : [];
    list.forEach((p, i) => {
      p.driverDocs = DRIVER_DOC_KINDS.filter((t, j) => exists[i * DRIVER_DOC_KINDS.length + j]);
      const r = roles[p.key]; if (r) p.role = { captain: !!r.captain, wingman: !!r.wingman };
      p.lastSeen = [p.lastPaidWeek || '', String(p.removedAt || '').slice(0, 10)].sort().pop();
    });
    list.sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || '') || a.name.localeCompare(b.name));
    res.json({ former: list });
  } catch (err) { console.error('Former employees load failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/admin/roster/reactivate', requireAuth, requireAdmin, async (req, res) => {
  try {
    const name = String((req.body || {}).name || '').trim(), driver = !!(req.body || {}).driver;
    if (!name) return res.status(400).json({ error: 'Which employee?' });
    const k = nameCoreKey(name);
    const removed = JSON.parse(await redis.get(ROSTER_REMOVED_KEY) || '{}');
    if (removed[k]) { delete removed[k]; await redis.set(ROSTER_REMOVED_KEY, JSON.stringify(removed)); }
    const weeks = JSON.parse(await redis.get('labor-weeks') || '[]');
    const sorted = weeks.slice().sort((a, b) => (b.weekStart || '').localeCompare(a.weekStart || ''));
    const onPayroll = sorted.slice(0, 2).some(w => (w.employees || []).some(e => nameCoreKey(e.name) === k));
    let signIn = onPayroll ? 'payroll' : 'none';
    if (!onPayroll) {
      const manual = JSON.parse(await redis.get('roster-manual-additions') || '[]');
      if (!manual.some(n => nameCoreKey(n) === k)) { manual.push(name); await redis.set('roster-manual-additions', JSON.stringify(manual)); }
      // Their last-4 from their most recent payroll week (never sent back).
      let last4 = '';
      for (const w of sorted) { const e = (w.employees || []).find(x => nameCoreKey(x.name) === k && /^\d{4}$/.test(x.ssnLast4 || '')); if (e) { last4 = e.ssnLast4; break; } }
      if (last4) {
        const ssn = JSON.parse(await redis.get(MANUAL_SSN_KEY) || '{}');
        const taken = Object.entries(ssn).some(([n, v]) => v === last4 && nameCoreKey(n) !== k);
        if (!taken) { Object.keys(ssn).forEach(n => { if (nameCoreKey(n) === k) delete ssn[n]; }); ssn[name] = last4; await redis.set(MANUAL_SSN_KEY, JSON.stringify(ssn)); signIn = 'carried'; }
      }
    }
    const drivers = JSON.parse(await redis.get('compliance-drivers') || '[]');
    const rec = drivers.find(d => nameCoreKey(d.employeeName) === k);
    if (driver) { if (rec) rec.active = true; else drivers.push({ employeeName: name, physicalExpiration: '', active: true }); }
    else if (rec) rec.active = false;
    if (driver || rec) await redis.set('compliance-drivers', JSON.stringify(drivers));
    await rebuildDriverAuthLookup();
    const docs = (await Promise.all(DRIVER_DOC_KINDS.map(t => redis.exists(driverDocStoreKey(rec ? rec.employeeName : name, t))))).map((x, i) => x ? DRIVER_DOC_KINDS[i] : null).filter(Boolean);
    console.log(`[roster] ${name} reactivated by ${req.userEmail || ''}${driver ? ' as a driver' : ''} (sign-in: ${signIn})`);
    res.json({ ok: true, signIn, driver, docs, physicalExpiration: rec ? rec.physicalExpiration || '' : '' });
  } catch (err) { console.error('Reactivate failed:', err.message); res.status(500).json({ error: 'Could not reactivate.' }); }
});
// ---- Injury reports: the employee reviews, adds a statement and signs in the HUNK Portal ----
// The office sends a report (pushedAt); until the employee signs, the portal
// shows it full-screen before anything else.
async function crewName(req) {
  const h = req.headers['authorization'] || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return null;
  const n = (await redis.get(DRIVER_SESSION_PREFIX + token)) || (await redis.get(WINGMAN_SESSION_PREFIX + token));
  return n && !isRosterRemoved(n) ? n : null;
}
app.get('/api/crew/injury-pending', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const data = JSON.parse(await redis.get('injury-reports') || '{}');
    const mine = (data.reports || []).filter(r => r.pushedAt && !r.employeeSignedAt && nameDedupKey(r.employeeName || '') === nameDedupKey(me))
      .map(r => ({ id: r.id, employeeName: r.employeeName, date: r.date, time: r.time, location: r.location, injuryType: r.injuryType, bodyPart: r.bodyPart,
        treatment: r.treatment, supervisor: r.supervisor, description: r.description }));
    res.json({ reports: mine });
  } catch (err) { res.status(500).json({ error: 'Could not load.' }); }
});
app.post('/api/crew/injury/:id/sign', async (req, res) => {
  try {
    const me = await crewName(req);
    if (!me) return res.status(401).json({ error: 'Session expired \u2014 please log in again.' });
    const statement = String((req.body || {}).statement || '').slice(0, 20000);
    const signature = String((req.body || {}).signature || '');
    if (!/^data:image\/png;base64,/.test(signature) || signature.length < 400) return res.status(400).json({ error: 'Please sign in the box first.' });
    if (signature.length > 600000) return res.status(400).json({ error: 'That signature is too large \u2014 clear it and try again.' });
    const data = JSON.parse(await redis.get('injury-reports') || '{}');
    const r = (data.reports || []).find(x => x.id === req.params.id);
    if (!r || !r.pushedAt || nameDedupKey(r.employeeName || '') !== nameDedupKey(me)) return res.status(404).json({ error: 'That report isn\u2019t waiting for your signature.' });
    if (r.employeeSignedAt) return res.json({ ok: true, already: true });
    const sigKey = `injury-file-${r.id}-empsig`;
    await redis.set(sigKey, JSON.stringify(signature));
    Object.assign(r, { employeeStatement: statement, employeeSignatureKey: sigKey, employeeSignedAt: new Date().toISOString(), employeeSignedName: me });
    await redis.set('injury-reports', JSON.stringify(data));
    console.log(`[injury] ${me} signed injury report ${r.id}`);
    res.json({ ok: true });
  } catch (err) { console.error('Injury sign failed:', err.message); res.status(500).json({ error: 'Could not save \u2014 try again.' }); }
});

app.get('/api/roster', requireAuth, async (req, res) => {
  try {
    const [weeksRaw, manualRaw] = await Promise.all([
      redis.get('labor-weeks'),
      redis.get('roster-manual-additions')
    ]);
    const weeks = weeksRaw ? JSON.parse(weeksRaw) : [];
    const manualAdditions = manualRaw ? JSON.parse(manualRaw) : [];
    const names = computeRosterNames(weeks, manualAdditions);
    res.json({ names });
  } catch (err) {
    console.error('Roster fetch failed:', err.message);
    res.status(500).json({ error: 'Could not load roster.' });
  }
});

// List users -- any logged-in user can see the roster (matches the existing
// "Manage Documents" style visibility elsewhere in the app), but only admins
// can add new ones.
app.get('/api/admin/users', requireAuth, async (req, res) => {
  try {
    const users = await getUsers();
    const list = Object.keys(users).map(email => ({
      email,
      role: users[email].role || 'user',
      mustReset: !!users[email].mustReset
    }));
    res.json({ users: list });
  } catch (err) {
    console.error('User list failed:', err.message);
    res.status(500).json({ error: 'Could not load users.' });
  }
});

app.post('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  const { email, role } = req.body || {};
  const cleanEmail = (email || '').toLowerCase().trim();
  if (!cleanEmail || !cleanEmail.includes('@')) {
    return res.status(400).json({ error: 'A valid email is required.' });
  }
  if (role !== 'admin' && role !== 'user') {
    return res.status(400).json({ error: 'Role must be "admin" or "user".' });
  }
  try {
    const users = await getUsers();
    if (users[cleanEmail]) {
      return res.status(400).json({ error: 'That user already exists.' });
    }
    const passwordHash = await hashPassword(TEMP_PASSWORD);
    users[cleanEmail] = { passwordHash, mustReset: true, role };
    await saveUsers(users);
    res.json({ ok: true, email: cleanEmail, tempPassword: TEMP_PASSWORD });
  } catch (err) {
    console.error('Add user failed:', err.message);
    res.status(500).json({ error: 'Could not add user.' });
  }
});

// Generates a one-off temporary password for an admin-initiated reset. Random
// per use (unlike the fixed TEMP_PASSWORD used for brand-new accounts), and
// avoids ambiguous characters (0/O, 1/l/I) since an admin may read or text
// this to the affected user.
function generateTempPassword() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(10);
  let pw = '';
  for (let i = 0; i < bytes.length; i++) pw += chars[bytes[i] % chars.length];
  return pw + '!';
}

// Lets an admin force-reset another user's password (e.g. they're locked out
// and can't receive a self-service reset email). Sets a fresh random
// temporary password and flags the account so the user is required to set
// their own password on their very next login -- the same mustReset flow
// already used when a new account is first created.
app.post('/api/admin/users/:email/reset-password', requireAuth, requireAdmin, async (req, res) => {
  const cleanEmail = (req.params.email || '').toLowerCase().trim();
  try {
    const users = await getUsers();
    if (!users[cleanEmail]) {
      return res.status(404).json({ error: 'No user found with that email.' });
    }
    const tempPassword = generateTempPassword();
    users[cleanEmail].passwordHash = await hashPassword(tempPassword);
    users[cleanEmail].mustReset = true;
    await saveUsers(users);
    res.json({ ok: true, email: cleanEmail, tempPassword });
  } catch (err) {
    console.error('Admin password reset failed:', err.message);
    res.status(500).json({ error: 'Could not reset password.' });
  }
});

app.get('/health', async (req, res) => {
  try {
    await redis.ping();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Payroll data is sensitive. The two vestigial rate/gross keys are fully
// admin-only (nothing currently reads or writes them, but they're locked
// down if that changes). labor-weeks is different: any logged-in user can
// see the aggregate weekly numbers (revenue, labor cost, gauge, trends), but
// only admins can upload/edit/delete a week, and non-admins never receive
// the per-employee ADP breakdown -- that's stripped out below before the
// response goes out, not just hidden in the UI.
const ADMIN_ONLY_KEYS = new Set(['labor-employee-rates', 'labor-last-admin-gross']);
const ADMIN_WRITE_ONLY_KEYS = new Set(['labor-weeks']);
// Readable by every dashboard login, but only the Owner can save them.
const OWNER_WRITE_ONLY_KEYS = new Set(['ops-manager-scripts']);

async function isRequestingUserAdmin(req) {
  const users = await getUsers();
  const user = users[req.userEmail];
  return !!(user && user.role === 'admin');
}

// Monthly Financials belongs to the Owner (Configuration -> Financials);
// until an Owner is set, admins have it.
// Extra Pay's own data (commission, misc, paid weeks) is the Owner's too.
const OWNER_ONLY_KEYS = new Set(['monthly-financials', 'extra-pay-manual', 'crew-loans', 'company-store-orders']);
async function canSeeFinancials(req) {
  const st = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
  const owner = String((st.financials || {}).ownerEmail || '').toLowerCase();
  if (owner) return owner === String(req.userEmail || '').toLowerCase();
  return isRequestingUserAdmin(req);
}
// Extra Pay -> My Money: the Owner's Extra Pay saves each person's expected
// commission per pay week (only the Owner can save it).
app.post('/api/owner/crew-pay-preview', requireAuth, requireFinancialsAccess, async (req, res) => {
  try {
    const weeks = (req.body || {}).weeks || {};
    const preview = JSON.parse(await redis.get(CREW_PAY_PREVIEW_KEY) || '{}');
    Object.entries(weeks).forEach(([wk, people]) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(wk) || !people || typeof people !== 'object') return;
      const clean = {};
      Object.entries(people).slice(0, 200).forEach(([n, v]) => { clean[String(n).slice(0, 100)] = { commission: Math.max(0, Number(v && v.commission) || 0), damage: Math.max(0, Number(v && v.damage) || 0) }; });
      preview[wk] = { publishedAt: new Date().toISOString(), people: clean };
    });
    Object.keys(preview).sort().reverse().slice(6).forEach(k => delete preview[k]);   // keep the last 6 pay weeks
    await redis.set(CREW_PAY_PREVIEW_KEY, JSON.stringify(preview));
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

// Ops Manager Metrics -> "Your Commission": only the Ops Manager's own
// rows from Extra Pay, so his panel works without Extra Pay access.
app.get('/api/ops-manager/commission-history', requireAuth, async (req, res) => {
  try {
    const st = mergeAppSettings(JSON.parse(await redis.get(APP_SETTINGS_KEY) || 'null'));
    const omName = (st.commission || {}).opsManagerAssignment || '';
    const rate = Number((st.commission || {}).opsManagerRate) || 0;
    if (!omName) return res.json({ omName: '', rate, weeks: [] });
    const manual = JSON.parse(await redis.get('extra-pay-manual') || '{}');
    const weeks = Object.keys(manual).sort().reverse().map(ws => {
      const entry = Object.entries(manual[ws] || {}).find(([n]) => nameCoreKey(n) === nameCoreKey(omName));
      if (!entry) return null;
      const v = entry[1] || {};
      // Extra Pay only saves the commission when it was typed over or the
      // week was marked paid; otherwise work it out with the same formula:
      // converted revenue x rate x score x (hours / 40, capped at 40).
      const conv = Number(v.convertedRevenue) || 0, ratePct = v.omRatePct != null ? Number(v.omRatePct) : rate;
      const saved = v.commission !== undefined && v.commission !== null && v.commission !== '';
      const calc = (conv > 0 && v.omScore != null && Number(v.omHours) > 0)
        ? Math.round(conv * ratePct / 100 * Number(v.omScore) / 100 * Math.min(Number(v.omHours), 40) / 40 * 100) / 100 : 0;
      return { weekStart: ws, convertedRevenue: conv, commission: saved ? Number(v.commission) || 0 : calc, calculated: !saved && calc > 0,
        omRatePct: v.omRatePct != null ? v.omRatePct : null, omScore: v.omScore != null ? v.omScore : null, omHours: v.omHours != null ? v.omHours : null };
    }).filter(Boolean).slice(0, 8);
    res.json({ omName, rate, weeks });
  } catch (err) { console.error('OM commission history failed:', err.message); res.status(500).json({ error: 'Could not load.' }); }
});

async function requireFinancialsAccess(req, res, next) {
  try { if (await canSeeFinancials(req)) return next(); res.status(403).json({ error: 'Only the Owner can see Monthly Financials.' }); }
  catch (err) { res.status(500).json({ error: 'Permission check failed.' }); }
}

async function checkAdminOnlyKey(req, res, key) {
  if (OWNER_ONLY_KEYS.has(key)) {
    try {
      if (!(await canSeeFinancials(req))) { res.status(403).json({ error: 'Only the Owner can see Monthly Financials.' }); return false; }
      return true;
    } catch (err) { res.status(500).json({ error: 'Permission check failed.' }); return false; }
  }
  if (!ADMIN_ONLY_KEYS.has(key)) return true;
  try {
    if (!(await isRequestingUserAdmin(req))) {
      res.status(403).json({ error: 'Admin access required.' });
      return false;
    }
    return true;
  } catch (err) {
    console.error('Admin-only key check failed:', err.message);
    res.status(500).json({ error: 'Permission check failed.' });
    return false;
  }
}

async function checkAdminWriteOnlyKey(req, res, key) {
  if (!ADMIN_WRITE_ONLY_KEYS.has(key)) return true;
  try {
    if (!(await isRequestingUserAdmin(req))) {
      res.status(403).json({ error: 'Admin access required.' });
      return false;
    }
    return true;
  } catch (err) {
    console.error('Admin write-only key check failed:', err.message);
    res.status(500).json({ error: 'Permission check failed.' });
    return false;
  }
}

// Local market cities to try, in addition to whatever city is already
// stored, when looking up a zip. Lob's US Verification API requires either
// a zip_code or both city AND state -- state alone isn't enough -- so a
// wrong or missing stored city means we have to guess and check rather than
// ask Lob to resolve the city from the address alone.
const MAIL_CANDIDATE_CITIES = ['Augusta', 'Evans', 'Grovetown', 'Martinez'];

function mailTitleCase(str){
  return str ? str.replace(/\w\S*/g, w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()) : '';
}

// Looks up the correct city, state, and zip code for a given street address
// using Lob's US Address Verification API (CASS-certified), so the Mail
// Marketing List tile can fill in zips automatically -- and correct a wrong
// city -- for addresses pasted without one. Since Lob requires a city guess
// (when there's no zip to search with), this tries the given city first,
// then a short list of local candidate cities, stopping at the first
// deliverable match. Requires the LOB_API_KEY environment variable (a Lob
// "live" secret key) to be set; address verification only works with a live
// key, not a test key.
app.post('/api/lookup-zip', requireAuth, async (req, res) => {
  const { address, city, state } = req.body || {};
  if (!address || !state) {
    return res.status(400).json({ error: 'address and state are required.' });
  }
  const apiKey = process.env.LOB_API_KEY;
  if (!apiKey) {
    console.error('Zip lookup requested but LOB_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Zip lookup is not configured on the server yet (LOB_API_KEY is missing).' });
  }

  const candidates = [];
  if (city) candidates.push(city);
  for (const c of MAIL_CANDIDATE_CITIES) {
    if (!candidates.some(existing => existing.toLowerCase() === c.toLowerCase())) candidates.push(c);
  }

  let anySuccessfulCall = false;
  let lastHttpError = null;
  try {
    for (const cityGuess of candidates) {
      const params = new URLSearchParams({ primary_line: address, city: cityGuess, state: state });
      const lobRes = await fetch('https://api.lob.com/v1/us_verifications', {
        method: 'POST',
        headers: {
          'Authorization': 'Basic ' + Buffer.from(apiKey + ':').toString('base64'),
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: params.toString()
      });
      if (!lobRes.ok) {
        const errBody = await lobRes.text().catch(() => '');
        console.error(`Lob verification request failed (tried city "${cityGuess}"):`, lobRes.status, errBody);
        let detail = '';
        try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
        lastHttpError = `Lob returned an error (HTTP ${lobRes.status})${detail ? ': ' + detail : ''}`;
        continue;
      }
      anySuccessfulCall = true;
      const data = await lobRes.json();
      const deliverability = data.deliverability || '';
      const isDeliverable = deliverability.indexOf('deliverable') === 0;
      if (isDeliverable) {
        const zip = data.components ? (data.components.zip_code || '') : '';
        const matchedCity = mailTitleCase(data.components ? (data.components.city || '') : '');
        console.log(`Zip lookup: "${address}, [tried "${cityGuess}"], ${state}" \u2192 MATCHED city="${matchedCity}" zip="${zip}"`);
        return res.json({ zip, city: matchedCity, deliverability });
      }
      console.log(`Zip lookup: "${address}, [tried "${cityGuess}"], ${state}" \u2192 deliverability="${deliverability}" last_line="${data.last_line || ''}"`);
    }
    // None of the candidate cities produced a deliverable match. If every
    // single attempt failed at the HTTP level (none of them even got a real
    // answer from Lob), surface that as a genuine error rather than a
    // normal "couldn't verify" result.
    if (!anySuccessfulCall && lastHttpError) {
      return res.status(502).json({ error: lastHttpError });
    }
    res.json({ zip: '', city: '', deliverability: 'undeliverable' });
  } catch (err) {
    console.error('Zip lookup failed:', err.message);
    res.status(500).json({ error: 'Zip lookup failed: ' + err.message });
  }
});

// Splits a full address string into the primary_line/city/state Lob's
// verification endpoint wants. Finds state+zip from the end via regex
// (robust to "City, ST ZIP" vs "City, ST, ZIP" formatting differences),
// then treats whatever's left as "street, city".
// Approximate driving miles between two places (cities are enough) -- the
// fallback when an address can't be placed exactly. Returns a number or null.
const DRIVING_MILES_TOOL = {
  name: 'report_driving_distance',
  description: 'Report the approximate road driving distance in miles between the two places.',
  input_schema: { type: 'object', properties: {
    drivingMiles: { type: 'number', description: 'Typical road driving distance in miles between the two places. Use the town/city if the street is unknown.' },
    known: { type: 'boolean', description: 'False only if either place cannot be identified at all.' }
  }, required: ['drivingMiles', 'known'] }
};
async function approximateDrivingMiles(from, to){
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || !from || !to) return null;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 200, tools: [DRIVING_MILES_TOOL], tool_choice: { type: 'tool', name: 'report_driving_distance' },
        messages: [{ role: 'user', content: `Approximate road driving distance in miles for a moving truck from "${String(from).slice(0, 200)}" to "${String(to).slice(0, 200)}" (both in or near the United States).` }] })
    });
    if (!r.ok) return null;
    const d = await r.json();
    const out = (d.content || []).find(c => c.type === 'tool_use');
    const miles = out && out.input && out.input.known !== false ? Number(out.input.drivingMiles) : NaN;
    return miles > 0 && miles < 4000 ? Math.round(miles) : null;
  } catch (err) { return null; }
}
function parseAddressForLob(fullAddress){
  const stateZipMatch = fullAddress.match(/,?\s*([A-Za-z]{2})\s*,?\s*(\d{5})(?:-\d{4})?\s*$/);
  if (!stateZipMatch) return null;
  const state = stateZipMatch[1].toUpperCase();
  const remainder = fullAddress.slice(0, stateZipMatch.index).trim().replace(/,\s*$/, '');
  const lastCommaIdx = remainder.lastIndexOf(',');
  if (lastCommaIdx === -1) return null;
  const primaryLine = remainder.slice(0, lastCommaIdx).trim();
  const city = remainder.slice(lastCommaIdx + 1).trim();
  if (!primaryLine || !city) return null;
  return { primaryLine, city, state };
}

function haversineMiles(a, b){
  const R = 3958.8; // Earth's radius in miles
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const lat1 = a.lat * Math.PI / 180;
  const lat2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat/2)**2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng/2)**2;
  return R * 2 * Math.asin(Math.sqrt(h));
}

// Map coordinates for Marketing outreach addresses (Real Estate, Property
// Management, Senior Living lists) so the Route Planner can order the stops.
// Same Lob US Verification API used below; up to 50 addresses per call.
app.post('/api/admin/geocode-addresses', requireAuth, async (req, res) => {
  const apiKey = process.env.LOB_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'Address lookup isn\u2019t set up on the server (LOB_API_KEY is missing).' });
  const list = Array.isArray((req.body || {}).addresses) ? req.body.addresses.slice(0, 50) : [];
  try {
    const out = [];
    for (const a of list) {
      const parsed = parseAddressForLob(String(a || ''));
      if (!parsed) { out.push(null); continue; }
      try {
        const r = await fetch('https://api.lob.com/v1/us_verifications', { method: 'POST',
          headers: { 'Authorization': 'Basic ' + Buffer.from(apiKey + ':').toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ primary_line: parsed.primaryLine, city: parsed.city, state: parsed.state }).toString() });
        const d = r.ok ? await r.json() : null;
        const lat = d && d.components ? d.components.latitude : null, lng = d && d.components ? d.components.longitude : null;
        out.push(typeof lat === 'number' && typeof lng === 'number' ? { lat, lng } : null);
      } catch (e) { out.push(null); }
    }
    res.json({ coords: out });
  } catch (err) { console.error('Geocode failed:', err.message); res.status(500).json({ error: 'Address lookup failed.' }); }
});

// Geocodes two addresses via the same Lob US Verification API already used
// for zip lookup (no new service/key needed), then estimates the distance
// between them. Straight-line distance always underestimates real driving
// distance, so a conservative multiplier is applied -- this is meant to
// flag likely long-distance moves for a human to confirm, never to silently
// decide job type on its own.
app.post('/api/estimate-move-distance', requireAuth, async (req, res) => {
  const { originAddress, destAddress } = req.body || {};
  if (!originAddress || !destAddress) {
    return res.status(400).json({ error: 'originAddress and destAddress are required.' });
  }
  const apiKey = process.env.LOB_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'Distance estimate is not configured on the server yet (LOB_API_KEY is missing).' });
  }

  async function geocode(fullAddress){
    const parsed = parseAddressForLob(fullAddress);
    if (!parsed) return null;
    const params = new URLSearchParams({ primary_line: parsed.primaryLine, city: parsed.city, state: parsed.state });
    const lobRes = await fetch('https://api.lob.com/v1/us_verifications', {
      method: 'POST',
      headers: {
        'Authorization': 'Basic ' + Buffer.from(apiKey + ':').toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params.toString()
    });
    if (!lobRes.ok) return null;
    const data = await lobRes.json();
    const lat = data.components ? data.components.latitude : null;
    const lng = data.components ? data.components.longitude : null;
    if (typeof lat !== 'number' || typeof lng !== 'number') return null;
    return { lat, lng };
  }

  try {
    const [originGeo, destGeo] = await Promise.all([geocode(originAddress), geocode(destAddress)]);
    if (!originGeo || !destGeo) {
      // Estimates often list only a city ("Rome, GA") or no ZIP, which the
      // exact address lookup can't place. Fall back to an approximate driving
      // distance between the two places rather than quietly calling it local.
      const approx = await approximateDrivingMiles(originAddress, destAddress);
      console.log(`[distance] "${originAddress}" -> "${destAddress}": exact lookup failed; approx ${approx ? approx + ' mi' : 'unavailable'}`);
      if (approx) return res.json({ ok: true, approximate: true, estimatedDrivingMiles: approx, straightLineMiles: null });
      return res.json({ ok: false, reason: 'Could not place one or both addresses.' });
    }
    const straightLineMiles = haversineMiles(originGeo, destGeo);
    const estimatedDrivingMiles = straightLineMiles * 1.3; // conservative -- errs toward catching genuinely long moves, not missing them
    console.log(`[distance] "${originAddress}" -> "${destAddress}": ~${Math.round(estimatedDrivingMiles)} mi`);
    res.json({
      ok: true,
      straightLineMiles: Math.round(straightLineMiles * 10) / 10,
      estimatedDrivingMiles: Math.round(estimatedDrivingMiles * 10) / 10
    });
  } catch (err) {
    console.error('Move distance estimate failed:', err.message);
    res.status(500).json({ error: 'Distance estimate failed: ' + err.message });
  }
});

// Reads one or more uploaded real-estate listing screenshots and extracts a
// structured address/city/state/zip for every listing visible, using Claude's
// vision + tool-use (forcing structured output rather than parsing free
// text). Requires the ANTHROPIC_API_KEY environment variable (a standard
// Anthropic API key from console.anthropic.com, separate from any Claude.ai
// subscription).
const EXTRACT_LISTINGS_TOOL = {
  name: 'extract_listings',
  description: 'Extract structured address data for every distinct property listing visible across the provided screenshot(s).',
  input_schema: {
    type: 'object',
    properties: {
      listings: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            address: { type: 'string', description: 'Street address only, e.g. "123 Main St" -- no city/state/zip, no unit numbers unless part of the street address.' },
            city: { type: 'string' },
            state: { type: 'string', description: 'Two-letter state abbreviation, e.g. "GA".' },
            zip: { type: 'string', description: '5-digit zip code if visible in the screenshot, otherwise an empty string.' }
          },
          required: ['address', 'city', 'state']
        }
      }
    },
    required: ['listings']
  }
};

app.post('/api/admin/extract-listings', requireAuth, async (req, res) => {
  const { images } = req.body || {};
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'At least one image is required.' });
  }
  if (images.length > 20) {
    return res.status(400).json({ error: 'Please upload 20 images or fewer at a time.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Listing extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Screenshot extraction is not configured on the server yet (ANTHROPIC_API_KEY is missing).' });
  }

  try {
    const imageBlocks = images.map(dataUri => {
      const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(dataUri || '');
      if (!match) return null;
      return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
    }).filter(Boolean);
    if (imageBlocks.length === 0) {
      return res.status(400).json({ error: 'No valid images were provided.' });
    }

    // Send at most 5 images per Anthropic request -- a single large batch
    // (e.g. 20 images at once) appears to make extraction noticeably less
    // reliable, sometimes returning nothing at all. Smaller batches, run in
    // parallel, keep each individual request focused and fast without
    // increasing total wait time much.
    const BATCH_SIZE = 5;
    const batches = [];
    for (let i = 0; i < imageBlocks.length; i += BATCH_SIZE) {
      batches.push(imageBlocks.slice(i, i + BATCH_SIZE));
    }

    async function runBatch(batchImages, batchIndex){
      const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 4096,
          tools: [EXTRACT_LISTINGS_TOOL],
          tool_choice: { type: 'tool', name: 'extract_listings' },
          messages: [{
            role: 'user',
            content: [
              ...batchImages,
              { type: 'text', text: `These are ${batchImages.length} screenshot(s) of real estate listings (from Redfin, Zillow, or similar). Look carefully at each image individually and extract the street address, city, state, and zip code for every distinct property listing visible. Each screenshot generally shows at least one listing -- read the address text carefully even if it's small. Do not include agent names, prices, or MLS numbers -- only the address fields. If the same property appears in more than one screenshot, list it only once.` }
            ]
          }]
        })
      });

      if (!anthropicRes.ok) {
        const errBody = await anthropicRes.text().catch(() => '');
        console.error(`Anthropic API request failed (batch ${batchIndex}, ${batchImages.length} images):`, anthropicRes.status, errBody);
        let detail = '';
        try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
        return { error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` };
      }

      const data = await anthropicRes.json();
      const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_listings');
      if (!toolUseBlock) {
        const textBlock = (data.content || []).find(b => b.type === 'text');
        console.error(`Anthropic response had no tool_use block (batch ${batchIndex}, ${batchImages.length} images). stop_reason=${data.stop_reason}. Text content: ${textBlock ? textBlock.text.slice(0, 300) : '(none)'}`);
        return { error: 'Could not read a structured response from the extraction service.' };
      }
      const listings = Array.isArray(toolUseBlock.input.listings) ? toolUseBlock.input.listings : [];
      console.log(`Extraction batch ${batchIndex}: ${batchImages.length} image(s) in, ${listings.length} listing(s) out. stop_reason=${data.stop_reason}`);
      return { listings };
    }

    const batchResults = await Promise.all(batches.map((b, i) => runBatch(b, i)));
    const allListings = [];
    const batchErrors = [];
    batchResults.forEach(r => {
      if (r.error) batchErrors.push(r.error);
      else allListings.push(...r.listings);
    });

    if (allListings.length === 0 && batchErrors.length > 0) {
      // Every batch failed outright -- surface the error rather than silently returning nothing.
      return res.status(502).json({ error: batchErrors[0] });
    }
    res.json({ listings: allListings, partialFailures: batchErrors.length });
  } catch (err) {
    console.error('Listing extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

// ============ Insurance: Batch Truck Document Extraction ============
// For a batch of registration/insurance card photos, identifies each
// document's type and VIN so the frontend can match it to the correct
// truck (matching against each truck's VIN, same as Fleet Maintenance
// invoice extraction already does) and route it to the right upload slot.
const EXTRACT_TRUCK_DOCS_TOOL = {
  name: 'extract_truck_docs',
  description: 'For each vehicle registration or insurance card image provided, identify its document type and the vehicle\'s VIN.',
  input_schema: {
    type: 'object',
    properties: {
      documents: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            imageIndex: { type: 'number', description: 'The 0-based index of this image within the batch, in the order the images were provided.' },
            documentType: { type: 'string', enum: ['registration', 'insuranceCard', 'unclear'], description: '"registration" for a vehicle registration document, "insuranceCard" for a proof-of-insurance card, or "unclear" if it does not clearly look like either.' },
            vin: { type: 'string', description: 'The 17-character Vehicle Identification Number as printed on the document, exactly as shown. Empty string if no VIN is visible or legible.' },
            confident: { type: 'boolean', description: 'True if the document type and VIN (if present) were both read clearly. False if the image was blurry, cut off, or ambiguous.' }
          },
          required: ['imageIndex', 'documentType', 'confident']
        }
      }
    },
    required: ['documents']
  }
};

app.post('/api/admin/extract-truck-docs', requireAuth, async (req, res) => {
  const { images } = req.body || {};
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'At least one image is required.' });
  }
  if (images.length > 20) {
    return res.status(400).json({ error: 'Please upload 20 images or fewer at a time.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Truck doc extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Batch extraction is not configured on the server yet.' });
  }

  try {
    const imageBlocks = images.map(dataUri => {
      const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(dataUri || '');
      if (!match) return null;
      return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
    }).filter(Boolean);
    if (imageBlocks.length === 0) {
      return res.status(400).json({ error: 'No valid images were provided.' });
    }

    // Same 5-image batch size as listing extraction -- larger batches were
    // found to make per-image extraction noticeably less reliable.
    const BATCH_SIZE = 5;
    const batches = [];
    for (let i = 0; i < imageBlocks.length; i += BATCH_SIZE) {
      batches.push({ images: imageBlocks.slice(i, i + BATCH_SIZE), offset: i });
    }

    async function runBatch(batch, batchIndex){
      const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 2048,
          tools: [EXTRACT_TRUCK_DOCS_TOOL],
          tool_choice: { type: 'tool', name: 'extract_truck_docs' },
          messages: [{
            role: 'user',
            content: [
              ...batch.images,
              { type: 'text', text: `These are ${batch.images.length} photo(s) of vehicle registration and/or insurance card documents, one document per image, in order. For each image (using its 0-based position in this batch, starting at 0), identify whether it's a registration or an insurance card, and read the VIN printed on it.` }
            ]
          }]
        })
      });

      if (!anthropicRes.ok) {
        const errBody = await anthropicRes.text().catch(() => '');
        console.error(`Truck doc extraction batch ${batchIndex} failed:`, anthropicRes.status, errBody);
        let detail = '';
        try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
        return { error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` };
      }

      const data = await anthropicRes.json();
      const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_truck_docs');
      if (!toolUseBlock) {
        console.error(`Truck doc extraction batch ${batchIndex}: no tool_use block. stop_reason=`, data.stop_reason);
        return { error: 'Could not read a structured response from the extraction service.' };
      }
      const documents = Array.isArray(toolUseBlock.input.documents) ? toolUseBlock.input.documents : [];
      // Re-offset each result's imageIndex from batch-local to global, so the
      // frontend can map results straight back to its original images array.
      const rebased = documents.map(d => ({ ...d, imageIndex: (d.imageIndex || 0) + batch.offset }));
      return { documents: rebased };
    }

    const batchResults = await Promise.all(batches.map((b, i) => runBatch(b, i)));
    const allDocuments = [];
    const batchErrors = [];
    batchResults.forEach(r => {
      if (r.error) batchErrors.push(r.error);
      else allDocuments.push(...r.documents);
    });

    if (allDocuments.length === 0 && batchErrors.length > 0) {
      return res.status(502).json({ error: batchErrors[0] });
    }
    res.json({ documents: allDocuments, partialFailures: batchErrors.length });
  } catch (err) {
    console.error('Truck doc extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

// ============ Job Paperwork: Batch Work Order Extraction ============
// Reads a batch of HunkWare work order documents (one image per document --
// callers send just the first page, since that's where all the structured
// fields live) and extracts the job details needed to populate Job Data
// Entry and generate the paperwork packet.
//
// Each uploaded file is sent as ONE Claude call with ALL of its pages
// together (not split into fixed-size batches like the other extraction
// endpoints) -- a single uploaded PDF may contain more than one work order
// back to back (e.g. a scanner combining a whole stack into one file), and
// correctly telling where one job ends and the next begins requires seeing
// all of a file's pages at once. Different files are still processed in
// parallel for throughput.
const EXTRACT_WORK_ORDER_TOOL = {
  name: 'extract_work_orders',
  description: 'Extract job details for every distinct work order found across the provided pages.',
  input_schema: {
    type: 'object',
    properties: {
      documents: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            firstPageIndex: { type: 'number', description: 'The 0-based index, among the pages provided in this call, of this work order\u2019s first page.' },
            lastPageIndex: { type: 'number', description: 'The 0-based index, among the pages provided in this call, of this work order\u2019s LAST page (inclusive). Equal to firstPageIndex if it\u2019s a single page. This defines the exact page range that belongs to this specific work order -- do not include pages that belong to a different work order or are blank/unrelated.' },
            jobNumber: { type: 'string', description: 'The Job ID / Job Number as printed on the work order -- look for it regardless of whether the document\u2019s Type field says JOB or ESTIMATE. Estimates carry this field too, even though the move itself isn\u2019t booked yet. Empty string only if genuinely not printed anywhere on the document.' },
            clientName: { type: 'string', description: 'The client\u2019s full name. Empty string if not found.' },
            clientPhone: { type: 'string', description: 'The client\u2019s phone number as printed. Empty string if not found.' },
            clientEmail: { type: 'string', description: 'The client\u2019s email address. Empty string if not found.' },
            originAddress: { type: 'string', description: 'The full pick-up/origin address as one line (street, city, state, zip). Empty string if not found.' },
            destAddress: { type: 'string', description: 'The full destination address as one line (street, city, state, zip). Empty string if not found.' },
            jobDate: { type: 'string', description: 'The scheduled job date in YYYY-MM-DD format. Empty string if not found or not legible.' },
            scheduledHours: { type: 'number', description: 'The scheduled job duration in decimal hours, computed from a "Job Time: START - END" field if present (e.g. "8:00 AM - 3:15 PM" is 7.25). 0 if no job time range is found.' },
            quotedHours: { type: 'number', description: 'The number of hours the move is estimated to last, as stated in the quote/estimate narrative (look for phrasing like "estimated the move to last X hours"). 0 if no such quote narrative is present.' },
            quotedHourlyRate: { type: 'number', description: 'The dollar rate per hour stated in the quote narrative (look for phrasing like "$X per hour for Y HUNKS"). 0 if not present.' },
            quotedCrewSize: { type: 'number', description: 'The number of HUNKS/crew stated alongside the hourly rate in the quote narrative. 0 if not present.' },
            quotedOtherFees: { type: 'number', description: 'Any fixed dollar charge in the quote narrative beyond straight hourly labor (e.g. a "Truck and Travel Fee"). 0 if not present.' },
            serviceType: {
              type: 'string',
              enum: ['move', 'movelabor', 'junkremoval', 'unclear'],
              description: '"move" if this is a full moving service (packing/loading/transporting/unloading household goods). "movelabor" if it\u2019s a labor-only service (e.g. just loading/unloading help, no long-haul transport of goods). "junkremoval" if this is a junk/hauling-away job rather than a household move (this company does both moving and junk removal work orders). "unclear" only if the service type genuinely can\u2019t be determined -- do not guess between the other three if it isn\u2019t reasonably clear.'
            },
            typeFieldText: { type: 'string', description: 'The text printed in the work order\u2019s own "Type:" field near the top, copied exactly as printed (e.g. "EST", "ESTIMATE", "JOB"). Empty string if there is no Type field or it cannot be read.' },
            orderType: {
              type: 'string',
              enum: ['job', 'estimate', 'unclear'],
              description: 'Read directly from the work order\u2019s own "Type:" field near the top of the document -- not inferred from anything else on the page. This field is often abbreviated, not spelled out in full: "Type: EST" or "Type: ESTIMATE" both mean "estimate"; "Type: JOB" or any other clear job-type abbreviation means "job". Treat an abbreviation as a confident match to whichever it clearly stands for -- do not return "unclear" just because the word isn\u2019t spelled out in full. "estimate" means this document is only a price estimate that hasn\u2019t been booked as an actual job, and should never get paperwork generated for it. "unclear" only if no such Type field is present or legible at all, or its abbreviation is genuinely ambiguous -- do not guess "job" or "estimate" in that case.'
            },
            estimateSummary: { type: 'string', description: 'If a "Move Factors" or auto-generated quote/estimate narrative section is present (often starting with something like "This is an inventory quote..." and including sentences like "We have estimated the move to last X hours", "$X per hour for Y HUNKS", "The cost for labor... is estimated at $X", "The estimated total cost of this move is $X"), transcribe that narrative text as close to verbatim as possible -- do not summarize or paraphrase it, since exact phrasing and numbers matter. Empty string if no such section is present.' },
            packingMaterials: {
              type: 'array',
              description: 'Any packing materials mentioned in the quote/estimate\u2019s Packing Services section, e.g. a line reading "Pack 5 small boxes" becomes {description: "small boxes", quantity: 5}. This is the quoted/expected quantity, not necessarily what actually gets used on the job. Empty array if no Packing Services materials are mentioned anywhere in the quote.',
              items: {
                type: 'object',
                properties: {
                  description: { type: 'string', description: 'The material name exactly as stated, e.g. "small boxes", "shrink wrap", "wardrobe boxes".' },
                  quantity: { type: 'number', description: 'The quantity stated for this material.' }
                },
                required: ['description', 'quantity']
              }
            },
            confident: { type: 'boolean', description: 'True if the job number, client info, and addresses were all read clearly. False if the image was blurry, cut off, or key fields were ambiguous.' }
          },
          required: ['firstPageIndex', 'lastPageIndex', 'jobNumber', 'clientName', 'originAddress', 'destAddress', 'serviceType', 'typeFieldText', 'orderType', 'confident', 'scheduledHours', 'quotedHours', 'quotedHourlyRate', 'quotedCrewSize', 'quotedOtherFees', 'packingMaterials']
        }
      }
    },
    required: ['documents']
  }
};

app.post('/api/admin/extract-work-orders', requireAuth, async (req, res) => {
  const { files } = req.body || {};
  if (!Array.isArray(files) || files.length === 0) {
    return res.status(400).json({ error: 'At least one file is required.' });
  }
  if (files.length > 10) {
    return res.status(400).json({ error: 'Please upload 10 files or fewer at a time.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Work order extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Batch extraction is not configured on the server yet.' });
  }

  try {
    const parsedFiles = files.map(f => {
      const images = Array.isArray(f && f.images) ? f.images : [];
      const blocks = images.map(dataUri => {
        const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(dataUri || '');
        if (!match) return null;
        return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
      }).filter(Boolean);
      return blocks;
    });
    if (parsedFiles.every(blocks => blocks.length === 0)) {
      return res.status(400).json({ error: 'No valid pages were provided.' });
    }
    const MAX_PAGES_PER_FILE = 80; // Anthropic's API allows up to 100 images per request for this model; 80 leaves comfortable headroom below both that cap and the 32MB total request-size limit
    for (const blocks of parsedFiles) {
      if (blocks.length > MAX_PAGES_PER_FILE) {
        return res.status(400).json({ error: `One of the files has more than ${MAX_PAGES_PER_FILE} pages -- please split it into smaller files.` });
      }
    }

    // One extraction call for a run of pages. Page indices in the reply
    // are relative to this call, so they're shifted by `offset` back to
    // the file's own page numbers.
    async function extractPages(pageBlocks, fileIndex, offset, depth){
      const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          // Every work order in the batch comes back in one reply, so a
          // big day's batch needs room -- 4096 cut off around a dozen
          // jobs and the whole reply came back empty.
          max_tokens: 16000,
          tools: [EXTRACT_WORK_ORDER_TOOL],
          tool_choice: { type: 'tool', name: 'extract_work_orders' },
          messages: [{
            role: 'user',
            content: [
              ...pageBlocks,
              { type: 'text', text: `These are ${pageBlocks.length} page(s) from a single uploaded file, in order (0-based index 0 through ${pageBlocks.length - 1}). This file may contain just ONE work order, or it may contain SEVERAL distinct work orders placed back to back (e.g. a stack of documents scanned into one file) -- each work order typically runs a few pages and often shows a repeated "Page X/Y" footer and reference number that resets or changes at the start of the next one, plus its own Job ID. Find every distinct work order present, extract each one separately, and report the exact page range (first and last page index) each one occupies -- do not merge different jobs together, and do not split one job into more than one entry. Also read the scheduled "Job Time" range (e.g. "8:00 AM - 3:15 PM") and convert it to decimal hours, and separately read the quote/estimate narrative's stated hours, hourly rate, crew size, and any other flat fee -- these two hour figures sometimes disagree (the job may be scheduled for a very different duration than the attached quote assumed), which is exactly what needs to be reported, not reconciled. Also check the quote for a Packing Services line item -- it lists packing materials with a quantity, e.g. "Pack 5 small boxes" -- and report each material and its quantity; leave this empty if the quote has no such line, since not every job includes packing materials.` }
            ]
          }]
        })
      });

      if (!anthropicRes.ok) {
        const errBody = await anthropicRes.text().catch(() => '');
        console.error(`Work order extraction file ${fileIndex} (pages ${offset}-${offset + pageBlocks.length - 1}) failed:`, anthropicRes.status, errBody);
        let detail = '';
        try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
        return { error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` };
      }

      const data = await anthropicRes.json();
      // Still too much for one reply: read each half on its own instead
      // of returning a cut-off (and usually empty) list.
      if (data.stop_reason === 'max_tokens' && pageBlocks.length > 1 && depth < 4) {
        const mid = Math.ceil(pageBlocks.length / 2);
        console.log(`[work-orders] file ${fileIndex}: ${pageBlocks.length} pages too many for one reply \u2014 splitting into ${mid} + ${pageBlocks.length - mid}`);
        const [a, b] = await Promise.all([
          extractPages(pageBlocks.slice(0, mid), fileIndex, offset, depth + 1),
          extractPages(pageBlocks.slice(mid), fileIndex, offset + mid, depth + 1)
        ]);
        if (a.error && b.error) return { error: a.error };
        return { documents: [...(a.documents || []), ...(b.documents || [])], partial: !!(a.error || b.error) };
      }
      const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_work_orders');
      if (!toolUseBlock) {
        console.error(`Work order extraction file ${fileIndex}: no tool_use block. stop_reason=`, data.stop_reason);
        return { error: 'Could not read a structured response from the extraction service.' };
      }
      if (data.stop_reason === 'max_tokens') {
        console.error(`[work-orders] file ${fileIndex}: reply cut off on a single page (pages ${offset}-${offset + pageBlocks.length - 1}).`);
      }
      const documents = (Array.isArray(toolUseBlock.input.documents) ? toolUseBlock.input.documents : []).map(d => ({
        ...d,
        // Job vs. estimate is decided from the Type field's printed text, not
        // the model's judgment: anything with "EST" is an estimate, "JOB" is
        // a job, and no readable Type goes to Unclear for a person to confirm
        // -- never silently treated as a job.
        orderType: (() => {
          const t = String(d.typeFieldText || '').toUpperCase();
          if (/EST/.test(t)) return 'estimate';
          if (/\bJOB\b/.test(t)) return 'job';
          return 'unclear';
        })(),
        firstPageIndex: (Number(d.firstPageIndex) || 0) + offset,
        lastPageIndex: (Number(d.lastPageIndex ?? d.firstPageIndex) || 0) + offset
      }));
      return { documents };
    }

    // A work order that straddled a split comes back as two pieces with
    // the same job number -- put it back together as one, spanning both
    // pieces' pages, keeping whichever piece read more of its details.
    function mergeSplitWorkOrders(documents){
      const filled = d => Object.values(d).filter(v => v !== '' && v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)).length;
      const byJob = new Map();
      const out = [];
      documents.forEach(d => {
        const key = String(d.jobNumber || '').trim();
        if (!key) { out.push(d); return; }
        const prev = byJob.get(key);
        if (!prev) { byJob.set(key, d); out.push(d); return; }
        // Start from the piece that read more, then fill any detail it
        // missed from the other piece.
        const [main, other] = filled(d) > filled(prev) ? [d, prev] : [prev, d];
        const isEmpty = v => v === '' || v === null || v === undefined || (Array.isArray(v) && v.length === 0);
        const best = { ...main };
        Object.keys(other).forEach(k => { if (isEmpty(best[k]) && !isEmpty(other[k])) best[k] = other[k]; });
        best.firstPageIndex = Math.min(prev.firstPageIndex, d.firstPageIndex);
        best.lastPageIndex = Math.max(prev.lastPageIndex, d.lastPageIndex);
        out[out.indexOf(prev)] = best;
        byJob.set(key, best);
      });
      return out.sort((x, y) => x.firstPageIndex - y.firstPageIndex);
    }

    async function runFile(pageBlocks, fileIndex){
      if (pageBlocks.length === 0) return { fileIndex, documents: [] };
      const result = await extractPages(pageBlocks, fileIndex, 0, 0);
      if (result.error) return { fileIndex, error: result.error };
      const documents = mergeSplitWorkOrders(result.documents);
      console.log(`[work-orders] file ${fileIndex}: ${pageBlocks.length} pages \u2192 ${documents.length} work order(s)${result.partial ? ' (part of the file failed)' : ''}`);
      return { fileIndex, documents, partial: result.partial };
    }

    const fileResults = await Promise.all(parsedFiles.map((blocks, i) => runFile(blocks, i)));
    const allDocuments = [];
    const fileErrors = [];
    fileResults.forEach(r => {
      if (r.error) fileErrors.push(r.error);
      else {
        if (r.partial) fileErrors.push('Part of a file could not be read.');
        r.documents.forEach(d => allDocuments.push({ ...d, fileIndex: r.fileIndex }));
      }
    });

    if (allDocuments.length === 0 && fileErrors.length > 0) {
      return res.status(502).json({ error: fileErrors[0] });
    }
    res.json({ documents: allDocuments, partialFailures: fileErrors.length });
  } catch (err) {
    console.error('Work order extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });

  }
});

// ============ Completed Paperwork: Batch Job Number Extraction ============
// Reads a batch of scanned completed-paperwork documents and pulls just the
// job number off each one, so the frontend can look it up against the
// existing paperwork-job-archive bridge (same lookup Job Paperwork's manual
// upload already uses) and auto-fill client name/email instead of typing
// them in per scan. Same 5-image batch pattern as the other extraction
// endpoints.
const EXTRACT_JOB_NUMBERS_TOOL = {
  name: 'extract_job_numbers',
  description: 'Extract the job number, client name, and invoice total from a completed moving-job paperwork scan.',
  input_schema: {
    type: 'object',
    properties: {
      jobNumber: { type: 'string', description: 'The job number for this document (often an 8-digit HunkWare job number). It may appear on any page -- check all of them, not just the first. Empty string if not found or not legible on any page.' },
      clientName: { type: 'string', description: 'The client/customer\u2019s name, if visible anywhere on any page (e.g. next to "Name:" on a Bill of Lading or Liability Waiver, or a signature). Empty string if not found.' },
      invoiceTotal: { type: 'number', description: 'The total dollar amount billed/invoiced for this job, if a total appears anywhere on the document (e.g. a line labeled "Total", "Amount Due", "Total Charges", or similar). Use 0 if no such total is visible.' },
      confident: { type: 'boolean', description: 'True if the job number was read clearly. False if every page was too blurry, cut off, or no job number was visible anywhere.' }
    },
    required: ['jobNumber', 'clientName', 'invoiceTotal', 'confident']
  }
};

app.post('/api/admin/extract-job-numbers', requireAuth, async (req, res) => {
  const { files } = req.body || {};
  if (!Array.isArray(files) || files.length === 0) {
    return res.status(400).json({ error: 'At least one document is required.' });
  }
  if (files.length > 20) {
    return res.status(400).json({ error: 'Please upload 20 documents or fewer at a time.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Job number extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Batch extraction is not configured on the server yet.' });
  }

  try {
    const parsedFiles = files.map(f => {
      const imgs = Array.isArray(f.images) ? f.images : [];
      return imgs.map(dataUri => {
        const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(dataUri || '');
        if (!match) return null;
        return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
      }).filter(Boolean);
    });

    // Each uploaded scan is its own model call (not grouped like the work-order
    // batch, since page count varies a lot per completed-paperwork upload) --
    // all of that document's pages go in together, since the job number isn't
    // always on the first page (e.g. when a work order was prepended ahead of
    // the signed Bill of Lading during printing).
    async function runFile(imageBlocks, fileIndex){
      if (imageBlocks.length === 0) {
        return { fileIndex, error: 'No valid images in this document.' };
      }
      const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 1024,
          tools: [EXTRACT_JOB_NUMBERS_TOOL],
          tool_choice: { type: 'tool', name: 'extract_job_numbers' },
          messages: [{
            role: 'user',
            content: [
              ...imageBlocks,
              { type: 'text', text: `These are ${imageBlocks.length} page(s), in order, from a single scanned completed-paperwork document from a moving company (Bill of Lading, Liability Waiver, and related signed forms for one job). Find the job number -- check every page, since it isn't always on the first one (for example, if a copy of the original work order was printed ahead of the signed forms). Also note the client's name if it's visible anywhere, and the invoice/billed total if a total dollar amount appears anywhere on the document.` }
            ]
          }]
        })
      });

      if (!anthropicRes.ok) {
        const errBody = await anthropicRes.text().catch(() => '');
        console.error(`Job number extraction file ${fileIndex} failed:`, anthropicRes.status, errBody);
        let detail = '';
        try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
        return { fileIndex, error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` };
      }

      const data = await anthropicRes.json();
      const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_job_numbers');
      if (!toolUseBlock) {
        console.error(`Job number extraction file ${fileIndex}: no tool_use block. stop_reason=`, data.stop_reason);
        return { fileIndex, error: 'Could not read a structured response from the extraction service.' };
      }
      return { fileIndex, ...toolUseBlock.input };
    }

    const results = await Promise.all(parsedFiles.map((blocks, i) => runFile(blocks, i)));
    const documents = [];
    const fileErrors = [];
    results.forEach(r => {
      if (r.error) fileErrors.push(r.error);
      else documents.push(r);
    });

    if (documents.length === 0 && fileErrors.length > 0) {
      return res.status(502).json({ error: fileErrors[0] });
    }
    res.json({ documents, partialFailures: fileErrors.length });
  } catch (err) {
    console.error('Job number extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});
// ============ Job Paperwork: Corrected Quote Extraction ============
// A single-document read for a replacement/corrected quote the admin
// uploads when a work order's attached quote didn't actually match the
// scheduled job duration. Same numeric fields as the work-order extraction
// (kept as raw numbers so the actual cost math stays deterministic, not
// left to model arithmetic), plus a verbatim narrative transcription when
// the document already reads like a normal HunkWare quote block, since
// that flows straight into the existing estimate-summary parser unchanged.
const EXTRACT_QUOTE_TOOL = {
  name: 'extract_quote',
  description: 'Extract the hours, rate, crew size, and fees from a moving-job quote/estimate document.',
  input_schema: {
    type: 'object',
    properties: {
      quotedHours: { type: 'number', description: 'The number of hours the move is estimated to last, as stated in the document. 0 if not found.' },
      quotedHourlyRate: { type: 'number', description: 'The dollar rate per hour stated in the document. 0 if not found.' },
      quotedCrewSize: { type: 'number', description: 'The number of HUNKS/crew the rate is based on. 0 if not found.' },
      quotedOtherFees: { type: 'number', description: 'Any fixed dollar charge beyond straight hourly labor (e.g. a truck/travel fee). 0 if not found.' },
      narrativeText: { type: 'string', description: 'If the document already contains a HunkWare-style quote narrative (sentences like "We have estimated the move to last X hours", "$X per hour for Y HUNKS", "The cost for labor... is estimated at $X", "The estimated total cost of this move is $X"), transcribe that narrative as close to verbatim as possible. Empty string if the document doesn\u2019t read that way (e.g. it\u2019s a different format entirely).' },
      confident: { type: 'boolean', description: 'True if the key figures (hours, rate) were read clearly.' }
    },
    required: ['quotedHours', 'quotedHourlyRate', 'quotedCrewSize', 'quotedOtherFees', 'narrativeText', 'confident']
  }
};

app.post('/api/admin/extract-quote', requireAuth, async (req, res) => {
  const { image } = req.body || {};
  if (!image) {
    return res.status(400).json({ error: 'An image is required.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Quote extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Extraction is not configured on the server yet.' });
  }

  try {
    const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(image);
    if (!match) {
      return res.status(400).json({ error: 'That doesn\u2019t look like a valid image.' });
    }
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1536,
        tools: [EXTRACT_QUOTE_TOOL],
        tool_choice: { type: 'tool', name: 'extract_quote' },
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } },
            { type: 'text', text: 'This is a corrected/replacement quote for a moving job. Read the estimated hours, hourly rate, crew size, and any flat fees.' }
          ]
        }]
      })
    });

    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('Quote extraction failed:', anthropicRes.status, errBody);
      let detail = '';
      try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
      return res.status(502).json({ error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` });
    }

    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_quote');
    if (!toolUseBlock) {
      console.error('Quote extraction: no tool_use block. stop_reason=', data.stop_reason);
      return res.status(502).json({ error: 'Could not read a structured response from the extraction service.' });
    }
    res.json(toolUseBlock.input);
  } catch (err) {
    console.error('Quote extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

// ============ Materials: Invoice Line-Item Extraction ============
// Reads a supplier invoice (possibly multiple pages) and pulls out each
// line item, so establishing/restocking inventory doesn't mean typing in
// every item and quantity by hand. Prices and quantities come back as raw
// numbers -- if a total needs computing anywhere downstream, that stays
// deterministic arithmetic on the frontend, not model output.
const EXTRACT_INVOICE_ITEMS_TOOL = {
  name: 'extract_invoice_items',
  description: 'Extract each line item from a supplier invoice for moving/packing supplies.',
  input_schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            supplierItemNumber: { type: 'string', description: 'The supplier\u2019s item/SKU number for this line. Empty string if this invoice doesn\u2019t show one.' },
            description: { type: 'string', description: 'The item description as printed on the invoice.' },
            priceEach: { type: 'number', description: 'The unit price for one of this item. 0 if not shown (e.g. only a line total is given).' },
            quantity: { type: 'number', description: 'The quantity of this item on this invoice.' }
          },
          required: ['supplierItemNumber', 'description', 'priceEach', 'quantity']
        }
      },
      confident: { type: 'boolean', description: 'True if the line items were read clearly. False if the invoice was too blurry, cut off, or didn\u2019t look like an itemized invoice.' }
    },
    required: ['items', 'confident']
  }
};

app.post('/api/admin/extract-invoice-items', requireAuth, async (req, res) => {
  const { images } = req.body || {};
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'At least one image is required.' });
  }
  if (images.length > 80) {
    return res.status(400).json({ error: 'Please split this into invoices of 80 pages or fewer.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Invoice extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Extraction is not configured on the server yet.' });
  }

  try {
    const imageBlocks = images.map(dataUri => {
      const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(dataUri || '');
      if (!match) return null;
      return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
    }).filter(Boolean);
    if (imageBlocks.length === 0) {
      return res.status(400).json({ error: 'No valid images were provided.' });
    }

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 4096,
        tools: [EXTRACT_INVOICE_ITEMS_TOOL],
        tool_choice: { type: 'tool', name: 'extract_invoice_items' },
        messages: [{
          role: 'user',
          content: [
            ...imageBlocks,
            { type: 'text', text: `These are ${imageBlocks.length} page(s) of a single supplier invoice for moving/packing supplies. Find every line item -- item number, description, unit price, and quantity -- across all pages.` }
          ]
        }]
      })
    });

    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('Invoice extraction failed:', anthropicRes.status, errBody);
      let detail = '';
      try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
      return res.status(502).json({ error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` });
    }

    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_invoice_items');
    if (!toolUseBlock) {
      console.error('Invoice extraction: no tool_use block. stop_reason=', data.stop_reason);
      return res.status(502).json({ error: 'Could not read a structured response from the extraction service.' });
    }
    res.json(toolUseBlock.input);
  } catch (err) {
    console.error('Invoice extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

// ============ Labor Cost: Revenue Extraction ============
// ADP Payroll Detail wages/taxes/OT/employee data are already parsed
// directly from the .xlsx export -- structured spreadsheet parsing is more
// reliable than AI extraction for that. Revenue comes from HunkWare
// instead, which has no equivalent structured export, so this fills that
// one remaining gap from a screenshot of the HunkWare revenue report.
const EXTRACT_REVENUE_TOOL = {
  name: 'extract_revenue',
  description: 'Extract the total weekly revenue figure from a HunkWare revenue report screenshot.',
  input_schema: {
    type: 'object',
    properties: {
      totalRevenue: { type: 'number', description: 'The total revenue figure for the period shown, in dollars, as a plain number (no currency symbol or commas). Sum multiple line items if the screenshot shows a list rather than a single total.' },
      periodLabel: { type: 'string', description: 'Any date range or period label visible in the screenshot, e.g. "Aug 17 - Aug 23, 2026". Empty string if none is visible.' },
      confident: { type: 'boolean', description: 'True if a single, clear revenue total was found. False if the screenshot was ambiguous, cut off, showed multiple unrelated periods, or no clear total was visible.' }
    },
    required: ['totalRevenue', 'confident']
  }
};

app.post('/api/admin/extract-revenue', requireAuth, async (req, res) => {
  const { images } = req.body || {};
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'At least one image is required.' });
  }
  if (images.length > 5) {
    return res.status(400).json({ error: 'Please upload 5 images or fewer.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Revenue extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Screenshot extraction is not configured on the server yet.' });
  }

  try {
    const imageBlocks = images.map(dataUri => {
      const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(dataUri || '');
      if (!match) return null;
      return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
    }).filter(Boolean);
    if (imageBlocks.length === 0) {
      return res.status(400).json({ error: 'No valid images were provided.' });
    }

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        tools: [EXTRACT_REVENUE_TOOL],
        tool_choice: { type: 'tool', name: 'extract_revenue' },
        messages: [{
          role: 'user',
          content: [
            ...imageBlocks,
            { type: 'text', text: `This is a screenshot (or a few screenshots) of a HunkWare weekly revenue report for a moving/junk removal company. Find the total revenue figure for the period shown. If the screenshot shows a list of individual jobs rather than one combined total, sum them yourself. If it clearly is not a revenue report, or no total can be determined, set confident to false.` }
          ]
        }]
      })
    });

    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('Revenue extraction request failed:', anthropicRes.status, errBody);
      let detail = '';
      try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
      return res.status(502).json({ error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` });
    }

    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_revenue');
    if (!toolUseBlock) {
      console.error('Revenue extraction: no tool_use block. stop_reason=', data.stop_reason);
      return res.status(502).json({ error: 'Could not read a structured response from the extraction service.' });
    }
    res.json(toolUseBlock.input);
  } catch (err) {
    console.error('Revenue extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

// ============ Fleet Maintenance: Invoice Extraction ============
// Reads a maintenance invoice (photo or first page of a PDF, already
// rendered client-side to an image) and pulls out the service date,
// odometer reading, and a short description, so the admin isn't
// retyping what's already sitting right there on the receipt.
const EXTRACT_INVOICE_TOOL = {
  name: 'extract_invoice',
  description: 'Extract structured maintenance details from a vehicle service invoice or receipt.',
  input_schema: {
    type: 'object',
    properties: {
      date: { type: 'string', description: 'Date of service in YYYY-MM-DD format, or empty string if not legible.' },
      description: { type: 'string', description: 'A brief (one sentence) summary of the service or repair work described on the invoice, e.g. "Oil change and tire rotation" or "Replaced rear brake pads".' },
      mileage: { type: 'number', description: 'Odometer reading in miles if printed on the invoice. Omit this field entirely if no mileage is visible -- do not guess.' },
      vin: { type: 'string', description: 'The 17-character Vehicle Identification Number if printed on the invoice, exactly as shown. Omit this field entirely if no VIN is visible -- do not guess.' },
      confident: { type: 'boolean', description: 'True if this clearly looks like a vehicle service invoice/receipt with at least a date and description found. False if the image is unreadable or does not look like a service invoice.' }
    },
    required: ['description', 'confident']
  }
};

app.post('/api/admin/extract-invoice', requireAuth, async (req, res) => {
  const { image } = req.body || {};
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Invoice extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Invoice extraction is not configured on the server yet.' });
  }
  const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(image || '');
  if (!match) {
    return res.status(400).json({ error: 'A valid image is required.' });
  }

  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        tools: [EXTRACT_INVOICE_TOOL],
        tool_choice: { type: 'tool', name: 'extract_invoice' },
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } },
            { type: 'text', text: `This is a photo or scan of a vehicle maintenance/repair invoice or receipt. Extract the service date, a brief description of the work performed, the odometer/mileage reading if printed on it, and the vehicle's VIN if printed on it (often labeled "VIN" near the vehicle description). Do not extract cost or price figures.` }
          ]
        }]
      })
    });

    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('Invoice extraction request failed:', anthropicRes.status, errBody);
      let detail = '';
      try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
      return res.status(502).json({ error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` });
    }

    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_invoice');
    if (!toolUseBlock) {
      console.error('Invoice extraction: no tool_use block. stop_reason=', data.stop_reason);
      return res.status(502).json({ error: 'Could not read a structured response from the extraction service.' });
    }
    res.json(toolUseBlock.input);
  } catch (err) {
    console.error('Invoice extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

// ============ Compliance: DOT Inspection / Incident / Violation Document Extraction ============
// Same pattern as extract-invoice above: a photographed/scanned document,
// read by Claude, with a confidence flag so the admin can tell when to
// trust the auto-fill versus fill the form in by hand.
const EXTRACT_DOT_INSPECTION_TOOL = {
  name: 'extract_dot_inspection',
  description: 'Extract structured details from a DOT roadside inspection report.',
  input_schema: {
    type: 'object',
    properties: {
      date: { type: 'string', description: 'Date of the inspection in YYYY-MM-DD format, or empty string if not legible.' },
      result: { type: 'string', enum: ['pass', 'pass-defects', 'oos'], description: 'Overall result: "pass" (no defects noted), "pass-defects" (passed but defects were noted), or "oos" (vehicle or driver placed out of service). Omit this field entirely if the result cannot be determined.' },
      location: { type: 'string', description: 'Inspection location and/or inspecting officer/agency name if shown, e.g. "I-20 Weigh Station, Augusta GA" or the inspector\u2019s name.' },
      notes: { type: 'string', description: 'A brief summary of any defects, violations, or notes listed on the report. Empty string if none.' },
      confident: { type: 'boolean', description: 'True if this clearly looks like a DOT/roadside inspection report. False if the image is unreadable or does not look like one.' }
    },
    required: ['confident']
  }
};

app.post('/api/admin/extract-dot-inspection', requireAuth, async (req, res) => {
  const { image } = req.body || {};
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('DOT inspection extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Document extraction is not configured on the server yet.' });
  }
  const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(image || '');
  if (!match) {
    return res.status(400).json({ error: 'A valid image is required.' });
  }

  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        tools: [EXTRACT_DOT_INSPECTION_TOOL],
        tool_choice: { type: 'tool', name: 'extract_dot_inspection' },
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } },
            { type: 'text', text: `This is a photo or scan of a DOT roadside vehicle inspection report. Extract the inspection date, the overall result, the location/inspector, and a brief note on any defects or violations listed.` }
          ]
        }]
      })
    });

    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('DOT inspection extraction request failed:', anthropicRes.status, errBody);
      let detail = '';
      try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
      return res.status(502).json({ error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` });
    }

    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_dot_inspection');
    if (!toolUseBlock) {
      console.error('DOT inspection extraction: no tool_use block. stop_reason=', data.stop_reason);
      return res.status(502).json({ error: 'Could not read a structured response from the extraction service.' });
    }
    res.json(toolUseBlock.input);
  } catch (err) {
    console.error('DOT inspection extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

const EXTRACT_INCIDENT_TOOL = {
  name: 'extract_incident',
  description: 'Extract structured details from a vehicle safety incident report, accident report, or police report.',
  input_schema: {
    type: 'object',
    properties: {
      date: { type: 'string', description: 'Date of the incident in YYYY-MM-DD format, or empty string if not legible.' },
      severity: { type: 'string', enum: ['minor', 'moderate', 'severe'], description: 'Your best assessment of severity based on the described damage/injuries: "minor" (little to no damage, no injuries), "moderate" (notable vehicle damage, no serious injuries), or "severe" (significant damage and/or injuries). Omit this field entirely if severity cannot reasonably be assessed.' },
      description: { type: 'string', description: 'A brief (one to two sentence) summary of what happened.' },
      confident: { type: 'boolean', description: 'True if this clearly looks like an incident/accident report describing a vehicle-related event. False if the image is unreadable or does not look like one.' }
    },
    required: ['description', 'confident']
  }
};

app.post('/api/admin/extract-incident', requireAuth, async (req, res) => {
  const { image } = req.body || {};
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Incident extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Document extraction is not configured on the server yet.' });
  }
  const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(image || '');
  if (!match) {
    return res.status(400).json({ error: 'A valid image is required.' });
  }

  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        tools: [EXTRACT_INCIDENT_TOOL],
        tool_choice: { type: 'tool', name: 'extract_incident' },
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } },
            { type: 'text', text: `This is a photo or scan of a vehicle safety incident, accident, or police report. Extract the date of the incident, your best assessment of severity, and a brief summary of what happened.` }
          ]
        }]
      })
    });

    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('Incident extraction request failed:', anthropicRes.status, errBody);
      let detail = '';
      try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
      return res.status(502).json({ error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` });
    }

    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_incident');
    if (!toolUseBlock) {
      console.error('Incident extraction: no tool_use block. stop_reason=', data.stop_reason);
      return res.status(502).json({ error: 'Could not read a structured response from the extraction service.' });
    }
    res.json(toolUseBlock.input);
  } catch (err) {
    console.error('Incident extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

const EXTRACT_VIOLATION_TOOL = {
  name: 'extract_violation',
  description: 'Extract structured details from a traffic citation, moving violation notice, or compliance violation document.',
  input_schema: {
    type: 'object',
    properties: {
      date: { type: 'string', description: 'Date of the violation/citation in YYYY-MM-DD format, or empty string if not legible.' },
      status: { type: 'string', enum: ['open', 'resolved'], description: 'Whether the violation appears already resolved/paid/dismissed (based on any stamps, notes, or paid indicators visible) versus still open. Default to "open" if there is no clear indication either way.' },
      description: { type: 'string', description: 'A brief summary of the violation, e.g. "Speeding 15 over posted limit on I-20" or "Expired vehicle registration tag".' },
      confident: { type: 'boolean', description: 'True if this clearly looks like a traffic citation or violation notice. False if the image is unreadable or does not look like one.' }
    },
    required: ['description', 'confident']
  }
};

app.post('/api/admin/extract-violation', requireAuth, async (req, res) => {
  const { image } = req.body || {};
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Violation extraction requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Document extraction is not configured on the server yet.' });
  }
  const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(image || '');
  if (!match) {
    return res.status(400).json({ error: 'A valid image is required.' });
  }

  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        tools: [EXTRACT_VIOLATION_TOOL],
        tool_choice: { type: 'tool', name: 'extract_violation' },
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } },
            { type: 'text', text: `This is a photo or scan of a traffic citation, moving violation notice, or compliance violation document. Extract the date, whether it appears open or already resolved, and a brief summary of the violation.` }
          ]
        }]
      })
    });

    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('Violation extraction request failed:', anthropicRes.status, errBody);
      let detail = '';
      try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
      return res.status(502).json({ error: `Extraction failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` });
    }

    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'extract_violation');
    if (!toolUseBlock) {
      console.error('Violation extraction: no tool_use block. stop_reason=', data.stop_reason);
      return res.status(502).json({ error: 'Could not read a structured response from the extraction service.' });
    }
    res.json(toolUseBlock.input);
  } catch (err) {
    console.error('Violation extraction failed:', err.message);
    res.status(500).json({ error: 'Extraction failed: ' + err.message });
  }
});

// ============ Captain Metrics: Paperwork Completeness ============
// Estimates what share of a completed-paperwork upload's blank
// signature/initial/written-response fields appear filled in by hand. This
// is a fuzzier visual task than the other extraction endpoints (detecting
// handwriting presence, not reading printed text), so it uses Sonnet rather
// than Haiku for better visual judgment. Explicitly an estimate, not a
// precise audit -- the response includes a confidence flag and a list of
// which fields looked blank so a human can spot-check.
const ASSESS_COMPLETENESS_TOOL = {
  name: 'assess_completeness',
  description: 'Assess how many of the REQUIRED blank signature, initials, or written-response fields on this moving-company paperwork document appear to have been filled in by hand.',
  input_schema: {
    type: 'object',
    properties: {
      totalFieldsFound: { type: 'number', description: 'Total count of REQUIRED blank-line fields across the document meant for a signature, initials, date written by hand, or other short handwritten response. Do not count printed/pre-filled text or checkboxes. Do not count anything from an Addendum to Cost Estimate or Pre-existing Damages page, and do not count the signature/initial lines under valuation options on the Shipper Declaration of Value that were NOT the one selected -- see the exclusion rules.' },
      fieldsCompleted: { type: 'number', description: 'Of those REQUIRED fields only, how many appear to actually have handwriting, a signature, initials, or a mark present -- as opposed to being visibly blank.' },
      incompleteFields: {
        type: 'array',
        items: { type: 'string' },
        description: 'Brief plain-language description of each REQUIRED field that appears blank, e.g. "Client signature on page 2", "Captain initials next to Item 4". Never include a field excluded by the exclusion rules. Empty array if everything required appears complete.'
      },
      excludedNote: { type: 'string', description: 'Brief note on what was excluded and why, if anything (e.g. "Skipped Pre-existing Damages page (not required this job); only Option 2(a) counted on Declaration of Value"). Empty string if nothing was excluded.' },
      confident: { type: 'boolean', description: 'True if the document was legible enough to make this assessment. False if too blurry, cut off, poorly lit, or doesn\u2019t look like a moving/paperwork document.' }
    },
    required: ['totalFieldsFound', 'fieldsCompleted', 'confident']
  }
};

app.post('/api/admin/assess-completeness', requireAuth, async (req, res) => {
  const { images } = req.body || {};
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'At least one image is required.' });
  }
  if (images.length > 10) {
    return res.status(400).json({ error: 'Please limit to 10 pages per assessment.' });
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('Completeness assessment requested but ANTHROPIC_API_KEY is not set on this service.');
    return res.status(500).json({ error: 'Completeness assessment is not configured on the server yet.' });
  }

  try {
    const imageBlocks = images.map(dataUri => {
      const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(dataUri || '');
      if (!match) return null;
      return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
    }).filter(Boolean);
    if (imageBlocks.length === 0) {
      return res.status(400).json({ error: 'No valid images were provided.' });
    }

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 1536,
        tools: [ASSESS_COMPLETENESS_TOOL],
        tool_choice: { type: 'tool', name: 'assess_completeness' },
        messages: [{
          role: 'user',
          content: [
            ...imageBlocks,
            { type: 'text', text: `This is completed paperwork (Bill of Lading, Liability Waiver, Declaration of Value, Addendum to Cost Estimate, Pre-existing Damages, or similar) for a moving/junk-removal job -- possibly multiple pages. Find every blank-line field meant for a signature, initials, or other short handwritten response (not printed text, not checkboxes), and assess whether each one appears to actually have handwriting present or still looks blank. Look carefully -- pen marks can be faint, and photos may have shadows or glare.

Two exceptions -- exclude these from totalFieldsFound entirely (not counted as blank OR complete):
1. The Addendum to Cost Estimate and Pre-existing Damages pages are not required on every job. If either page type appears in this set, skip it completely -- don't count any of its fields either way.
2. The Shipper Declaration of Value offers three mutually-exclusive valuation options (Option 1, Option 2(a), Option 2(b)). Only the signature/initial line under whichever option was actually selected (marked, circled, or checked) counts as required -- the other two options' lines are supposed to stay blank and must never be counted as incomplete.` }
          ]
        }]
      })
    });

    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text().catch(() => '');
      console.error('Completeness assessment request failed:', anthropicRes.status, errBody);
      let detail = '';
      try { detail = (JSON.parse(errBody).error || {}).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
      return res.status(502).json({ error: `Assessment failed (HTTP ${anthropicRes.status})${detail ? ': ' + detail : ''}` });
    }

    const data = await anthropicRes.json();
    const toolUseBlock = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'assess_completeness');
    if (!toolUseBlock) {
      console.error('Completeness assessment: no tool_use block. stop_reason=', data.stop_reason);
      return res.status(502).json({ error: 'Could not read a structured response from the assessment service.' });
    }
    res.json(toolUseBlock.input);
  } catch (err) {
    console.error('Completeness assessment failed:', err.message);
    res.status(500).json({ error: 'Assessment failed: ' + err.message });
  }
});

const SQUARE_JOB_NUMBER_RE = /\b\d{8}\b/;
// Checks reference_id before note: reference_id is Square's dedicated field
// for associating a payment with an external system's record (an 8-digit
// HunkWare job number here), and -- if the checkout flow sets it
// automatically -- is far more reliable than a free-text note that depends
// on whoever's taking the payment remembering to type the job number in.
function extractSquareJobNumber(payment) {
  const refMatch = (payment.reference_id || '').match(SQUARE_JOB_NUMBER_RE);
  if (refMatch) return refMatch[0];
  const noteMatch = (payment.note || '').match(SQUARE_JOB_NUMBER_RE);
  return noteMatch ? noteMatch[0] : null;
}

// Fallback for payments where extractSquareJobNumber found nothing: the
// Order linked via payment.order_id has its own, separate reference_id
// field. Adding a tip via a terminal's tip-collection screen appears to
// finalize the Payment through a step that doesn't carry over whatever was
// set on the Payment directly, while the original Order (created before
// the tip step) still has the job number Square-side. Returns a Map of
// order_id -> jobNumber for every order that actually had one, so callers
// can look up by the order_id already on hand.
// Payments the office assigned to a job by hand (rare: no job number came
// through from Square). { paymentId: { jobNumber, by, at } } -- applied by
// both the tips and the transactions endpoints, so tips reach the crew too.
const SQUARE_ASSIGN_KEY = 'square-job-assignments';
async function applySquareAssignments(list) {
  const assigns = JSON.parse(await redis.get(SQUARE_ASSIGN_KEY) || '{}');
  list.forEach(p => { const a = assigns[p.id]; if (a && a.jobNumber) { p.jobNumber = a.jobNumber; p.assigned = { by: a.by || '', at: a.at || '' }; delete p.debugReason; } });
}
app.post('/api/admin/square-assign-job', requireAuth, async (req, res) => {
  try {
    const paymentId = String((req.body || {}).paymentId || '').trim();
    const jobNumber = String((req.body || {}).jobNumber || '').trim();
    if (!paymentId) return res.status(400).json({ error: 'Missing payment.' });
    if (jobNumber && !/^[A-Za-z0-9-]{3,20}$/.test(jobNumber)) return res.status(400).json({ error: 'Enter just the HunkWare job number.' });
    const assigns = JSON.parse(await redis.get(SQUARE_ASSIGN_KEY) || '{}');
    if (jobNumber) assigns[paymentId] = { jobNumber, by: req.userEmail || '', at: new Date().toISOString() };
    else delete assigns[paymentId];
    await redis.set(SQUARE_ASSIGN_KEY, JSON.stringify(assigns));
    console.log(`[square] payment ${paymentId} ${jobNumber ? 'assigned to job ' + jobNumber : 'unassigned'} by ${req.userEmail || ''}`);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Could not save.' }); }
});

async function fetchJobNumbersFromOrders(orderIds, token) {
  const found = new Map();       // order_id -> jobNumber, for orders that had one
  const fetchedOrderIds = new Set(); // order_id -> successfully retrieved, whether or not it had a reference_id
  const uniqueIds = [...new Set(orderIds)].filter(Boolean);
  if (uniqueIds.length === 0) return { found, fetchedOrderIds };
  try {
    for (let i = 0; i < uniqueIds.length; i += 100) { // BatchRetrieveOrders caps at 100 IDs per call
      const chunk = uniqueIds.slice(i, i + 100);
      const orderRes = await fetch('https://connect.squareup.com/v2/orders/batch-retrieve', {
        method: 'POST',
        headers: {
          'Square-Version': '2026-07-15',
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ order_ids: chunk })
      });
      if (!orderRes.ok) {
        console.error('Square order batch-retrieve failed:', orderRes.status, await orderRes.text().catch(() => ''));
        continue; // one failed chunk shouldn't block job numbers found from other chunks
      }
      const orderData = await orderRes.json();
      (orderData.orders || []).forEach(o => {
        fetchedOrderIds.add(o.id);
        const refMatch = (o.reference_id || '').match(SQUARE_JOB_NUMBER_RE);
        if (refMatch) {
          found.set(o.id, refMatch[0]);
          return;
        }
        // No reference_id -- check each line item's name and note, since a
        // custom (non-catalog) line item is often just named or noted with
        // the job number directly at checkout.
        for (const item of (o.line_items || [])) {
          const nameMatch = (item.name || '').match(SQUARE_JOB_NUMBER_RE);
          if (nameMatch) { found.set(o.id, nameMatch[0]); return; }
          const itemNoteMatch = (item.note || '').match(SQUARE_JOB_NUMBER_RE);
          if (itemNoteMatch) { found.set(o.id, itemNoteMatch[0]); return; }
        }
      });
    }
  } catch (err) {
    console.error('Square order lookup failed:', err.message);
  }
  return { found, fetchedOrderIds };
}

// ============ Square: Tip Allocation ============
// Pulls recent Square payments, filters to ones with a tip, and extracts the
// 8-digit job number the crew enters in the payment note at checkout. This
// only ever reads payment data -- it never creates, modifies, refunds, or
// voids anything in Square.
app.get('/api/square-tips', requireAuth, async (req, res) => {
  const token = process.env.SQUARE_ACCESS_TOKEN;
  const locationId = process.env.SQUARE_LOCATION_ID;
  if (!token || !locationId) {
    console.error('Square tips requested but SQUARE_ACCESS_TOKEN/SQUARE_LOCATION_ID is not set.');
    return res.status(500).json({ error: 'Square is not configured on the server yet.' });
  }
  const days = Math.min(Math.max(parseInt(req.query.days) || 60, 1), 365);
  const beginTime = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  try {
    const allPayments = [];
    let cursor = null;
    let pageCount = 0;
    do {
      const params = new URLSearchParams({
        location_id: locationId,
        begin_time: beginTime,
        sort_order: 'DESC'
      });
      if (cursor) params.set('cursor', cursor);

      const sqRes = await fetch(`https://connect.squareup.com/v2/payments?${params.toString()}`, {
        headers: {
          'Square-Version': '2026-07-15',
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      });
      if (!sqRes.ok) {
        const errBody = await sqRes.text().catch(() => '');
        console.error('Square API request failed:', sqRes.status, errBody);
        let detail = '';
        try { detail = ((JSON.parse(errBody).errors || [])[0] || {}).detail || ''; } catch (e) { detail = errBody.slice(0, 200); }
        return res.status(502).json({ error: `Square request failed (HTTP ${sqRes.status})${detail ? ': ' + detail : ''}` });
      }
      const data = await sqRes.json();
      allPayments.push(...(data.payments || []));
      cursor = data.cursor || null;
      pageCount++;
    } while (cursor && pageCount < 20); // safety cap against runaway pagination

    const withTips = allPayments
      // Only COMPLETED payments actually earned revenue -- a connectivity
      // glitch during checkout can leave a FAILED or CANCELED attempt in
      // Square's records (with the tip already entered) alongside the
      // successful retry. Square's own dashboard only shows COMPLETED
      // payments, so this keeps the two views consistent.
      .filter(p => p.status === 'COMPLETED' && p.tip_money && p.tip_money.amount > 0)
      .map(p => {
        const note = p.note || '';
        const jobNumber = extractSquareJobNumber(p);
        const card = p.card_details && p.card_details.card ? p.card_details.card : null;
        return {
          id: p.id,
          date: (p.created_at || '').slice(0, 10),
          tipAmount: p.tip_money.amount / 100,
          totalAmount: p.total_money ? p.total_money.amount / 100 : null,
          note,
          jobNumber,
          orderId: p.order_id || null,
          receiptNumber: p.receipt_number || null,
          cardBrand: card ? card.card_brand : null,
          last4: card ? card.last_4 : null
        };
      });

    // Tips added via a terminal's tip-collection screen tend to finalize
    // the Payment separately from the Order that originally carried the
    // job number, so the Payment's own note/reference_id often comes back
    // empty for exactly these -- falling back to the linked Order's own
    // reference_id recovers the rest.
    const stillMissing = withTips.filter(p => !p.jobNumber && p.orderId);
    if (stillMissing.length > 0) {
      const { found, fetchedOrderIds } = await fetchJobNumbersFromOrders(stillMissing.map(p => p.orderId), token);
      stillMissing.forEach(p => {
        const jobNumber = found.get(p.orderId);
        if (jobNumber) {
          p.jobNumber = jobNumber;
        } else if (fetchedOrderIds.has(p.orderId)) {
          p.debugReason = 'Linked order has no reference_id or line item note with a job number';
        } else {
          p.debugReason = 'Could not retrieve the linked order from Square';
        }
      });
    }
    withTips.forEach(p => {
      if (!p.jobNumber && !p.orderId) p.debugReason = 'Payment has no linked order to check';
      delete p.orderId; // internal only, not part of the response shape
    });
    await applySquareAssignments(withTips);

    // Safety net: if the same job number shows an identical tip amount on
    // the same day more than once, it's almost certainly an accidental
    // duplicate charge rather than two real, separate payments (a deposit
    // and a final payment differ in amount and/or date). Keep the first,
    // drop the rest, and log it so it stays auditable rather than silently
    // vanishing.
    const seenDupeKeys = new Set();
    const deduped = [];
    withTips.forEach(p => {
      if (p.jobNumber) {
        const dupeKey = `${p.jobNumber}|${p.date}|${p.tipAmount}`;
        if (seenDupeKeys.has(dupeKey)) {
          console.warn(`Square tips: dropped likely duplicate payment ${p.id} -- job ${p.jobNumber}, ${p.date}, $${p.tipAmount} already seen.`);
          return;
        }
        seenDupeKeys.add(dupeKey);
      }
      deduped.push(p);
    });

    res.json({ payments: deduped });
  } catch (err) {
    console.error('Square tips fetch failed:', err.message);
    res.status(500).json({ error: 'Could not reach Square: ' + err.message });
  }
});

// Every completed payment (not just tipped ones) for Manager Review's Credit
// Card Transactions tab. Read-only, same as the tips endpoint above -- never
// creates, modifies, refunds, or voids anything in Square.
app.get('/api/square-transactions', requireAuth, async (req, res) => {
  const token = process.env.SQUARE_ACCESS_TOKEN;
  const locationId = process.env.SQUARE_LOCATION_ID;
  if (!token || !locationId) {
    console.error('Square transactions requested but SQUARE_ACCESS_TOKEN/SQUARE_LOCATION_ID is not set.');
    return res.status(500).json({ error: 'Square is not configured on the server yet.' });
  }
  const days = Math.min(Math.max(parseInt(req.query.days) || 60, 1), 365);
  const beginTime = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  try {
    const allPayments = [];
    let cursor = null;
    let pageCount = 0;
    do {
      const params = new URLSearchParams({
        location_id: locationId,
        begin_time: beginTime,
        sort_order: 'DESC'
      });
      if (cursor) params.set('cursor', cursor);

      const sqRes = await fetch(`https://connect.squareup.com/v2/payments?${params.toString()}`, {
        headers: {
          'Square-Version': '2026-07-15',
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      });
      if (!sqRes.ok) {
        const errBody = await sqRes.text().catch(() => '');
        console.error('Square API request failed:', sqRes.status, errBody);
        let detail = '';
        try { detail = ((JSON.parse(errBody).errors || [])[0] || {}).detail || ''; } catch (e) { detail = errBody.slice(0, 200); }
        return res.status(502).json({ error: `Square request failed (HTTP ${sqRes.status})${detail ? ': ' + detail : ''}` });
      }
      const data = await sqRes.json();
      allPayments.push(...(data.payments || []));
      cursor = data.cursor || null;
      pageCount++;
    } while (cursor && pageCount < 20);

    // Square's own dashboard only shows COMPLETED payments, so this keeps
    // this view consistent with what a manager sees there.
    const transactions = allPayments
      .filter(p => p.status === 'COMPLETED' && !/^Company Store /.test(p.note || ''))   // employee store purchases aren't job revenue
      .map(p => {
        const note = p.note || '';
        const jobNumber = extractSquareJobNumber(p);
        const card = p.card_details && p.card_details.card ? p.card_details.card : null;
        return {
          id: p.id,
          date: (p.created_at || '').slice(0, 10),
          totalAmount: p.total_money ? p.total_money.amount / 100 : null,
          tipAmount: p.tip_money ? p.tip_money.amount / 100 : 0,
          note,
          jobNumber,
          orderId: p.order_id || null,
          receiptNumber: p.receipt_number || null,
          cardBrand: card ? card.card_brand : null,
          last4: card ? card.last_4 : null
        };
      });

    // Same Orders fallback as the tips endpoint above -- tipped
    // transactions are exactly the ones whose Payment-level note/reference_id
    // tends to come back empty, since the tip step finalizes the Payment
    // separately from the Order that originally carried the job number.
    const stillMissingTx = transactions.filter(t => !t.jobNumber && t.orderId);
    if (stillMissingTx.length > 0) {
      const { found, fetchedOrderIds } = await fetchJobNumbersFromOrders(stillMissingTx.map(t => t.orderId), token);
      stillMissingTx.forEach(t => {
        const jobNumber = found.get(t.orderId);
        if (jobNumber) {
          t.jobNumber = jobNumber;
        } else if (fetchedOrderIds.has(t.orderId)) {
          t.debugReason = 'Linked order has no reference_id or line item note with a job number';
        } else {
          t.debugReason = 'Could not retrieve the linked order from Square';
        }
      });
    }
    transactions.forEach(t => {
      if (!t.jobNumber && !t.orderId) t.debugReason = 'Payment has no linked order to check';
      delete t.orderId;
    });
    await applySquareAssignments(transactions);

    res.json({ transactions });
  } catch (err) {
    console.error('Square transactions fetch failed:', err.message);
    res.status(500).json({ error: 'Could not reach Square: ' + err.message });
  }
});

// ============ Motive: Truck Locations ============
// Pulls current GPS locations for every company vehicle from Motive's
// fleet API. Read-only -- never creates, updates, or dispatches anything
// in Motive.
// Shared by both the admin (/api/motive-locations) and driver
// (/api/driver/motive-locations) endpoints below -- same underlying data,
// but each endpoint gated by its own, separate auth check so a driver
// session can never be used against any admin-only endpoint, and vice
// versa. Returns { trucks } on success, or { error, status } on failure so
// each caller can respond in its own route.
async function fetchMotiveTruckLocations() {
  const apiKey = process.env.MOTIVE_API_KEY;
  if (!apiKey) {
    console.error('Motive locations requested but MOTIVE_API_KEY is not set.');
    return { error: 'Motive is not configured on the server yet.', status: 500 };
  }

  try {
    const allVehicles = [];
    const perPage = 50;
    let pageNo = 1;
    let hasMore = true;
    while (hasMore && pageNo <= 10) { // safety cap against runaway pagination
      const params = new URLSearchParams({ per_page: String(perPage), page_no: String(pageNo) });
      const mvRes = await fetch(`https://api.gomotive.com/v3/vehicle_locations?${params.toString()}`, {
        headers: {
          'X-Api-Key': apiKey, // Motive's own docs: simple API keys go in this header, NOT Authorization: Bearer
          'X-Metric-Units': 'false', // request speed in mph, not kph
          'Content-Type': 'application/json'
        }
      });
      if (!mvRes.ok) {
        const errBody = await mvRes.text().catch(() => '');
        console.error('Motive API request failed:', mvRes.status, errBody);
        let detail = '';
        try { detail = JSON.parse(errBody).message || ''; } catch (e) { detail = errBody.slice(0, 200); }
        return { error: `Motive request failed (HTTP ${mvRes.status})${detail ? ': ' + detail : ''}`, status: 502 };
      }
      const data = await mvRes.json();
      const vehicles = data.vehicles || [];
      allVehicles.push(...vehicles);
      hasMore = vehicles.length === perPage; // a full page means there could be more
      pageNo++;
    }

    const trucks = allVehicles
      .map(v => v.vehicle || v) // Motive wraps each entry as { vehicle: {...} }
      .filter(v => v.current_location && typeof v.current_location.lat === 'number' && typeof v.current_location.lon === 'number')
      .map(v => {
        const loc = v.current_location;
        return {
          id: v.id,
          number: v.number || String(v.id),
          make: v.make || null,
          model: v.model || null,
          lat: loc.lat,
          lon: loc.lon,
          locatedAt: loc.located_at || null,
          address: loc.current_location || null,
          city: loc.city || null,
          state: loc.state || null,
          speed: typeof loc.kph === 'number' ? loc.kph : null,
          vehicleState: loc.vehicle_state || null,
          // For Fleet Maintenance's live mileage.
          vin: v.vin || null,
          year: v.year || null,
          odometer: typeof loc.odometer === 'number' ? loc.odometer : null,
          trueOdometer: typeof loc.true_odometer === 'number' ? loc.true_odometer : null
        };
      });

    return { trucks };
  } catch (err) {
    console.error('Motive locations fetch failed:', err.message);
    return { error: 'Could not reach Motive: ' + err.message, status: 500 };
  }
}

// Odometers: Motive's v3 locations leave them out, so they come from the v1
// locations list (current_location.odometer / true_odometer, in miles).
let motiveOdoFieldsLogged = false;
async function fetchMotiveOdometers() {
  const apiKey = process.env.MOTIVE_API_KEY; if (!apiKey) return {};
  const out = {};
  try {
    for (let pageNo = 1; pageNo <= 10; pageNo++) {
      const r = await fetch(`https://api.gomotive.com/v1/vehicle_locations?per_page=100&page_no=${pageNo}`, { headers: { 'X-Api-Key': apiKey, 'X-Metric-Units': 'false', 'Content-Type': 'application/json' } });
      if (!r.ok) { console.error('Motive odometer request failed:', r.status, (await r.text().catch(() => '')).slice(0, 200)); break; }
      const data = await r.json();
      const list = data.vehicles || [];
      list.forEach(entry => {
        const v = entry.vehicle || entry;
        const loc = v.current_location || entry.current_location || {};
        if (!motiveOdoFieldsLogged) { motiveOdoFieldsLogged = true; console.log('[motive] v1 location fields:', Object.keys(loc).join(', ')); }
        const num = x => (typeof x === 'number' ? x : (x != null && x !== '' && !isNaN(Number(x)) ? Number(x) : null));
        out[String(v.id)] = { odometer: num(loc.odometer), trueOdometer: num(loc.true_odometer), vin: v.vin || null };
      });
      if (list.length < 100) break;
    }
  } catch (err) { console.error('Motive odometer fetch failed:', err.message); }
  return out;
}

app.get('/api/motive-locations', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store'); // live GPS data -- never serve a stale/cached copy
  const [result, odo] = await Promise.all([fetchMotiveTruckLocations(), fetchMotiveOdometers()]);
  if (result.error) return res.status(result.status).json({ error: result.error });
  (result.trucks || []).forEach(t => { const o = odo[String(t.id)]; if (!o) return;
    if (t.odometer == null) t.odometer = o.odometer;
    if (t.trueOdometer == null) t.trueOdometer = o.trueOdometer;
    if (!t.vin) t.vin = o.vin; });
  res.json({ trucks: result.trucks });
});

// Same data as above, but gated by requireDriverAuth instead of requireAuth
// -- a driver's shared-code session can never satisfy the admin auth check
// (separate Redis namespace entirely), so this exists specifically to let
// the Driver Portal show live truck locations without weakening that
// isolation.
app.get('/api/driver/motive-locations', requireDriverAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const result = await fetchMotiveTruckLocations();
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json({ trucks: result.trucks });
});

app.get('/api/data/:key', requireAuth, async (req, res) => {
  const { key } = req.params;
  if (!isAllowedKey(key)) return res.status(400).json({ error: 'Unknown key.' });
  if (!(await checkAdminOnlyKey(req, res, key))) return;
  try {
    const value = await redis.get(key);
    let parsed;
    try { parsed = value === null ? null : JSON.parse(value); }
    catch (parseErr) {
      // Weight ticket photos saved before the fix above were stored as a
      // bare data URI rather than JSON -- hand those back as-is.
      if (typeof value === 'string' && value.startsWith('data:')) parsed = value;
      else throw parseErr;
    }
    if (key === 'labor-weeks' && Array.isArray(parsed) && !(await isRequestingUserAdmin(req))) {
      parsed = parsed.map(week => {
        const { employees, ...rest } = week;
        return rest;
      });
    }
    res.json({ key, value: parsed });
  } catch (err) {
    console.error(`GET /api/data/${key} failed:`, err.message);
    res.status(500).json({ error: 'Storage read failed.' });
  }
});

app.put('/api/data/:key', requireAuth, async (req, res) => {
  const { key } = req.params;
  if (!isAllowedKey(key)) return res.status(400).json({ error: 'Unknown key.' });
  if (!(await checkAdminOnlyKey(req, res, key))) return;
  if (!(await checkAdminWriteOnlyKey(req, res, key))) return;
  if (OWNER_WRITE_ONLY_KEYS.has(key)) {
    const owner = await ownerEmailSetting();
    if (!owner || owner !== String(req.userEmail || '').toLowerCase()) return res.status(403).json({ error: 'Only the Owner can change this.' });
  }
  try {
    await redis.set(key, JSON.stringify(req.body.value));
    if (key === 'labor-weeks' || key === 'compliance-drivers' || key === 'roster-manual-additions') {
      await rebuildDriverAuthLookup();
    }
    res.json({ key, ok: true });
  } catch (err) {
    console.error(`PUT /api/data/${key} failed:`, err.message);
    res.status(500).json({ error: 'Storage write failed.' });
  }
});

app.delete('/api/data/:key', requireAuth, async (req, res) => {
  const { key } = req.params;
  if (!isAllowedKey(key)) return res.status(400).json({ error: 'Unknown key.' });
  if (!(await checkAdminOnlyKey(req, res, key))) return;
  if (!(await checkAdminWriteOnlyKey(req, res, key))) return;
  try {
    await redis.del(key);
    if (key === 'labor-weeks' || key === 'compliance-drivers' || key === 'roster-manual-additions') {
      await rebuildDriverAuthLookup();
    }
    res.json({ key, ok: true });
  } catch (err) {
    console.error(`DELETE /api/data/${key} failed:`, err.message);
    res.status(500).json({ error: 'Storage delete failed.' });
  }
});

// ============ Damage Claim: public, token-scoped client upload ============
// Deliberately NOT behind requireAuth or requireDriverAuth -- the client has
// no dashboard credentials at all. Each claim gets its own long, random
// token (never a shared code), so one client's link can never touch another
// client's claim. This is the only pair of routes in the whole app meant to
// be reachable by someone who has never logged in.
const DAMAGE_CLAIMS_KEY = 'damage-claims';
const MAX_CLAIM_PHOTOS_PER_SUBMISSION = 15;
const MAX_CLAIM_PHOTO_DATA_URI_LENGTH = 8 * 1024 * 1024; // ~8MB encoded, well under the global 15mb body limit even with several photos
const CLAIM_LINK_VALID_DAYS = 7;

// The 7-day window runs from the most recent time the email was sent --
// resending a claim's email gives the client a fresh 7 days on the same
// link (linkIssuedAt), falling back to when the claim was created.
function isClaimLinkExpired(claim) {
  const issuedAt = claim.linkIssuedAt || claim.createdAt;
  if (!issuedAt) return false;
  const ageMs = Date.now() - new Date(issuedAt).getTime();
  return ageMs > CLAIM_LINK_VALID_DAYS * 24 * 60 * 60 * 1000;
}

app.get('/api/claim/:token', async (req, res) => {
  try {
    const raw = await redis.get(DAMAGE_CLAIMS_KEY);
    const claims = raw ? JSON.parse(raw) : [];
    const claim = claims.find(c => c.token === req.params.token);
    if (!claim) return res.json({ found: false });
    if (isClaimLinkExpired(claim)) return res.json({ found: false, expired: true });
    // Minimal exposure -- just enough to greet the client and confirm the
    // link is for their job, nothing else about the claim or the account.
    res.json({ found: true, jobNumber: claim.jobNumber, clientName: claim.clientName || '' });
  } catch (err) {
    console.error('GET /api/claim/:token failed:', err.message);
    res.status(500).json({ error: 'Could not load this link.' });
  }
});

app.post('/api/claim/:token/photos', async (req, res) => {
  const { photos } = req.body || {};
  if (!Array.isArray(photos) || photos.length === 0) {
    return res.status(400).json({ error: 'No photos were included.' });
  }
  if (photos.length > MAX_CLAIM_PHOTOS_PER_SUBMISSION) {
    return res.status(400).json({ error: `Please upload ${MAX_CLAIM_PHOTOS_PER_SUBMISSION} photos or fewer at a time.` });
  }
  for (const p of photos) {
    if (!p || typeof p.dataUri !== 'string' || !p.dataUri.startsWith('data:image/')) {
      return res.status(400).json({ error: 'One of those files doesn\u2019t look like a photo.' });
    }
    if (p.dataUri.length > MAX_CLAIM_PHOTO_DATA_URI_LENGTH) {
      return res.status(400).json({ error: 'One of those photos is too large. Please use a smaller photo.' });
    }
  }
  try {
    const raw = await redis.get(DAMAGE_CLAIMS_KEY);
    const claims = raw ? JSON.parse(raw) : [];
    const claim = claims.find(c => c.token === req.params.token);
    if (!claim) return res.status(404).json({ error: 'This link could not be found.' });
    if (isClaimLinkExpired(claim)) return res.status(410).json({ error: 'This link has expired. Links are valid for 7 days \u2014 please contact us for a new one.', expired: true });

    const now = new Date().toISOString();
    claim.photos = claim.photos || [];
    for (const p of photos) {
      const photoId = crypto.randomBytes(8).toString('hex');
      await redis.set(`damage-claim-photo-${claim.id}-${photoId}`, JSON.stringify(p.dataUri));
      claim.photos.push({ id: photoId, filename: p.filename || 'photo.jpg', uploadedAt: now });
    }
    // Preserves the first-upload timestamp even if the client comes back
    // later and adds more -- that's what actually drives the admin alert.
    if (!claim.photosUploadedAt) claim.photosUploadedAt = now;

    await redis.set(DAMAGE_CLAIMS_KEY, JSON.stringify(claims));
    res.json({ ok: true, count: photos.length });
  } catch (err) {
    console.error('POST /api/claim/:token/photos failed:', err.message);
    res.status(500).json({ error: 'Could not save those photos \u2014 check your connection and try again.' });
  }
});

const PORT = process.env.PORT || 3000;

// Storage relief: the stored photos and onboarding packages large enough to
// be worth shrinking, biggest first. The dashboard re-encodes each one and
// saves it back only if it comes out meaningfully smaller. Read-only here.
const SHRINK_PHOTO_PREFIXES = ['compliance-pti-photo-', 'compliance-eod-photo-', 'moving-photo-', 'junk-removal-photo-', 'damage-claim-photo-', 'weight-ticket-photo-', 'injury-file-'];
app.get('/api/admin/storage/shrink-list', requireAuth, requireAdmin, async (req, res) => {
  try {
    const photos = [];
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'COUNT', 500);
      cursor = next;
      for (const key of keys) {
        if (!SHRINK_PHOTO_PREFIXES.some(p => key.startsWith(p)) || /sig/i.test(key)) continue;
        let size = 0; try { size = await redis.strlen(key); } catch (e) { size = 0; }
        if (size > 240 * 1024) photos.push({ key, size });
      }
    } while (cursor !== '0');
    photos.sort((a, b) => b.size - a.size);
    const candidates = JSON.parse(await redis.get(HIRING_CANDIDATES_KEY) || '[]');
    const packages = [];
    for (const c of candidates) {
      if (c.status !== 'completed') continue;
      let size = 0; try { size = await redis.strlen(HIRING_COMPLETED_PDF_KEY(c.id)); } catch (e) { size = 0; }
      if (size > 3 * 1024 * 1024) packages.push({ id: c.id, name: `${c.firstName} ${c.lastName}`, size });
    }
    res.json({ photos, packages });
  } catch (err) { console.error('Shrink list failed:', err.message); res.status(500).json({ error: 'Could not list stored files.' }); }
});

// Temporary diagnostic endpoint -- groups every Redis key by a normalized
// prefix (trailing IDs/timestamps stripped) and sums actual memory usage
// per group, so the real biggest consumers can be identified directly
// instead of guessed at from code structure. Read-only; deletes nothing.
app.get('/api/admin/storage-audit', requireAuth, async (req, res) => {
  try {
    const groups = {}; // normalized prefix -> { count, bytes }
    let cursor = '0';
    let totalBytes = 0;
    let totalKeys = 0;
    do {
      const [nextCursor, keys] = await redis.scan(cursor, 'COUNT', 500);
      cursor = nextCursor;
      for (const key of keys) {
        let bytes = 0;
        try {
          bytes = await redis.memory('USAGE', key);
          bytes = typeof bytes === 'number' ? bytes : 0;
        } catch (e) {
          // MEMORY USAGE unsupported on this Redis build -- fall back to
          // raw string length as a reasonable approximation.
          try { bytes = await redis.strlen(key); } catch (e2) { bytes = 0; }
        }
        // Strip a trailing id/timestamp/hash-looking segment so keys like
        // "paperwork-upload-upload_123_456" and "compliance-eod-photo-eod_1"
        // roll up into one group instead of one row per record.
        const normalized = key.replace(/[-_](?:[A-Za-z0-9]{6,}|\d+)$/, '').replace(/[-_](?:[A-Za-z0-9]{6,}|\d+)$/, '');
        if (!groups[normalized]) groups[normalized] = { count: 0, bytes: 0 };
        groups[normalized].count++;
        groups[normalized].bytes += bytes;
        totalBytes += bytes;
        totalKeys++;
      }
    } while (cursor !== '0');

    const breakdown = Object.entries(groups)
      .map(([prefix, v]) => ({ prefix, count: v.count, bytes: v.bytes, mb: +(v.bytes / (1024*1024)).toFixed(2) }))
      .sort((a, b) => b.bytes - a.bytes);

    // Growth analysis: unlike the breakdown above (a snapshot), this looks
    // at the two categories that grow continuously and can't be pruned
    // below their legal floor -- Move paperwork (180 days) and PTI/EOD
    // photos (90 days, longer if an issue is still open). Real record
    // dates and measured per-record sizes, not an estimate.
    async function analyzeGrowth(listKey, dateField, blobKeyFn, retentionDays){
      const list = await redis.get(listKey);
      const records = list ? JSON.parse(list) : [];
      const withDates = records.filter(r => r[dateField]);
      if (withDates.length < 2) return { recordCount: records.length, insufficientData: true };

      let totalBytes = 0;
      for (const r of records) {
        const blobKey = blobKeyFn(r);
        if (!blobKey) continue;
        try {
          const b = await redis.memory('USAGE', blobKey);
          if (typeof b === 'number') totalBytes += b;
        } catch (e) { /* record may have no photo/file -- skip */ }
      }

      const dates = withDates.map(r => new Date(r[dateField]).getTime()).filter(t => !isNaN(t));
      const oldest = Math.min(...dates);
      const newest = Math.max(...dates);
      const daySpan = Math.max(1, (newest - oldest) / (1000*60*60*24));

      const bytesPerDay = totalBytes / daySpan;
      const recordsPerDay = records.length / daySpan;
      const steadyStateBytes = bytesPerDay * retentionDays;

      return {
        recordCount: records.length,
        currentBytes: totalBytes,
        currentMB: +(totalBytes / (1024*1024)).toFixed(2),
        daySpanObserved: +daySpan.toFixed(1),
        mbPerDay: +(bytesPerDay / (1024*1024)).toFixed(3),
        recordsPerDay: +recordsPerDay.toFixed(2),
        retentionDays,
        projectedSteadyStateMB: +(steadyStateBytes / (1024*1024)).toFixed(1)
      };
    }

    const paperworkGrowth = await analyzeGrowth(
      'paperwork-uploads', 'uploadedAt',
      r => 'paperwork-upload-' + r.id,
      180
    );
    const eodGrowth = await analyzeGrowth(
      'compliance-eod-inspections', 'date',
      r => r.backPhotoKey || null,
      90
    );
    const ptiGrowth = await analyzeGrowth(
      'compliance-pretrip-inspections', 'date',
      r => r.backPhotoKey || null,
      90
    );

    res.json({
      totalKeys,
      totalBytes,
      totalMB: +(totalBytes / (1024*1024)).toFixed(2),
      breakdown,
      growth: {
        paperworkUploads: paperworkGrowth,
        eodPhotos: eodGrowth,
        ptiPhotos: ptiGrowth
      }
    });
  } catch (err) {
    console.error('Storage audit failed:', err.message);
    res.status(500).json({ error: 'Storage audit failed: ' + err.message });
  }
});

// Usage check (read-only), run at every server start: for every group of
// stored records, how many there are and the latest date found in them;
// plus minutes per dashboard screen from the admin activity log. Written
// to the server log only -- names and amounts are never printed. Used to
// spot features nobody has touched in a while, as candidates for removal.
async function logUsageReport() {
  const nowIso = new Date(Date.now() + 864e5).toISOString();
  const groups = new Map();
  const groupOf = k => k.replace(/[-_:][^-_:]*\d[^-_:]*/g, '').replace(/[-_:]+$/, '') || k;
  const actRe = /"(?:createdAt|submittedAt|updatedAt|uploadedAt|sentAt|completedAt|requestedAt|reviewedAt|savedAt|checkedOutAt|receivedAt|loggedAt|signedAt|approvedAt|addedAt|pushedAt|at|timestamp)"\s*:\s*"(20\d\d-\d\d-\d\d[^"]*)"/g;
  const anyRe = /20\d\d-[01]\d-[0-3]\d(?:T[\d:.]+Z?)?/g;
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'COUNT', 500);
    cursor = next;
    for (const key of keys) {
      const g = groupOf(key);
      const rec = groups.get(g) || { n: 0, act: '', any: '', bytes: 0, files: 0 };
      rec.n++;
      let len = 0; try { len = await redis.strlen(key); } catch (e) { len = 0; }
      rec.bytes += len;
      if (len > 0 && len < 3 * 1024 * 1024) {
        const v = await redis.get(key);
        if (v && !/^"data:/.test(v)) {
          let m; actRe.lastIndex = 0;
          while ((m = actRe.exec(v))) if (m[1] <= nowIso && m[1] > rec.act) rec.act = m[1];
          const all = v.match(anyRe) || [];
          for (const d of all) if (d <= nowIso && d > rec.any) rec.any = d;
        } else rec.files++;
      } else if (len) rec.files++;
      groups.set(g, rec);
    }
  } while (cursor !== '0');
  const rows = [...groups.entries()].sort((a, b) => (a[1].act || a[1].any).localeCompare(b[1].act || b[1].any));
  console.log(`[usage] ${rows.length} record groups (oldest activity first)`);
  for (const [g, r] of rows) console.log(`[usage] key ${g} | n=${r.n} | files=${r.files} | act=${(r.act || '-').slice(0, 10)} | any=${(r.any || '-').slice(0, 10)} | kb=${Math.round(r.bytes / 1024)}`);
  const act = JSON.parse(await redis.get(APP_ACTIVITY_KEY) || '{}');
  const views = {};
  const cutoff = new Date(Date.now() - 14 * 864e5).toISOString().slice(0, 10);
  Object.values(act).forEach(byDay => Object.entries(byDay || {}).forEach(([d, v]) => Object.entries(v || {}).forEach(([view, min]) => {
    const r = views[view] || (views[view] = { last: '', first: '', m14: 0, mAll: 0 });
    if (d > r.last) r.last = d; if (!r.first || d < r.first) r.first = d;
    r.mAll += min; if (d >= cutoff) r.m14 += min;
  })));
  Object.entries(views).sort((a, b) => a[1].last.localeCompare(b[1].last)).forEach(([v, r]) => console.log(`[usage] view ${v} | last=${r.last} | tracked since=${r.first} | min14=${r.m14} | minAll=${r.mAll}`));
  console.log('[usage] done');
}

app.listen(PORT, async () => {
  console.log(`${LOCATION.name} dashboard backend listening on port ${PORT}`);
  setTimeout(() => { logUsageReport().catch(err => console.error('[usage] report failed:', err.message)); }, 20000);
  await loadRosterRemoved();   // terminated employees stay off the roster from the first request
  console.log(process.env.LOB_API_KEY
    ? `LOB_API_KEY is set (starts with "${process.env.LOB_API_KEY.slice(0, 5)}...")`
    : 'LOB_API_KEY is NOT set \u2014 zip lookup will not work until it is added.');
  console.log(process.env.ANTHROPIC_API_KEY
    ? `ANTHROPIC_API_KEY is set (starts with "${process.env.ANTHROPIC_API_KEY.slice(0, 8)}...")`
    : 'ANTHROPIC_API_KEY is NOT set \u2014 screenshot address extraction will not work until it is added.');
  console.log((process.env.SQUARE_ACCESS_TOKEN && process.env.SQUARE_LOCATION_ID)
    ? `SQUARE_ACCESS_TOKEN and SQUARE_LOCATION_ID are set (location starts with "${process.env.SQUARE_LOCATION_ID.slice(0, 4)}...")`
    : 'SQUARE_ACCESS_TOKEN and/or SQUARE_LOCATION_ID is NOT set \u2014 tip allocation will not work until both are added.');
  console.log(process.env.MOTIVE_API_KEY
    ? `MOTIVE_API_KEY is set (starts with "${process.env.MOTIVE_API_KEY.slice(0, 6)}...")`
    : 'MOTIVE_API_KEY is NOT set \u2014 truck locations will not work until it is added.');
  await ensureUsersSeeded();
  // Always re-sync the driver login lookup against current payroll and
  // Compliance-tile data on boot -- not just on the next write to either
  // source. Without this, a deploy that changes the matching rules (e.g.
  // adding the active-driver cross-check) would leave whatever the OLD
  // rules had already computed sitting untouched in Redis until someone
  // happened to re-save one of the two source keys.
  await rebuildDriverAuthLookup();
});
