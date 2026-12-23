// gate8-web Worker.
//
// The site is static files served from the assets binding. Only the Know Your Digits
// (mentoring) page and its submit route run through this code: see "run_worker_first"
// in wrangler.jsonc. Everything else is served straight from assets as before.
//
// What it does:
//   1. Password landing page in front of /know-your-digits-mentoring while the page is in
//      preview. A correct password sets a signed, HttpOnly session cookie (7 days). Set
//      PAGE_PUBLIC to "true" in wrangler.jsonc to open it up.
//   2. POST /know-your-digits-mentoring/submit: stores a copy of the visitor's digits in
//      the Gate8 GoHighLevel sub-account (contact + tag + note) and attaches their branded
//      PDF report to the contact's "kyd_mentoring" file-upload custom field.
//
// Configuration (Cloudflare dashboard > Workers & Pages > gate8-web > Settings > Variables and secrets):
//   PREVIEW_PASSWORD   secret   the preview password. If missing while the page is not public, the page stays locked (fail closed).
//   GHL_PRIVATE_TOKEN  secret   GoHighLevel Private Integration token for the Gate8 sub-account.
//                               Scopes: contacts.readonly, contacts.write, forms.write (file upload), locations/customFields.readonly (field lookup).
//   GHL_KYD_FIELD_ID   var      optional. The kyd_mentoring custom field's ID. If unset, it is looked up by key (needs the customFields scope).
//   GHL_LOCATION_ID    var      Gate8 sub-account (location) ID. Set in wrangler.jsonc.
//   PAGE_PUBLIC        var      "true" removes the password gate. Set in wrangler.jsonc.

const GHL = 'https://services.leadconnectorhq.com';
const PAGE = '/know-your-digits-mentoring';
const SUBMIT = PAGE + '/submit';
const TAG = 'KYD-Questionnaire';
const KYD_FIELD_KEY = 'kyd_mentoring';   // GHL file-upload custom field that holds the visitor's PDF report
const MAX_PDF_BYTES = 4 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_PDF_BYTES + 200 * 1024;

const DIGITS = [
  '01 Physical Wellbeing', '02 Purpose & Calling', '03 Spirituality & Faith', '04 Identity & Self-Worth',
  '05 Mental & Emotional Wellbeing', '06 Relationships & Connection', '07 Gifts & Talents', '08 Growth & Education',
  '09 Financial Wellbeing', '10 Character & Integrity', '11 Service & Impact', '12 Legacy & Vision',
];

const FIELD_SECTIONS = [
  ['REFLECTION', [
    ['strong', 'My three strongest digits'],
    ['neglect', 'A digit I have been neglecting'],
    ['why', 'Why it deserves more attention'],
    ['qualities', 'Three qualities that make me unique'],
    ['talent', 'A strength or talent I want to use more'],
  ]],
  ['BARCODE', [
    ['coloursTell', 'What my colours tell me'],
    ['barcodeRep', 'My barcode represents'],
  ]],
  ['7-DAY CHALLENGE', [
    ['cDigit', 'Digit I am choosing to strengthen'],
    ['cWhy', 'Why this matters to me'],
    ['cAction', 'One small, realistic action'],
    ['cWhen', 'When and where'],
    ['cWho', 'Who or what can support me'],
    ['cProgress', 'How I will know I have made progress'],
  ]],
  ['DECLARATION', [
    ['d1', 'I am more than'],
    ['d2', 'My unique gifts include'],
    ['d3', 'I am growing in'],
    ['d4', 'This week I will'],
    ['d5', 'I want my life to reflect'],
  ]],
];

