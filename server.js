// Job Hub — local job aggregator server (Node 18+, pdf-parse, mammoth)
// Run:  node server.js        (add --open to open the browser)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec } = require('child_process');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const CV_DIR = path.join(DATA, 'cvs');
const CV_FILES = path.join(CV_DIR, 'files');
const F = {
  config: path.join(ROOT, 'config.json'),
  jobs: path.join(DATA, 'jobs.json'),
  jobsJs: path.join(DATA, 'jobs.js'),
  state: path.join(DATA, 'state.json'),
  quota: path.join(DATA, 'quota.json'),
  cache: path.join(DATA, 'cache.json'),
  log: path.join(DATA, 'pulls.log'),
  profile: path.join(DATA, 'profile.json'),
  cvs: path.join(CV_DIR, 'index.json'),
};
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(CV_FILES, { recursive: true });

/* ---------------------------------------------------------------- config */
const DEFAULT_CONFIG = {
  port: 4317,
  apiKey: '',
  sources: { linkedinJobs: true, jsearch: true, glassdoor: true, linkedinPosts: true, bayt: true, theJobsApi: true, bestLinkedin: true, naukrigulf: true, linkedinSearch: true, workable: true },
  search: {
    titles: ['Product Manager', 'Product Owner', 'Head of Product', 'Business Analyst'],   // used by Glassdoor (per title) and as LinkedIn seeds
    jsearchGroups: [   // each group = ONE Google-for-Jobs query per location (OR-combined)
      ['product manager', 'product owner', 'head of product', 'product lead', 'lead product owner'],
      ['business analyst', 'senior business analyst', 'business analysis lead'],
    ],
    locations: [
      { name: 'Egypt', country: 'eg' },
      { name: 'Saudi Arabia', country: 'sa' },
      { name: 'Netherlands', country: 'nl' },
    ],
    includeRemote: true,
    baytKeywords: ['product manager', 'product owner', 'head of product', 'business analyst'],
  },
  exclude: { countries: ['India'] },   // never stored, never shown
  limits: {
    linkedinMaxJobs: 30,       // jobs quota is tiny on the free plan (250/month) — keep it low
    linkedinRemoteMaxJobs: 10,
    jsearchPages: 1,           // 1 page = 10 jobs = 1 request
    glassdoorDetailsPerPull: 8,
    firstPullDays: 7,
    baytRequestsPerPull: 2,   // Bayt returns max 20 jobs per request and the plan allows 10 requests/month — each pull takes the next N search URLs in rotation
    theJobsApiLimit: 100,
    bestLinkedinPages: 1,
    naukrigulfPages: 1,
    workableRequestsPerPull: 1,
    linkedinSearchPages: 1,
    linkedinSearchMaxResults: 10,
    linkedinSearchDateRestrict: 'm1',
  },
  postsWatchlist: [],          // LinkedIn company / profile URLs whose posts you want scanned
  postsKeywords: ['hiring', 'we are hiring', 'vacancy', 'job opening', 'open position', 'send your cv', 'send your resume', 'apply now',
    'نبحث', 'مطلوب', 'وظيفة', 'وظائف', 'فرصة عمل', 'فرص عمل', 'ارسال السيرة', 'إرسال السيرة'],
};
const deepMerge = (a, b) => {
  if (Array.isArray(a) || typeof a !== 'object' || a === null) return b === undefined ? a : b;
  const out = { ...a };
  for (const k of Object.keys(b || {})) out[k] = k in a ? deepMerge(a[k], b[k]) : b[k];
  return out;
};
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const writeJson = (f, obj) => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(obj, null, 2)); fs.renameSync(t, f); };
const loadConfig = () => deepMerge(DEFAULT_CONFIG, readJson(F.config, {}));
const saveConfig = (c) => writeJson(F.config, c);
if (!fs.existsSync(F.config)) saveConfig(DEFAULT_CONFIG);

function loadDotEnv() {
  const f = path.join(ROOT, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
loadDotEnv();
const getKey = () => process.env.RAPIDAPI_KEY || loadConfig().apiKey;

/* ---------------------------------------------------------------- local CVs */
const CV_MAX_BYTES = 15 * 1024 * 1024;
const CV_EXTENSIONS = new Set(['.pdf', '.docx']);
const readCvs = () => readJson(F.cvs, []);
const saveCvs = (items) => writeJson(F.cvs, items);
const safeFileName = (name) => String(name || 'cv').replace(/[^\w\-. ()\u0600-\u06ff]/g, '_').slice(0, 120);
function profileTerms(profile) {
  const terms = [];
  for (const group of Object.values(profile.skills || {})) terms.push(...(Array.isArray(group) ? group : []));
  return [...new Set(terms.map((x) => String(x).trim()).filter(Boolean))];
}
function profileFromText(text, filename, id) {
  const base = readJson(F.profile, {});
  const normalized = norm(text);
  const knownSkills = {};
  for (const [group, values] of Object.entries(base.skills || {})) knownSkills[group] = [...new Set((values || []).filter((x) => normalized.includes(norm(x))))];
  const lines = String(text).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const headline = lines.slice(0, 15).filter((x) => x.length <= 100).filter((x) => /(product|analyst|manager|owner|business|project|consultant|director|lead)/i.test(x)).slice(0, 8);
  const years = [...String(text).matchAll(/(\d{1,2})\s*\+?\s*(?:years|yrs|سنوات|سنة)/gi)].map((m) => Number(m[1])).filter((n) => n > 0 && n <= 50);
  const label = safeFileName(filename).replace(/\.[^.]+$/, '') || 'CV';
  return {
    id, label, headline, yearsExperience: years.length ? Math.max(...years) : (base.yearsExperience || 0),
    certifications: { ...(base.certifications || {}) }, languages: [...(base.languages || [])],
    skills: knownSkills, juniorWords: [...(base.juniorWords || [])], seniorWords: [...(base.seniorWords || [])],
    titlePhrases: headline,
  };
}
function cvMeta(item) {
  return { id: item.id, filename: item.filename, label: item.profile && item.profile.label || item.filename, extension: item.extension, size: item.size, uploadedAt: item.uploadedAt, textLength: item.textLength, status: item.status || 'ready' };
}
function runtimeCvProfiles() {
  const legacy = readJson(F.profile, null);
  const uploaded = readCvs().filter((x) => x.status === 'ready' && x.profile).map((x) => ({ id: x.id, label: x.profile.label || x.filename, profile: x.profile }));
  return { legacy, uploaded, summaries: readCvs().map(cvMeta) };
}
function readRawBody(req, limit = CV_MAX_BYTES + 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0; let done = false;
    req.on('data', (chunk) => { if (done) return; total += chunk.length; if (total > limit) { done = true; reject(new Error('الملف أكبر من الحد المسموح (15MB).')); return; } chunks.push(chunk); });
    req.on('end', () => { if (!done) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!done) reject(e); });
  });
}
function parseMultipart(buffer, contentType) {
  const match = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!match) throw new Error('صيغة رفع الملف غير صحيحة.');
  const boundary = Buffer.from('--' + (match[1] || match[2])); const parts = [];
  let start = 0;
  while ((start = buffer.indexOf(boundary, start)) !== -1) {
    const partStart = start + boundary.length; const next = buffer.indexOf(boundary, partStart); if (next === -1) break;
    const part = buffer.slice(partStart, next); start = next;
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n')); if (headerEnd === -1) continue;
    const headers = part.slice(0, headerEnd).toString('utf8'); let body = part.slice(headerEnd + 4);
    if (body.slice(-2).toString() === '\r\n') body = body.slice(0, -2);
    const name = (headers.match(/name="([^"]+)"/i) || [])[1]; const filename = (headers.match(/filename="([^"]*)"/i) || [])[1];
    if (filename) parts.push({ name, filename: Buffer.from(filename, 'binary').toString('utf8'), data: body });
  }
  return parts;
}
async function extractCvText(buffer, extension) {
  if (extension === '.pdf') return (await pdfParse(buffer)).text || '';
  return (await mammoth.extractRawText({ buffer })).value || '';
}

/* ---------------------------------------------------------------- helpers */
const now = () => new Date();
const iso = (d) => new Date(d).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const BAD_EMAIL = /(noreply|no-reply|donotreply|do-not-reply|example\.com|sentry|linkedin\.com|glassdoor\.com|indeed\.com|@2x|\.png|\.jpg|\.gif|\.webp)/i;
function extractEmails(...texts) {
  const set = new Set();
  for (const t of texts) {
    if (!t) continue;
    for (const m of String(t).matchAll(EMAIL_RE)) {
      const e = m[0].replace(/[.,;:)]+$/, '').toLowerCase();
      if (!BAD_EMAIL.test(e)) set.add(e);
    }
  }
  return [...set];
}
const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;
const extractUrls = (t) => [...new Set((String(t || '').match(URL_RE) || []).map((u) => u.replace(/[.,;:]+$/, '')))];
const isLinkedIn = (u) => /(^|\.)linkedin\.com/i.test(hostOf(u));
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
function htmlToText(h) {
  if (!h) return '';
  return String(h)
    .replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6]|ul|ol|tr)>/gi, '\n').replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
