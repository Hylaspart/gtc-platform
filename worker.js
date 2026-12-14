/**
 * Global Talent Club platform API, version 8 (Cloudflare Worker)
 *
 * Public (no sign-in, limited per IP per day)
 *   GET  /health     which services are switched on
 *   POST /linkedin   {url} reads a public LinkedIn profile through Apify
 *   POST /profile    {linkedin, cvText, links} merges LinkedIn and CV into one profile (Claude)
 *   POST /match      {profile} member comparison, only if MATCH_API is set
 *
 * Signed in with Google
 *   POST /case/load      the user's current case
 *   POST /case/save      {data, fresh} saves the case (fresh = start a new case)
 *   POST /case/submit    {times, phone} asks for a call
 *   POST /research       web research about the user (Claude + web search), saved to the case
 *   POST /gaps           evidence the CV suggests the user may have
 *   POST /referee        {url, relation, since, topic, others} reads and checks a referee's profile
 *   POST /meta           {url} title, site and date of a web page
 *   POST /upload         raw file body, headers X-File-Name (URI-encoded), Content-Type
 *   POST /file           {id} downloads one of the user's files
 *
 * Admins (emails in ADMIN_EMAILS)
 *   POST /admin/cases    list of cases
 *   POST /admin/case     {id} one case
 *   POST /admin/status   {id, status} pipeline status
 *   POST /admin/file     {id} any file
 *
 * Bindings (Worker > Settings > Bindings)
 *   DB        D1 database. Required. Tables are created on first use.
 *   FILES     R2 bucket, optional. Used for uploads if present.
 *   FILES_KV  KV namespace, optional. Used for uploads if there is no R2 bucket.
 *
 * Variables and secrets (Worker > Settings > Variables and Secrets)
 *   APIFY_TOKEN        Secret. Apify API token, for LinkedIn.
 *   ANTHROPIC_API_KEY  Secret. Claude API key, for the profile merge, research and checks.
 *   GOOGLE_CLIENT_ID   Text. Google OAuth Client ID.
 *   ALLOWED_ORIGINS    Text. Comma-separated sites allowed to call this Worker.
 *   ADMIN_EMAILS       Text. Comma-separated Google emails that can open the adviser view.
 *   MATCH_API          Text, optional. URL of the member-match service.
 *   AI_MODEL_DEFAULT, AI_MODEL_QUICK, AI_MODEL_RESEARCH, APIFY_ACTOR   Text, optional.
 *
 * Keys never leave Cloudflare. Prompts are built here, never taken from the page.
 */

const DEFAULT_ORIGINS = 'https://hylaspart.github.io';
const DEFAULT_ACTOR = 'harvestapi~linkedin-profile-scraper';
const MONTHS = {jan:1, feb:2, mar:3, apr:4, may:5, jun:6, jul:7, aug:8, sep:9, oct:10, nov:11, dec:12,
  'янв':1, 'фев':2, 'мар':3, 'апр':4, 'май':5, 'мая':5, 'июн':6, 'июл':7, 'авг':8, 'сен':9, 'окт':10, 'ноя':11, 'дек':12};
const LIMITS = {linkedin: 25, profile: 20, match: 40, research: 4, gaps: 10, referee: 20, meta: 80, upload: 60, prefill: 40};
const MAX_FILE = 10 * 1024 * 1024;
const FILE_TYPES = /^(application\/pdf|image\/(png|jpe?g|webp|gif)|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|application\/msword|text\/plain)$/i;
const CRITERIA = ['mandatory', 'opt1', 'opt2', 'opt3', 'opt4', 'opt5', 'business', 'none'];

const memCache = new Map();
const tokenCache = new Map();
let schemaReady = false;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
    const okOrigin = allowed.includes('*') || allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin && origin ? origin : allowed[0] || '',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-File-Name',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers: cors});
    if (origin && !okOrigin) return json({error: 'origin_not_allowed'}, 403, cors);

    const path = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/' || path === '/health') {
        return json({ok: true, version: 8, linkedin: !!env.APIFY_TOKEN, ai: !!env.ANTHROPIC_API_KEY, auth: !!env.GOOGLE_CLIENT_ID,
          db: !!env.DB, files: env.FILES ? 'r2' : env.FILES_KV ? 'kv' : null, match: !!env.MATCH_API}, 200, cors);
      }
      if (path === '/timings') {
        // Average time each step takes, so the page can show an honest countdown.
        await ensureSchema(env);
        const r = await env.DB.prepare("SELECT k, n FROM usage WHERE k LIKE 'avg:%'").all();
        const out = {};
        for (const row of r.results || []) out[String(row.k).slice(4)] = row.n;
        return json(out, 200, {...cors, 'Cache-Control': 'public, max-age=300'});
      }
      if (request.method !== 'POST') return json({error: 'method_not_allowed'}, 405, cors);
      await ensureSchema(env);
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

      // Public routes
      if (path === '/linkedin' || path === '/profile' || path === '/match') {
        await limit(env, path.slice(1) + ':ip:' + ip, LIMITS[path.slice(1)]);
        const body = await request.json().catch(() => ({}));
        if (path === '/linkedin') return json(await timed(env, ctx, 'linkedin', () => linkedin(body, env), 1500), 200, cors);
        if (path === '/profile') return json(await timed(env, ctx, 'profile', () => profile(body, env)), 200, cors);
        return json(await match(body, env), 200, cors);
      }

      // Signed-in routes
      if (!env.GOOGLE_CLIENT_ID) throw fail('not_configured', 503, 'GOOGLE_CLIENT_ID is not set');
      const user = await verifyGoogle(request, env);
      if (!user) return json({error: 'auth_required'}, 401, cors);

      if (path === '/upload') return json(await upload(request, env, user), 200, cors);
      if (path === '/file' || path === '/admin/file') {
        const body = await request.json().catch(() => ({}));
        return await download(body, env, user, path === '/admin/file', cors);
      }
      const body = await request.json().catch(() => ({}));
      switch (path) {
        case '/case/load': return json({case: caseOut(await getCase(env, user))}, 200, cors);
        case '/case/save': return json(await saveCase(env, user, body), 200, cors);
        case '/case/submit': return json(await submitCase(env, user, body), 200, cors);
        case '/research': await limit(env, 'research:' + user.sub, LIMITS.research); return json(await timed(env, ctx, 'research', () => research(env, user)), 200, cors);
        case '/gaps': await limit(env, 'gaps:' + user.sub, LIMITS.gaps); return json(await timed(env, ctx, 'gaps', () => gaps(env, user)), 200, cors);
        case '/referee': await limit(env, 'referee:' + user.sub, LIMITS.referee); return json(await timed(env, ctx, 'referee', () => referee(env, user, body)), 200, cors);
        case '/referee/prefill': await limit(env, 'prefill:' + user.sub, LIMITS.prefill); return json(await timed(env, ctx, 'prefill', () => refPrefill(env, user, body)), 200, cors);
        case '/meta': await limit(env, 'meta:' + user.sub, LIMITS.meta); return json(await meta(body), 200, cors);
        case '/admin/cases': admin(env, user); return json(await adminCases(env), 200, cors);
        case '/admin/case': admin(env, user); return json(await adminCase(env, body), 200, cors);
        case '/admin/status': admin(env, user); return json(await adminStatus(env, body), 200, cors);
      }
      return json({error: 'not_found'}, 404, cors);
    } catch (e) {
      const status = e && e.status || 500;
      return json({error: e && e.code || 'server_error', detail: String(e && e.message || e).slice(0, 300)}, status, cors);
    }
  }
};

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {status, headers: {...headers, 'Content-Type': 'application/json; charset=utf-8'}});
}
function fail(code, status, message) { const e = new Error(message || code); e.code = code; e.status = status; return e; }
const today = () => new Date().toISOString().slice(0, 10);

