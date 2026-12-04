// Reproductor: cola, aleatorio, repetir, Media Session (pantalla bloqueada) y recuerdo de lo último que sonaba.
import { get, post, coverUrl, streamUrl } from './api.js';
import * as offline from './offline.js';
import * as eq from './eq.js';

// El audio se descarga COMPLETO a la memoria del teléfono antes de sonar (y la canción siguiente se prepara mientras suena la actual).
// Así saltar a otro minuto, retomar donde ibas y pasar a la siguiente funcionan igual en cualquier teléfono, sin depender de la red.
// Dos reproductores ("mazos"): mientras uno suena, el otro ya tiene cargada la canción siguiente. Cerca del final, la siguiente
// arranca SIN esperar a que termine la actual: con el teléfono bloqueado iOS congela la app justo cuando el audio se detiene, y la
// orden de "pasar a la siguiente" se quedaba esperando hasta desbloquear.
const mkAudio = (name) => { const a = new Audio(); a.preload = 'auto'; a.setAttribute('playsinline', ''); a.dataset.deck = name; return a; };
const decks = [mkAudio('A'), mkAudio('B')];
eq.setDecks(decks);
eq.setLogger((n, d) => log(n, d || ''));
let volume = 1;
try { const v = localStorage.getItem('ebs_vol'); if (v !== null && Number(v) >= 0 && Number(v) <= 1) volume = Number(v); } catch { /* sin guardado */ }
for (const d of decks) d.volume = volume;
export const getVolume = () => volume;
/** Volumen de la música en este aparato (0 a 1). En iPhone no hace nada (iOS lo controla con los botones del teléfono). */
export function setVolume(v) {
  volume = Math.min(1, Math.max(0, Number(v) || 0));
  for (const d of decks) d.volume = volume;
  try { localStorage.setItem('ebs_vol', String(volume)); } catch { /* sin guardado */ }
  emit('change');
}
let audio = decks[0];  // el que suena (o sonaría)
let spare = decks[1];  // el que tiene lista la siguiente

const subs = { change: new Set(), time: new Set(), error: new Set(), blocked: new Set() };
const emit = (type, arg) => subs[type].forEach((fn) => fn(arg === undefined && type === 'change' ? st : arg)); // los oyentes de "change" esperan siempre el estado
export const on = (type, fn) => { subs[type].add(fn); return () => subs[type].delete(fn); };

const st = {
  original: [],      // cola en el orden original
  queue: [],         // cola en el orden de reproducción
  index: -1,
  shuffle: false,
  repeat: 'off',     // off | all | one
  playing: false,
  loading: false,    // descargando la canción
  wantPlay: false,   // el usuario quiere que suene (aunque todavía se esté descargando)
};
let errorStreak = 0;
let countedPlayFor = null;
let pendingSeek = null;
let loadToken = 0;
let loadedId = null;     // canción que realmente está cargada en el reproductor
let restorePos = 0;      // posición guardada de la última vez (se usa al apretar play)