const AR_DIGITS = { '٠': 0, '١': 1, '٢': 2, '٣': 3, '٤': 4, '٥': 5, '٦': 6, '٧': 7, '٨': 8, '٩': 9 };
const toLatinDigits = (s) => String(s).replace(/[٠-٩]/g, (d) => AR_DIGITS[d]);
function parseRelative(txt, base = now()) {
  if (!txt) return null;
  const s = toLatinDigits(txt).toLowerCase();
  const n = parseInt((s.match(/\d+/) || [1])[0], 10);
  let ms = null;
  if (/(just now|today|اليوم|الآن)/.test(s)) ms = 0;
  else if (/(yesterday|أمس|امس)/.test(s)) ms = 86400e3;
  else if (/(minute|دقيق|دقائق)/.test(s)) ms = n * 60e3;
  else if (/(hour|ساع)/.test(s)) ms = n * 3600e3;
  else if (/(day|يوم|أيام|ايام)/.test(s)) ms = n * 86400e3;
  else if (/(week|أسبوع|اسبوع|أسابيع)/.test(s)) ms = n * 7 * 86400e3;
  else if (/(month|شهر|أشهر)/.test(s)) ms = n * 30 * 86400e3;
  else if (/(just now|today|اليوم|الآن)/.test(s)) ms = 0;
  return ms === null ? null : iso(base.getTime() - ms);
}
const norm = (s) => String(s || '').toLowerCase()
  .replace(/\b(ltd|llc|inc|co|corp|corporation|company|limited|group|sae|s\.a\.e|for|the)\b/g, ' ')
  .replace(/[^a-z0-9؀-ۿ]+/g, ' ').trim().replace(/\s+/g, ' ');
const jobKey = (company, title, place) => `${norm(company)}|${norm(title).replace(/\b(sr|senior|jr|junior)\b/g, '').trim()}|${norm(place)}`.slice(0, 200);

function detectWorkMode(...texts) {
  const t = texts.filter(Boolean).join(' ').toLowerCase();
  if (/(hybrid|هجين|هايبرد)/.test(t)) return 'hybrid';
  if (/(fully remote|100% remote|remote[- ]first|work from home|work remotely|remote position|remote role|\bremote\b|عن بعد|ريموت)/.test(t)) return 'remote';
  if (/(on-?site|onsite|in[- ]office|office[- ]based|داخل المكتب|من المقر)/.test(t)) return 'onsite';
  return 'unknown';
}
let REGION = null;
try { REGION = new Intl.DisplayNames(['en'], { type: 'region' }); } catch { /* no ICU */ }
function normCountry(c) {
  c = String(c || '').trim();
  if (/^[A-Za-z]{2}$/.test(c)) { try { return (REGION && REGION.of(c.toUpperCase())) || c.toUpperCase(); } catch { return c.toUpperCase(); } }
  const key = norm(c);
  const aliases = {
    'qatar qa': 'Qatar',
    'qatar .qa': 'Qatar',
    'uae': 'United Arab Emirates',
    'united arab emirates': 'United Arab Emirates',
    'saudi arabia saudi nationals': 'Saudi Arabia',
    'kingdom of saudi arabia': 'Saudi Arabia',
    'usa': 'United States',
    'united states of america': 'United States',
  };
  if (aliases[key]) return aliases[key];
  return c;
}

/* ---------------------------------------------------------------- quota + HTTP */
function recordQuota(host, headers) {
  const q = readJson(F.quota, {});
  const g = (n) => { const v = headers.get(n); return v === null ? undefined : Number(v); };
  const reset = g('x-ratelimit-requests-reset');
  q[host] = {
    requestsLimit: g('x-ratelimit-requests-limit'),
    requestsRemaining: g('x-ratelimit-requests-remaining'),
    jobsLimit: g('x-ratelimit-jobs-limit'),
    jobsRemaining: g('x-ratelimit-jobs-remaining'),
    resetAt: reset !== undefined ? iso(Date.now() + reset * 1000) : undefined,
    updatedAt: iso(Date.now()),
  };
  writeJson(F.quota, q);
}
async function rapid(host, pathname, params, log, opt = {}) {
  const key = getKey();
  if (!key) throw new Error('لا يوجد RAPIDAPI_KEY — انسخ .env.example إلى .env وأضف مفتاح RapidAPI، أو أضفه من الإعدادات');
  const url = new URL(`https://${host}${pathname}`);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  const q = readJson(F.quota, {})[host];
  if (q && q.requestsRemaining === 0) throw new Error(`كوتا ${host} خلصت (حتى ${q.resetAt || '؟'})`);
  const headers = { 'x-rapidapi-key': key, 'x-rapidapi-host': host };
  if (opt.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method: opt.method || 'GET', headers, body: opt.body ? JSON.stringify(opt.body) : undefined, signal: AbortSignal.timeout(opt.timeout || 90000) });
  recordQuota(host, res.headers);
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  if (!res.ok) throw new Error(`${host}${pathname} → HTTP ${res.status} ${(json && (json.message || json.error)) || text.slice(0, 160)}`);
  return json;
}

/* ---------------------------------------------------------------- store */
function canonicalEmploymentType(value) {
  const s = String(value || '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const types = [
    ['full-time', /\bfull\s*time\b|دوام كامل|\bpermanent\b|\bvaste baan\b|\bvaste\b/],
    ['part-time', /\bpart\s*time\b|دوام جزئي/],
    ['contract', /\bcontract(or)?\b|\bfixed term\b|\btemporary\b|\bعقد\b/],
    ['internship', /\bintern(ship)?\b|\btrainee\b|تدريب/],
    ['freelance', /\bfreelance\b|\bfreelancer\b/],
    ['volunteer', /\bvolunteer\b|تطوع/],
    ['casual', /\bcasual\b/],
  ];
  return (types.find(([, re]) => re.test(s)) || [])[0] || '';
}
function normalizeStore(store) {
  const out = { ...store, jobs: {} };
  const aliases = {};
  for (const [oldKey, raw] of Object.entries(store.jobs || {})) {
    const j = { ...raw, country: normCountry(raw.country), employmentType: canonicalEmploymentType(raw.employmentType) };
    const key = j.type === 'post' ? oldKey : jobKey(j.company, j.title, j.country || j.city || j.locationText);
    j.key = key;
    aliases[oldKey] = key;
    const existing = out.jobs[key];
    if (!existing) out.jobs[key] = j;
    else {
      const first = [existing.firstSeen, j.firstSeen].filter(Boolean).sort()[0];
      mergeJob(out, j, j.lastSeen || j.firstSeen || iso(now()));
      if (first) out.jobs[key].firstSeen = first;
    }
  }

  const state = readJson(F.state, {});
  let stateChanged = false;
  for (const [oldKey, newKey] of Object.entries(aliases)) {
    if (oldKey === newKey || !state[oldKey]) continue;
    state[newKey] = { ...(state[newKey] || {}), ...state[oldKey] };
    delete state[oldKey];
    stateChanged = true;
  }
  if (stateChanged) writeJson(F.state, state);
  return out;
}
function loadStore() { return purge(normalizeStore(migrate(readJson(F.jobs, { meta: { lastPull: null, pulls: 0, schema: 2 }, jobs: {} })))); }
function mergeJob(store, incoming, stamp) {
  const key = incoming.key;
  const old = store.jobs[key];
  if (!old) { store.jobs[key] = { ...incoming, firstSeen: stamp, lastSeen: stamp }; return 'new'; }
  const m = { ...old };
  for (const f of ['title', 'company', 'companyWebsite', 'companyUrl', 'logo', 'locationText', 'country', 'city', 'hq', 'employmentType',
    'seniority', 'experience', 'salary', 'industry', 'companySize', 'rating', 'validThrough']) if (!m[f] && incoming[f]) m[f] = incoming[f];
  if (incoming.workMode && incoming.workMode !== 'unknown' && (!m.workMode || m.workMode === 'unknown')) m.workMode = incoming.workMode;
  if ((incoming.description || '').length > (m.description || '').length) m.description = incoming.description;
  if (incoming.datePosted && (!m.datePosted || (!incoming.dateApprox && m.dateApprox) || (incoming.datePosted < m.datePosted && !incoming.dateApprox))) {
    m.datePosted = incoming.datePosted; m.dateApprox = !!incoming.dateApprox;
  }
  m.emails = [...new Set([...(m.emails || []), ...(incoming.emails || [])])];
  m.skills = [...new Set([...(m.skills || []), ...(incoming.skills || [])])];
  const links = new Map((m.links || []).map((l) => [l.url, l]));
  for (const l of incoming.links || []) if (!links.has(l.url)) links.set(l.url, l);
  m.links = [...links.values()];
  const srcs = new Map((m.sources || []).map((s) => [s.name + s.id, s]));
  for (const s of incoming.sources || []) srcs.set(s.name + s.id, { ...(srcs.get(s.name + s.id) || {}), ...s });
  m.sources = [...srcs.values()];
  m.isAgency = m.isAgency || incoming.isAgency;
  m.lastSeen = stamp;
  store.jobs[key] = m;
  return 'updated';
}
function isExcluded(j, cfg = loadConfig()) {
  const ex = ((cfg.exclude && cfg.exclude.countries) || []).map(norm).filter(Boolean);
  if (!ex.length) return false;
  const c = norm(j.country);
  if (c && ex.includes(c)) return true;
  const loc = ' ' + norm([j.locationText, j.city].join(' ')) + ' ';
  return ex.some((e) => loc.includes(' ' + e + ' '));
}
function purge(store) {
  const cfg = loadConfig(); let n = 0;
  for (const [k, j] of Object.entries(store.jobs)) if (isExcluded(j, cfg)) { delete store.jobs[k]; n++; }
  if (n) store.meta.purged = (store.meta.purged || 0) + n;
  return store;
}
const SCHEMA = 2;
function migrate(store) {
  if ((store.meta.schema || 1) >= SCHEMA) return store;
  const old = store.jobs; store.jobs = {};
  for (const j of Object.values(old)) {
    j.country = normCountry(j.country);
    if (!j.key.startsWith('post|')) j.key = jobKey(j.company, j.title, j.country || j.city || j.locationText);
    const first = j.firstSeen, last = j.lastSeen;
    const r = mergeJob(store, j, last);
    if (r === 'updated' && first < store.jobs[j.key].firstSeen) store.jobs[j.key].firstSeen = first;
    else if (r === 'new') store.jobs[j.key].firstSeen = first;
  }
  store.meta.schema = SCHEMA;
  return store;
}
function saveStore(store) {
  writeJson(F.jobs, store);
  const jobs = Object.values(store.jobs).sort((a, b) => (b.datePosted || '').localeCompare(a.datePosted || ''));
  const meta = { ...store.meta, titles: loadConfig().search.titles, profile: readJson(F.profile, null), generatedAt: iso(now()), quota: readJson(F.quota, {}) };
  fs.writeFileSync(F.jobsJs, 'window.JOB_HUB = ' + JSON.stringify({ meta, jobs }) + ';');
}
const bestApply = (links) => {
  const nonLi = links.filter((l) => l.kind === 'apply' && !isLinkedIn(l.url));
  return nonLi[0] || links.find((l) => l.kind === 'apply') || null;
};