/* ---------- Database ---------- */
async function ensureSchema(env) {
  if (schemaReady) return;
  if (!env.DB) throw fail('not_configured', 503, 'The D1 database binding DB is missing');
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS cases (id TEXT PRIMARY KEY, number TEXT, user_sub TEXT, email TEXT, name TEXT, status TEXT, created_at INTEGER, updated_at INTEGER, data TEXT)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS cases_user ON cases(user_sub, updated_at)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, case_id TEXT, user_sub TEXT, name TEXT, type TEXT, size INTEGER, created_at INTEGER)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS usage (k TEXT PRIMARY KEY, n INTEGER)')
  ]);
  schemaReady = true;
}

// Runs a step and keeps a running average of how long it takes (newest run counts 30%).
async function timed(env, ctx, task, fn, minMs = 0) {
  const t0 = Date.now();
  const out = await fn();
  const ms = Date.now() - t0;
  if (ms >= minMs) {
    const p = env.DB.prepare('INSERT INTO usage (k, n) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET n = CAST(n * 0.7 + ? * 0.3 AS INTEGER)')
      .bind('avg:' + task, ms, ms).run().catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
  }
  return out;
}

async function limit(env, key, max) {
  const row = await env.DB.prepare('INSERT INTO usage (k, n) VALUES (?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n').bind(key + ':' + today()).first();
  if (row && row.n > max) throw fail('rate_limited', 429, 'Daily limit reached. Please try again tomorrow.');
}

async function getCase(env, user) {
  return env.DB.prepare('SELECT * FROM cases WHERE user_sub = ? ORDER BY updated_at DESC LIMIT 1').bind(user.sub).first();
}
function caseOut(row) {
  if (!row) return null;
  let data = {};
  try { data = JSON.parse(row.data || '{}'); } catch (e) {}
  return {id: row.id, number: row.number, status: row.status, name: row.name, email: row.email, createdAt: row.created_at, updatedAt: row.updated_at, data};
}
async function writeData(env, id, data) {
  await env.DB.prepare('UPDATE cases SET data = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(data), Date.now(), id).run();
}

async function saveCase(env, user, body) {
  const data = body && typeof body.data === 'object' && body.data ? body.data : {};
  // Server-written parts are kept from the stored case, not taken from the page
  const s = JSON.stringify(data);
  if (s.length > 900000) throw fail('too_large', 413, 'The case is too large to save');
  const now = Date.now();
  const name = String(data.profile && data.profile.name || user.name || '').slice(0, 120);
  let row = body.fresh ? null : await getCase(env, user);
  if (!row) {
    const id = crypto.randomUUID();
    const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM cases').first();
    const number = 'GT-' + String(1001 + Number(cnt && cnt.c || 0));
    await env.DB.prepare('INSERT INTO cases (id, number, user_sub, email, name, status, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, number, user.sub, user.email || '', name, 'draft', now, now, s).run();
    return {id, number, status: 'draft', updatedAt: now};
  }
  let stored = {};
  try { stored = JSON.parse(row.data || '{}'); } catch (e) {}
  if (stored.research && !data.research) data.research = stored.research;
  if (stored.submitted) data.submitted = stored.submitted;
  await env.DB.prepare('UPDATE cases SET data = ?, name = ?, email = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(data), name, user.email || '', now, row.id).run();
  return {id: row.id, number: row.number, status: row.status, updatedAt: now};
}

async function submitCase(env, user, body) {
  const row = await getCase(env, user);
  if (!row) throw fail('no_case', 400, 'Nothing to submit yet');
  const c = caseOut(row);
  c.data.submitted = {at: Date.now(), times: String(body.times || '').slice(0, 60), phone: String(body.phone || '').slice(0, 40), note: String(body.note || '').slice(0, 500)};
  await env.DB.prepare('UPDATE cases SET data = ?, status = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(c.data), 'call_requested', Date.now(), row.id).run();
  return {ok: true, number: row.number, status: 'call_requested'};
}

/* ---------- Admin ---------- */
function admin(env, user) {
  const list = String(env.ADMIN_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  if (!user.email || !list.includes(String(user.email).toLowerCase())) throw fail('forbidden', 403, 'This account is not an adviser account');
}
async function adminCases(env) {
  const r = await env.DB.prepare('SELECT id, number, name, email, status, created_at, updated_at, data FROM cases ORDER BY updated_at DESC LIMIT 300').all();
  return {cases: (r.results || []).map(row => {
    const c = caseOut(row), d = c.data || {};
    const ev = (d.finds || []).filter(f => f.decision === 'me').length + (d.uploads || []).length;
    return {id: c.id, number: c.number, name: c.name, email: c.email, status: c.status, createdAt: c.createdAt, updatedAt: c.updatedAt,
      step: d.step || '', track: d.profile && d.profile.track || '', evidence: ev, referees: (d.referees || []).length};
  })};
}
async function adminCase(env, body) {
  const row = await env.DB.prepare('SELECT * FROM cases WHERE id = ?').bind(String(body.id || '')).first();
  if (!row) throw fail('not_found', 404, 'Case not found');
  const files = await env.DB.prepare('SELECT id, name, type, size, created_at FROM files WHERE case_id = ?').bind(row.id).all();
  return {case: caseOut(row), files: files.results || []};
}
async function adminStatus(env, body) {
  const ok = ['draft', 'call_requested', 'call_booked', 'with_adviser', 'not_a_fit', 'closed'];
  if (!ok.includes(body.status)) throw fail('bad_status', 400);
  await env.DB.prepare('UPDATE cases SET status = ?, updated_at = ? WHERE id = ?').bind(body.status, Date.now(), String(body.id || '')).run();
  return {ok: true};
}

/* ---------- Files ---------- */
async function upload(request, env, user) {
  await limit(env, 'upload:' + user.sub, LIMITS.upload);
  if (!env.FILES && !env.FILES_KV) throw fail('not_configured', 503, 'No file storage is bound (FILES or FILES_KV)');
  const row = await getCase(env, user);
  if (!row) throw fail('no_case', 400, 'Save the case before uploading');
  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim();
  const size = Number(request.headers.get('Content-Length') || 0);
  let name = 'file';
  try { name = decodeURIComponent(request.headers.get('X-File-Name') || 'file'); } catch (e) {}
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 160) || 'file';
  if (!FILE_TYPES.test(type)) throw fail('bad_type', 415, 'Use PDF, an image, Word or plain text');
  if (!size || size > MAX_FILE) throw fail('too_large', 413, 'Files must be under 10 MB');
  const id = crypto.randomUUID();
  const key = row.id + '/' + id;
  if (env.FILES) await env.FILES.put(key, request.body, {httpMetadata: {contentType: type}});
  else await env.FILES_KV.put(key, request.body, {metadata: {type, name}});
  await env.DB.prepare('INSERT INTO files (id, case_id, user_sub, name, type, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, row.id, user.sub, name, type, size, Date.now()).run();
  return {id, name, type, size};
}
async function download(body, env, user, asAdmin, cors) {
  if (asAdmin) admin(env, user);
  const f = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(String(body.id || '')).first();
  if (!f || (!asAdmin && f.user_sub !== user.sub)) throw fail('not_found', 404, 'File not found');
  const key = f.case_id + '/' + f.id;
  let stream = null;
  if (env.FILES) { const o = await env.FILES.get(key); stream = o && o.body; }
  else if (env.FILES_KV) stream = await env.FILES_KV.get(key, {type: 'stream'});
  if (!stream) throw fail('not_found', 404, 'File not found in storage');
  return new Response(stream, {status: 200, headers: {...cors, 'Content-Type': f.type || 'application/octet-stream',
    'Content-Disposition': 'inline; filename="' + encodeURIComponent(f.name) + '"', 'Cache-Control': 'private, no-store'}});
}

/* ---------- Claude ---------- */
async function callClaude(env, payload) {
  if (!env.ANTHROPIC_API_KEY) throw fail('not_configured', 503, 'ANTHROPIC_API_KEY is not set');
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json'},
      body: JSON.stringify(payload)
    });
    if ((r.status === 529 || r.status === 500) && attempt === 0) { await new Promise(res => setTimeout(res, 1500)); continue; }
    if (r.status === 429) throw fail('ai_busy', 429, 'The AI service is busy. Try again in a minute.');
    if (!r.ok) throw fail('ai_error', 502, 'Claude API returned ' + r.status + ': ' + (await r.text()).slice(0, 200));
    return r.json();
  }
  throw fail('ai_error', 502, 'Claude API is unavailable');
}
function textOf(d) { return (d.content || []).filter(c => c.type === 'text').map(c => c.text).join(''); }
function parseJson(text) {
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a < 0 || b <= a) throw fail('invalid_json', 502, 'The AI answer could not be read');
  try { return JSON.parse(text.slice(a, b + 1)); } catch (e) { throw fail('invalid_json', 502, 'The AI answer could not be read'); }
}
async function askJson(env, system, prompt, opts = {}) {
  const model = opts.quick ? (env.AI_MODEL_QUICK || 'claude-haiku-5-5') : (env.AI_MODEL_DEFAULT || 'claude-sonnet-5-5');
  const base = {model, max_tokens: opts.max || 3000, system, messages: [{role: 'user', content: prompt}]};
  // With a schema: first ask for structured JSON output; if the model does not take it, offer an answer tool.
  const modes = opts.schema ? ['format', 'tool'] : ['text'];
  let d = null, lastErr = null;
  for (let m = 0; m < modes.length; m++) {
    const payload = {...base};
    if (modes[m] === 'format') payload.output_config = {format: {type: 'json_schema', schema: opts.schema}};
    if (modes[m] === 'tool') {
      payload.system = system + '\nGive your answer by calling the "answer" tool.';
      payload.tools = [{name: 'answer', description: 'Give the answer in this structure.', input_schema: opts.schema}];
      payload.tool_choice = {type: 'auto'};
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try { d = await callClaude(env, payload); } catch (e) {
        lastErr = e;
        if (/returned 400/.test(e.message || '') && m < modes.length - 1) { console.log('askJson mode refused', modes[m], String(e.message).slice(0, 300)); break; }
        throw e;
      }
      const tool = (d.content || []).find(c => c.type === 'tool_use' && c.input && typeof c.input === 'object');
      if (tool) return tool.input;
      try { return parseJson(textOf(d)); } catch (e) {
        console.log('askJson unreadable', JSON.stringify({model, mode: modes[m], stop: d.stop_reason, types: (d.content || []).map(c => c.type), text: textOf(d).slice(0, 600)}));
        if (d.stop_reason === 'max_tokens') payload.max_tokens = Math.min(payload.max_tokens * 2, 8000);
      }
    }
    lastErr = null; // refused or unreadable twice: try the next mode
  }
  throw fail('invalid_json', 502, 'The AI answer could not be read (' + (d && d.stop_reason || 'no reason') + '). Try again.');
}
const S_STR = {type: 'string'}, S_LIST = {type: 'array', items: {type: 'string'}};
const GAPS_SCHEMA = {type: 'object', properties: {suggestions: {type: 'array', items: {type: 'object', properties: {
  criterion: {type: 'string', enum: ['mandatory', 'opt1', 'opt2', 'opt3', 'opt4', 'opt5', 'business']}, title: S_STR, why: S_STR, examples: S_STR},
  required: ['criterion', 'title', 'why'], additionalProperties: false}}}, required: ['suggestions'], additionalProperties: false};
const BLOCKERS = ['reports_to_applicant', 'family', 'same_org_as_other', 'consultancy_now', 'known_under_12_months'];
const REFEREE_SCHEMA = {type: 'object', properties: {
  name: S_STR, headline: S_STR, currentRole: S_STR, company: S_STR,
  peakRole: {type: 'string', description: 'Most senior role in the last 10 years, with company and years'},
  companyType: {type: 'string', enum: ['product', 'service', 'non_tech', 'unknown']},
  overlap: {type: 'string', description: 'Shared employers or projects with the applicant, with dates, or empty'},
  standing: {type: 'array', items: S_STR, description: 'Public signals of expertise shown in the profile: publications, talks, open source, awards, senior titles'},
  blockers: {type: 'array', items: {type: 'object', properties: {code: {type: 'string', enum: BLOCKERS}, detail: S_STR}, required: ['code', 'detail'], additionalProperties: false}},
  needsChecking: {type: 'array', items: S_STR}, looksFine: {type: 'array', items: S_STR}},
  required: ['name', 'currentRole', 'company', 'peakRole', 'companyType', 'blockers', 'needsChecking', 'looksFine'], additionalProperties: false};
function normUrl(u) {
  try {
    const x = new URL(String(u).trim());
    x.hash = '';
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'ref', 'fbclid', 'gclid'].forEach(k => x.searchParams.delete(k));
    return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '') + (x.search || '')).toLowerCase();
  } catch (e) { return ''; }
}
async function claudeSearch(env, system, prompt, maxUses) {
  const model = env.AI_MODEL_RESEARCH || env.AI_MODEL_DEFAULT || 'claude-sonnet-5-5';
  let messages = [{role: 'user', content: prompt}];
  const seen = new Set(), queries = [];
  let text = '';
  for (let i = 0; i < 6; i++) {
    const d = await callClaude(env, {model, max_tokens: 12000, system, messages,
      tools: [{type: 'web_search_20250305', name: 'web_search', max_uses: maxUses, blocked_domains: ['linkedin.com']}]});
    for (const c of d.content || []) {
      if (c.type === 'server_tool_use' && c.input && c.input.query) queries.push(String(c.input.query).slice(0, 200));
      if (c.type === 'web_search_tool_result' && Array.isArray(c.content)) c.content.forEach(r => { if (r && r.url) seen.add(normUrl(r.url)); });
      if (c.type === 'text' && Array.isArray(c.citations)) c.citations.forEach(ci => { if (ci && ci.url) seen.add(normUrl(ci.url)); });
    }
    if (d.stop_reason === 'pause_turn') { messages = [messages[0], {role: 'assistant', content: d.content}]; continue; }
    text = textOf(d);
    break;
  }
  return {text, seen, queries};
}