// Modo "control remoto": la música suena en otro aparato (el Onkyo) y los botones de la app lo manejan a él.
// El teléfono queda en silencio; la cola de aquí es la misma que se envió, así que el índice coincide.
let remote = null; // { playing(), position(), duration(), toggle(), next(), prev(), jump(i), leave() }
// "Sombra": un audio SILENCIOSO de la misma duración que la canción del Onkyo, que avanza junto con él. Así iOS dibuja la tarjeta de la
// pantalla bloqueada (barra, tiempo, pausa) con un audio real, sin depender de que el JavaScript siga corriendo en segundo plano.
let shadowUrl = null;
let shadowFor = null;
let shadowInterrupted = false; // otra app (WhatsApp, llamada…) nos quitó el audio
function silentWav(sec) {
  const rate = 8000;
  const n = Math.max(rate, Math.ceil(sec * rate));
  const buf = new Uint8Array(44 + n).fill(128);
  const dv = new DataView(buf.buffer);
  const tag = (o, t) => { for (let i = 0; i < 4; i++) buf[o + i] = t.charCodeAt(i); };
  tag(0, 'RIFF'); dv.setUint32(4, 36 + n, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, rate, true);
  dv.setUint32(28, rate, true); dv.setUint16(32, 1, true); dv.setUint16(34, 8, true); tag(36, 'data'); dv.setUint32(40, n, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
function dropShadow() {
  if (shadowUrl) URL.revokeObjectURL(shadowUrl);
  shadowUrl = null; shadowFor = null;
  for (const el of decks) delete el.dataset.shadow;
}
function syncShadow() {
  if (!remote) return;
  const t = current();
  if (!t) return;
  const pos = remote.position();
  const pl = remote.playing();
  if (shadowFor !== t.id) { // canción nueva en el Onkyo: sombra nueva, empezando donde va el Onkyo
    dropShadow();
    shadowUrl = silentWav((remote.duration() || t.duration || 300) + 2);
    shadowFor = t.id;
    audio.loop = false;
    audio.dataset.shadow = '1';
    audio.src = shadowUrl;
    audio.addEventListener('loadedmetadata', () => { try { audio.currentTime = Math.min(remote?.position() || 0, audio.duration || 0); } catch { /* sin posición */ } if (remote?.playing()) audio.play().catch(() => {}); }, { once: true });
  } else if (audio.readyState >= 1 && Math.abs(audio.currentTime - pos) > 1.5) {
    try { audio.currentTime = pos; } catch { /* sin posición */ }
  }
  if (pl && audio.paused && !shadowInterrupted && audio.readyState >= 1) audio.play().catch(() => {});
  if (!pl && !audio.paused) { selfPause = true; audio.pause(); }
}

export function setRemote(r) {
  remote = r;
  if (r) {
    st.playing = false; st.wantPlay = false; loadToken++; streamingId = null; pendingSwap = null; // se cancela cualquier descarga en curso
    spare.pause(); spareId = null;
    audio.pause(); loadedId = null; dropShadow();
    syncShadow();
  } else {
    audio.pause(); audio.loop = false; loadedId = null;
    audio.removeAttribute('src'); audio.load();
    dropShadow();
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = current() ? 'paused' : 'none';
  }
  remoteMedia();
  emit('change'); emit('time');
}
export const isRemote = () => !!remote;
// Al abrir la app con el Onkyo elegido, lo que pongas espera un instante a saber si el Onkyo sigue ahí (así nunca suena primero el teléfono).
let gate = null;
export function holdPlays(p) {
  const g = Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, 2500))]);
  gate = g;
  g.then(() => { if (gate === g) gate = null; });
}
/** Al volver a abrir la app con el Onkyo sonando: se recupera su cola sin tocar el audio del teléfono. */
export function adoptQueue(tracks, index) {
  st.original = tracks.slice(); st.queue = tracks.slice(); st.index = Math.max(0, Math.min(index, tracks.length - 1));
  st.shuffle = false; loadedId = null; restorePos = 0; pendingSeek = null;
  emit('change');
}
/** El aparato remoto cambió de canción: se muestra la misma aquí, sin cargar ni sonar nada en el teléfono. */
export function syncIndex(i) { if (remote && st.queue[i] && st.index !== i) { st.index = i; remoteMedia(); emit('change'); if (needMix()) extendMix(); } }
export const refresh = () => { remoteMedia(); emit('change'); emit('time'); };
/** Pantalla bloqueada con el Onkyo: título, estado y posición vienen del Onkyo, no del audio del teléfono. */
function remoteMedia() {
  if (!remote || !('mediaSession' in navigator)) return;
  syncShadow();
  updateMediaSession();
  const ms = navigator.mediaSession;
  const pl = remote.playing();
  ms.playbackState = pl ? 'playing' : 'paused';
  const d = duration();
  if (ms.setPositionState && Number.isFinite(d) && d > 0) {
    try { ms.setPositionState({ duration: d, playbackRate: pl ? 1 : 0.0001, position: Math.min(Math.max(0, position()), d) }); } catch { /* no soportado */ }
  }
}
export const tickTime = () => emit('time');

/** Lo que muestran los botones: suena, o va a sonar apenas termine de descargar. */
export const isPlayingUI = (s = st) => (remote ? remote.playing() : s.playing || (s.loading && s.wantPlay));
export const state = () => st;
export const current = () => st.queue[st.index] || null;
const isLoaded = () => !!current() && loadedId === current().id;
export const position = () => (remote ? remote.position() : isLoaded() ? audio.currentTime || 0 : restorePos || pendingSeek || 0);
export const duration = () => (remote ? remote.duration() || current()?.duration || 0 : isLoaded() && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : current()?.duration || 0);