function makeJob(p) {
  const links = (p.links || []).filter((l) => l && l.url);
  const country = normCountry(p.country);
  const place = p.city || p.locationText || country || '';
  return {
    key: p.keyOverride || jobKey(p.company, p.title, country || place),
    title: (p.title || '').trim(), company: (p.company || '').trim(), companyWebsite: p.companyWebsite || '', companyUrl: p.companyUrl || '',
    logo: p.logo || '', locationText: p.locationText || '', country, city: p.city || '', hq: p.hq || '',
    workMode: p.workMode || 'unknown', datePosted: p.datePosted || null, dateApprox: !!p.dateApprox,
    validThrough: p.validThrough || null, employmentType: canonicalEmploymentType(p.employmentType), seniority: p.seniority || '', experience: p.experience || '',
    salary: p.salary || '', industry: p.industry || '', companySize: p.companySize || '', rating: p.rating || null,
    skills: p.skills || [], isAgency: !!p.isAgency, description: p.description || '',
    emails: p.emails || [], links, type: p.type || 'job', sources: [p.source],
  };
}

/* ---------------------------------------------------------------- title relevance (server side, used only to save quota) */
function titleMatches(title, titles) {
  const prof = readJson(F.profile, {});
  const phrases = [...new Set([...(titles || []), ...(prof.titlePhrases || [])].map(norm).filter(Boolean))];
  const t = ' ' + norm(title) + ' ';
  return phrases.some((p) => t.includes(' ' + p + ' '));
}

/* ---------------------------------------------------------------- sources */
const HOST = {
  li: 'linkedin-job-search-api.p.rapidapi.com',
  js: 'jsearch.p.rapidapi.com',
  gd: 'glassdoor-real-time.p.rapidapi.com',
  po: 'linkedin-posts-scraper-api.p.rapidapi.com',
  by: 'bayt-jobs-scraper.p.rapidapi.com',
  tj: 'the-jobs-api-us-canada-job-search.p.rapidapi.com',
  bl: 'best-linkedin-jobs-scraper-free-1000-calls.p.rapidapi.com',
  ng: 'naukrigulf-api-by-api-sh.p.rapidapi.com',
  ls: 'unlimited-linkedin-scraper.p.rapidapi.com',
  wk: 'workable-api-by-api-sh.p.rapidapi.com',
};

function normLinkedinJob(j) {
  const arr = (j.ai_work_arrangement || '').toLowerCase();
  const workMode = arr.includes('remote') ? 'remote' : arr.includes('hybrid') ? 'hybrid' : arr.includes('on-site') ? 'onsite' : detectWorkMode(j.title);
  const desc = j.description_text || htmlToText(j.description_html) || '';
  const links = [];
  if (j.url) links.push({ url: j.url, kind: 'apply', label: 'LinkedIn' });
  if (j.org_linkedin_website) links.push({ url: j.org_linkedin_website, kind: 'company', label: 'موقع الشركة' });
  if (j.organization_url) links.push({ url: j.organization_url, kind: 'company', label: 'صفحة الشركة' });
  let salary = '';
  if (j.ai_salary_min_value || j.ai_salary_value) salary = `${j.ai_salary_min_value || j.ai_salary_value}${j.ai_salary_max_value ? '–' + j.ai_salary_max_value : ''} ${j.ai_salary_currency || ''}/${(j.ai_salary_unit_text || '').toLowerCase()}`;
  else if (j.salary) salary = typeof j.salary === 'string' ? j.salary : JSON.stringify(j.salary);
  return makeJob({
    title: j.title, company: j.organization, companyWebsite: j.org_linkedin_website, companyUrl: j.organization_url, logo: j.organization_logo,
    locationText: (j.locations_derived || []).join(' | '), country: (j.countries_derived || [])[0] || '', city: (j.cities_derived || [])[0] || '',
    hq: j.org_linkedin_headquarters || '', workMode, datePosted: j.date_posted ? j.date_posted + 'Z' : null, validThrough: j.date_valid_through ? j.date_valid_through + 'Z' : null,
    employmentType: (j.ai_employment_type || j.employment_type || []).join(', '), seniority: j.seniority || '', experience: j.ai_experience_level || '',
    salary, industry: j.org_linkedin_industry || '', companySize: j.org_linkedin_size || '', skills: j.ai_key_skills || [], isAgency: !!j.org_linkedin_recruitment_agency_derived,
    description: desc, emails: extractEmails(j.ai_hiring_manager_email_address, desc), links,
    source: { name: 'linkedin-jobs', id: String(j.linkedin_id || j.id), url: j.url, fetchedAt: iso(now()) },
  });
}

async function pullLinkedinJobs(cfg, ctx) {
  const q = (arr) => arr.map((x) => `'${x}'`).join(' | ');
  const since = ctx.lastPull ? new Date(ctx.lastPull).getTime() - 12 * 3600e3 : null;
  const prof = readJson(F.profile, {});
  const seeds = [...new Set([...cfg.search.titles, ...(prof.titlePhrases || [])].map((x) => x.trim()).filter((x) => x.length > 3))];
  const base = { title_advanced: q(seeds), description_format: 'text', time_frame: '7d' }; // API window is capped at 7d here
  if (since && Date.now() - since < 7 * 86400e3) base.date_posted_gte = iso(since).slice(0, 19);
  const runs = [{ label: 'مواقع', params: { ...base, location_advanced: q(cfg.search.locations.map((l) => l.name)), limit: cfg.limits.linkedinMaxJobs } }];
  if (cfg.search.includeRemote) {
    const notIn = ((cfg.exclude && cfg.exclude.countries) || []).map((c) => `!'${c}'`).join(' & ');
    runs.push({ label: 'ريموت', params: { ...base, ai_work_arrangement: 'Remote Solely', ...(notIn ? { location_advanced: notIn } : {}), limit: cfg.limits.linkedinRemoteMaxJobs } });
  }
  const out = [];
  for (const r of runs) {
    ctx.log(`LinkedIn Jobs (${r.label}) …`);
    const data = await rapid(HOST.li, '/active-jb', r.params);
    const list = Array.isArray(data) ? data : data.data || [];
    ctx.log(`  ← ${list.length} وظيفة`);
    out.push(...list.map(normLinkedinJob));
  }
  return out;
}