const LOGIN = PAGE + '/login';
const COOKIE = 'kyd_session';
const SESSION_SECONDS = 60 * 60 * 24 * 7; // stay signed in for 7 days

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Any URL that matches no static file also lands here, so only touch this page's own paths.
    // Everything else passes straight through (and gets the normal 404 if there is no file).
    const mine = url.pathname === PAGE || url.pathname === PAGE + '.html' || url.pathname.startsWith(PAGE + '/');
    if (!mine) return env.ASSETS.fetch(request);

    // Passwords and personal answers must never cross the network unencrypted.
    // 308 keeps the method, so a stray http POST is retried over https. Local dev is exempt.
    if (url.protocol === 'http:' && !isLocal(url)) {
      url.protocol = 'https:';
      return new Response(null, { status: 308, headers: { Location: url.toString(), 'Cache-Control': 'no-store' } });
    }

    if (!isPublic(env)) {
      if (!env.PREVIEW_PASSWORD) {
        // Fail closed: never serve the page if the password has not been configured.
        return page(unavailablePage(), 503);
      }
      if (url.pathname === LOGIN) return handleLogin(request, env, url);

      if (!(await hasSession(request, env))) {
        if (url.pathname === SUBMIT) return json({ error: 'Please sign in again.' }, 401);
        return page(loginPage(''), 401);
      }
    }

    if (url.pathname === LOGIN) {
      // Already signed in (or the page is public): just go to the page.
      return new Response(null, { status: 303, headers: { Location: PAGE, 'Cache-Control': 'no-store' } });
    }

    if (url.pathname === SUBMIT) {
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
      return handleSubmit(request, env, url);
    }

    const res = await env.ASSETS.fetch(request);
    const headers = new Headers(res.headers);
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    if (!isPublic(env)) headers.set('Cache-Control', 'private, no-store');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};

/* ---------------- password landing page and session ---------------- */

function isPublic(env) {
  return String(env.PAGE_PUBLIC).toLowerCase() === 'true';
}

function isLocal(url) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

const enc = new TextEncoder();

async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Session cookies are signed with the password AND the GHL token, so a stolen cookie
// cannot be used to work out the password offline. Changing either one signs everyone out.
async function sign(env, message) {
  const material = `kyd-session|${env.PREVIEW_PASSWORD}|${env.GHL_PRIVATE_TOKEN || ''}`;
  const key = await crypto.subtle.importKey('raw', enc.encode(material), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function makeSession(env) {
  const exp = String(Math.floor(Date.now() / 1000) + SESSION_SECONDS);
  return `${exp}.${await sign(env, exp)}`;
}

async function hasSession(request, env) {
  const m = (request.headers.get('Cookie') || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)'));
  if (!m) return false;
  const [exp, sig] = m[1].split('.');
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now() / 1000) return false;
  return safeEqual(sig, await sign(env, exp));
}

async function handleLogin(request, env, url) {
  if (request.method !== 'POST') return new Response(null, { status: 303, headers: { Location: PAGE, 'Cache-Control': 'no-store' } });
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return page(loginPage('Something went wrong. Please try again.'), 403);

  let given = '';
  try { given = String((await request.formData()).get('password') || ''); } catch (_) { /* treated as empty */ }

  if (given && (await safeEqual(given, env.PREVIEW_PASSWORD))) {
    const cookie = [
      `${COOKIE}=${await makeSession(env)}`,
      `Path=${PAGE}`,
      `Max-Age=${SESSION_SECONDS}`,
      'HttpOnly',
      'SameSite=Lax',
      ...(url.protocol === 'https:' ? ['Secure'] : []),
    ].join('; ');
    return new Response(null, { status: 303, headers: { Location: PAGE, 'Set-Cookie': cookie, 'Cache-Control': 'no-store' } });
  }

  await new Promise((r) => setTimeout(r, 800)); // slows down guessing
  return page(loginPage('That password is not right. Please try again.'), 401);
}

function page(html, status) {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
  });
}

