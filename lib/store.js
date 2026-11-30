import crypto from 'crypto';
import { unstable_cache, revalidateTag } from 'next/cache';
import { put, list, head, del } from '@vercel/blob';

/**
 * Everything is kept in Vercel Blob, so nothing is written to the web server's disk (Vercel's disk is
 * read-only) and no separate database is needed:
 *   data/projects/<id>.json   one small JSON file per project (its text and the list of its media)
 *   media/...                 the photos, videos and PDF brochures
 */
const DATA = 'data/projects/';
const dataPath = (id) => `${DATA}${id}.json`;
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

// Blob serves files through a cache, so the address carries the upload time: every save gets a fresh address.
const fetchRow = async (url, uploadedAt) => {
  const r = await fetch(`${url}${url.includes('?') ? '&' : '?'}v=${new Date(uploadedAt).getTime()}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`Could not read a project (${r.status}).`);
  return r.json();
};

const ORDER = 'data/order.json';

/** The order the admin chose: a list of project ids, first one shown first. Kept in one small file so reordering is a single quick save. */
async function readOrder() {
  let meta;
  try { meta = await head(ORDER, { token: token() }); }
  catch (e) { if (/does not exist|not found/i.test(e?.message || '')) return []; throw e; }
  const j = await fetchRow(meta.url, meta.uploadedAt);
  return Array.isArray(j.ids) ? j.ids.map(String) : [];
}
export async function saveOrder(ids) {
  needBlob();
  await put(ORDER, JSON.stringify({ ids }), { token: token(), access: 'public', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', cacheControlMaxAge: 60 });
  revalidateTag(TAG);
}

/** Reads one project straight from storage with head(), which always returns the newest version (list() can lag behind). */
async function readRowById(id) {
  let meta;
  try { meta = await head(dataPath(String(id)), { token: token() }); }
  catch (e) { if (/does not exist|not found/i.test(e?.message || '')) return null; throw e; }
  return fetchRow(meta.url, meta.uploadedAt);
}

async function readAll() {
  needBlob();
  const order = await readOrder();
  // list() only helps to discover projects that are missing from the order file; their content is always read with head().
  const found = new Set(order);
  try {
    let cursor;
    do {
      const r = await list({ token: token(), prefix: DATA, limit: 1000, cursor });
      for (const b of r.blobs) { const m = b.pathname.match(/^data\/projects\/([a-f0-9]+)\.json$/); if (m) found.add(m[1]); }
      cursor = r.hasMore ? r.cursor : undefined;
    } while (cursor);
  } catch (e) { console.error(e); }
  const rows = await Promise.all([...found].map((id) => readRowById(id).catch((e) => { console.error(e); return null; })));
  return { rows: rows.filter(Boolean), order };
}

// Visitors get a remembered copy (refreshed on every admin save and at least every minute); the admin page always reads fresh.
const cachedAll = unstable_cache(readAll, ['projects-all'], { tags: [TAG], revalidate: 60 });

function build({ rows, order }) {
  const rank = new Map(order.map((id, i) => [id, i]));
  return rows.map(shape).sort((a, b) => {
    const ra = rank.get(a.id), rb = rank.get(b.id);
    if (ra === undefined && rb === undefined) return b.created_at - a.created_at; // new projects start at the top
    if (ra === undefined) return -1;
    if (rb === undefined) return 1;
    return ra - rb;
  });
}
export async function listProjects() { return build(await cachedAll()); }
export async function listProjectsFresh() { return build(await readAll()); }

export async function getProject(id) {
  const p = (await listProjects()).find((x) => x.id === String(id));
  return p || null;
}

/** The newest saved row ({ id, data, ... }) straight from storage, or null. For saving changes. */
export async function getRow(id) {
  needBlob();
  return readRowById(id);
}

async function writeRow(row) {
  await put(dataPath(row.id), JSON.stringify(row), {
    token: token(), access: 'public', addRandomSuffix: false, allowOverwrite: true,
    contentType: 'application/json', cacheControlMaxAge: 60,
  });
  revalidateTag(TAG);
}

export async function insertProject(row) {
  needBlob();
  await writeRow(row);
  // a new project goes to the top of the order
  const order = (await readOrder().catch(() => [])).filter((x) => x !== row.id);
  await saveOrder([row.id, ...order]);
}

/** Reads a project, lets `mutate` change its data, and saves it. Returns the new data, or null if there is no such project. */
export async function updateData(id, mutate) {
  const row = await getRow(id);
  if (!row) return null;
  const next = mutate(structuredClone(row.data || {}));
  await writeRow({ ...row, data: next, updated_at: Date.now() });
  return next;
}

export async function deleteRow(id) {
  needBlob();
  await del(dataPath(String(id)), { token: token() });
  const order = await readOrder().catch(() => null);
  if (order && order.includes(String(id))) await saveOrder(order.filter((x) => x !== String(id)));
  revalidateTag(TAG);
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