function normJsearch(j) {
  const opts = j.apply_options || [];
  const links = [];
  for (const o of opts) if (o.apply_link) links.push({ url: o.apply_link, kind: 'apply', label: o.publisher || hostOf(o.apply_link), direct: !!o.is_direct });
  if (j.job_apply_link && !links.some((l) => l.url === j.job_apply_link)) links.push({ url: j.job_apply_link, kind: 'apply', label: j.job_publisher || hostOf(j.job_apply_link), direct: !!j.job_apply_is_direct });
  links.sort((a, b) => (isLinkedIn(a.url) - isLinkedIn(b.url)) || (b.direct - a.direct));
  if (j.employer_website) links.push({ url: j.employer_website, kind: 'company', label: 'موقع الشركة' });
  const desc = j.job_description || '';
  let datePosted = j.job_posted_at_datetime_utc || (j.job_posted_at_timestamp ? iso(j.job_posted_at_timestamp * 1000) : null);
  let approx = false;
  if (!datePosted) { datePosted = parseRelative(j.job_posted_at); approx = true; }
  let salary = '';
  if (j.job_min_salary || j.job_max_salary) salary = `${j.job_min_salary || ''}–${j.job_max_salary || ''} ${j.job_salary_currency || ''}/${j.job_salary_period || ''}`;
  return makeJob({
    title: j.job_title, company: j.employer_name, companyWebsite: j.employer_website, logo: j.employer_logo,
    locationText: [j.job_city, j.job_state, j.job_country].filter(Boolean).join(', '), country: j.job_country || '', city: j.job_city || '',
    workMode: j.job_is_remote ? 'remote' : detectWorkMode(desc.slice(0, 4000), j.job_title), datePosted, dateApprox: approx,
    employmentType: (j.job_employment_types || []).join(', '), salary, description: desc, emails: extractEmails(desc), links,
    source: { name: 'jsearch', id: j.job_id, url: j.job_google_link || '', fetchedAt: iso(now()) },
  });
}
const COUNTRY_NAMES = { eg: 'Egypt', sa: 'Saudi Arabia', nl: 'Netherlands', ae: 'United Arab Emirates', qa: 'Qatar', kw: 'Kuwait', bh: 'Bahrain', om: 'Oman', jo: 'Jordan', de: 'Germany', gb: 'United Kingdom', us: 'United States' };
async function pullJsearch(cfg, ctx) {
  const out = [];
  const range = ctx.lastPull ? ((Date.now() - new Date(ctx.lastPull)) / 86400e3 <= 3 ? '3days' : (Date.now() - new Date(ctx.lastPull)) / 86400e3 <= 7 ? 'week' : 'month') : (cfg.limits.firstPullDays <= 7 ? 'week' : 'month');
  const queries = [];
  const groups = (cfg.search.jsearchGroups && cfg.search.jsearchGroups.length) ? cfg.search.jsearchGroups : [cfg.search.titles];
  groups.forEach((g, gi) => {
    const expr = g.join(' OR ');
    for (const l of cfg.search.locations) queries.push({ query: `${expr} jobs in ${l.name}`, country: l.country, label: `مجموعة ${gi + 1} / ${l.name}` });
    if (cfg.search.includeRemote) queries.push({ query: `${expr} remote`, country: 'us', work_from_home: true, label: `مجموعة ${gi + 1} / remote` });
  });
  for (const x of queries) {
    ctx.log(`JSearch: ${x.label} …`);
    try {
      const data = await rapid(HOST.js, '/search-v2', { query: x.query, country: x.country, language: 'en', date_posted: range, num_pages: cfg.limits.jsearchPages, work_from_home: x.work_from_home || undefined });
      const list = (data.data && data.data.jobs) || [];
      ctx.log(`  ← ${list.length}`);
      out.push(...list.map(normJsearch));
    } catch (e) { ctx.log(`  ✗ ${e.message}`); if (/كوتا|429|403/.test(e.message)) break; }
  }
  return out;
}

function normGlassdoor(item, countryName) {
  const h = item.jobview.header, jb = item.jobview.job, ov = item.jobview.overview || {};
  const links = [];
  if (h.jobViewUrl) links.push({ url: 'https://www.glassdoor.com' + h.jobViewUrl, kind: 'apply', label: 'Glassdoor' });
  return makeJob({
    title: jb.jobTitleText, company: h.employerNameFromSearch || (h.employer && h.employer.name), logo: h.employer && h.employer.squareLogoUrl,
    locationText: h.locationName || '', city: h.locationName || '', country: countryName || '',
    workMode: detectWorkMode(h.remoteWorkTypes && JSON.stringify(h.remoteWorkTypes), jb.jobTitleText),
    datePosted: h.ageInDays !== undefined ? iso(new Date(new Date(Date.now() - h.ageInDays * 86400e3).setUTCHours(0, 0, 0, 0))) : null, dateApprox: true,
    employmentType: ((h.indeedJobAttribute && h.indeedJobAttribute.extractedJobAttributes) || []).map((a) => a.value).join(', '),
    rating: h.rating || null, industry: ov.primaryIndustry ? ov.primaryIndustry.industryName : '', links,
    source: { name: 'glassdoor', id: String(jb.listingId), url: links[0] && links[0].url, fetchedAt: iso(now()), queryString: jb.queryString },
  });
}
async function glassdoorLocationId(name, ctx) {
  const cache = readJson(F.cache, {});
  cache.gdLoc = cache.gdLoc || {};
  if (cache.gdLoc[name]) return cache.gdLoc[name];
  ctx.log(`Glassdoor: البحث عن locationId لـ ${name} …`);
  const d = await rapid(HOST.gd, '/jobs/location', { query: name });
  const hit = (d.data || []).find((x) => x.locationType === 'N' && x.locationName.toLowerCase() === name.toLowerCase()) || (d.data || []).find((x) => x.locationType === 'N') || (d.data || [])[0];
  if (!hit) return null;
  cache.gdLoc[name] = hit.locationId; writeJson(F.cache, cache);
  return hit.locationId;
}
async function glassdoorDetails(job, srcEntry, ctx) {
  const d = await rapid(HOST.gd, '/jobs/details', { listingId: srcEntry.id, queryString: srcEntry.queryString || '' });
  const x = d.data || {};
  const desc = htmlToText(x.job && x.job.description);
  const links = [];
  if (x.header && x.header.applyUrl) links.push({ url: x.header.applyUrl, kind: 'apply', label: 'Glassdoor (تقديم)' });
  if (x.overview && x.overview.website) links.push({ url: x.overview.website, kind: 'company', label: 'موقع الشركة' });
  return {
    description: desc, emails: extractEmails(desc), links,
    companyWebsite: (x.overview && x.overview.website) || '', hq: (x.overview && x.overview.headquarters) || '', companySize: (x.overview && x.overview.size) || '',
    industry: (x.overview && x.overview.primaryIndustry && x.overview.primaryIndustry.industryName) || '',
    workMode: detectWorkMode(desc.slice(0, 4000)), datePosted: x.header && x.header.posted ? iso(new Date(x.header.posted + ' 12:00 UTC')) : null,
  };
}
async function pullGlassdoor(cfg, ctx) {
  const out = [];
  const dp = ctx.lastPull ? (((Date.now() - new Date(ctx.lastPull)) / 86400e3) <= 3 ? 3 : ((Date.now() - new Date(ctx.lastPull)) / 86400e3) <= 7 ? 7 : 14) : (cfg.limits.firstPullDays <= 7 ? 7 : 14);
  for (const l of cfg.search.locations) {
    let locId;
    try { locId = await glassdoorLocationId(l.name, ctx); } catch (e) { ctx.log(`  ✗ ${e.message}`); break; }
    if (!locId) { ctx.log(`  ✗ Glassdoor: لم أجد ${l.name}`); continue; }
    for (const t of cfg.search.titles) {
      ctx.log(`Glassdoor: ${t} / ${l.name} …`);
      try {
        const d = await rapid(HOST.gd, '/jobs/search', { query: t, locationId: locId, datePosted: dp, sort: 'date_desc' });
        const list = (d.data && d.data.jobListings) || [];
        ctx.log(`  ← ${list.length}`);
        out.push(...list.map((i) => normGlassdoor(i, l.name)));
      } catch (e) { ctx.log(`  ✗ ${e.message}`); if (/كوتا|429|403/.test(e.message)) return out; }
    }
  }
  // details only for new, title-relevant jobs (saves quota)
  const store = loadStore();
  let budget = cfg.limits.glassdoorDetailsPerPull;
  for (const j of out) {
    if (budget <= 0) break;
    if (store.jobs[j.key] && store.jobs[j.key].description) continue;
    if (!titleMatches(j.title, cfg.search.titles)) continue;
    try {
      ctx.log(`Glassdoor: تفاصيل ${j.title} …`);
      const det = await glassdoorDetails(j, j.sources[0], ctx);
      Object.assign(j, { description: det.description, emails: det.emails, companyWebsite: det.companyWebsite, hq: det.hq, companySize: det.companySize, industry: det.industry || j.industry });
      if (det.workMode !== 'unknown') j.workMode = det.workMode;
      if (det.datePosted) { j.datePosted = det.datePosted; j.dateApprox = false; }
      j.links = [...det.links, ...j.links]; budget--;
    } catch (e) { ctx.log(`  ✗ ${e.message}`); break; }
  }
  return out;
}