/* ---------- Profile merge ---------- */
const PROFILE_SYSTEM = `You turn a person's LinkedIn data and CV text into one structured profile for a UK Global Talent (digital technology) pre-check.
Rules: use only facts present in the inputs; never invent. Dates as YYYY-MM or YYYY.
"conflicts": only when BOTH a LinkedIn profile and a CV are given. List up to 3 facts on which they disagree that matter for the case (current role, role dates, years in tech). Keep the more detailed fact in the profile. With only one source, "conflicts" is empty.
"checks": up to 3 points in the profile worth confirming because they change the current role, years in tech or the track, for example no current role listed, or the About section claiming more years than the roles show. Each point is one short sentence. Ignore small things such as overlapping study dates or a job starting the year a degree ended.
A role is "current" only if it has no end date or the end date is in the future.
"productLed" is true when the employer sells its own digital product, platform or hardware as its main revenue; false for consultancies, agencies, outsourcing, banks or non-tech firms; null if unclear.
"yearsInTech" counts years working in digital technology, including founding, contracting and freelance. "track" is "talent" for 5 or more years, otherwise "promise".
"nameVariants" lists other spellings: Latin transliterations and the native-script form if the person is likely to have one. Keep it under 6.
Answer with JSON only.`;

async function profile(body, env) {
  const li = body && typeof body.linkedin === 'object' && body.linkedin ? body.linkedin : null;
  const cv = String(body && body.cvText || '').slice(0, 28000);
  const links = Array.isArray(body && body.links) ? body.links.map(String).filter(u => /^https?:\/\//i.test(u)).slice(0, 6) : [];
  if (!li && cv.length < 200) throw fail('no_input', 400, 'Add a LinkedIn profile or a CV');
  const prompt = `Today is ${today()}.
LINKEDIN (JSON, may be empty):
${li ? JSON.stringify(trimProfile(li)).slice(0, 14000) : '{}'}

CV TEXT (may be empty):
${cv || '(none)'}

OTHER LINKS FROM THE USER:
${links.join('\n') || '(none)'}

Return this JSON:
{"name":"","nameVariants":[],"headline":"","location":"","summary":"two plain sentences",
"field":"digital_technology|other","yearsInTech":0,"track":"talent|promise","trackReason":"",
"roles":[{"title":"","company":"","start":"","end":"","current":false,"productLed":null,"seniority":"founder|executive|lead|individual"}],
"education":[{"school":"","degree":"","year":""}],
"handles":{"github":"","website":"","x":"","telegram":"","other":[]},
"products":[],"highlights":[],"talks":[],"publications":[],"awards":[],"conflicts":[],"checks":[]}`;
  const out = await askJson(env, PROFILE_SYSTEM, prompt, {max: 3500});
  out.sources = {linkedin: !!li, cv: cv.length >= 200, links};
  const list = a => (Array.isArray(a) ? a : []).map(x => String(x).trim().slice(0, 300)).filter(Boolean).slice(0, 3);
  out.conflicts = out.sources.linkedin && out.sources.cv ? list(out.conflicts) : [];
  out.checks = list(out.checks);
  return out;
}
function trimProfile(p) {
  return {name: p.name, headline: p.headline, location: p.location, about: String(p.about || '').slice(0, 1500), experience: (p.experience || []).slice(0, 15),
    education: p.education, honors: p.honors, publications: p.publications, certifications: (p.certifications || []).slice(0, 6), patents: p.patents,
    projects: p.projects, skills: (p.skills || []).slice(0, 15), languages: p.languages, url: p.url};
}

/* ---------- Member match (Andy's service) ---------- */
async function match(body, env) {
  if (!env.MATCH_API) return {available: false};
  const r = await fetch(env.MATCH_API, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({profile: body && body.profile || {}})});
  if (!r.ok) return {available: false, error: 'match_failed'};
  const d = await r.json().catch(() => ({}));
  const self = String(body && body.profile && body.profile.linkedinUrl || '').toLowerCase();
  const members = (Array.isArray(d.members) ? d.members : []).filter(m => !self || String(m.url || '').toLowerCase() !== self)
    .map(m => ({role: String(m.role || m.headline || '').slice(0, 200), employer: String(m.employer || '').slice(0, 120), city: String(m.city || m.location || '').slice(0, 80)}));
  return {available: true, count: members.length, members: members.slice(0, 8)};
}