const SHELL_HEAD = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>Know Your Digits™ · GATE8 preview</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;600;800&family=Archivo:wght@400;500;700&family=JetBrains+Mono:wght@500&display=swap" rel="stylesheet">
<style>
  :root { --ink:#0A0A0A; --ink-2:#161618; --bone:#F4F1EC; --lime:#D2FF00; --cyan:#16D4C6; --magenta:#FF04FF; }
  * { box-sizing:border-box; margin:0; padding:0; }
  body { min-height:100vh; display:grid; place-items:center; padding:24px; background:var(--ink); color:var(--bone); font-family:"Archivo",system-ui,sans-serif; -webkit-font-smoothing:antialiased;
    background-image:linear-gradient(rgba(244,241,236,.04) 1px,transparent 1px),linear-gradient(90deg,rgba(244,241,236,.04) 1px,transparent 1px); background-size:64px 64px; }
  .card { width:100%; max-width:440px; background:var(--ink-2); border:1px solid rgba(244,241,236,.12); padding:40px 34px 34px; }
  .logo { height:44px; margin-bottom:28px; }
  .eyebrow { font-family:"JetBrains Mono",monospace; font-size:11px; letter-spacing:.22em; text-transform:uppercase; color:var(--cyan); }
  h1 { font-family:"Poppins",sans-serif; font-weight:800; text-transform:uppercase; font-size:34px; line-height:1; letter-spacing:-.01em; margin:12px 0 14px; }
  h1 sup { font-size:.35em; vertical-align:top; position:relative; top:.4em; font-family:"Archivo",sans-serif; font-weight:600; }
  p { font-size:15px; line-height:1.55; color:rgba(244,241,236,.75); }
  label { display:block; font-family:"Poppins",sans-serif; font-weight:600; font-size:14px; margin:26px 0 8px; color:var(--bone); }
  input[type=password] { width:100%; background:var(--ink); color:var(--bone); border:1px solid rgba(244,241,236,.25); padding:14px 16px; font-size:17px; font-family:inherit; border-radius:0; }
  input[type=password]:focus { outline:none; border-color:var(--lime); }
  button { width:100%; margin-top:18px; background:var(--lime); color:var(--ink); border:0; padding:16px; font-family:"Poppins",sans-serif; font-weight:700; font-size:13px; letter-spacing:.08em; text-transform:uppercase; cursor:pointer; transition:transform .15s, box-shadow .15s; }
  button:hover { transform:translate(-2px,-2px); box-shadow:5px 5px 0 var(--magenta); }
  :focus-visible { outline:3px solid var(--lime); outline-offset:3px; }
  .err { margin-top:16px; color:#ff7a9c; font-size:14.5px; }
  .back { display:inline-block; margin-top:26px; font-family:"JetBrains Mono",monospace; font-size:11px; letter-spacing:.14em; text-transform:uppercase; color:rgba(244,241,236,.6); text-decoration:none; }
  .back:hover { color:var(--lime); }
</style></head><body><main class="card">
<img class="logo" src="/assets/gate8-logo-inverse.png" alt="GATE8" />`;

const SHELL_TAIL = `<a class="back" href="/">← Back to wearegate8.com</a></main></body></html>`;

function loginPage(error) {
  const msg = error ? `<p class="err" role="alert">${error}</p>` : '';
  return `${SHELL_HEAD}
<div class="eyebrow">Private preview</div>
<h1>Know Your Digits<sup>™</sup></h1>
<p>This page is in preview. Enter the password you were given to continue.</p>
<form method="post" action="${LOGIN}">
  <input type="text" name="username" value="preview" autocomplete="username" hidden aria-hidden="true" tabindex="-1" />
  <label for="pw">Password</label>
  <input id="pw" type="password" name="password" autocomplete="current-password" required autofocus />
  ${msg}
  <button type="submit">Continue</button>
</form>
${SHELL_TAIL}`;
}

function unavailablePage() {
  return `${SHELL_HEAD}
<div class="eyebrow">Private preview</div>
<h1>Know Your Digits<sup>™</sup></h1>
<p>This preview is not available yet. Please check back soon.</p>
${SHELL_TAIL}`;
}

/* ---------------- submit: store a copy in GoHighLevel ---------------- */

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
  });
}

// Strips control characters, trims and caps length. Newlines are kept for free text.
const clean = (v, max) =>
  typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim().slice(0, max) : '';

async function handleSubmit(request, env, url) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return json({ error: 'Forbidden' }, 403);

  const token = env.GHL_PRIVATE_TOKEN;
  const locationId = env.GHL_LOCATION_ID;
  if (!token || !locationId) {
    console.error('Submit called but GHL_PRIVATE_TOKEN or GHL_LOCATION_ID is not configured');
    return json({ error: 'Saving a copy is not available right now. Please email james@wearegate8.com.' }, 500);
  }

  // The page sends multipart: "data" (JSON text) and "pdf" (the branded report the visitor is downloading).
  if (!(request.headers.get('Content-Type') || '').toLowerCase().includes('multipart/form-data')) return json({ error: 'Invalid request' }, 400);
  if ((+request.headers.get('Content-Length') || 0) > MAX_BODY_BYTES) return json({ error: 'That report is too large to save.' }, 413);
  let form;
  try { form = await request.formData(); } catch (_) { return json({ error: 'Invalid request' }, 400); }
  const raw = form.get('data');
  if (typeof raw !== 'string') return json({ error: 'Invalid request' }, 400);
  if (raw.length > 60000) return json({ error: 'That is too much text to save. Please shorten your notes a little.' }, 413);
  const pdfPart = form.get('pdf');
  let pdf = null;
  if (pdfPart && typeof pdfPart === 'object' && typeof pdfPart.arrayBuffer === 'function') {
    pdf = await pdfPart.arrayBuffer();
    const head = new TextDecoder().decode(new Uint8Array(pdf.slice(0, 5)));
    if (pdf.byteLength > MAX_PDF_BYTES || pdf.byteLength < 1000 || head !== '%PDF-') return json({ error: 'Invalid request' }, 400);
  }
  let body;
  try { body = JSON.parse(raw); } catch (_) { return json({ error: 'Invalid request' }, 400); }
  if (!body || typeof body !== 'object') return json({ error: 'Invalid request' }, 400);

  // Honeypot: real people never fill this hidden field.
  if (clean(body.website, 200)) return json({ ok: true });

  if (body.consent !== true) return json({ error: 'Please tick the box to confirm you are happy for GATE8 to store a copy.' }, 400);
  if (!pdf) return json({ error: 'Invalid request' }, 400);

  const email = clean(body.email, 200).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ error: 'Please enter a valid email address.' }, 400);
  const name = clean(body.name, 120);
  if (!name) return json({ error: 'Please add your name.' }, 400);
  const [firstName, ...rest] = name.split(/\s+/).filter(Boolean);
  const lastName = rest.join(' ');

  const ratings = Array.isArray(body.ratings) ? body.ratings.slice(0, 12).map((v) => (Number.isInteger(v) && v >= 1 && v <= 10 ? v : null)) : [];
  if (ratings.length !== 12 || ratings.some((v) => v === null)) return json({ error: 'Please scan all 12 digits first.' }, 400);
  const order = Array.isArray(body.order) ? body.order : [];
  if (order.length !== 12 || [...order].sort((a, b) => a - b).join() !== '0,1,2,3,4,5,6,7,8,9,10,11') {
    return json({ error: 'Please set your priorities first.' }, 400);
  }
  const notes = Array.isArray(body.notes) ? body.notes : [];
  const fields = body.fields && typeof body.fields === 'object' ? body.fields : {};

  const headers = {
    Authorization: `Bearer ${token}`,
    Version: '2021-07-28',
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  const base = env.GHL_API_BASE || GHL; // GHL_API_BASE is only ever set when testing against a mock

  let pdfStored = false;
  try {
    const upsert = await fetch(`${base}/contacts/upsert`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        locationId,
        email,
        firstName: firstName || undefined,
        lastName: lastName || undefined,
        source: 'Gate8 website: Know Your Digits (mentoring)',
      }),
    });
    if (!upsert.ok) throw new Error(`GHL upsert failed ${upsert.status} ${await upsert.text().catch(() => '')}`);
    const data = await upsert.json().catch(() => ({}));
    const id = data && data.contact && data.contact.id;
    if (!id) throw new Error('GHL upsert returned no contact id');

    // Add the tag without replacing any the contact already has.
    const tag = await fetch(`${base}/contacts/${id}/tags`, { method: 'POST', headers, body: JSON.stringify({ tags: [TAG] }) });
    if (!tag.ok) throw new Error(`GHL tag failed ${tag.status} ${await tag.text().catch(() => '')}`);

    // Attach the PDF to the contact's file-upload custom field. The answers are already safe
    // in GHL by this point, so a failure here is logged and recorded in the note, not fatal.
    try {
      await attachPdf({ env, base, token, locationId, contactId: id, pdf, filename: pdfFilename(name) });
      pdfStored = true;
    } catch (err) {
      console.error('GHL pdf attach failed: ' + String(err && err.message ? err.message : err));
    }

    const note = buildNote({ name, email, ratings, order, notes, fields, pdfStored });
    const noteRes = await fetch(`${base}/contacts/${id}/notes`, { method: 'POST', headers, body: JSON.stringify({ body: note }) });
    if (!noteRes.ok) throw new Error(`GHL note failed ${noteRes.status} ${await noteRes.text().catch(() => '')}`);
  } catch (err) {
    console.error(String(err && err.message ? err.message : err));
    return json({ error: 'We could not store a copy just now, so we have not opened your PDF. Please try again in a moment, or email james@wearegate8.com.' }, 502);
  }

  return json({ ok: true, pdfStored });
}

function pdfFilename(name) {
  const slug = name.normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'report';
  return `Know-Your-Digits-${slug}-${new Date().toISOString().slice(0, 10)}.pdf`;
}

// The file-upload custom field's ID. GHL_KYD_FIELD_ID (a plain var) wins; otherwise it is looked
// up by its key, "kyd_mentoring", which needs the "View Custom Fields" scope.
let fieldIdCache = null;
async function kydFieldId(env, base, headers, locationId) {
  if (env.GHL_KYD_FIELD_ID) return env.GHL_KYD_FIELD_ID;
  if (fieldIdCache) return fieldIdCache;
  const res = await fetch(`${base}/locations/${locationId}/customFields?model=contact`, { headers });
  if (!res.ok) throw new Error(`GHL custom field lookup failed ${res.status} ${await res.text().catch(() => '')}`);
  const list = ((await res.json().catch(() => ({}))) || {}).customFields || [];
  const norm = (s) => String(s || '').toLowerCase().replace(/^contact\./, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const f = list.find((x) => norm(x.fieldKey) === KYD_FIELD_KEY) || list.find((x) => norm(x.name) === KYD_FIELD_KEY);
  if (!f || !f.id) throw new Error(`GHL custom field "${KYD_FIELD_KEY}" not found`);
  if (f.dataType && f.dataType !== 'FILE_UPLOAD') console.error(`GHL custom field "${KYD_FIELD_KEY}" is ${f.dataType}, not FILE_UPLOAD`);
  fieldIdCache = f.id;
  return f.id;
}

async function attachPdf({ env, base, token, locationId, contactId, pdf, filename }) {
  const jsonHeaders = { Authorization: `Bearer ${token}`, Version: '2021-07-28', Accept: 'application/json' };
  const fieldId = await kydFieldId(env, base, jsonHeaders, locationId);
  // Multipart: no Content-Type header here, so fetch adds the boundary itself.
  const send = (version) => {
    const fd = new FormData();
    fd.append(`${fieldId}_${crypto.randomUUID()}`, new Blob([pdf], { type: 'application/pdf' }), filename);
    return fetch(`${base}/forms/upload-custom-files?contactId=${encodeURIComponent(contactId)}&locationId=${encodeURIComponent(locationId)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Version: version, Accept: 'application/json' },
      body: fd,
    });
  };
  // GHL's docs and its live API disagree about the Version header, so try the common one first.
  let res = await send('2021-07-28');
  if (!res.ok && res.status !== 401 && res.status !== 403) res = await send('v4');
  if (!res.ok) {
    fieldIdCache = null;   // the field may have been deleted and recreated: look it up again next time
    throw new Error(`GHL file upload failed ${res.status} ${await res.text().catch(() => '')}`);
  }
}