async function pullPosts(cfg, ctx) {
  const out = [];
  const kw = cfg.postsKeywords.map((k) => k.toLowerCase());
  if (!cfg.postsWatchlist.length) { ctx.log('LinkedIn Posts: القائمة فاضية (أضف روابط شركات/ريكروترز من الإعدادات)'); return out; }
  const until = iso(Date.now() - (ctx.lastPull ? Math.max(2, (Date.now() - new Date(ctx.lastPull)) / 86400e3 + 1) : 30) * 86400e3).slice(0, 10);
  for (const url of cfg.postsWatchlist) {
    ctx.log(`LinkedIn Posts: ${url} …`);
    try {
      const d = await rapid(HOST.po, '/v2/linkedin-posts/', { urls: url, scrape_until: until });
      const posts = (d.data && d.data.posts) || [];
      let kept = 0;
      for (const p of posts) {
        const text = p.text || '';
        const low = text.toLowerCase();
        const emails = extractEmails(text);
        if (!emails.length && !kw.some((k) => low.includes(k))) continue;
        kept++;
        const urls = extractUrls(text);
        const links = [];
        for (const u of urls) if (!isLinkedIn(u)) links.push({ url: u, kind: 'apply', label: hostOf(u) });
        if (p.url) links.push({ url: p.url, kind: 'post', label: 'المنشور' });
        if (p.authorProfileUrl) links.push({ url: p.authorProfileUrl, kind: 'company', label: 'صفحة الناشر' });
        const firstLine = text.split('\n').map((s) => s.trim()).find(Boolean) || 'منشور توظيف';
        out.push(makeJob({
          keyOverride: 'post|' + (p.urn || p.url), type: 'post', title: firstLine.slice(0, 110), company: p.authorFullName || '', companyUrl: p.authorProfileUrl,
          locationText: '', workMode: detectWorkMode(text), datePosted: p.postedAtISO || null, description: text, emails, links,
          source: { name: 'linkedin-posts', id: p.urn || p.url, url: p.url, fetchedAt: iso(now()) },
        }));
      }
      ctx.log(`  ← ${posts.length} منشور، ${kept} فيها توظيف`);
    } catch (e) { ctx.log(`  ✗ ${e.message}`); }
  }
  return out;
}

function isLinkedinPostUrl(url) {
  return /^https?:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/(?:posts\/|feed\/update\/|activity\/|pulse\/)/i.test(url || '');
}

async function pullLinkedinSearch(cfg, ctx) {
  const queries = (cfg.linkedinSearchQueries || []).map((x) => String(x).trim()).filter(Boolean);
  if (!queries.length) { ctx.log('LinkedIn Search: قائمة البحث فاضية'); return []; }
  const out = [], keywords = (cfg.postsKeywords || []).map((x) => String(x).toLowerCase());
  for (const query of queries) {
    for (let page = 1; page <= (cfg.limits.linkedinSearchPages || 1); page++) {
      ctx.log(`LinkedIn Search: ${query} / صفحة ${page} …`);
      try {
        const data = await rapid(HOST.ls, '/api/linkedin/search', { query, num: cfg.limits.linkedinSearchMaxResults || 10, page, dateRestrict: cfg.limits.linkedinSearchDateRestrict || undefined });
        const results = data.organic_results || data.results || data.data || [];
        const postUrls = [...new Set(results.map((x) => x.link || x.url).filter(isLinkedinPostUrl))];
        ctx.log(`  ← ${results.length} نتيجة، ${postUrls.length} منشور`);
        for (const url of postUrls) {
          try {
            const d = await rapid(HOST.ls, '/api/linkedin/post', { url });
            const p = (d.data && d.data.post) || d.post || d.data || {};
            const text = String(p.content || p.text || '');
            const low = text.toLowerCase();
            const emails = extractEmails(text);
            if (!emails.length && keywords.length && !keywords.some((k) => low.includes(k))) continue;
            const postUrl = p.postUrl || p.url || url;
            const author = p.author || {};
            out.push(makeJob({
              keyOverride: 'post|' + postUrl,
              type: 'post',
              title: (text.split('\n').map((s) => s.trim()).find(Boolean) || 'منشور توظيف').slice(0, 110),
              company: author.name || '',
              companyUrl: author.profileUrl || '',
              locationText: '', workMode: detectWorkMode(text), datePosted: p.publishedAt || null,
              description: text, emails,
              links: [{ url: postUrl, kind: 'post', label: 'المنشور' }, ...(author.profileUrl ? [{ url: author.profileUrl, kind: 'company', label: 'صفحة الناشر' }] : [])],
              source: { name: 'linkedin-search', id: postUrl, url: postUrl, fetchedAt: iso(now()) },
            }));
          } catch (e) { ctx.log(`  ✗ تفاصيل منشور: ${e.message}`); }
        }
      } catch (e) {
        ctx.log(`  ✗ ${e.message}`);
        if (/كوتا|429|403/.test(e.message)) return out;
        break;
      }
    }
  }
  return out;
}


const BAYT_COUNTRIES = { 'egypt': 'egypt', 'saudi arabia': 'saudi-arabia', 'united arab emirates': 'united-arab-emirates', 'uae': 'united-arab-emirates', 'qatar': 'qatar', 'kuwait': 'kuwait', 'bahrain': 'bahrain', 'oman': 'oman', 'jordan': 'jordan', 'lebanon': 'lebanon', 'morocco': 'morocco', 'iraq': 'iraq' };
function normBayt(j) {
  const meta = String(j.metadata || '').trim(), lvl = String(j.career_level || '').trim();
  let loc = lvl && meta.endsWith(lvl) ? meta.slice(0, -lvl.length).trim() : meta;
  let remote = false;
  if (/\bremote\b/i.test(loc)) { remote = true; loc = loc.replace(/\bremote\b/ig, '').trim(); }
  const parts = loc.split(',').map((x) => x.trim()).filter(Boolean);
  const country = parts.length ? parts[parts.length - 1] : '';
  const city = parts.length > 1 ? parts[0] : '';
  const yrs = (lvl.match(/(\d+)\s*(?:\+|-\s*(\d+))?\s*Years/i) || []);
  const mn = yrs[1] !== undefined ? +yrs[1] : null;
  const experience = mn === null ? '' : mn < 2 ? '0-2' : mn < 5 ? '2-5' : mn < 10 ? '5-10' : '10+';
  const rel = parseRelative(j.posted);
  const links = [{ url: j.job_url, kind: 'apply', label: j.easy_apply ? 'Bayt (Easy Apply)' : 'Bayt' }];
  if (j.company_url) links.push({ url: j.company_url, kind: 'company', label: 'صفحة الشركة' });
  const desc = j.summary || '';
  return makeJob({
    keyOverride: 'bayt|' + j.id, title: j.title, company: j.company || 'غير معروف (Bayt)', companyUrl: j.company_url || '', logo: j.company_logo,
    locationText: loc, country, city, workMode: remote ? 'remote' : detectWorkMode(desc, j.title), datePosted: rel ? iso(new Date(new Date(rel).setUTCHours(0, 0, 0, 0))) : null, dateApprox: true,
    seniority: lvl.split('·')[0].trim(), experience, description: desc, emails: extractEmails(desc), links,
    source: { name: 'bayt', id: String(j.id), url: j.job_url, fetchedAt: iso(now()) },
  });
}
async function pullBayt(cfg, ctx) {
  const slugs = [...new Set(cfg.search.locations.map((l) => BAYT_COUNTRIES[l.name.toLowerCase()]).filter(Boolean))];
  const skipped = cfg.search.locations.filter((l) => !BAYT_COUNTRIES[l.name.toLowerCase()]).map((l) => l.name);
  if (skipped.length) ctx.log(`Bayt: مش بيغطي ${skipped.join('، ')} (متجاهلة)`);
  if (!slugs.length) { ctx.log('Bayt: مفيش دول مدعومة في الأماكن'); return []; }
  const kws = (cfg.search.baytKeywords || cfg.search.titles).map((k) => k.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
  const urls = []; for (const k of kws) for (const c of slugs) urls.push(`https://www.bayt.com/en/${c}/jobs/${k}-jobs/`);
  const cache = readJson(F.cache, {});
  const n = Math.min(cfg.limits.baytRequestsPerPull, urls.length);
  let cur = (cache.baytCursor || 0) % urls.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const url = urls[(cur + i) % urls.length];
    ctx.log(`Bayt: ${url.replace('https://www.bayt.com/en/', '')} …`);
    try {
      const data = await rapid(HOST.by, '/', {}, null, { method: 'POST', timeout: 175000, body: { searchUrls: [url], maxPages: 1, maxResults: 20, useResidentialProxy: true } });
      const list = Array.isArray(data) ? data : data.data || data.items || [];
      ctx.log(`  ← ${list.length} وظيفة`);
      out.push(...list.map(normBayt));
      cache.baytCursor = (cur + i + 1) % urls.length; writeJson(F.cache, cache);
    } catch (e) { ctx.log(`  ✗ ${e.message}`); break; }
  }
  return out;
}