/* ---------- Research ---------- */
const RESEARCH_SYSTEM = `You are the research step of a UK Global Talent (digital technology) pre-assessment platform.
You search the public web for ONE specific person, keep only items that are clearly about them, and file each item under the heading it would sit under.
You do not judge whether anything is strong enough, meets a criterion, or improves their chances. You describe what the item is and where it would be filed.
Never invent a URL, title or date: every item must come from a page you saw in your search results.
Namesakes are the main risk. An item is "strong" only if it shares the person's name AND at least one of: an employer, a product, a project, a handle or a role from the profile, in a matching period. "possible" if it shares the name and the field but nothing more specific. Drop anything weaker.
Headings: mandatory (recognition by others: press, talks, awards, judging, interviews), opt1 (innovation as a founder or senior executive of a product-led company), opt2 (innovation as an employee in a new digital field), opt3 (contribution outside work: open source, mentoring, community, teaching, meetups), opt4 (technical, commercial or entrepreneurial contributions: launches, revenue, growth, architecture), opt5 (research, papers, patents), business (company records, funding, accounts), none (about them but not useful).
Only the last five years count: the endorsing body looks for recognition in the last 5 years. Put an item in "leftOut" instead of "finds" when it is older than five years, when it is not about the person's digital technology work (sport, hobbies, personal life, a non-tech career), or when it is a job advert or a directory page that only lists the name. Give a short reason for each.`;

function fiveYearsAgo() { const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() - 5); return d.toISOString().slice(0, 10); }
// True when a date (YYYY, YYYY-MM or YYYY-MM-DD) is more than five years ago. A year on its own counts as the end of that year.
function olderThanFive(date) {
  const m = String(date || '').match(/^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/);
  if (!m) return false;
  const when = new Date(Date.UTC(+m[1], m[2] ? +m[2] - 1 : 11, m[3] ? +m[3] : 28));
  return when.toISOString().slice(0, 10) < fiveYearsAgo();
}
// Cut text at the end of a sentence instead of in the middle of a word.
function sentences(t, max) {
  t = String(t || '').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max), end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.'));
  return end > max * 0.4 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '') + '...';
}

function researchPrompt(p, links) {
  return `Today is ${today()}. Research this person.
PROFILE:
${JSON.stringify({name: p.name, nameVariants: p.nameVariants, headline: p.headline, location: p.location, roles: (p.roles || []).slice(0, 12),
  education: p.education, handles: p.handles, products: p.products, talks: p.talks, publications: p.publications, awards: p.awards}).slice(0, 9000)}
LINKS THE USER GAVE: ${(links || []).join(', ') || 'none'}

Search plan: combine the name (and its variants) with employers, products, handles and city. Look for press and trade media, conference and meetup talks, podcasts and video interviews, GitHub and open source, Product Hunt and app stores, company and funding news, Google Scholar, arXiv and patents, awards and jury lists, mentoring and accelerator pages. Search in English and in the main language of the countries the person worked in. Focus on the last five years (since ${fiveYearsAgo()}).

Return JSON only:
{"finds":[{"title":"","url":"","source":"site name","date":"YYYY-MM-DD or YYYY-MM or YYYY or empty","snippet":"one sentence in your own words, under 200 characters",
"type":"press|talk|podcast|video|code|product|company|funding|research|patent|award|judging|mentoring|community|other",
"match":"strong|possible","matchReason":"which profile facts it shares","criterion":"mandatory|opt1|opt2|opt3|opt4|opt5|business|none"}],
"leftOut":[{"title":"","url":"","source":"","date":"","reason":"older than five years|not about their tech work|job advert or directory listing"}],
"notes":"one or two short sentences, under 300 characters, on what you could and could not find"}
At most 25 finds, strongest first, and at most 10 leftOut items about this person (never namesakes). No duplicates of the same page.`;
}