// ---------- registro para diagnóstico (pantalla "Diagnóstico del audio") ----------
const logs = [];
function log(e, extra = '', el = audio) {
  const seek = el.seekable?.length ? `${el.seekable.start(0).toFixed(1)}-${el.seekable.end(el.seekable.length - 1).toFixed(1)}` : '-';
  logs.push(`${new Date().toLocaleTimeString('es')} [${el.dataset.deck}${el === audio ? '*' : ''}] ${e} t=${(el.currentTime || 0).toFixed(1)} rs=${el.readyState} ns=${el.networkState} seek=${seek}${document.hidden ? ' OCULTA' : ''}${extra ? ' ' + extra : ''}`);
  if (logs.length > 120) logs.shift();
}
for (const el of decks) {
  for (const ev of ['loadedmetadata', 'canplay', 'playing', 'pause', 'ended', 'error', 'stalled', 'waiting', 'seeking', 'seeked', 'emptied', 'abort']) {
    el.addEventListener(ev, () => log(ev, ev === 'error' ? `code=${el.error?.code}` : '', el));
  }
}
export function debugInfo() {
  return {
    logs: logs.slice().reverse(),
    audio: {
      paused: audio.paused, ended: audio.ended, currentTime: audio.currentTime, duration: audio.duration, readyState: audio.readyState,
      networkState: audio.networkState, source: isSilent() ? 'silencio' : audio.src.startsWith('blob:') ? 'memoria (blob)' : audio.src ? (streamingId != null ? 'streaming' : 'red') : 'ninguna',
      seekable: audio.seekable?.length ? `${audio.seekable.start(0).toFixed(1)} a ${audio.seekable.end(audio.seekable.length - 1).toFixed(1)}` : 'nada',
    },
    spare: { id: spareId, paused: spare.paused, source: spare.src.startsWith('blob:') ? 'blob' : spare.src ? 'otro' : 'ninguna' },
    cache: [...cache.entries()].map(([id, e]) => `${id}${e.url ? ' listo' : ' bajando'}`),
    queue: `${st.index + 1}/${st.queue.length}`, loadedId, state: { ...st, queue: undefined, original: undefined },
  };
}

// ---------- descarga de canciones a memoria ----------
const cache = new Map(); // id de canción -> { controller, url, promise }
function entryFor(t) {
  let e = cache.get(t.id);
  if (e) return e;
  const controller = new AbortController();
  e = { controller, url: null, promise: null };
  const fromNet = () => fetch(streamUrl(t.id), { credentials: 'same-origin', signal: controller.signal }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.blob(); });
  // Si la descargaste para escuchar sin conexión, suena de la copia guardada en el aparato (y solo si falta, se baja)
  e.promise = (offline.has(t.id) ? offline.blobFor(t.id).then((b) => b || fromNet()) : fromNet())
    .then((b) => { e.url = URL.createObjectURL(b.type ? b : new Blob([b], { type: 'audio/mpeg' })); log('descarga lista', `id=${t.id} ${(b.size / 1048576).toFixed(1)}MB`); return e.url; });
  e.promise.catch((err) => { if (cache.get(t.id) === e) cache.delete(t.id); log('descarga falló', `id=${t.id} ${err.message}`); });
  cache.set(t.id, e);
  return e;
}
/** Baja por adelantado una canción (al abrir un álbum): al tocar "Reproducir" ya está en memoria y suena al instante, sin depender de la red,
 *  aunque bloquees el teléfono o cambies de app justo después (iOS pausa lo que aún no terminó de cargar si la app pasa a segundo plano). */
const warmed = [];
export function warm(t) {
  if (!t || remote || t.ready === false || t.upcoming || cache.has(t.id)) return;
  entryFor(t).promise.catch(() => {});
  warmed.push(t.id);
  while (warmed.length > 3) { // se guardan pocas, para no gastar memoria ni datos
    const id = warmed.shift();
    const keep = new Set([st.queue[st.index - 1]?.id, st.queue[st.index]?.id, st.queue[st.index + 1]?.id]);
    const e = cache.get(id);
    if (e && !keep.has(id)) { e.controller.abort(); if (e.url) URL.revokeObjectURL(e.url); cache.delete(id); }
  }
}
function trim(keep) {
  for (const [id, e] of cache) {
    if (keep.has(id)) continue;
    e.controller.abort();
    if (e.url) URL.revokeObjectURL(e.url);
    cache.delete(id);
  }
}
/** Mantiene en memoria la anterior, la actual y la siguiente, y empieza a bajar la siguiente. */
/** Con el Onkyo, los cambios de la cola (agregar, quitar, "siguiente") también se le avisan, sin interrumpir lo que suena. */
function syncRemoteQueue() { if (remote) remote.setQueue(st.queue.map((t) => t.id)); }

/** Cuando la cola está por terminar (y no se repite), se le agrega un mix al azar de toda la música lista: nunca se queda en silencio. */
let mixPending = null;
const needMix = () => st.repeat === 'off' && st.queue.length > 0 && st.index >= st.queue.length - 2;
function extendMix() {
  if (mixPending) return mixPending;
  if (st.repeat !== 'off') return Promise.resolve(0);
  mixPending = get('/api/shuffle').then(({ tracks }) => tracks).catch(() => shuffled(offline.list())).then((tracks) => {
    const inQueue = new Set(st.queue.map((t) => t.id));
    let fresh = tracks.filter((t) => t.ready !== false && !inQueue.has(t.id));
    if (!fresh.length) fresh = tracks.filter((t) => t.ready !== false && t.id !== current()?.id); // biblioteca chica: algunas se repiten
    if (!fresh.length) return 0;
    st.queue.push(...fresh); st.original.push(...fresh);
    log('mix automático', `+${fresh.length} canciones`);
    syncRemoteQueue(); refreshSpare(); changed();
    return fresh.length;
  }).catch(() => 0).finally(() => { mixPending = null; });
  return mixPending;
}