function normTheJobsApi(j) {
  const locations = Array.isArray(j.locations) ? j.locations : [];
  const first = locations[0] || {};
  const country = normCountry(first.country === 'US' ? 'United States' : first.country === 'CA' ? 'Canada' : first.country || '');
  const locationText = locations.map((x) => x.label || [x.city, x.province, x.country].filter(Boolean).join(', ')).filter(Boolean).join(' | ');
  const salary = j.salary && (j.salary.min || j.salary.max)
    ? `${j.salary.min || ''}–${j.salary.max || ''} ${j.salary.currency || ''}/${String(j.salary.period || '').toLowerCase()}`.trim()
    : '';
  const links = [];
  if (j.apply_url) links.push({ url: j.apply_url, kind: 'apply', label: 'التقديم المباشر', direct: true });
  if (j.url && !links.some((x) => x.url === j.url)) links.push({ url: j.url, kind: 'apply', label: 'The Jobs API' });
  const description = j.description_text || htmlToText(j.description_html) || '';
  return makeJob({
    keyOverride: `the-jobs-api|${j.id}|${country}`,
    title: j.title,
    company: j.organization,
    companyUrl: j.organization_url || '',
    logo: j.organization_logo || '',
    locationText,
    country,
    city: first.city || '',
    workMode: j.work_arrangement || (j.remote ? 'remote' : detectWorkMode(description, j.title)),
    datePosted: j.posted_at || j.first_seen_at || null,
    employmentType: (j.employment_types || []).join(', '),
    salary,
    description,
    emails: extractEmails(description),
    links,
    source: { name: 'the-jobs-api', id: String(j.id), url: j.url || j.apply_url || '', fetchedAt: iso(now()) },
  });
}

async function pullTheJobsApi(cfg, ctx) {
  const out = [];
  const prof = readJson(F.profile, {});
  const titles = [...new Set([...(cfg.search.titles || []), ...(prof.titlePhrases || [])].map((x) => String(x).trim()).filter(Boolean))];
  const title = titles.map((x) => `"${x}"`).join(' OR ');
  const firstWindow = cfg.limits.firstPullDays <= 7 ? '7d' : '30d';
  for (const country of ['US', 'CA']) {
    ctx.log(`The Jobs API: ${country} …`);
    const params = {
      country,
      title,
      description: 'text',
      include_basic_organization_details: true,
      limit: cfg.limits.theJobsApiLimit || 100,
      ...(ctx.lastPull ? { date_posted_gte: iso(new Date(new Date(ctx.lastPull).getTime() - 12 * 3600e3)) } : { window: firstWindow }),
    };
    try {
      const data = await rapid(HOST.tj, '/v1/jobs', params);
      const list = Array.isArray(data) ? data : data.jobs || data.data || [];
      ctx.log(`  ← ${list.length} وظيفة`);
      out.push(...list.map(normTheJobsApi));
    } catch (e) {
      ctx.log(`  ✗ ${e.message}`);
      if (/كوتا|429|403/.test(e.message)) break;
    }
  }
  return out;
}

function normBestLinkedin(j, countryName) {
  const company = j.company || {};
  const locationText = j.location || countryName;
  const parts = String(locationText).split(',').map((x) => x.trim()).filter(Boolean);
  const salary = j.salary && (j.salary.text || j.salary.min || j.salary.max)
    ? (j.salary.text || `${j.salary.min || ''}–${j.salary.max || ''} ${j.salary.currency || ''}/${j.salary.period || ''}`.trim())
    : '';
  return makeJob({
    keyOverride: `best-linkedin|${j.id}`,
    title: j.title,
    company: company.name || '',
    companyUrl: company.link || '',
    logo: company.logo || '',
    locationText,
    country: countryName,
    city: parts[0] || '',
    workMode: detectWorkMode(j.title, locationText),
    datePosted: j.posted_at ? `${j.posted_at}T12:00:00Z` : null,
    dateApprox: true,
    salary,
    links: j.link ? [{ url: j.link, kind: 'apply', label: 'LinkedIn' }] : [],
    source: { name: 'best-linkedin', id: String(j.id), url: j.link || '', fetchedAt: iso(now()) },
  });
}

async function pullBestLinkedin(cfg, ctx) {
  const out = [];
  const prof = readJson(F.profile, {});
  const titles = [...new Set([...(cfg.search.titles || []), ...(prof.titlePhrases || [])].map((x) => String(x).trim()).filter(Boolean))];
  const keywords = titles.join(' OR ');
  for (const [country, label] of [['United States', 'US'], ['Canada', 'Canada']]) {
    for (let page = 1; page <= (cfg.limits.bestLinkedinPages || 1); page++) {
      ctx.log(`Best LinkedIn: ${label} / صفحة ${page} …`);
      try {
        const data = await rapid(HOST.bl, '/jobs/search', { keywords, location: country, page });
        const list = Array.isArray(data) ? data : data.results || data.data || [];
        ctx.log(`  ← ${list.length} وظيفة`);
        out.push(...list.map((j) => normBestLinkedin(j, country)));
      } catch (e) {
        ctx.log(`  ✗ ${e.message}`);
        if (/كوتا|429|403/.test(e.message)) return out;
        break;
      }
    }
  }
  return out;
}

function normNaukrigulf(j) {
  const locationText = j.location || '';
  const parts = String(locationText).split(/\s+-\s+|,/).map((x) => x.trim()).filter(Boolean);
  const country = normCountry(parts[parts.length - 1] || '');
  const mn = j.experience_min_years, mx = j.experience_max_years;
  const experience = mn !== undefined && mn !== null ? `${mn}${mx !== undefined && mx !== null ? '-' + mx : '+'}` : '';
  const links = [];
  if (j.url) links.push({ url: j.url, kind: 'apply', label: 'Naukrigulf' });
  return makeJob({
    keyOverride: `naukrigulf|${j.id}`,
    title: j.title,
    company: j.company || 'غير معروف (Naukrigulf)',
    logo: j.logo || '',
    locationText,
    country,
    city: parts[0] || '',
    workMode: detectWorkMode(j.location, j.title),
    datePosted: j.posted_at || null,
    employmentType: '',
    experience,
    description: j.summary || '',
    links,
    source: { name: 'naukrigulf', id: String(j.id), url: j.url || '', fetchedAt: iso(now()) },
  });
}

async function pullNaukrigulf(cfg, ctx) {
  const supported = new Set(['sa', 'ae', 'qa', 'kw', 'bh', 'om']);
  const locations = cfg.search.locations.filter((l) => supported.has(String(l.country || '').toLowerCase()));
  if (!locations.length) { ctx.log('Naukrigulf: لا توجد دولة خليجية مدعومة في الأماكن'); return []; }
  const prof = readJson(F.profile, {});
  const titles = [...new Set([...(cfg.search.titles || []), ...(prof.titlePhrases || [])].map((x) => String(x).trim()).filter(Boolean))];
  const out = [];
  for (const location of locations) {
    for (let page = 1; page <= (cfg.limits.naukrigulfPages || 1); page++) {
      ctx.log(`Naukrigulf: ${location.name} / صفحة ${page} …`);
      try {
        const data = await rapid(HOST.ng, '/naukrigulf/v1/search', { q: titles.join(' OR '), location: location.name, page });
        const list = Array.isArray(data) ? data : data.jobs || data.data || [];
        ctx.log(`  ← ${list.length} وظيفة`);
        out.push(...list.map(normNaukrigulf));
      } catch (e) {
        ctx.log(`  ✗ ${e.message}`);
        if (/كوتا|429|403/.test(e.message)) return out;
        break;
      }
    }
  }
  return out;
}