async function research(env, user) {
  const row = await getCase(env, user);
  if (!row) throw fail('no_case', 400, 'Save the case first');
  const c = caseOut(row);
  const p = c.data.profile;
  if (!p || !p.name) throw fail('no_profile', 400, 'The profile is missing');
  const {text, seen, queries} = await claudeSearch(env, RESEARCH_SYSTEM, researchPrompt(p, c.data.input && c.data.input.links), 10);
  let out = {};
  try { out = parseJson(text); } catch (e) { out = {finds: [], notes: 'The research answer could not be read.'}; }
  const used = new Set();
  const verify = url => {
    const key = normUrl(url);
    if (!/^https?:\/\//i.test(url) || !key || used.has(key)) return null;
    const keyNoQuery = key.split('?')[0];
    if (!(seen.has(key) || [...seen].some(s => s.split('?')[0] === keyNoQuery))) return null;
    used.add(key);
    return key;
  };
  const kept = [], leftOut = [];
  (Array.isArray(out.finds) ? out.finds : []).forEach((f, i) => {
    const url = String(f && f.url || '').trim();
    if (!verify(url)) return;
    const item = {id: 'w' + Date.now().toString(36) + i, url, title: String(f.title || '').slice(0, 220), source: String(f.source || '').slice(0, 80),
      date: String(f.date || '').slice(0, 10), snippet: String(f.snippet || '').slice(0, 240), type: String(f.type || 'other').slice(0, 20),
      match: f.match === 'strong' ? 'strong' : 'possible', matchReason: String(f.matchReason || '').slice(0, 200),
      criterion: CRITERIA.includes(f.criterion) ? f.criterion : 'none', decision: null, origin: 'web'};
    // Enforced here too, so it never depends on the model alone.
    if (olderThanFive(item.date)) leftOut.push({...item, reason: 'Older than five years'});
    else if (item.criterion === 'none') leftOut.push({...item, reason: 'Not evidence for any of the criteria'});
    else kept.push(item);
  });
  (Array.isArray(out.leftOut) ? out.leftOut : []).forEach((f, i) => {
    const url = String(f && f.url || '').trim();
    if (!verify(url)) return;
    leftOut.push({id: 'x' + Date.now().toString(36) + i, url, title: String(f.title || '').slice(0, 220), source: String(f.source || '').slice(0, 80),
      date: String(f.date || '').slice(0, 10), snippet: '', type: 'other', match: 'strong', matchReason: '', criterion: 'none', decision: null, origin: 'web',
      reason: String(f.reason || 'Left out').slice(0, 120).replace(/^./, ch => ch.toUpperCase())});
  });
  const finds = kept.slice(0, 25);
  const result = {at: Date.now(), queries: queries.slice(0, 30), finds, leftOut: leftOut.slice(0, 15), notes: sentences(out.notes, 320)};
  c.data.research = result;
  await writeData(env, row.id, c.data);
  return result;
}

/* ---------- Gap prompts ---------- */
const GAPS_SYSTEM = `You help a person prepare evidence for a UK Global Talent (digital technology) endorsement application.
Given their profile and the evidence already filed, suggest documents they probably have, based only on facts in their profile (roles, companies, products, dates).
Each suggestion names a concrete document and says which profile fact suggests it. Do not judge strength or chances. Do not write any application text.
Headings: mandatory, opt1, opt2, opt3, opt4, opt5, business. Prefer headings with fewer than 2 documents. If the person was a founder or senior executive of a technology company in the last 5 years, include one "business" suggestion (sales by country or signed accounts).
Answer with JSON only.`;

async function gaps(env, user) {
  const row = await getCase(env, user);
  if (!row) throw fail('no_case', 400, 'Save the case first');
  const c = caseOut(row), d = c.data;
  if (!d.profile) throw fail('no_profile', 400, 'The profile is missing');
  const filed = {};
  (d.finds || []).filter(f => f.decision === 'me').concat(d.uploads || []).forEach(x => { (filed[x.criterion] = filed[x.criterion] || []).push(x.title); });
  const prompt = `Today is ${today()}.
PROFILE: ${JSON.stringify({track: d.profile.track, roles: d.profile.roles, products: d.profile.products, highlights: d.profile.highlights, talks: d.profile.talks, publications: d.profile.publications, awards: d.profile.awards}).slice(0, 8000)}
FILED SO FAR: ${JSON.stringify(filed).slice(0, 4000)}
Return JSON: {"suggestions":[{"criterion":"","title":"the document, for example: Seed round announcement for Acme (2023)","why":"the profile fact that suggests it","examples":"forms it could take"}]}
At most 8 suggestions.`;
  const out = await askJson(env, GAPS_SYSTEM, prompt, {quick: true, max: 3000, schema: GAPS_SCHEMA});
  const items = (Array.isArray(out.suggestions) ? out.suggestions : []).map((s, i) => ({
    id: 'g' + Date.now().toString(36) + i, criterion: CRITERIA.includes(s.criterion) ? s.criterion : 'opt4', title: String(s.title || '').slice(0, 200),
    why: String(s.why || '').slice(0, 240), examples: String(s.examples || '').slice(0, 200), answer: null
  })).filter(s => s.title).slice(0, 8);
  return {items};
}

/* ---------- Referee check ---------- */
const REFEREE_SYSTEM = `You screen a proposed referee for a letter of recommendation in a UK Global Talent (digital technology) application. This is a screen against the club's house rules, not a legal assessment, and you never say whether the application will succeed.
Official requirements (gov.uk): the writer is an established expert in digital technology, which the endorsing body judges, and has known the applicant's work for at least 12 months. Nothing else is official. Do not invent rules such as independence from the applicant.
House rules: senior (founder, C-level, VP, head of a function, partner at a technology investor) in the current role OR a role in the last 10 years; works at a product-led digital technology company; the three referees come from three different organisations; not family; not someone who reports to or works under the applicant.

How to judge:
- Use only the facts given. Never guess facts that are not there.
- LinkedIn rarely shows how two people know each other (investors, advisers, collaborators, clients). A link that is not visible goes under needsChecking, never under blockers.
- Seniority counts past roles too. Someone who was a CPO or Head of Product three years ago meets the seniority rule.
- A researcher's or engineer's standing often rests on publications, open source or talks rather than titles. If the profile shows such signals, put them under looksFine. If it shows none, put "confirm their standing (publications, talks, senior roles)" under needsChecking.
- A blank "can speak about" field is not a problem. Ignore it.
- If no other referees' companies are given, say nothing about the three-organisation rule.

blockers: only those the facts clearly show, each with a one-sentence detail:
- reports_to_applicant: works at a company the applicant founded or leads, in a role below the applicant, now or during the time they know each other.
- family: clearly a relative.
- same_org_as_other: current company is the same as another referee's current company.
- consultancy_now: current employer is a consultancy, agency, outsourcing firm or non-tech business. Past freelance or consulting work does not count.
- known_under_12_months: the facts clearly show they cannot have known the applicant's work for 12 months.
needsChecking: up to 4 short points, each saying what the applicant should confirm, for example how they know each other, a stated relation that does not match the profile, or standing that is not visible.
looksFine: up to 4 short points that are in order.
Plain, short sentences.`;

function monthsSince(ym) {
  const m = String(ym || '').match(/^(\d{4})-(\d{1,2})/);
  if (!m) return null;
  const now = new Date();
  return (now.getUTCFullYear() - Number(m[1])) * 12 + (now.getUTCMonth() + 1 - Number(m[2]));
}
const BLOCKER_TEXT = {
  reports_to_applicant: 'Appears to work under the applicant',
  family: 'Appears to be family',
  same_org_as_other: 'Same organisation as another referee',
  consultancy_now: 'Currently at a consultancy, agency or non-tech firm',
  known_under_12_months: 'Known for less than 12 months'
};

async function referee(env, user, body) {
  const row = await getCase(env, user);
  if (!row) throw fail('no_case', 400, 'Save the case first');
  const c = caseOut(row);
  const ref = await linkedin({url: body.url}, env);
  const applicant = c.data.profile || {};
  const others = (Array.isArray(body.others) ? body.others : []).map(x => String(x).slice(0, 120)).filter(Boolean).slice(0, 6);
  const prompt = `Today is ${today()}.
REFEREE (LinkedIn): ${JSON.stringify(trimProfile(ref)).slice(0, 9000)}
APPLICANT: ${JSON.stringify({name: applicant.name, roles: (applicant.roles || []).slice(0, 12)}).slice(0, 4000)}
WHAT THE APPLICANT SAYS: relation "${String(body.relation || 'not given').slice(0, 40)}", known since "${String(body.since || 'not given').slice(0, 20)}", can speak about "${String(body.topic || '').slice(0, 200)}"
OTHER REFEREES' CURRENT COMPANIES: ${others.length ? JSON.stringify(others) : 'none given yet'}`;
  const out = await askJson(env, REFEREE_SYSTEM, prompt, {max: 3000, schema: REFEREE_SCHEMA});
  const clip = (a, n) => (Array.isArray(a) ? a : []).map(x => String(x).slice(0, 300)).filter(Boolean).slice(0, n);
  let blockers = (Array.isArray(out.blockers) ? out.blockers : []).filter(b => b && BLOCKERS.includes(b.code))
    .map(b => ({code: b.code, detail: String(b.detail || BLOCKER_TEXT[b.code]).slice(0, 300)}));
  // Checks the server can do itself, so they never depend on the model.
  const months = monthsSince(body.since);
  if (months !== null && months < 12 && !blockers.some(b => b.code === 'known_under_12_months'))
    blockers.push({code: 'known_under_12_months', detail: `Known since ${body.since}, which is ${Math.max(months, 0)} months ago. The letter writer must have known the work for at least 12 months.`});
  const co = String(out.company || '').trim().toLowerCase();
  if (co && others.some(o => o.trim().toLowerCase() === co) && !blockers.some(b => b.code === 'same_org_as_other'))
    blockers.push({code: 'same_org_as_other', detail: `${out.company} is also another referee's company. The three letters should come from three organisations.`});
  if (!others.length) blockers = blockers.filter(b => b.code !== 'same_org_as_other');
  const needsChecking = clip(out.needsChecking, 4), looksFine = clip(out.looksFine, 4);
  const res = {
    name: String(out.name || ref.name || '').slice(0, 120), headline: String(out.headline || ref.headline || '').slice(0, 200),
    currentRole: String(out.currentRole || '').slice(0, 120), company: String(out.company || '').slice(0, 120),
    peakRole: String(out.peakRole || '').slice(0, 160), companyType: out.companyType || 'unknown',
    overlap: String(out.overlap || '').slice(0, 300), standing: clip(out.standing, 5),
    blockers, needsChecking, looksFine,
    verdict: blockers.length ? 'weak' : needsChecking.length ? 'check' : 'good'
  };
  res.reasons = blockers.map(b => b.detail).concat(needsChecking); // older pages read this
  res.url = ref.url;
  res.photo = ref.photo || '';
  res.checkedAt = Date.now();
  return res;
}
/* ---------- Referee pre-fill: how they know the applicant, and since when ---------- */
const RELATIONS = ['Manager', 'Co-founder', 'Colleague', 'Investor', 'Client', 'Collaborator', 'Board member', 'Other'];
const PREFILL_SCHEMA = {type: 'object', properties: {relation: {type: 'string', enum: [...RELATIONS, '']}, since: S_STR, basis: S_STR},
  required: ['relation', 'since', 'basis'], additionalProperties: false};
const PREFILL_SYSTEM = `You compare two LinkedIn profiles: an applicant's, and a person the applicant may ask for a recommendation letter (the referee). Work out how the referee most likely knows the applicant and since when, using only what the two profiles show.
relation, from the applicant's side:
- "Manager": the referee was the applicant's boss at a shared employer (a more senior title at the same company in the same period).
- "Co-founder": both are founders of the same company.
- "Colleague": any other shared employer. If the referee appears to have worked under the applicant, still use "Colleague" and say so in basis.
- "Investor": the referee works at a fund or invests as an angel and the applicant's company appears in their profile.
- "Client", "Collaborator" or "Board member": only when the profiles show that link.
- "Other": a shared school or another visible link.
- "": the profiles show no link.
since: the month (YYYY-MM) the shared period began, or "" if unknown. Never in the future.
basis: one short plain sentence on what you based it on, for example "Both at Splatica since Oct 2025: you as co-founder, them as researcher." If there is no visible link, say that nothing shared is visible on LinkedIn.`;

function normCo(v) {
  return String(v || '').toLowerCase()
    .replace(/\b(ltd|limited|llc|llp|inc|plc|gmbh|corp|corporation|company|co|group|holdings?|ooo|s\.?a|b\.?v)\b\.?/g, ' ')
    .replace(/[^a-z0-9Ѐ-ӿ]+/g, ' ').trim();
}
function ymIndex(v, isEnd) {
  const nowI = new Date().getUTCFullYear() * 12 + new Date().getUTCMonth();
  if (!v || /present|now|current/i.test(String(v))) return isEnd ? nowI : null;
  const m = String(v).match(/^(\d{4})(?:-(\d{1,2}))?/);
  if (!m) return isEnd ? nowI : null;
  return +m[1] * 12 + (m[2] ? +m[2] - 1 : isEnd ? 11 : 0);
}
const ymText = i => `${Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, '0')}`;
const monthName = ym => { const m = String(ym || '').match(/^(\d{4})-(\d{2})/); return m ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+m[2] - 1] + ' ' + m[1] : String(ym || ''); };
// Shared employers or schools with overlapping dates, found without the AI.
function sharedPeriods(appItems, refItems, field) {
  const out = [];
  for (const a of appItems || []) for (const b of refItems || []) {
    const na = normCo(a[field]), nb = normCo(b[field]);
    if (!na || !nb || (na !== nb && !(na.length > 3 && nb.length > 3 && (na.startsWith(nb + ' ') || nb.startsWith(na + ' '))))) continue;
    const s1 = ymIndex(a.start, false), s2 = ymIndex(b.start, false), e1 = ymIndex(a.end, true), e2 = ymIndex(b.end, true);
    if (s1 == null || s2 == null) continue;
    const from = Math.max(s1, s2), to = Math.min(e1, e2);
    if (from > to) continue;
    out.push({kind: field === 'school' ? 'school' : 'work', name: b[field], from: ymText(from), to: ymText(to), applicantTitle: a.title || a.degree || '', refereeTitle: b.title || b.degree || ''});
  }
  return out.sort((x, y) => x.from.localeCompare(y.from));
}
function prefillGuess(shared) {
  const w = shared.find(x => x.kind === 'work'), sc = shared.find(x => x.kind === 'school');
  if (w) {
    const senior = /\b(ceo|cto|cpo|coo|cfo|chief|head|vp|vice president|director|founder|partner|president)\b/i;
    const both = /founder/i.test(w.applicantTitle) && /founder/i.test(w.refereeTitle);
    const rel = both ? 'Co-founder' : senior.test(w.refereeTitle) && !senior.test(w.applicantTitle) ? 'Manager' : 'Colleague';
    return {relation: rel, since: w.from, basis: `Both at ${w.name} from ${monthName(w.from)}.`};
  }
  if (sc) return {relation: 'Other', since: sc.from, basis: `Both studied at ${sc.name} from ${monthName(sc.from)}.`};
  return {relation: '', since: '', basis: 'Nothing shared is visible on the two LinkedIn profiles.'};
}