function prefetch(index) {
  if (needMix()) extendMix();
  if (remote) return; // el teléfono no descarga nada: suena en el Onkyo
  const q = st.queue;
  const next = q[index + 1] || (st.repeat === 'all' ? q[0] : null);
  const prev = q[index - 1];
  trim(new Set([q[index]?.id, next?.id, prev?.id].filter((x) => x != null)));
  if (next) entryFor(next).promise.catch(() => {});
  refreshSpare();
}

// ---------- desbloqueo del audio (iPhone solo deja sonar si el primer play viene de un toque) ----------
const SILENT = '/silence.wav'; // medio segundo de silencio, propio de la app (el CSP no deja usar data: en audio)
const SILENT_LONG = '/silence-long.wav'; // 10 s de silencio: se repite mientras la música suena en el Onkyo para que iOS siga mostrando la tarjeta de la pantalla bloqueada
const isSilentEl = (el) => (remote && el === audio) || /\/silence(-long)?\.wav$/.test(el.src); // con el Onkyo, el reproductor activo es una "sombra" silenciosa
const isSilent = () => isSilentEl(audio);
let unlocked = false;
function unlock() {
  eq.ensure();
  if (remote) { unlocked = true; resumeShadow(); return; } // con el Onkyo no se toca el audio del teléfono (es la sombra); solo se intenta que suene
  if (unlocked) return;
  if (audio.src && !isSilent()) { unlocked = true; return; } // ya hay una canción cargada: el reproductor ya está habilitado
  unlocked = true;
  for (const el of decks) {
    try {
      if (el.src && !isSilentEl(el)) continue;
      el.src = SILENT;
      const p = el.play();
      // Si otra canción se carga enseguida, este play se interrumpe (AbortError): es normal y NO significa que falló.
      if (p?.catch) p.catch((err) => { if (err?.name === 'NotAllowedError') unlocked = false; });
    } catch { unlocked = false; }
  }
  log('desbloqueo');
}

// ---------- traspaso anticipado a la siguiente canción ----------
let spareId = null;
let spareToken = 0;
const nextIndexForHandoff = () => {
  if (st.repeat === 'one') return -1;
  const i = st.index + 1;
  return i < st.queue.length ? i : (st.repeat === 'all' && st.queue.length > 1 ? 0 : -1);
};
/** Deja lista, en el reproductor libre, la canción que viene. */
function refreshSpare() {
  const ni = nextIndexForHandoff();
  const nt = ni >= 0 ? st.queue[ni] : null;
  if (!nt) { spareId = null; return; }
  if (spareId === nt.id) return;
  if (!spare.paused && !spare.ended && !isSilentEl(spare)) return; // todavía suena el final de la anterior: se reintenta luego
  const my = ++spareToken;
  spareId = null;
  entryFor(nt).promise.then((url) => {
    if (my !== spareToken) return;
    if (!spare.paused && !isSilentEl(spare)) return;
    spare.src = url;
    spare.load();
    spareId = nt.id;
    log('siguiente lista', `id=${nt.id}`, spare);
  }).catch(() => {});
}
let handingOff = false;
let handoffToken = 0;
function maybeHandoff() {
  if (handingOff || spareId == null || isSilent() || audio.paused || !st.wantPlay) return; // si pausaste, no se arranca la siguiente
  const d = audio.duration;
  if (!(d > 0) || d - audio.currentTime > 0.5) return;
  const ni = nextIndexForHandoff();
  const nt = ni >= 0 ? st.queue[ni] : null;
  if (!nt || nt.id !== spareId) return;
  const target = spare;
  handingOff = true;
  const hToken = ++handoffToken;
  // Si el teléfono no contesta (llamada, bloqueo, otra app), el traspaso se cancela: una respuesta tardía NO debe hacer sonar la siguiente.
  const giveUp = setTimeout(() => { if (handingOff && hToken === handoffToken) { handingOff = false; handoffToken++; target.pause(); log('traspaso: tardó demasiado, se cancela', '', target); } }, 2500);
  try { target.currentTime = 0; } catch { /* ya está al principio */ }
  const commit = () => {
    clearTimeout(giveUp);
    if (hToken !== handoffToken) { target.pause(); return; } // llegó tarde: ya se canceló
    handingOff = false;
    if (!st.wantPlay) { target.pause(); log('traspaso cancelado: pausaste', '', target); return; }
    if (target !== spare || spareId !== nt.id) { target.pause(); return; } // la cola cambió mientras tanto
    const old = audio;
    audio = target; spare = old;
    spareId = null; spareToken++;
    streamingId = null; pendingSwap = null;
    st.index = ni; loadedId = nt.id; pendingSeek = null; restorePos = 0; st.loading = false; st.wantPlay = true;
    countedPlayFor = nt.id; post('/api/plays', { trackId: nt.id }).catch(() => {});
    log('traspaso', `a id=${nt.id}`);
    updateMediaSession();
    syncPlaying();
    prefetch(ni);
  };
  // Solo se hace el cambio si el segundo reproductor realmente arrancó; si el teléfono lo rechaza, sigue el camino normal (al terminar).
  const p = target.play();
  if (p?.then) p.then(commit, (err) => { clearTimeout(giveUp); if (hToken === handoffToken) handingOff = false; log('traspaso rechazado', err?.name); });
  else commit();
}