function workableCompanySlug(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const match = raw.match(/apply\.workable\.com\/([^/?#]+)/i);
  return (match ? match[1] : raw.replace(/^@+/, '')).replace(/\/$/, '');
}

function normWorkable(j, companySlug) {
  const locations = Array.isArray(j.locations) ? j.locations : [];
  const locationText = j.location || locations.map((x) => typeof x === 'string' ? x : [x.city, x.state, x.country].filter(Boolean).join(', ')).filter(Boolean).join(' | ');
  const links = [];
  const url = j.url || j.apply_url || j.application_url || '';
  if (url) links.push({ url, kind: 'apply', label: 'Workable' });
  const company = typeof j.company === 'string' ? j.company : (j.company && (j.company.name || j.company.title)) || companySlug;
  return makeJob({
    keyOverride: `workable|${companySlug}|${j.id || j.shortcode || j.slug || url}`,
    title: j.title || j.name,
    company,
    companyWebsite: j.company_website || '',
    locationText,
    country: j.country || (locations[0] && locations[0].country) || '',
    city: j.city || (locations[0] && locations[0].city) || '',
    workMode: detectWorkMode(j.workplace_type || j.workplace || locationText, j.title || j.name),
    datePosted: j.published_at || j.created_at || null,
    employmentType: j.employment_type || j.type || '',
    salary: j.salary || j.compensation || '',
    description: j.description || j.description_html || '',
    links,
    source: { name: 'workable', id: String(j.id || j.shortcode || j.slug || url), url, fetchedAt: iso(now()) },
  });
}

async function pullWorkable(cfg, ctx) {
  const companies = [...new Set((cfg.workableCompanies || []).map(workableCompanySlug).filter(Boolean))];
  if (!companies.length) { ctx.log('Workable: أضف company handle أو رابط apply.workable.com في الإعدادات'); return []; }
  const out = [];
  const maxRequests = Math.max(1, cfg.limits.workableRequestsPerPull || companies.length);
  for (const company of companies.slice(0, maxRequests)) {
    ctx.log(`Workable: ${company} …`);
    try {
      const data = await rapid(HOST.wk, '/workable/v1/jobs', { company });
      const list = Array.isArray(data) ? data : data.jobs || data.data || data.results || [];
      const relevant = list.filter((j) => titleMatches(j.title || j.name || '', cfg.search.titles));
      ctx.log(`  ← ${relevant.length} وظيفة مطابقة من ${list.length}`);
      out.push(...relevant.map((j) => normWorkable(j, company)));
    } catch (e) {
      ctx.log(`  ✗ ${e.message}`);
      if (/كوتا|429|403/.test(e.message)) break;
    }
  }
  return out;
}

/* ---------------------------------------------------------------- pull orchestration */
const pull = { running: false, startedAt: null, finishedAt: null, log: [], summary: null };
function estimate(cfg = loadConfig()) {
  const T = cfg.search.titles.length, L = cfg.search.locations.length, R = cfg.search.includeRemote ? 1 : 0;
  const cache = readJson(F.cache, {});
  const uncached = cfg.search.locations.filter((l) => !(cache.gdLoc && cache.gdLoc[l.name])).length;
  return {
    linkedinJobs: { requests: cfg.sources.linkedinJobs ? 1 + R : 0, jobsUpTo: cfg.sources.linkedinJobs ? cfg.limits.linkedinMaxJobs + R * cfg.limits.linkedinRemoteMaxJobs : 0 },
    jsearch: { requests: cfg.sources.jsearch ? ((cfg.search.jsearchGroups || []).length || 1) * (L + R) * cfg.limits.jsearchPages : 0 },
    glassdoor: { requests: cfg.sources.glassdoor ? T * L + uncached + cfg.limits.glassdoorDetailsPerPull : 0 },
    bayt: { requests: cfg.sources.bayt ? cfg.limits.baytRequestsPerPull : 0 },
    linkedinPosts: { requests: cfg.sources.linkedinPosts ? cfg.postsWatchlist.length : 0 },
    theJobsApi: { requests: cfg.sources.theJobsApi ? 2 : 0, jobsUpTo: cfg.sources.theJobsApi ? (cfg.limits.theJobsApiLimit || 100) * 2 : 0 },
    bestLinkedin: { requests: cfg.sources.bestLinkedin ? 2 * (cfg.limits.bestLinkedinPages || 1) : 0, jobsUpTo: cfg.sources.bestLinkedin ? 20 * (cfg.limits.bestLinkedinPages || 1) : 0 },
    naukrigulf: { requests: cfg.sources.naukrigulf ? cfg.search.locations.filter((l) => ['sa', 'ae', 'qa', 'kw', 'bh', 'om'].includes(String(l.country || '').toLowerCase())).length * (cfg.limits.naukrigulfPages || 1) : 0 },
    linkedinSearch: { requests: cfg.sources.linkedinSearch ? (cfg.linkedinSearchQueries || []).length * (cfg.limits.linkedinSearchPages || 1) * (1 + (cfg.limits.linkedinSearchMaxResults || 10)) : 0 },
    workable: { requests: cfg.sources.workable ? Math.min((cfg.workableCompanies || []).length, cfg.limits.workableRequestsPerPull || 1) : 0 },
  };
}
async function runPull(only) {
  if (pull.running) return;
  Object.assign(pull, { running: true, startedAt: iso(now()), finishedAt: null, log: [], summary: null });
  const log = (m) => { pull.log.push(`${new Date().toLocaleTimeString('en-GB')}  ${m}`); };
  const cfg = loadConfig();
  const store = loadStore();
  const ctx = { log, lastPull: store.meta.lastPull };
  const stamp = iso(now());
  const summary = {};
  const plan = [
    ['linkedinJobs', 'LinkedIn Jobs', pullLinkedinJobs], ['jsearch', 'JSearch', pullJsearch],
    ['glassdoor', 'Glassdoor', pullGlassdoor], ['bayt', 'Bayt', pullBayt], ['linkedinPosts', 'LinkedIn Posts', pullPosts],
    ['theJobsApi', 'The Jobs API', pullTheJobsApi],
    ['bestLinkedin', 'Best LinkedIn Scraper', pullBestLinkedin],
    ['naukrigulf', 'Naukrigulf', pullNaukrigulf],
    ['linkedinSearch', 'LinkedIn Search', pullLinkedinSearch],
    ['workable', 'Workable', pullWorkable],
  ];
  let anySuccess = false;
  for (const [id, name, fn] of plan) {
    if (only ? !only.includes(id) : !cfg.sources[id]) continue;
    summary[id] = { name, fetched: 0, new: 0, updated: 0, error: null };
    try {
      const jobs = await fn(cfg, ctx);
      for (const j of jobs) { if (!j.title || !j.company && j.type !== 'post') continue; if (isExcluded(j, cfg)) { summary[id].skipped = (summary[id].skipped || 0) + 1; continue; } const r = mergeJob(store, j, stamp); summary[id].fetched++; if (r === 'new') summary[id].new++; else summary[id].updated++; }
      anySuccess = true;
      log(`✓ ${name}: ${summary[id].fetched} (جديد ${summary[id].new})`);
      saveStore(store);
    } catch (e) { summary[id].error = e.message; log(`✗ ${name}: ${e.message}`); }
  }
  const hadErrors = Object.values(summary).some((s) => s.error);
  if (anySuccess && !hadErrors) store.meta.lastPull = stamp; // only advance the incremental window on a clean run
  store.meta.lastRun = stamp; store.meta.pulls = (store.meta.pulls || 0) + 1;
  saveStore(store);
  fs.appendFileSync(F.log, `[${stamp}] ${JSON.stringify(summary)}\n`);
  pull.summary = summary; pull.running = false; pull.finishedAt = iso(now());
  log('انتهى السحب.');
}

/* ---------------------------------------------------------------- HTTP server */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };
const send = (res, code, body, type = 'application/json; charset=utf-8') => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
const readBody = (req) => new Promise((ok) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch { ok({}); } }); });
const maskCfg = (c) => ({ ...c, apiKey: c.apiKey ? '••••' + c.apiKey.slice(-4) : '', hasKey: !!(c.apiKey || process.env.RAPIDAPI_KEY) });

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, fs.readFileSync(path.join(ROOT, 'index.html')), MIME['.html']);
    if (req.method === 'GET' && p === '/dashboard.html') return send(res, 200, fs.readFileSync(path.join(ROOT, 'dashboard.html')), MIME['.html']);
    if (req.method === 'GET' && p === '/dashboard.js') return send(res, 200, fs.readFileSync(path.join(ROOT, 'dashboard.js')), MIME['.js']);
    if (req.method === 'GET' && p === '/dashboard.css') return send(res, 200, fs.readFileSync(path.join(ROOT, 'dashboard.css')), MIME['.css']);
    if (req.method === 'GET' && p === '/chart.umd.min.js') return send(res, 200, fs.readFileSync(path.join(ROOT, 'chart.umd.min.js')), MIME['.js']);
    if (req.method === 'GET' && p === '/api/dashboard-stats') {
      const s = loadStore();
      const jobs = Object.values(s.jobs || {});
      const state = readJson(F.state, {});
      const quotaRaw = readJson(F.quota, {});
      const today = new Date().toLocaleDateString('en-CA');

      let todayPulled = 0;
      const jobsByCountry = {};
      const jobsBySource = {};
      const jobsByWorkMode = { remote: 0, hybrid: 0, onsite: 0, unknown: 0 };
      const pullsByDay = {};

      for (const j of jobs) {
        const seenDay = j.firstSeen ? new Date(j.firstSeen).toLocaleDateString('en-CA') : null;
        if (seenDay === today) todayPulled++;
        if (seenDay) pullsByDay[seenDay] = (pullsByDay[seenDay] || 0) + 1;

        const c = (j.country || '').trim() || 'غير محدد';
        jobsByCountry[c] = (jobsByCountry[c] || 0) + 1;

        const wm = j.workMode || 'unknown';
        jobsByWorkMode[wm] = (jobsByWorkMode[wm] || 0) + 1;

        for (const src of j.sources || []) {
          const sn = src.name || 'unknown';
          jobsBySource[sn] = (jobsBySource[sn] || 0) + 1;
        }
      }

      let hiddenJobs = 0, appliedJobs = 0, savedJobs = 0;
      for (const st of Object.values(state)) {
        if (st.status === 'hidden') hiddenJobs++;
        else if (st.status === 'applied') appliedJobs++;
        else if (st.status === 'saved') savedJobs++;
      }

      const sortedCountries = Object.fromEntries(
        Object.entries(jobsByCountry).sort((a, b) => b[1] - a[1]).slice(0, 12)
      );
      const sortedSources = Object.fromEntries(
        Object.entries(jobsBySource).sort((a, b) => b[1] - a[1])
      );
      const sortedDays = Object.fromEntries(
        Object.entries(pullsByDay).sort((a, b) => a[0].localeCompare(b[0])).slice(-14)
      );

      const quota = {};
      for (const [host, q] of Object.entries(quotaRaw)) {
        const limit = Number(q.requestsLimit) || 0;
        const remaining = Number(q.requestsRemaining) || 0;
        const used = Math.max(0, limit - remaining);
        const label = host.replace('.p.rapidapi.com', '');
        quota[label] = { limit, used, remaining };
      }

      return send(res, 200, {
        totalJobs: jobs.length,
        activeJobs: Math.max(0, jobs.length - hiddenJobs),
        todayPulled,
        appliedJobs,
        savedJobs,
        hiddenJobs,
        jobsByCountry: sortedCountries,
        jobsBySource: sortedSources,
        jobsByWorkMode,
        pullsByDay: sortedDays,
        quota,
        lastPull: s.meta && s.meta.lastPull || null,
        totalPulls: s.meta && s.meta.pulls || 0,
      });
    }
    if (req.method === 'GET' && p === '/data/jobs.js') return send(res, 200, fs.existsSync(F.jobsJs) ? fs.readFileSync(F.jobsJs) : 'window.JOB_HUB={meta:{},jobs:[]};', MIME['.js']);
    if (req.method === 'GET' && p === '/api/ping') return send(res, 200, { ok: true });
    if (req.method === 'GET' && p === '/api/jobs') { const s = loadStore(); const cv = runtimeCvProfiles(); return send(res, 200, { meta: { ...s.meta, titles: loadConfig().search.titles, profile: cv.legacy, cvProfiles: cv.uploaded, cvs: cv.summaries, quota: readJson(F.quota, {}) }, jobs: Object.values(s.jobs) }); }
    if (req.method === 'GET' && p === '/api/cvs') return send(res, 200, runtimeCvProfiles().summaries);
    if (req.method === 'POST' && p === '/api/cvs') {
      const contentType = req.headers['content-type'] || '';
      const parts = parseMultipart(await readRawBody(req), contentType);
      if (!parts.length) return send(res, 400, { error: 'لم يتم اختيار ملف CV.' });
      const cvs = readCvs(); const results = [];
      for (const part of parts) {
        const original = safeFileName(part.filename); const extension = path.extname(original).toLowerCase();
        try {
          if (!CV_EXTENSIONS.has(extension)) throw new Error('مسموح برفع PDF أو DOCX فقط.');
          if (!part.data.length || part.data.length > CV_MAX_BYTES) throw new Error('حجم الملف يجب أن يكون بين 1 بايت و15MB.');
          if (extension === '.pdf' && part.data.slice(0, 5).toString() !== '%PDF-') throw new Error('الملف ليس PDF صالحًا.');
          if (extension === '.docx' && part.data.slice(0, 2).toString('binary') !== 'PK') throw new Error('الملف ليس DOCX صالحًا.');
          const text = String(await extractCvText(part.data, extension)).replace(/\u0000/g, ' ').trim();
          if (text.length < 40) throw new Error('تعذر استخراج نص كافٍ من الملف. ارفعي PDF نصيًا وليس صورة ممسوحة.');
          const id = crypto.randomUUID(); const storedName = id + extension;
          fs.writeFileSync(path.join(CV_FILES, storedName), part.data);
          const item = { id, filename: original, extension, storedName, size: part.data.length, uploadedAt: iso(now()), textLength: text.length, status: 'ready', text, profile: profileFromText(text, original, id) };
          cvs.push(item); results.push({ ok: true, cv: cvMeta(item) });
        } catch (e) { results.push({ ok: false, filename: original, error: e.message }); }
      }
      saveCvs(cvs); return send(res, 200, { results, cvs: cvs.map(cvMeta) });
    }
    if (req.method === 'DELETE' && p.startsWith('/api/cvs/')) {
      const id = decodeURIComponent(p.slice('/api/cvs/'.length)); const cvs = readCvs(); const item = cvs.find((x) => x.id === id);
      if (!item) return send(res, 404, { error: 'السيرة غير موجودة.' });
      if (item.storedName) { try { fs.unlinkSync(path.join(CV_FILES, item.storedName)); } catch {} }
      saveCvs(cvs.filter((x) => x.id !== id)); return send(res, 200, { ok: true, cvs: readCvs().map(cvMeta) });
    }
    if (p === '/api/state') {
      if (req.method === 'GET') return send(res, 200, readJson(F.state, {}));
    }
    if (req.method === 'PATCH' && p.startsWith('/api/state/')) {
      const key = decodeURIComponent(p.slice('/api/state/'.length));
      const body = await readBody(req); const st = readJson(F.state, {});
      st[key] = { ...(st[key] || {}), ...body, updatedAt: iso(now()) };
      if (!st[key].status && !st[key].note && !st[key].starred && !st[key].seen) delete st[key];
      writeJson(F.state, st); return send(res, 200, st[key] || {});
    }
    if (p === '/api/config') {
      if (req.method === 'GET') return send(res, 200, maskCfg(loadConfig()));
      if (req.method === 'PUT') {
        const body = await readBody(req); const cur = loadConfig();
        if (typeof body.apiKey === 'string' && body.apiKey.startsWith('••••')) delete body.apiKey;
        const next = deepMerge(cur, body);
        for (const k of ['titles']) if (body.search && Array.isArray(body.search[k])) next.search[k] = body.search[k];
        if (body.search && Array.isArray(body.search.locations)) next.search.locations = body.search.locations;
        if (body.search && Array.isArray(body.search.jsearchGroups)) next.search.jsearchGroups = body.search.jsearchGroups;
        if (body.exclude && Array.isArray(body.exclude.countries)) next.exclude = { countries: body.exclude.countries };
        if (Array.isArray(body.postsWatchlist)) next.postsWatchlist = body.postsWatchlist;
        if (Array.isArray(body.postsKeywords)) next.postsKeywords = body.postsKeywords;
        saveConfig(next); saveStore(loadStore()); return send(res, 200, maskCfg(next));
      }
    }
    if (req.method === 'GET' && p === '/api/estimate') return send(res, 200, { estimate: estimate(), quota: readJson(F.quota, {}) });
    if (p === '/api/pull') {
      if (req.method === 'GET') return send(res, 200, { ...pull, quota: readJson(F.quota, {}) });
      if (req.method === 'POST') {
        if (pull.running) return send(res, 409, { error: 'السحب شغال بالفعل' });
        const body = await readBody(req); runPull(body.only).catch((e) => { pull.running = false; pull.log.push('خطأ: ' + e.message); });
        return send(res, 202, { started: true });
      }
    }
    if (req.method === 'POST' && p === '/api/glassdoor-details') {
      const { key } = await readBody(req); const store = loadStore(); const j = store.jobs[key];
      if (!j) return send(res, 404, { error: 'not found' });
      const s = (j.sources || []).find((x) => x.name === 'glassdoor');
      if (!s) return send(res, 400, { error: 'ليست من Glassdoor' });
      const det = await glassdoorDetails(j, s, { log() {} });
      Object.assign(j, { description: det.description || j.description, emails: [...new Set([...(j.emails || []), ...det.emails])], companyWebsite: det.companyWebsite || j.companyWebsite, hq: det.hq || j.hq });
      if (det.workMode !== 'unknown') j.workMode = det.workMode;
      j.links = [...det.links, ...(j.links || []).filter((l) => !det.links.some((d) => d.url === l.url))];
      saveStore(store); return send(res, 200, j);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) { send(res, 500, { error: e.message }); }
});

const cfg0 = loadConfig();
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.log(`Job Hub شغال بالفعل على http://localhost:${cfg0.port}`); if (process.argv.includes('--open')) openBrowser(); process.exit(0); }
  throw e;
});
function openBrowser() { const url = `http://localhost:${cfg0.port}`; exec(process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`); }
server.listen(cfg0.port, '127.0.0.1', () => {
  saveStore(loadStore());
  console.log(`Job Hub  →  http://localhost:${cfg0.port}   (Ctrl+C للإيقاف)`);
  if (process.argv.includes('--open')) openBrowser();
});