async function refPrefill(env, user, body) {
  const row = await getCase(env, user);
  if (!row) throw fail('no_case', 400, 'Save the case first');
  const c = caseOut(row);
  const ref = await linkedin({url: body.url}, env);
  const li = c.data.li && Array.isArray(c.data.li.experience) && c.data.li.experience.length ? c.data.li : null;
  const p = c.data.profile || {};
  const appExp = li ? li.experience : (p.roles || []);
  const appEdu = (li && li.education) || (p.education || []).map(e => ({school: e.school, degree: e.degree, start: e.year, end: e.year}));
  const shared = sharedPeriods(appExp, ref.experience, 'company').concat(sharedPeriods(appEdu, ref.education, 'school'));
  let out = prefillGuess(shared);
  try {
    const prompt = `Today is ${today()}.
APPLICANT: ${JSON.stringify({name: p.name || (li && li.name), headline: p.headline || (li && li.headline), experience: appExp.slice(0, 15).map(x => ({title: x.title, company: x.company, start: x.start, end: x.end})), education: appEdu.slice(0, 6)}).slice(0, 6000)}
REFEREE: ${JSON.stringify({name: ref.name, headline: ref.headline, about: String(ref.about || '').slice(0, 600), experience: (ref.experience || []).slice(0, 15).map(x => ({title: x.title, company: x.company, start: x.start, end: x.end, description: String(x.description || '').slice(0, 200)})), education: (ref.education || []).slice(0, 6)}).slice(0, 7000)}
SHARED PERIODS FOUND BY MATCHING COMPANY AND SCHOOL NAMES: ${JSON.stringify(shared.slice(0, 6))}`;
    const ai = await askJson(env, PREFILL_SYSTEM, prompt, {quick: true, max: 800, schema: PREFILL_SCHEMA});
    if (ai && typeof ai === 'object') out = ai;
  } catch (e) { console.log('prefill ai failed', String(e && e.message || e).slice(0, 200)); }
  let relation = RELATIONS.includes(out.relation) ? out.relation : '';
  let since = String(out.since || '').trim();
  if (/^\d{4}$/.test(since)) since += '-01';
  const sm = since.match(/^(\d{4})-(\d{1,2})/);
  since = sm ? `${sm[1]}-${sm[2].padStart(2, '0')}` : '';
  if (since && ymIndex(since, false) > ymIndex('', true)) since = '';
  return {relation, since, basis: sentences(out.basis || '', 220), shared: shared.slice(0, 4), name: ref.name || '', headline: ref.headline || ''};
}

