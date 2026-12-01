import crypto from 'crypto';
import { unstable_cache, revalidateTag } from 'next/cache';
import { put, list, head, del } from '@vercel/blob';

/**
 * Everything lives in Vercel Blob, and it is used as little as possible, because the free plan only
 * allows a small number of "advanced operations" (uploads and list calls) per month:
 *
 *   data/projects.json   ONE small file holding every project (text, media list, and their order)
 *   media/...            photos, videos and PDF brochures (uploaded straight from the browser)
 *
 *  - Visitors never cause an upload or a list call. The project list is remembered by the website and
 *    only re-read after an admin saves something (or once an hour). If Blob's API is unavailable or the
 *    plan limit is used up, the file is still fetched from its public address, which needs no API call.
 *  - One admin save = one upload of that one file, however many photos or fields changed.
 */
const MANIFEST = 'data/projects.json';
const LEGACY = 'data/projects/';       // older versions kept one file per project; still read once, then migrated
const LEGACY_ORDER = 'data/order.json';
const TAG = 'projects';

// Vercel names the variable <PREFIX>_READ_WRITE_TOKEN; the prefix is BLOB unless it was changed when the store was connected.
export function token() {
  if (process.env.BLOB_READ_WRITE_TOKEN) return process.env.BLOB_READ_WRITE_TOKEN;
  const k = Object.keys(process.env).find((n) => /_READ_WRITE_TOKEN$/.test(n) && process.env[n]);
  return k ? process.env[k] : undefined;
}
export const configured = () => !!token();
export const newId = (n = 12) => crypto.randomBytes(n).toString('hex');
export const isMediaId = (s) => /^[a-f0-9]{24}$/.test(String(s));

function needBlob() {
  if (!configured()) {
    throw new Error('File storage is not connected yet (no BLOB_READ_WRITE_TOKEN found). In Vercel, open Storage, create a Blob store and connect it to this project (see README), then redeploy.');
  }
}

/** The public web address of a stored file. Built from the store id inside the token, so no API call is needed. */
function publicUrl(pathname) {
  const api = process.env.VERCEL_BLOB_API_URL; // only set when testing against a local stand-in
  if (api) return new URL('/' + pathname, api).href;
  const storeId = (token() || '').split('_')[3] || '';
  return `https://${storeId.toLowerCase()}.public.blob.vercel-storage.com/${pathname}`;
}

function cleanFeatures(a) {
  return Array.isArray(a) ? a.filter((f) => f && f.t).map((f) => ({ t: String(f.t), d: String(f.d || '') })) : [];
}

/** Turns a stored row into the project object the pages use. */
function shape(row) {
  const d = row.data || {};
  const items = (d.media || []).slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const images = items.filter((m) => m.kind === 'image');
  return {
    id: row.id,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    name: d.name || '',
    details: d.details || '',
    tagline: d.tagline || '',
    client: d.client || '',
    category: d.category || '',
    delivered: d.delivered || '',
    features: cleanFeatures(d.features),
    images,
    videos: items.filter((m) => m.kind === 'video'),
    links: items.filter((m) => m.kind === 'link'),
    brochure: items.find((m) => m.kind === 'pdf') || null,
    cover: images[0] || null,
    isNew: Date.now() - Number(row.created_at) < 3 * 24 * 3600 * 1000,
  };
}