function buildNote({ name, email, ratings, order, notes, fields, pdfStored }) {
  const out = [];
  out.push('KNOW YOUR DIGITS · pre-mentoring questionnaire');
  out.push(`Submitted: ${new Date().toISOString()}`);
  out.push(`Name: ${name}`);
  out.push(`Email: ${email}`);
  out.push('Consent: ticked on the page to store a copy with GATE8 when downloading the PDF.');
  out.push(pdfStored
    ? `PDF report: attached to this contact in the custom field "${KYD_FIELD_KEY}".`
    : 'PDF report: NOT attached (the upload to GoHighLevel failed). The answers below are complete.');
  out.push('');
  out.push('PRIORITIES AND SCORES (1 = top priority)');
  order.forEach((i, pos) => {
    const n = clean(notes[i], 600);
    out.push(`${pos + 1}. ${DIGITS[i]}: ${ratings[i]}/10${n ? ` · ${n.replace(/\s*\n\s*/g, ' ')}` : ''}`);
  });
  for (const [title, list] of FIELD_SECTIONS) {
    const lines = [];
    for (const [key, label] of list) {
      const v = clean(fields[key], 1000);
      if (v) lines.push(`${label}: ${v.replace(/\s*\n\s*/g, ' ')}`);
    }
    if (lines.length) { out.push(''); out.push(title); out.push(...lines); }
  }
  return out.join('\n').slice(0, 9000);
}
