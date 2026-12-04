// Ecualizador de 10 bandas (Web Audio). Es OPCIONAL y viene apagado: mientras no lo actives, la música NO pasa por Web Audio
// (así no se toca la reproducción con la pantalla bloqueada del iPhone). No aplica a lo que suena en el Onkyo.
export const BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const LABELS = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
export const MAX_DB = 12;
export const PRESETS = {
  'Plano': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Más graves': [7, 6, 5, 3, 1, 0, 0, 0, 0, 0],
  'Más agudos': [0, 0, 0, 0, 0, 1, 3, 5, 6, 7],
  'Voces': [-3, -2, -1, 1, 3, 4, 3, 1, 0, -1],
  'Rock': [5, 4, 2, 0, -1, -1, 1, 3, 4, 5],
  'Pop': [-1, 1, 3, 4, 3, 0, -1, -1, 1, 2],
  'Disco funky': [6, 5, 2, 0, -2, -1, 1, 3, 5, 6],
  'Noche tranquila': [3, 2, 1, 0, 0, -1, -2, -3, -4, -5],
};

const KEY = 'ebs_eq';
const load = () => {
  try { const j = JSON.parse(localStorage.getItem(KEY)); if (j && Array.isArray(j.gains) && j.gains.length === BANDS.length) return { on: !!j.on, gains: j.gains.map((g) => Math.max(-MAX_DB, Math.min(MAX_DB, Number(g) || 0))) }; } catch { /* sin guardado */ }
  return { on: false, gains: PRESETS.Plano.slice() };
};
let state = load();
// iPhone: con el ecualizador puesto, la música se pausaba al minimizar o bloquear. Por eso, tras esta actualización, vuelve a quedar apagado (una sola vez).
try {
  if (/iPad|iPhone|iPod/.test(navigator.userAgent) && localStorage.getItem('ebs_eq_reset') !== '2') { state.on = false; localStorage.setItem('ebs_eq_reset', '2'); localStorage.setItem(KEY, JSON.stringify(state)); }
} catch { /* sin guardado */ }
let logger = () => {};
export const setLogger = (fn) => { logger = fn; };
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* sin guardado */ } };

let decks = [];
let ctx = null, pre = null, filters = [];
const subs = new Set();
const emit = () => subs.forEach((fn) => { try { fn(); } catch { /* oyente roto */ } });
export const on = (fn) => { subs.add(fn); return () => subs.delete(fn); };

export const setDecks = (els) => { decks = els; };
export const isOn = () => state.on;
export const gains = () => state.gains.slice();
export const supported = () => !!(window.AudioContext || window.webkitAudioContext);
export const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const presetName = () => Object.entries(PRESETS).find(([, v]) => v.every((g, i) => g === state.gains[i]))?.[0] ?? null;

/** Aplica las ganancias a los filtros (si no está activo, todo en cero = suena igual que sin ecualizador). */
function apply() {
  if (!ctx) return;
  const g = state.on ? state.gains : state.gains.map(() => 0);
  filters.forEach((f, i) => f.gain.setTargetAtTime(g[i], ctx.currentTime, 0.015));
  // se baja un poco el volumen general si se sube mucho algún grupo, para que no suene recortado
  const boost = Math.max(0, ...g);
  pre.gain.setTargetAtTime(10 ** (-(boost * 0.6) / 20), ctx.currentTime, 0.02);
}

/** Crea el circuito de audio (solo si está activo). Debe llamarse dentro de un toque de la persona (iOS lo exige). */
export function ensure() {
  if (!state.on || !supported()) return;
  if (!ctx) {
    try {
      try { if (navigator.audioSession) { navigator.audioSession.type = 'playback'; logger('eq: audioSession playback'); } } catch { /* Safari antiguo */ }
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      ctx.addEventListener('statechange', () => logger('eq: contexto', `${ctx.state}${document.hidden ? ' (OCULTA)' : ''}`));
      pre = ctx.createGain();
      filters = BANDS.map((f, i) => {
        const b = ctx.createBiquadFilter();
        b.type = i === 0 ? 'lowshelf' : i === BANDS.length - 1 ? 'highshelf' : 'peaking';
        b.frequency.value = f; b.Q.value = 1.1; b.gain.value = 0;
        return b;
      });
      pre.connect(filters[0]);
      filters.forEach((b, i) => { if (i) filters[i - 1].connect(b); });
      filters[filters.length - 1].connect(ctx.destination);
      for (const el of decks) ctx.createMediaElementSource(el).connect(pre); // desde aquí el audio de cada reproductor pasa por el ecualizador
    } catch { ctx = null; return; }
  }
  apply();
  resume();
}
/** Si el teléfono o el navegador detuvo el audio (llamada, otra app), se vuelve a poner en marcha. */
export function resume() { if (ctx && ctx.state !== 'running') ctx.resume?.().catch(() => {}); }

export const built = () => !!ctx;
export function setOn(v) {
  state.on = !!v; save();
  if (state.on) ensure(); else apply(); // apagado: queda "plano" (si ya se había activado, el circuito sigue ahí hasta reiniciar la app)
  emit();
}
export function setGain(i, db) {
  state.gains[i] = Math.max(-MAX_DB, Math.min(MAX_DB, Math.round(db * 2) / 2)); save(); apply(); emit();
}
export function setPreset(name) {
  if (!PRESETS[name]) return;
  state.gains = PRESETS[name].slice(); save(); apply(); emit();
}
/** Para pruebas: estado interno del circuito. */
export const debug = () => ({ built: !!ctx, state: ctx?.state ?? null, gains: filters.map((f) => f.gain.value), pre: pre?.gain.value ?? null });

// al volver a la app o tras una llamada, el audio se reanuda solo
document.addEventListener('visibilitychange', () => { if (ctx) logger('eq: pantalla', document.hidden ? 'oculta' : 'vuelve'); if (!document.hidden) resume(); });
window.addEventListener('pageshow', resume);