// A saved file can sit in Blob's cache, so its address carries the upload time: every save has a fresh address.
async function fetchJson(url, uploadedAt) {
  const r = await fetch(`${url}${url.includes('?') ? '&' : '?'}v=${new Date(uploadedAt).getTime()}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`Could not read project data (${r.status}).`);
  return r.json();
}
const notFound = (e) => /does not exist|not found/i.test(e?.message || '');

/** Newest saved manifest, via head() (always current). { rows: null } when it has not been created yet. */
async function readManifest() {
  let meta;
  try { meta = await head(MANIFEST, { token: token() }); }
  catch (e) { if (notFound(e)) return { rows: null, etag: null }; throw e; }
  const j = await fetchJson(meta.url, meta.uploadedAt);
  return { rows: Array.isArray(j.projects) ? j.projects : [], etag: meta.etag };
}

/** Older layout (one file per project plus order.json). Only used until the first admin save creates projects.json. */
async function readLegacy() {
  const ids = new Set();
  let cursor;
  do {
    const r = await list({ token: token(), prefix: LEGACY, limit: 1000, cursor });
    for (const b of r.blobs) { const m = b.pathname.match(/^data\/projects\/([a-f0-9]+)\.json$/); if (m) ids.add(m[1]); }
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  let order = [];
  try { const m = await head(LEGACY_ORDER, { token: token() }); order = (await fetchJson(m.url, m.uploadedAt)).ids || []; } catch { /* no order file */ }
  const rows = (await Promise.all([...ids].map(async (id) => {
    try { const m = await head(`${LEGACY}${id}.json`, { token: token() }); return await fetchJson(m.url, m.uploadedAt); } catch { return null; }
  }))).filter(Boolean);
  const rank = new Map(order.map((id, i) => [id, i]));
  return rows.sort((a, b) => {
    const ra = rank.get(a.id), rb = rank.get(b.id);
    if (ra === undefined && rb === undefined) return b.created_at - a.created_at;
    if (ra === undefined) return -1;
    if (rb === undefined) return 1;
    return ra - rb;
  });
}

/** What visitors see. Never throws while any route to the data works; the last route needs no API call at all. */
async function readForVisitors() {
  needBlob();
  try { const m = await readManifest(); if (m.rows) return m.rows; } catch (e) { console.error('Blob API:', e.message); }
  try {
    const r = await fetch(publicUrl(MANIFEST), { cache: 'no-store' });
    if (r.ok) { const j = await r.json(); return Array.isArray(j.projects) ? j.projects : []; }
  } catch (e) { console.error(e.message); }
  try { return await readLegacy(); }
  catch (e) { console.error('Blob API:', e.message); }
  return readLegacyPublic();
}

/** Last resort with no API call: the older layout's order file lists the project ids, and each file has a public address. */
async function readLegacyPublic() {
  const get = async (p) => { const r = await fetch(publicUrl(p), { cache: 'no-store' }); if (!r.ok) throw new Error(String(r.status)); return r.json(); };
  const ids = (await get(LEGACY_ORDER).catch(() => ({ ids: [] }))).ids || [];
  const rows = await Promise.all(ids.map((id) => get(`${LEGACY}${id}.json`).catch(() => null)));
  return rows.filter(Boolean);
}

// Remembered between visits; refreshed after every admin save (revalidateTag) and at least once an hour.
const cachedForVisitors = unstable_cache(readForVisitors, ['projects-v3'], { tags: [TAG], revalidate: 3600 });

export async function listProjects() { return (await cachedForVisitors()).map(shape); }
export async function getProject(id) { return (await listProjects()).find((p) => p.id === String(id)) || null; }

/** For the admin page: always the newest data. Moves an older one-file-per-project store into projects.json the first time. */
export async function listProjectsFresh() {
  needBlob();
  const m = await readManifest();
  if (m.rows) return m.rows.map(shape);
  // not created yet: mutate() reads any older data, and saves projects.json (even an empty one, so the list call is never repeated)
  const rows = await mutate((r) => ({ rows: r, result: r }), { revalidate: false });
  return rows.map(shape);
}

/** One project's saved row ({ id, created_at, updated_at, data }) or null. */
export async function getRow(id) {
  needBlob();
  const m = await readManifest();
  const rows = m.rows || (await readLegacy().catch(() => []));
  return rows.find((r) => r.id === String(id)) || null;
}

/**
 * Read the manifest, let `fn(rows)` change it, and save it with ONE upload. `fn` returns { rows, result },
 * or { result } alone to change nothing (then nothing is uploaded). If another save happened in between
 * (ETag mismatch) it simply starts again from the newest copy.
 */
async function mutate(fn, { revalidate = true } = {}) {
  needBlob();
  for (let attempt = 0; ; attempt++) {
    let { rows, etag } = await readManifest();
    if (rows === null) { rows = await readLegacy().catch(() => []); etag = null; }
    const out = fn(structuredClone(rows));
    if (!out.rows) return out.result;
    try {
      await put(MANIFEST, JSON.stringify({ v: 3, projects: out.rows }), {
        token: token(), access: 'public', addRandomSuffix: false, allowOverwrite: true,
        contentType: 'application/json', cacheControlMaxAge: 60, ...(etag ? { ifMatch: etag } : {}),
      });
    } catch (e) {
      if (attempt < 3 && /precondition|etag/i.test(`${e?.name} ${e?.message}`)) continue;
      throw e;
    }
    if (revalidate) revalidateTag(TAG); // not allowed while a page is rendering, so the one-time migration skips it
    return out.result;
  }
}

export async function insertProject(row) {
  await mutate((rows) => ({ rows: [row, ...rows.filter((r) => r.id !== row.id)] })); // a new project goes to the top
}

/** Lets `change(data)` edit one project's data. Returns the new data, or null if there is no such project. */
export async function updateData(id, change) {
  return mutate((rows) => {
    const row = rows.find((r) => r.id === String(id));
    if (!row) return { result: null };
    row.data = change(row.data || {});
    row.updated_at = Date.now();
    return { rows, result: row.data };
  });
}

export async function deleteRow(id) {
  await mutate((rows) => ({ rows: rows.filter((r) => r.id !== String(id)) }));
}

/** Saves the order the admin chose (first id is shown first). */
export async function saveOrder(ids) {
  await mutate((rows) => {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const next = ids.map((i) => byId.get(i)).filter(Boolean);
    const left = rows.filter((r) => !ids.includes(r.id));
    return { rows: [...next, ...left] };
  });
}

/** Web addresses of the files that belong to a media item (a photo has a large and a small file). */
export function filesOf(m) {
  if (!m?.file || m.kind === 'link') return [];
  return m.kind === 'image' ? [m.file, m.file.replace(/\.(webp|jpg)$/, '_t.$1')] : [m.file];
}

export async function removeFiles(items) {
  const urls = items.flatMap(filesOf);
  if (!urls.length) return;
  try { await del(urls, { token: token() }); } catch (e) { console.error('Could not remove files:', e.message); }
}