function startPlayback() {
  eq.ensure(); // (solo si activaste el ecualizador)
  const p = audio.play();
  if (p?.catch) p.catch((err) => {
    if (err?.name === 'AbortError') return;
    st.playing = false; st.wantPlay = false; log('play rechazado', err?.name); emit('blocked'); changed();
  });
}

function changed() { saveSoon(); emit('change', st); }

let streamingId = null; // canción que suena por streaming mientras se baja su copia
let pendingSwap = null; // copia lista pero con la pantalla bloqueada: el cambio se hace al volver (iOS no deja cambiar el audio en segundo plano)
function swapToBlob(url, id) {
  if (streamingId !== id || current()?.id !== id) return;
  const pos = audio.currentTime || 0;
  const resume = !audio.paused;
  streamingId = null; pendingSwap = null;
  audio.src = url;
  audio.addEventListener('loadedmetadata', () => {
    try { audio.currentTime = pos; } catch { /* sin posición */ }
    if (resume && st.wantPlay) startPlayback();
    updatePositionState(); emit('time');
  }, { once: true });
  log('cambio a la copia en memoria', `id=${id} en ${pos.toFixed(1)}s`);
  changed();
}
function blobReadyWhileStreaming(url, t, index) {
  log('copia lista (suena por streaming)', `id=${t.id}`);
  prefetch(index); // ya se puede ir bajando la siguiente
  if (document.visibilityState === 'visible' || audio.paused) swapToBlob(url, t.id);
  else pendingSwap = { id: t.id, url };
}
/** Al volver a la app: si algo suena cuando no debía, se pausa; y se hace el cambio pendiente a la copia en memoria. */
function reconcile() {
  if (remote) return;
  for (const el of decks) {
    if (el.paused || isSilentEl(el)) continue;
    if ((el === audio && !st.wantPlay) || (el !== audio && !handingOff)) { el.pause(); log('al volver: se pausa un reproductor que no debía sonar', '', el); }
  }
  if (pendingSwap && document.visibilityState === 'visible') swapToBlob(pendingSwap.url, pendingSwap.id);
}
document.addEventListener('visibilitychange', () => { log(document.hidden ? 'pantalla: se oculta/bloquea' : 'pantalla: vuelve'); if (!document.hidden) reconcile(); });
window.addEventListener('pageshow', () => reconcile());

/** Carga la canción de la cola (descargándola si hace falta) y la reproduce. */
function load(index, { autoplay = true, startAt = 0 } = {}) {
  const t = st.queue[index];
  if (!t) return;
  st.index = index;
  countedPlayFor = null;
  pendingSeek = startAt > 0 ? startAt : null;
  restorePos = 0;
  st.wantPlay = autoplay;
  const my = ++loadToken;
  const e = entryFor(t);

  streamingId = null; pendingSwap = null;
  const apply = (url) => {
    if (my !== loadToken) return;
    if (streamingId === t.id) { blobReadyWhileStreaming(url, t, index); return; } // ya está sonando por streaming
    st.loading = false;
    loadedId = t.id;
    spareId = spareId === t.id ? null : spareId; // la lista previa puede ya no corresponder
    audio.loop = false; // (durante la descarga sonaba un silencio en bucle)
    audio.src = url;
    log('cargada', `id=${t.id}`);
    if (st.wantPlay) startPlayback();
    prefetch(index);
    changed();
  };
  if (e.url) apply(e.url);
  else {
    st.loading = true;
    if (!audio.paused && !isSilent()) audio.pause(); // la anterior se detiene mientras baja la nueva
    // Suena YA, por streaming, dentro de tu toque: así iOS la deja arrancar aunque bloquees el teléfono enseguida. Mientras tanto
    // se baja la copia completa a memoria (para saltar de minuto, retomar y pasar a la siguiente sin depender de la red).
    if (autoplay && !remote && !(startAt > 0) && !offline.has(t.id)) { // (si retomas desde un minuto guardado se espera la copia: el streaming de iOS no siempre deja saltar)
      audio.loop = false;
      audio.src = streamUrl(t.id);
      streamingId = t.id; loadedId = t.id; st.loading = false;
      log('suena por streaming', `id=${t.id}`);
      startPlayback();
    }
    e.promise.then(apply).catch((err) => {
      if (my !== loadToken || err?.name === 'AbortError') return;
      st.loading = false; st.playing = false; st.wantPlay = false;
      errorStreak++; emit('error', t); changed();
      if (errorStreak < 3 && st.index < st.queue.length - 1) setTimeout(() => { if (my === loadToken) next({ auto: true }); }, 600);
    });
  }
  updateMediaSession();
  changed();
}

