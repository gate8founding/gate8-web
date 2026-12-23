// gate8-web Worker.
//
// The site is static files served from the assets binding. Only the Know Your Digits
// (mentoring) page and its submit route run through this code: see "run_worker_first"
// in wrangler.jsonc. Everything else is served straight from assets as before.
//
// What it does:
//   1. Password gate (HTTP Basic auth) in front of /know-your-digits-mentoring while the
//      page is in preview. Set PAGE_PUBLIC to "true" in wrangler.jsonc to open it up.
//   2. POST /know-your-digits-mentoring/submit: stores a copy of the visitor's digits in
//      the Gate8 GoHighLevel sub-account (contact + tag + note).
//
// Configuration (Cloudflare dashboard > Workers & Pages > gate8-web > Settings > Variables and secrets):
//   PREVIEW_PASSWORD   secret   the preview password. If missing while the page is not public, the page stays locked (fail closed).
//   GHL_PRIVATE_TOKEN  secret   GoHighLevel Private Integration token for the Gate8 sub-account (contacts.readonly + contacts.write).
//   GHL_LOCATION_ID    var      Gate8 sub-account (location) ID. Set in wrangler.jsonc.
//   PAGE_PUBLIC        var      "true" removes the password gate. Set in wrangler.jsonc.

const GHL = 'https://services.leadconnectorhq.com';
const PAGE = '/know-your-digits-mentoring';
const SUBMIT = PAGE + '/submit';
const TAG = 'KYD-Questionnaire';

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Any URL that matches no static file also lands here, so only touch this page's own paths.
    // Everything else passes straight through (and gets the normal 404 if there is no file).
    const mine = url.pathname === PAGE || url.pathname === PAGE + '.html' || url.pathname.startsWith(PAGE + '/');
    if (!mine) return env.ASSETS.fetch(request);

    // Passwords and personal answers must never cross the network unencrypted.
    // 308 keeps the method, so a stray http POST is retried over https. Local dev is exempt.
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      url.protocol = 'https:';
      return new Response(null, { status: 308, headers: { Location: url.toString(), 'Cache-Control': 'no-store' } });
    }

    const blocked = await gate(request, env);
    if (blocked) return blocked;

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

/* ---------------- password gate ---------------- */

function isPublic(env) {
  return String(env.PAGE_PUBLIC).toLowerCase() === 'true';
}

async function gate(request, env) {
  if (isPublic(env)) return null;
  const noStore = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' };

  const expected = env.PREVIEW_PASSWORD;
  if (!expected) {
    // Fail closed: never serve the page if the password has not been configured.
    return new Response('This preview is not available yet.', { status: 503, headers: noStore });
  }

  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Basic ')) {
    try {
      const bytes = Uint8Array.from(atob(auth.slice(6)), (c) => c.charCodeAt(0));
      const decoded = new TextDecoder().decode(bytes);
      const given = decoded.slice(decoded.indexOf(':') + 1); // username is ignored
      if (await safeEqual(given, expected)) return null;
    } catch (_) { /* fall through to 401 */ }
  }
  return new Response('Password required.', {
    status: 401,
    headers: { ...noStore, 'WWW-Authenticate': 'Basic realm="GATE8 preview", charset="UTF-8"' },
  });
}

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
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

  const raw = await request.text();
  if (raw.length > 60000) return json({ error: 'That is too much text to save. Please shorten your notes a little.' }, 413);
  let body;
  try { body = JSON.parse(raw); } catch (_) { return json({ error: 'Invalid request' }, 400); }
  if (!body || typeof body !== 'object') return json({ error: 'Invalid request' }, 400);

  // Honeypot: real people never fill this hidden field.
  if (clean(body.website, 200)) return json({ ok: true });

  if (body.consent !== true) return json({ error: 'Please tick the box to confirm you are happy for GATE8 to store a copy.' }, 400);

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

  const note = buildNote({ name, email, ratings, order, notes, fields });

  const headers = {
    Authorization: `Bearer ${token}`,
    Version: '2021-07-28',
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  const base = env.GHL_API_BASE || GHL; // GHL_API_BASE is only ever set when testing against a mock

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

    const noteRes = await fetch(`${base}/contacts/${id}/notes`, { method: 'POST', headers, body: JSON.stringify({ body: note }) });
    if (!noteRes.ok) throw new Error(`GHL note failed ${noteRes.status} ${await noteRes.text().catch(() => '')}`);
  } catch (err) {
    console.error(String(err && err.message ? err.message : err));
    return json({ error: 'We could not store a copy just now, so we have not opened your PDF. Please try again in a moment, or email james@wearegate8.com.' }, 502);
  }

  return json({ ok: true });
}

function buildNote({ name, email, ratings, order, notes, fields }) {
  const out = [];
  out.push('KNOW YOUR DIGITS · pre-mentoring questionnaire');
  out.push(`Submitted: ${new Date().toISOString()}`);
  out.push(`Name: ${name}`);
  out.push(`Email: ${email}`);
  out.push('Consent: ticked on the page to store a copy with GATE8 when downloading the PDF.');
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