/* ---------- Google sign-in check ---------- */
async function verifyGoogle(request, env) {
  const m = (request.headers.get('Authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const tok = m[1].trim();
  const hit = tokenCache.get(tok);
  if (hit && hit.exp > Date.now()) return hit.user;
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(tok));
  if (!r.ok) return null;
  const p = await r.json().catch(() => null);
  if (!p || p.aud !== env.GOOGLE_CLIENT_ID) return null;
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(p.iss)) return null;
  const exp = Number(p.exp) * 1000;
  if (!exp || exp < Date.now()) return null;
  const user = {sub: p.sub, email: p.email, name: p.name || '', picture: p.picture || ''};
  if (tokenCache.size > 500) tokenCache.clear();
  tokenCache.set(tok, {exp, user});
  return user;
}

/* ---------- LinkedIn profile via Apify ---------- */
function liSlug(u) {
  const m = String(u || '').trim().match(/^(?:https?:\/\/)?(?:[a-z]{2,3}\.)?(?:www\.)?linkedin\.com\/in\/([^/?#\s]+)/i);
  if (!m) return '';
  try { return decodeURIComponent(m[1]).toLowerCase(); } catch (e) { return m[1].toLowerCase(); }
}

async function linkedin(body, env) {
  if (!env.APIFY_TOKEN) throw fail('not_configured', 503, 'APIFY_TOKEN is not set');
  const slug = liSlug(body && body.url);
  if (!slug) throw fail('bad_url', 400, 'Use a profile link like https://www.linkedin.com/in/name');
  const url = 'https://www.linkedin.com/in/' + encodeURIComponent(slug).replace(/%2D/gi, '-') + '/';

  const cached = memCache.get(slug);
  if (cached && Date.now() - cached.at < 7 * 864e5) return {...cached.data, cached: true};
  const cacheKey = new Request('https://gtc-cache.invalid/li/' + encodeURIComponent(slug));
  try {
    const hit = await caches.default.match(cacheKey);
    if (hit) { const d = await hit.json(); memCache.set(slug, {at: Date.now(), data: d}); return {...d, cached: true}; }
  } catch (e) {}

  const actor = env.APIFY_ACTOR || DEFAULT_ACTOR;
  const input = /^harvestapi[~/]/.test(actor)
    ? {profileScraperMode: 'Profile details no email ($4 per 1k)', queries: [url]}
    : {profileUrls: [url], urls: [url]};
  const api = `https://api.apify.com/v2/acts/${actor.replace('/', '~')}/run-sync-get-dataset-items?timeout=120&clean=true`;
  const r = await fetch(api, {method: 'POST', headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.APIFY_TOKEN}, body: JSON.stringify(input)});
  if (r.status === 401 || r.status === 403) throw fail('apify_auth', 502, 'Apify rejected the token');
  if (r.status === 402) throw fail('apify_credit', 502, 'Apify account is out of credit');
  if (r.status === 408) throw fail('timeout', 504, 'Apify took too long');
  if (!r.ok) throw fail('apify_error', 502, 'Apify returned ' + r.status + ': ' + (await r.text()).slice(0, 200));
  const items = await r.json().catch(() => []);
  const item = (Array.isArray(items) ? items : []).find(x => x && typeof x === 'object' && !x.error && (x.firstName || x.fullName || x.name || x.headline || x.experience || x.positions));
  if (!item) throw fail('not_found', 404, 'No public profile found at this link');

  const data = normalizeProfile(item, url);
  memCache.set(slug, {at: Date.now(), data});
  if (memCache.size > 300) memCache.delete(memCache.keys().next().value);
  try { await caches.default.put(cacheKey, new Response(JSON.stringify(data), {headers: {'Content-Type': 'application/json', 'Cache-Control': 'max-age=604800'}})); } catch (e) {}
  return data;
}

const get = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
function pick(o, ...paths) {
  for (const p of paths) {
    const v = get(o, p);
    if (v == null || v === '') continue;
    if (Array.isArray(v) && !v.length) continue;
    return v;
  }
  return undefined;
}
function txt(v, n = 300) {
  if (v == null) return '';
  if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim().slice(0, n);
  if (typeof v === 'number') return String(v);
  if (typeof v === 'object') return txt(v.text || v.name || v.title || v.linkedinText || v.default || v.full || '', n);
  return '';
}
function ym(d) {
  if (d == null || d === '') return '';
  if (typeof d === 'object') {
    const y = d.year || d.y;
    let m = d.month || d.m;
    if (typeof m === 'string' && !/^\d+$/.test(m)) m = MONTHS[m.slice(0, 3).toLowerCase()];
    if (y) return m ? `${y}-${String(m).padStart(2, '0')}` : String(y);
    if (d.text) return ym(d.text);
    return '';
  }
  const s = String(d).trim();
  if (/present|current|now|настоящ|по н\.?в/i.test(s)) return 'present';
  let m = s.match(/(\d{4})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;
  m = s.match(/([A-Za-zА-Яа-яё]{3})[A-Za-zА-Яа-яё]*\.?\s+(\d{4})/);
  if (m && MONTHS[m[1].toLowerCase()]) return `${m[2]}-${String(MONTHS[m[1].toLowerCase()]).padStart(2, '0')}`;
  m = s.match(/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[2]}-${m[1].padStart(2, '0')}`;
  m = s.match(/(\d{4})/);
  return m ? m[1] : '';
}
function range(e) {
  let start = ym(pick(e, 'startDate', 'start', 'starts_at', 'dateRange.start', 'timePeriod.startDate', 'date_from', 'from'));
  let end = ym(pick(e, 'endDate', 'end', 'ends_at', 'dateRange.end', 'timePeriod.endDate', 'date_to', 'to'));
  if (!start) {
    const s = txt(pick(e, 'caption', 'duration', 'period', 'dates', 'date', 'subtitle2'), 120);
    const parts = s.split(/\s+(?:-|\u2013|\u2014|to|по)\s+/);
    if (parts.length > 1) { start = ym(parts[0]); end = ym(parts[1].split('·')[0]); }
  }
  const current = end === 'present' || (!!start && !end && !!pick(e, 'isCurrent', 'current', 'is_current'));
  return {start, end: end === 'present' ? '' : end, current: current || end === 'present'};
}
function strList(v, n = 12) {
  if (!Array.isArray(v)) return [];
  return v.map(x => typeof x === 'string' ? x.trim() : txt(x && (x.name || x.title || x.skill || x.language), 80)).filter(Boolean).slice(0, n);
}
function list(v, fn, n = 15) { return Array.isArray(v) ? v.map(fn).filter(Boolean).slice(0, n) : []; }

function normalizeProfile(p, url) {
  const first = txt(pick(p, 'firstName', 'first_name'), 80), last = txt(pick(p, 'lastName', 'last_name'), 80);
  const name = txt(pick(p, 'fullName', 'full_name', 'name'), 120) || [first, last].filter(Boolean).join(' ');
  const loc = pick(p, 'location', 'addressWithCountry', 'geoLocationName', 'locationName', 'geo');
  const location = typeof loc === 'string' ? txt(loc, 120) : txt(pick(loc || {}, 'linkedinText', 'full', 'text', 'name'), 120);
  const countryCode = txt(pick(p, 'location.countryCode', 'location.parsed.countryCode', 'countryCode', 'country_code', 'geo.countryCode'), 4).toUpperCase();
  const photoRaw = pick(p, 'photo', 'profilePicture', 'profilePic', 'profilePictureUrl', 'pictureUrl', 'profile_pic_url', 'img', 'avatar');
  const photo = typeof photoRaw === 'string' ? photoRaw : txt(pick(photoRaw || {}, 'url', 'src'), 600);

  // Experience: flat list, or grouped by company with nested positions
  const expRaw = pick(p, 'experience', 'experiences', 'positions', 'position', 'workExperience') || [];
  const experience = [];
  (Array.isArray(expRaw) ? expRaw : []).forEach(e => {
    if (!e || typeof e !== 'object') return;
    const company = txt(pick(e, 'companyName', 'company', 'company_name', 'organization', 'companyName.text', 'subtitle'), 120).split(' · ')[0];
    const companyUrl = txt(pick(e, 'companyLinkedinUrl', 'companyUrl', 'company_linkedin_url', 'companyLink', 'company.url'), 300);
    const companyId = txt(pick(e, 'companyId', 'company_id', 'companyUrn', 'company.id'), 60);
    const nested = pick(e, 'positions', 'roles', 'subComponents', 'role_positions');
    if (Array.isArray(nested) && nested.length && !pick(e, 'position', 'title', 'jobTitle')) {
      nested.forEach(n => experience.push({title: txt(pick(n, 'position', 'title', 'jobTitle'), 120), company, companyUrl, companyId, location: txt(pick(n, 'location'), 100), ...range(n), description: txt(pick(n, 'description'), 400)}));
      return;
    }
    experience.push({title: txt(pick(e, 'position', 'title', 'jobTitle', 'role'), 120), company, companyUrl, companyId, location: txt(pick(e, 'location', 'locationName'), 100), ...range(e), description: txt(pick(e, 'description', 'summary'), 400)});
  });

  const education = list(pick(p, 'education', 'educations', 'schools'), e => {
    const school = txt(pick(e, 'schoolName', 'school', 'title', 'institution', 'name'), 140);
    if (!school) return null;
    return {school, degree: txt(pick(e, 'degree', 'degreeName', 'degree_name', 'subtitle'), 140), field: txt(pick(e, 'fieldOfStudy', 'field_of_study', 'field'), 140), ...range(e)};
  });
  const honors = list(pick(p, 'honorsAndAwards', 'honors', 'awards', 'honors_and_awards', 'accomplishmentHonors'), h => {
    const title = txt(typeof h === 'string' ? h : pick(h, 'title', 'name'), 200);
    return title ? {title, issuer: txt(pick(h || {}, 'issuedBy', 'issuer', 'authority', 'subtitle'), 140), date: ym(pick(h || {}, 'issuedAt', 'issueDate', 'date', 'issued_on'))} : null;
  });
  const publications = list(pick(p, 'publications', 'accomplishmentPublications'), x => {
    const title = txt(typeof x === 'string' ? x : pick(x, 'title', 'name'), 240);
    return title ? {title, publisher: txt(pick(x || {}, 'publisher', 'publishedIn', 'subtitle'), 140), date: ym(pick(x || {}, 'publishedAt', 'date', 'publishedOn', 'published_on')), url: txt(pick(x || {}, 'link', 'url'), 400)} : null;
  });
  const certifications = list(pick(p, 'certifications', 'licenseAndCertificates', 'licenses', 'certificates'), x => {
    const title = txt(typeof x === 'string' ? x : pick(x, 'title', 'name'), 200);
    return title ? {title, issuer: txt(pick(x || {}, 'issuedBy', 'authority', 'issuer', 'subtitle'), 140), date: ym(pick(x || {}, 'issuedAt', 'issueDate', 'date'))} : null;
  });
  const patents = list(pick(p, 'patents', 'accomplishmentPatents'), x => {
    const title = txt(typeof x === 'string' ? x : pick(x, 'title', 'name'), 200);
    return title ? {title, number: txt(pick(x || {}, 'number', 'patentNumber'), 60), date: ym(pick(x || {}, 'issuedAt', 'date'))} : null;
  });
  const projects = list(pick(p, 'projects', 'accomplishmentProjects'), x => {
    const title = txt(typeof x === 'string' ? x : pick(x, 'title', 'name'), 200);
    return title ? {title, description: txt(pick(x || {}, 'description'), 300)} : null;
  }, 8);

  const cur = experience.find(e => e.current) || experience[0] || {};
  return {
    url: txt(pick(p, 'linkedinUrl', 'url', 'profileUrl', 'linkedin_url'), 300) || url,
    name,
    headline: txt(pick(p, 'headline', 'occupation', 'jobTitle', 'title'), 240),
    location, countryCode, photo,
    about: txt(pick(p, 'about', 'summary', 'description'), 2000),
    current: {title: cur.title || '', company: cur.company || ''},
    experience: experience.filter(e => e.title || e.company).slice(0, 20),
    education, honors, publications, certifications, patents, projects,
    languages: strList(pick(p, 'languages')),
    skills: strList(pick(p, 'skills', 'topSkills', 'skillsList'), 30),
    fetchedAt: Date.now()
  };
}

/* ---------- Web page title, source and date ---------- */
async function meta(body) {
  let u;
  try { u = new URL(String(body && body.url || '').trim()); } catch (e) { throw fail('bad_url', 400); }
  if (!/^https?:$/.test(u.protocol)) throw fail('bad_url', 400);
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[)/i.test(u.hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(u.hostname)) throw fail('bad_url', 400);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 9000);
  let r;
  try {
    r = await fetch(u.toString(), {redirect: 'follow', signal: ctl.signal, headers: {'User-Agent': 'Mozilla/5.0 (compatible; GTCBot/1.0; +https://hylaspart.github.io/gtc-platform/)', 'Accept': 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5', 'Accept-Language': 'en-GB,en;q=0.9,ru;q=0.6'}});
  } catch (e) { throw fail('fetch_failed', 502, 'The page could not be opened'); } finally { clearTimeout(timer); }
  const finalUrl = r.url || u.toString();
  const host = new URL(finalUrl).hostname.replace(/^www\./, '');
  const ct = r.headers.get('content-type') || '';
  const out = {url: u.toString(), finalUrl, status: r.status, site: host, title: '', date: '', description: '', image: '', lang: '', contentType: ct.split(';')[0]};
  if (/pdf/i.test(ct)) {
    out.title = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || '').replace(/\.pdf$/i, '').replace(/[-_]+/g, ' ').trim();
    return out;
  }
  if (!/html|xml/i.test(ct)) return out;
  const reader = r.body.getReader();
  let html = '', bytes = 0;
  const dec = new TextDecoder();
  while (bytes < 600000) { const {done, value} = await reader.read(); if (done) break; bytes += value.length; html += dec.decode(value, {stream: true}); if (/<\/head>/i.test(html) && bytes > 60000) break; }
  try { reader.cancel(); } catch (e) {}

  const metaTag = (attr, name) => {
    const re1 = new RegExp(`<meta[^>]+${attr}=["']${name}["'][^>]*content=["']([^"']*)["']`, 'i');
    const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*${attr}=["']${name}["']`, 'i');
    const m = html.match(re1) || html.match(re2);
    return m ? decodeEntities(m[1]).trim() : '';
  };
  const titleTag = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  out.title = (metaTag('property', 'og:title') || metaTag('name', 'twitter:title') || decodeEntities(titleTag)).replace(/\s+/g, ' ').trim().slice(0, 300);
  out.site = (metaTag('property', 'og:site_name') || metaTag('name', 'application-name') || host).slice(0, 120);
  out.description = (metaTag('property', 'og:description') || metaTag('name', 'description')).slice(0, 400);
  out.image = metaTag('property', 'og:image').slice(0, 500);
  out.lang = ((html.match(/<html[^>]*\slang=["']([a-zA-Z-]+)["']/i) || [])[1] || '').toLowerCase();
  let date = metaTag('property', 'article:published_time') || metaTag('property', 'og:published_time') || metaTag('name', 'date') || metaTag('name', 'pubdate')
    || metaTag('name', 'publish-date') || metaTag('name', 'dc.date') || metaTag('name', 'DC.date.issued') || metaTag('itemprop', 'datePublished');
  if (!date) { const m = html.match(/"datePublished"\s*:\s*"([^"]+)"/i); if (m) date = m[1]; }
  if (!date) { const m = html.match(/<time[^>]+datetime=["']([^"']+)["']/i); if (m) date = m[1]; }
  const d = date ? new Date(date) : null;
  out.date = d && !isNaN(d) ? d.toISOString().slice(0, 10) : '';
  return out;
}
function decodeEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39|nbsp|mdash|ndash|laquo|raquo|hellip);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k[0] === '#') return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
    return {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ', mdash: '-', ndash: '-', laquo: '"', raquo: '"', hellip: '...'}[k] || m;
  });
}