/** Reproduce una lista desde una posición. shuffle:true = botón "Aleatorio"; false = en orden; sin indicar = mantiene el modo. */
export function playTracks(tracks, startIndex = 0, { shuffle } = {}) {
  if (gate) { gate.then(() => playTracks(tracks, startIndex, { shuffle })); return; }
  unlock();
  const ready = tracks.filter((t) => t.ready !== false);
  if (!ready.length) return;
  const start = tracks[startIndex]?.ready === false ? ready[0] : tracks[startIndex] || ready[0];
  st.original = ready.slice();
  if (shuffle === true || shuffle === false) st.shuffle = shuffle;
  if (st.shuffle) {
    const rest = shuffled(ready.filter((t) => t.id !== start.id));
    st.queue = shuffle === true ? shuffled(ready) : [start, ...rest];
    st.index = 0;
  } else {
    st.queue = ready.slice();
    st.index = Math.max(0, ready.findIndex((t) => t.id === start.id));
  }
  errorStreak = 0;
  if (remote) { remote.play(st.queue.map((t) => t.id), st.index); changed(); if (needMix()) extendMix(); return; } // ya elegiste el Onkyo: lo que pongas suena allá, al tiro
  load(st.index);
}

function shuffled(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

export function toggle() {
  if (!current()) return;
  if (gate) { gate.then(() => toggle()); return; }
  if (remote) { resumeShadow(); return remote.toggle(); }
  unlock();
  if (isPlayingUI()) {
    st.wantPlay = false;
    audio.pause();
    changed();
    return;
  }
  st.wantPlay = true;
  if (isLoaded() && !isSilent()) { startPlayback(); changed(); }
  else load(st.index, { autoplay: true, startAt: restorePos || pendingSeek || 0 }); // primera vez tras abrir la app: retoma donde iba
}

export function next({ auto = false } = {}) {
  if (!st.queue.length) return;
  if (remote) { resumeShadow(); return remote.next(); }
  if (!auto) unlock();
  if (auto && st.repeat === 'one') { audio.currentTime = 0; startPlayback(); return; }
  let i = st.index + 1;
  if (i >= st.queue.length) {
    if (st.repeat === 'off') { // terminó la cola: sigue un mix de toda la música; si no hay de dónde sacarlo, queda detenida (o vuelve al principio si fue un toque)
      extendMix().then((n) => {
        if (n && st.index + 1 < st.queue.length) next({ auto });
        else if (auto) { audio.pause(); st.playing = false; st.wantPlay = false; seek(0); changed(); }
        else load(0, { autoplay: true });
      });
      return;
    }
    i = 0;
  }
  load(i, { autoplay: !auto || st.wantPlay }); // si pausaste, la que sigue queda lista pero no arranca sola
}

export function prev() {
  if (!st.queue.length) return;
  if (remote) { resumeShadow(); return remote.prev(); }
  unlock();
  if (position() > 3 || st.index === 0) { seek(0); return; }
  load(st.index - 1);
}

export function seek(sec) {
  if (!Number.isFinite(sec)) return;
  if (remote) return remote.seek(sec); // el Onkyo salta de minuto por DLNA (Seek)
  const d = duration();
  const target = Math.max(0, d ? Math.min(sec, d) : sec);
  if (!isLoaded()) { pendingSeek = target; restorePos = target; emit('time'); return; } // todavía descargando: se aplica al cargar
  audio.currentTime = target;
  log('seek', `a ${target.toFixed(1)}`);
  updatePositionState();
  emit('time');
}

export function jumpTo(i) { if (remote) { if (st.queue[i]) remote.jump(i); return; } if (st.queue[i]) { unlock(); load(i); } }

export function toggleShuffle() {
  const cur = current();
  st.shuffle = !st.shuffle;
  if (!cur) { changed(); return; }
  if (st.shuffle) {
    st.queue = [cur, ...shuffled(st.queue.filter((t, i) => i !== st.index))];
    st.index = 0;
  } else {
    const order = new Map(st.original.map((t, i) => [t.id, i]));
    st.queue = st.queue.slice().sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9));
    st.index = st.queue.findIndex((t) => t.id === cur.id);
  }
  prefetch(st.index);
  changed();
}

export function cycleRepeat() {
  st.repeat = st.repeat === 'off' ? 'all' : st.repeat === 'all' ? 'one' : 'off';
  prefetch(st.index);
  changed();
}

