// Descargas para escuchar sin conexión.
// Las canciones (MP3) y las carátulas se guardan en el almacenamiento de la propia app (Cache Storage); los datos de cada canción
// (título, artista, álbum…) en localStorage. Nada de esto sale del aparato ni se ve en Archivos; se borra al cerrar sesión.
import { coverUrl, streamUrl } from './api.js';

const CACHE = 'ebs-offline-v1';
const META_KEY = 'ebs_off_meta';
const USER_KEY = 'ebs_off_user';
const MIN_FREE = 150 * 1048576; // siempre se deja libre este espacio en el aparato

const read = () => { try { return JSON.parse(localStorage.getItem(META_KEY)) || {}; } catch { return {}; } };
let meta = read();
const save = () => { try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch { /* sin guardado */ } };

const subs = new Set();
const emit = () => subs.forEach((fn) => { try { fn(); } catch { /* un oyente roto no frena a los demás */ } });
export const on = (fn) => { subs.add(fn); return () => subs.delete(fn); };

export const supported = () => typeof caches !== 'undefined' && typeof localStorage !== 'undefined';
export const has = (id) => !!meta[id];
export const count = () => Object.keys(meta).length;
export const totalBytes = () => Object.values(meta).reduce((n, t) => n + (t.size || 0), 0);
/** Todas las descargadas, ordenadas por álbum y número de pista. */
export const list = () => Object.values(meta).sort((a, b) => String(a.albumTitle).localeCompare(String(b.albumTitle), 'es') || (a.trackNo ?? 1e6) - (b.trackNo ?? 1e6) || String(a.title).localeCompare(String(b.title), 'es'));

// ---- estado de lo que se está bajando ----
const busy = new Set();          // canciones bajándose ahora
let job = null;                  // { total, done, aborter, error } mientras se baja un álbum/lista
export const isBusy = (id) => busy.has(id);
export const currentJob = () => job;

const audioKey = (id) => `/_off/audio/${id}`;
export async function blobFor(id) {
  if (!supported()) return null;
  try { const r = await (await caches.open(CACHE)).match(audioKey(id)); return r ? await r.blob() : null; } catch { return null; }
}

export async function storageInfo() {
  try { const { usage, quota } = await navigator.storage.estimate(); return { usage: usage || 0, quota: quota || 0 }; } catch { return { usage: 0, quota: 0 }; }
}
async function checkSpace(need) {
  const { usage, quota } = await storageInfo();
  if (quota && quota - usage < need + MIN_FREE) throw Object.assign(new Error('espacio'), { code: 'espacio' });
}

async function saveCovers(t, cache) {
  if (!t.hasCover) return;
  for (const v of ['s', 'm', 'l']) {
    const url = coverUrl(t.albumId, v, t.coverV);
    try {
      if (await cache.match(url)) continue;
      const res = await fetch(url, { credentials: 'same-origin' });
      if (res.ok) await cache.put(url, res);
    } catch { /* sin carátula: no pasa nada */ }
  }
}

export async function downloadTrack(t, { signal } = {}) {
  if (!supported() || has(t.id) || busy.has(t.id)) return;
  busy.add(t.id); emit();
  try {
    const res = await fetch(streamUrl(t.id), { credentials: 'same-origin', signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await checkSpace(Number(res.headers.get('content-length')) || 0);
    const blob = await res.blob();
    const cache = await caches.open(CACHE);
    await cache.put(audioKey(t.id), new Response(blob, { headers: { 'content-type': blob.type || 'audio/mpeg' } }));
    await saveCovers(t, cache);
    meta[t.id] = {
      id: t.id, title: t.title, trackNo: t.trackNo ?? null, duration: t.duration || 0, albumId: t.albumId, albumTitle: t.albumTitle, kind: t.kind,
      artistId: t.artistId, artistName: t.artistName, hasCover: !!t.hasCover, coverV: t.coverV || 0, ready: true, fav: !!t.fav, size: blob.size, addedAt: Date.now(),
    };
    save();
    try { navigator.storage?.persist?.(); } catch { /* sin permiso */ } // pide que el teléfono no la borre si anda justo de espacio
  } finally { busy.delete(t.id); emit(); }
}

/** Baja una lista de canciones, de a una. Devuelve cuántas quedaron guardadas; lanza el error si falta espacio. */
export async function downloadMany(tracks) {
  const todo = tracks.filter((t) => t.ready !== false && !t.upcoming && !has(t.id));
  if (!todo.length) return 0;
  if (job) throw Object.assign(new Error('ocupado'), { code: 'ocupado' });
  const aborter = new AbortController();
  job = { total: todo.length, done: 0, aborter, error: null };
  emit();
  let ok = 0;
  try {
    for (const t of todo) {
      if (aborter.signal.aborted) break;
      try { await downloadTrack(t, { signal: aborter.signal }); ok++; }
      catch (err) { if (err.code === 'espacio') throw err; if (aborter.signal.aborted) break; /* una canción que falla no frena al resto */ }
      job.done++; emit();
    }
  } finally { job = null; emit(); }
  return ok;
}
export function cancelJob() { job?.aborter.abort(); }

export async function removeTrack(id) {
  const t = meta[id]; if (!t) return;
  delete meta[id]; save();
  try {
    const cache = await caches.open(CACHE);
    await cache.delete(audioKey(id));
    if (!Object.values(meta).some((x) => x.albumId === t.albumId)) {
      for (const v of ['s', 'm', 'l']) await cache.delete(coverUrl(t.albumId, v, t.coverV));
    }
  } catch { /* ya no estaba */ }
  emit();
}
export async function removeMany(ids) { for (const id of ids) await removeTrack(id); }
export async function removeAll() {
  meta = {}; save();
  try { await caches.delete(CACHE); } catch { /* sin caché */ }
  emit();
}

/** Si el teléfono borró archivos para liberar espacio, se olvidan también sus datos. Se llama al abrir la app. */
export async function verify() {
  if (!supported() || !count()) return;
  try {
    const keys = (await (await caches.open(CACHE)).keys()).map((r) => new URL(r.url).pathname);
    const have = new Set(keys);
    let changed = false;
    for (const id of Object.keys(meta)) if (!have.has(audioKey(id))) { delete meta[id]; changed = true; }
    if (changed) { save(); emit(); }
  } catch { /* sin comprobar */ }
}

/** Las descargas son de UNA persona: si en este aparato entra otra, se borran. */
export async function bindUser(userId) {
  let prev = null;
  try { prev = localStorage.getItem(USER_KEY); } catch { /* sin guardado */ }
  if (prev !== null && prev !== String(userId)) await removeAll();
  try { localStorage.setItem(USER_KEY, String(userId)); } catch { /* sin guardado */ }
  verify();
}

export function fmtBytes(n) {
  if (n >= 1073741824) return `${(n / 1073741824).toFixed(1).replace('.', ',')} GB`;
  return `${Math.max(1, Math.round(n / 1048576))} MB`;
}
