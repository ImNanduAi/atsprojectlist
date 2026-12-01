import { isMediaId } from './store';

function hostOk(u) {
  try {
    const x = new URL(u);
    if (x.host.endsWith('.blob.vercel-storage.com')) return x.protocol === 'https:';
    const api = process.env.VERCEL_BLOB_API_URL;
    return !!api && x.origin === new URL(api).origin;
  } catch { return false; }
}
const pathOf = (u) => decodeURIComponent(new URL(u).pathname.replace(/^\//, ''));
const RE = {
  image: /^media\/([a-f0-9]{24})\.(webp|jpg)$/,
  video: /^media\/([a-f0-9]{24})\.(mp4|webm|mov)$/,
  pdf: /^media\/([a-f0-9]{24})\/[A-Za-z0-9._-]{1,100}\.pdf$/,
};

/** Checks the files the browser says it uploaded (they must be this store's own addresses) and builds the media entries. */
export function checkMedia(list) {
  if (!Array.isArray(list)) return { items: [] };
  if (list.length > 60) return { error: 'Too many files at once.' };
  const items = [];
  for (const [i, b] of list.entries()) {
    if (!RE[b?.kind]) return { error: 'Unknown media type.' };
    const file = String(b.file || '');
    if (!hostOk(file)) return { error: 'Unexpected file address.' };
    const m = pathOf(file).match(RE[b.kind]);
    if (!m || !isMediaId(m[1])) return { error: 'Unexpected file name.' };
    const item = {
      id: m[1], kind: b.kind, file,
      name: String(b.name || '').slice(0, 200) || null,
      size: Number(b.size) || 0,
      position: (Date.now() % 1e9) + i,
      created_at: Date.now(),
    };
    if (b.kind === 'image') {
      item.w = Number(b.w) || 0; item.h = Number(b.h) || 0;
      item.color = /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#1b2236';
    }
    items.push(item);
  }
  return { items };
}

/** Adds new media to a project's media list; a new PDF replaces the old one. Returns the replaced items (their files get deleted). */
export function addMedia(data, items) {
  data.media = data.media || [];
  let old = [];
  for (const it of items) {
    if (it.kind === 'pdf') { old = old.concat(data.media.filter((x) => x.kind === 'pdf')); data.media = data.media.filter((x) => x.kind !== 'pdf'); }
    if (!data.media.some((x) => x.id === it.id)) data.media.push(it);
  }
  return old;
}