export function playNext(track) {
  if (track.ready === false) return;
  if (!st.queue.length) { playTracks([track], 0); return; }
  st.queue.splice(st.index + 1, 0, track);
  st.original.push(track);
  prefetch(st.index);
  syncRemoteQueue();
  changed();
}
export function addToQueue(track) {
  if (track.ready === false) return;
  if (!st.queue.length) { playTracks([track], 0); return; }
  st.queue.push(track);
  st.original.push(track);
  prefetch(st.index);
  syncRemoteQueue();
  changed();
}
export function removeFromQueue(i) {
  if (i === st.index || !st.queue[i]) return;
  const [t] = st.queue.splice(i, 1);
  st.original = st.original.filter((x) => x.id !== t.id);
  if (i < st.index) st.index--;
  prefetch(st.index);
  syncRemoteQueue();
  changed();
}

/** Mantiene el corazón de las canciones al día en la cola sin recargar. */
export function setFav(trackId, fav) {
  for (const list of [st.queue, st.original]) for (const t of list) if (t.id === trackId) t.fav = fav;
  emit('change', st);
}

// ---------- eventos del audio (solo importan los del reproductor activo) ----------
const syncPlaying = () => {
  st.playing = !audio.paused && !isSilent();
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = st.playing ? 'playing' : (current() ? 'paused' : 'none');
  changed();
};
/** Con la pantalla bloqueada, iOS pausa una canción que todavía no cargó (aún no sabe si tiene audio). Apenas carga, se intenta de nuevo. */
function retryInBackground(why) {
  if (remote || !document.hidden || !st.wantPlay || !audio.paused || isSilent() || !audio.src) return;
  log('reintento en segundo plano', why);
  const p = audio.play();
  if (p?.then) p.then(() => log('reintento en segundo plano: sonó'), (err) => log('reintento en segundo plano: rechazado', err?.name));
}
let lastTick = 0;
function wire(el) {
  const active = () => el === audio;
  // Candado: el teléfono solo suena si TÚ lo pediste (o la cola pasó sola a la siguiente). Si algo lo reanuda por su cuenta
  // (iOS al volver a la app, un accesorio Bluetooth, etc.) se vuelve a pausar; y el reproductor de reserva jamás suena solo.
  const unrequested = () => !remote && !isSilentEl(el) && ((el === audio && !st.wantPlay) || (el !== audio && !handingOff));
  el.addEventListener('play', () => {
    if (unrequested()) { el.pause(); log('play no pedido: se vuelve a pausar', '', el); return; }
    if (active() && !isSilent()) syncPlaying();
  });
  el.addEventListener('pause', () => {
    if (!active()) { refreshSpare(); return; } // el reproductor anterior terminó de sonar: se prepara la siguiente
    if (!isSilent() && !el.ended) syncPlaying();
  });
  el.addEventListener('ended', () => {
    if (!active()) { refreshSpare(); return; }  // terminó el final de la canción anterior: se prepara la siguiente
    if (!isSilent() && el.ended) next({ auto: true }); // si el evento es viejo (otra canción ya cargada) se ignora
  });
  el.addEventListener('canplay', () => { if (active()) retryInBackground('canplay'); });
  el.addEventListener('loadedmetadata', () => {
    if (!active() || isSilent()) return;
    retryInBackground('loadedmetadata');
    if (pendingSeek != null) { el.currentTime = Math.min(pendingSeek, (el.duration || pendingSeek) - 0.1); pendingSeek = null; }
    updatePositionState();
    emit('time');
  });
  el.addEventListener('playing', () => {
    if (!active() || isSilent()) return;
    errorStreak = 0;
    const t = current();
    if (t && countedPlayFor !== t.id) { countedPlayFor = t.id; post('/api/plays', { trackId: t.id }).catch(() => {}); }
  });
  el.addEventListener('timeupdate', () => {
    if (!active() || isSilent()) return;
    emit('time');
    if (spareId == null) refreshSpare();
    maybeHandoff();
    const now = Date.now();
    if (now - lastTick > 1000) { lastTick = now; updatePositionState(); }
    if (now - lastSave > 5000) saveSoon(true);
  });
  el.addEventListener('error', () => {
    if (!active() || isSilent() || !current()) return;
    if (streamingId != null) { // el streaming falló: se usa la copia completa apenas esté lista
      log('streaming falló: se espera la copia', `id=${streamingId}`);
      const id = streamingId; streamingId = null; loadedId = null; st.loading = true;
      if (pendingSwap && pendingSwap.id === id) { const u = pendingSwap.url; pendingSwap = null; el.src = u; loadedId = id; st.loading = false; if (st.wantPlay) startPlayback(); }
      changed();
      return;
    }
    errorStreak++;
    emit('error', current());
    if (errorStreak < 3 && st.index < st.queue.length - 1) setTimeout(() => next({ auto: true }), 600);
    else { st.playing = false; changed(); }
  });
}
decks.forEach(wire);
// Mientras la música suena en el Onkyo, el silencio del teléfono nunca debe quedar pausado (si no, iOS retira la tarjeta de la pantalla bloqueada).
// Si otra app toma el audio (nota de voz de WhatsApp, llamada, grabar un audio), iOS pausa la sombra: NO se pelea por recuperarlo.
// Se reanuda solo cuando tú vuelves a tocar la app o aprietas play en la tarjeta.
let selfPause = false;
for (const el of decks) el.addEventListener('pause', () => {
  if (remote && el === audio && !selfPause && remote.playing()) shadowInterrupted = true;
  selfPause = false;
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && remote) resumeShadow(); });
export function resumeShadow() { shadowInterrupted = false; syncShadow(); }

// ---------- pantalla bloqueada / controles del celular ----------
function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  registerMediaHandlers();
  const t = current();
  if (!t) { navigator.mediaSession.metadata = null; return; }
  const artwork = t.hasCover
    ? [['s', 240], ['m', 640], ['l', 1200]].map(([v, n]) => ({ src: coverUrl(t.albumId, v, t.coverV), sizes: `${n}x${n}`, type: 'image/jpeg' }))
    : [{ src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' }];
  navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artistName, album: t.albumTitle, artwork });
}
function updatePositionState() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  const d = audio.duration;
  if (!Number.isFinite(d) || d <= 0) return;
  try { navigator.mediaSession.setPositionState({ duration: d, playbackRate: audio.playbackRate || 1, position: Math.min(audio.currentTime, d) }); } catch { /* algunos navegadores no lo aceptan */ }
}
/** Botones de la pantalla de bloqueo: solo anterior/siguiente (como Spotify). Se vuelven a registrar en cada canción por si iOS los olvida. */
function registerMediaHandlers() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  const set = (name, fn) => { try { ms.setActionHandler(name, fn); } catch { /* acción no disponible */ } };
  set('play', () => { if (remote && remote.playing() && audio.paused) { resumeShadow(); return; } if (!isPlayingUI()) toggle(); });
  set('pause', () => { if (isPlayingUI()) toggle(); });
  set('previoustrack', () => prev());
  set('nexttrack', () => next());
  // Si se registraran seekbackward/seekforward, iOS mostraría "±10 s" en vez de anterior/siguiente. Se dejan explícitamente sin acción.
  set('seekbackward', null);
  set('seekforward', null);
  set('seekto', (d) => { if (d.fastSeek && audio.fastSeek) audio.fastSeek(d.seekTime); else seek(d.seekTime); });
  set('stop', () => { st.wantPlay = false; audio.pause(); seek(0); });
}
registerMediaHandlers();

// ---------- recordar lo último que sonaba ----------
const KEY = 'ebs_player_v1';
let saveTimer = null;
let lastSave = 0;
function saveSoon(now = false) {
  clearTimeout(saveTimer);
  const doSave = () => {
    lastSave = Date.now();
    try {
      if (!st.queue.length) { localStorage.removeItem(KEY); return; }
      localStorage.setItem(KEY, JSON.stringify({
        ids: st.queue.map((t) => t.id), orig: st.original.map((t) => t.id), index: st.index, pos: Math.floor(position()),
        shuffle: st.shuffle, repeat: st.repeat,
      }));
    } catch { /* almacenamiento no disponible */ }
  };
  if (now) doSave(); else saveTimer = setTimeout(doSave, 400);
}

// Al salir de la app (o bloquear el teléfono) se guarda la posición exacta.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveSoon(true); });
window.addEventListener('pagehide', () => saveSoon(true));

export async function restore() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { saved = null; }
  if (!saved?.ids?.length) return;
  try {
    const ids = [...new Set([...saved.ids, ...(saved.orig || [])])];
    const { tracks } = await get(`/api/tracks?ids=${ids.slice(0, 300).join(',')}`);
    const by = new Map(tracks.map((t) => [t.id, t]));
    const queue = saved.ids.map((i) => by.get(i)).filter(Boolean);
    if (!queue.length) return;
    const curId = saved.ids[saved.index];
    st.queue = queue;
    st.original = (saved.orig || saved.ids).map((i) => by.get(i)).filter(Boolean);
    st.index = Math.max(0, queue.findIndex((t) => t.id === curId));
    st.shuffle = !!saved.shuffle;
    st.repeat = saved.repeat || 'off';
    // No se descarga nada hasta que aprietes play (así no gasta datos solo por abrir la app); retoma desde donde ibas.
    restorePos = saved.pos || 0;
    updateMediaSession();
    changed();
    emit('time');
  } catch { /* si falla, simplemente no se restaura */ }
}

export function reset() {
  loadToken++; spareToken++; spareId = null;
  for (const el of decks) { el.pause(); el.removeAttribute('src'); el.load(); }
  trim(new Set());
  loadedId = null; restorePos = 0; pendingSeek = null; unlocked = false;
  st.queue = []; st.original = []; st.index = -1; st.playing = false; st.loading = false; st.wantPlay = false;
  try { localStorage.removeItem(KEY); } catch { /* nada */ }
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  emit('change', st);
}
