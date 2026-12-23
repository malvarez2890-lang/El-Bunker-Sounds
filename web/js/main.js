import { h, icon, clear } from './dom.js';
import { isPC } from './playerui.js';
import { openEq } from './eqpanel.js';
import { get, post, patch, onUnauthorized, onMutation, errorText, isDownStatus, isServerDown } from './api.js';
import { createRouter, bump, TABS } from './router.js';
import { openSheet, promptText, toast, errorState, go } from './ui.js';
import * as player from './player.js';
import * as offline from './offline.js';
import { initVersion, checkForUpdate, appVersion } from './version.js';
import { pushState, enablePush, disablePush, syncPush, PUSH_HELP } from './push.js';
import { mountMini } from './playerui.js';
import { setOnkyoAvailable, resyncOnkyo, onkyoPref } from './onkyoui.js';
import { renderGate, renderPending, renderBlocked, renderOffline } from './views/gate.js';
import home from './views/home.js';
import { explore, lista } from './views/explore.js';
import { album, artist } from './views/album.js';
import { library, favorites, recents, playlists, playlist, downloads, downloadsContent } from './views/library.js';
import { search } from './views/search.js';
import { admin } from './views/admin.js';
import { diagnostico } from './views/diagnostico.js';

const app = document.getElementById('app');
let router = null;
let badgeTimer = null;

const ROUTES = [
  { re: /^\/?$/, tab: 'inicio', root: true, view: home },
  { re: /^\/explorar$/, tab: 'explorar', root: true, view: explore },
  { re: /^\/lista\/(album|ep|single|artistas)$/, tab: 'explorar', view: lista, loading: 'grid' },
  { re: /^\/biblioteca$/, tab: 'biblioteca', root: true, view: library },
  { re: /^\/favoritos$/, tab: 'biblioteca', view: favorites },
  { re: /^\/recientes$/, tab: 'biblioteca', view: recents },
  { re: /^\/playlists$/, tab: 'biblioteca', view: playlists },
  { re: /^\/descargas$/, tab: 'biblioteca', view: downloads },
  { re: /^\/playlist\/(\d+)$/, tab: 'biblioteca', view: playlist },
  { re: /^\/buscar$/, tab: 'buscar', root: true, view: search },
  { re: /^\/album\/(\d+)(?:\/(\d+))?$/, tab: null, view: album },
  { re: /^\/artista\/(\d+)$/, tab: null, view: artist },
  { re: /^\/admin$/, tab: null, fresh: true, view: admin },
  { re: /^\/diagnostico$/, tab: null, view: diagnostico },
];

async function logout() {
  try { await post('/api/auth/logout'); } catch { /* da igual */ }
  await offline.removeAll(); // las descargas son de cada persona: se borran al salir
  player.reset();
  history.replaceState(null, '', '/');
  boot();
}

async function boot() {
  document.body.classList.remove('offline-page', 'in-app');
  router?.stop(); router = null;
  clearInterval(badgeTimer);
  document.body.classList.remove('has-mini');
  let me = null;
  try {
    ({ user: me } = await get('/api/me'));
  } catch (e) {
    if (isDownStatus(e.status)) { renderOffline(app, { retry: boot, downloadsCount: offline.count(), onDownloads: offline.count() ? showOfflineMusic : null }); return; } // servidor apagado o sin internet
    if (e.status !== 401) {
      clear(app).append(h('div', { class: 'gate' }, errorState(e, boot)));
      return;
    }
  }
  if (!me) { renderGate(app, { onDone: boot }); return; }
  if (me.status === 'pending') { renderPending(app, me, { onRefresh: boot, onLogout: logout }); return; }
  if (me.status !== 'active') { renderBlocked(app, { onLogout: logout }); return; }
  offline.bindUser(me.id);
  setOnkyoAvailable(me.onkyo);
  syncPush();
  renderShell(me);
}

/** Sin servidor ni internet pero con descargas: una pantalla mínima para escucharlas (la música que ya suena no se corta). */
function showOfflineMusic() {
  document.body.classList.remove('in-app');
  const stage = h('main', { id: 'stage' }, h('div', { class: 'page' }, downloadsContent({ withBack: false })));
  const retry = () => { clearInterval(probe); boot(); };
  const probe = setInterval(() => { if (!stage.isConnected) { clearInterval(probe); return; } get('/api/auth/config').then(retry).catch(() => {}); }, 10000); // al volver el servidor, la app normal se arma sola
  clear(app).append(
    h('header', { class: 'topbar' }, h('a', { class: 'brand', href: '#/', onclick: (e) => e.preventDefault() }, h('b', null, 'EL BÚNKER'), h('span', null, 'SOUND')), h('button', { class: 'btn btn-secondary btn-sm', onclick: retry }, icon('refresh'), 'Reintentar')),
    h('div', { class: 'net-note' }, 'Sin conexión con el servidor. Solo suenan tus descargas.'),
    stage);
  mountMini(app);
  Promise.resolve(player.restore()).catch(() => {});
}

function renderShell(me) {
  clear(app);
  const badge = h('span', { class: 'badge', hidden: true });
  const avatar = h('button', { class: 'avatar', 'aria-label': 'Tu perfil', onclick: () => openProfile(me, avatar) }, me.name.slice(0, 1), badge);
  const stage = h('main', { id: 'stage' });
  const tabs = [['inicio', '#/', 'home', 'Inicio'], ['explorar', '#/explorar', 'compass', 'Explorar'], ['biblioteca', '#/biblioteca', 'library', 'Biblioteca'], ['buscar', '#/buscar', 'search', 'Buscar']];
  const tabEls = Object.fromEntries(tabs.map(([id, href, ico, label]) => [id, h('a', { class: 'tab', href, onclick: () => { for (const [k, el] of Object.entries(tabEls)) { if (k === id) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current'); } if (router?.atRoot(id)) router.scrollTop(); } }, icon(ico), label)]));
  // Menú de la izquierda en PC: lo principal y "tus listas" (en el celular, .side no se nota: solo queda la barra de abajo)
  const sideLists = h('div', { class: 'side-lists' });
  const side = h('aside', { class: 'side' }, h('nav', { class: 'tabbar', 'aria-label': 'Principal' }, ...Object.values(tabEls)), sideLists,
    h('div', { class: 'side-foot' }, h('button', { class: 'side-item', 'aria-label': 'Ecualizador', onclick: () => openEq() }, icon('eq'), h('span', null, 'Ecualizador'))));
  document.body.classList.add('in-app');
  app.append(
    h('header', { class: 'topbar' }, h('a', { class: 'brand', href: '#/', 'aria-label': 'El Búnker Sound, inicio' }, h('b', null, 'EL BÚNKER'), h('span', null, 'SOUND')), avatar),
    stage, side);
  let listsTimer = null;
  async function loadSideLists() {
    if (!isPC() || !sideLists.isConnected) return;
    try {
      const { playlists } = await get('/api/playlists');
      clear(sideLists).append(h('div', { class: 'side-title' }, 'Tus listas'),
        h('a', { class: 'side-item', href: '#/favoritos' }, icon('heart'), h('span', null, 'Favoritos')),
        h('a', { class: 'side-item', href: '#/recientes' }, icon('clock'), h('span', null, 'Recientes')),
        ...playlists.map((pl) => h('a', { class: 'side-item', href: `#/playlist/${pl.id}` }, icon('queue'), h('span', null, pl.name))));
    } catch { /* sin listas por ahora */ }
  }
  onMutation(() => { clearTimeout(listsTimer); listsTimer = setTimeout(loadSideLists, 700); });
  matchMedia('(min-width: 900px) and (min-height: 560px)').addEventListener('change', loadSideLists);
  // Como en iOS: apoyar el dedo en la barra de abajo y deslizarlo cambia de pestaña (se marca la que está bajo el dedo y se abre al soltar)
  {
    const bar = side.querySelector('.tabbar');
    const list = Object.entries(tabEls);
    let g = null;
    const current = () => list.find(([, el]) => el.getAttribute('aria-current') === 'page')?.[0] ?? null;
    const mark = (id) => { for (const [k, el] of list) { if (k === id) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current'); } };
    const under = (x) => { const r = bar.getBoundingClientRect(); const i = Math.min(list.length - 1, Math.max(0, Math.floor(((x - r.left) / r.width) * list.length))); return list[i][0]; };
    bar.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' || !e.isPrimary || getComputedStyle(bar).display !== 'grid') return; // solo la píldora horizontal del celular
      g = { id: e.pointerId, x0: e.clientX, y0: e.clientY, moved: false, from: current(), hover: null };
    });
    bar.addEventListener('pointermove', (e) => {
      if (!g || e.pointerId !== g.id) return;
      if (!g.moved) {
        const dx = Math.abs(e.clientX - g.x0), dy = Math.abs(e.clientY - g.y0);
        if (dx < 10 || dx < dy) return;
        g.moved = true; try { bar.setPointerCapture(e.pointerId); } catch { /* sin captura */ }
      }
      const id = under(e.clientX);
      if (id !== g.hover) { g.hover = id; mark(id); }
    });
    const finish = (e, cancel) => {
      if (!g || e.pointerId !== g.id) return;
      const { moved, hover, from } = g; g = null;
      if (!moved) return; // un toque normal lo maneja el enlace
      if (cancel || !hover || hover === from) { mark(from); return; }
      location.hash = tabEls[hover].getAttribute('href');
    };
    bar.addEventListener('pointerup', (e) => finish(e, false));
    bar.addEventListener('pointercancel', (e) => finish(e, true));
  }
  loadSideLists();
  mountMini(app);

  const ctx = { me, refresh: () => router?.refresh(), updateBadge };
  router = createRouter({
    routes: ROUTES, stage, ctx,
    onTab(tab) { for (const [id, el] of Object.entries(tabEls)) { if (id === tab) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current'); } },
  });

  async function updateBadge() {
    if (!me.isAdmin) return;
    try {
      const { users } = await get('/api/admin/users');
      const n = users.filter((u) => u.status === 'pending').length;
      badge.textContent = String(n); badge.hidden = !n; avatar.dataset.pending = String(n);
    } catch { /* sin badge */ }
  }
  updateBadge();
  if (me.isAdmin) badgeTimer = setInterval(updateBadge, 60000);
  // Primero lo último que sonaba en el teléfono; luego, si el Onkyo sigue elegido o sonando, se retoma su control.
  const back = Promise.resolve(player.restore()).finally(() => resyncOnkyo());
  if (me.onkyo && onkyoPref()) player.holdPlays(back); // mientras tanto, lo que pongas espera (no suena primero el teléfono)
}

async function openProfile(me, avatar) {
  const ps = await pushState();
  openSheet((box, o) => {
    const item = (ico, label, fn, cls = '') => h('button', { class: `menu-item ${cls}`.trim(), onclick: () => { o.close(); fn(); } }, icon(ico), label);
    const pending = Number(avatar.dataset.pending || 0);
    box.append(
      h('div', { class: 'menu-head' }, h('div', { class: 'avatar' }, me.name.slice(0, 1)), h('div', { style: { 'min-width': '0' } }, h('div', { class: 'h2', style: { 'font-size': '16px' } }, me.name), h('div', { class: 'muted small' }, me.email))),
      h('div', { class: 'body' },
        item('edit', 'Cambiar mi nombre', async () => {
          const name = await promptText({ title: 'Tu nombre', value: me.name, maxLength: 40 });
          if (!name) return;
          try { await patch('/api/me', { name }); me.name = name; boot(); } catch (e) { toast(errorText(e)); }
        }),
        item('bell', ps === 'on' ? 'Avisos de novedades: activados' : 'Activar avisos de novedades', async () => {
          if (ps === 'on') { await disablePush(); toast('Avisos desactivados'); return; }
          if (PUSH_HELP[ps]) { toast(PUSH_HELP[ps]); return; }
          try { toast((await enablePush()) === 'on' ? 'Avisos activados' : PUSH_HELP.denied); } catch (e) { toast(errorText(e)); }
        }),
        item('share', 'Compartir la app', async () => {
          // Abre el menú de compartir del teléfono (WhatsApp, mensajes, correo…). Sin ese menú (PC), copia el enlace.
          const data = { title: 'El Búnker Sound', text: 'Escucha música en El Búnker Sound. Entras con tu correo y el administrador aprueba tu acceso:', url: location.origin };
          try {
            if (navigator.share) { await navigator.share(data); return; }
            await navigator.clipboard.writeText(`${data.text} ${data.url}`);
            toast('Enlace copiado. Pégalo donde quieras compartirlo.');
          } catch (e) {
            if (e?.name === 'AbortError') return; // cerró el menú sin compartir
            toast(`Copia este enlace: ${data.url}`);
          }
        }),
        item('eq', 'Ecualizador', openEq),
        item('user', 'Conectar otro dispositivo (PC)', async () => {
          try {
            const { code, expiresIn } = await post('/api/auth/link/create');
            openSheet((b2, o2) => {
              const left = h('div', { class: 'muted small', style: { 'text-align': 'center' } });
              let sec = expiresIn;
              const t = setInterval(() => { sec--; if (!left.isConnected || sec <= 0) { clearInterval(t); if (sec <= 0) left.textContent = 'El código venció. Pide uno nuevo.'; return; } left.textContent = `Vence en ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}. Sirve una sola vez.`; }, 1000);
              left.textContent = 'Vence en 5:00. Sirve una sola vez.';
              b2.append(h('h3', null, 'Conectar otro dispositivo'),
                h('div', { class: 'muted', style: { 'text-align': 'center', margin: '0 0 12px' } }, 'En el otro aparato (tu PC), abre la app, toca «Entrar», luego «Ya tengo cuenta» y escribe este código:'),
                h('div', { style: { 'font-size': '34px', 'letter-spacing': '.12em', 'font-weight': '700', color: 'var(--gold)', 'text-align': 'center', padding: '14px 0' } }, code), left,
                h('div', { class: 'btns', style: { 'margin-top': '14px' } }, h('button', { class: 'btn btn-primary', onclick: () => o2.close() }, 'Listo')));
            });
          } catch (e) { toast(errorText(e)); }
        }),
        me.isAdmin ? item('shield', pending ? `Administración (${pending} pendiente${pending === 1 ? '' : 's'})` : 'Administración', () => go('#/admin')) : null,
        item('logout', 'Cerrar sesión', logout, 'danger'),
        appVersion() ? h('div', { class: 'muted small', style: { 'text-align': 'center', padding: '10px 0 2px' } }, `Versión ${appVersion()}`) : null));
  });
}

initVersion();
// Si hay una versión nueva de la app (después de actualizar el servidor), se aplica sola al volver a abrirla, sin que suene nada en el teléfono.
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });
setInterval(checkForUpdate, 5 * 60 * 1000);

onUnauthorized(() => { player.reset(); boot(); });
onMutation(bump);
// Android (Chrome): el navegador avisa cuando la app se puede instalar; se guarda el aviso para mostrar nuestro propio botón "Instalar".
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); window.__installEvent = e; window.dispatchEvent(new Event('ebs:installable')); });
window.addEventListener('appinstalled', () => { window.__installEvent = null; window.dispatchEvent(new Event('ebs:installed')); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

// ---- que se sienta como una app: sin zoom, sin que la pantalla "baile" y ajustada al teclado ----
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
const vv = window.visualViewport;
if (vv) {
  // Solo se ajusta a mano cuando HAY teclado abierto. Sin teclado se usa la altura completa de la pantalla (100dvh): en iPhone,
  // visualViewport a veces queda más chico (p. ej. tras cerrar el teclado) y dejaba una franja negra debajo de la barra de abajo.
  const typing = () => { const el = document.activeElement; return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable); };
  const fit = () => {
    const kbd = typing() && vv.height < window.innerHeight * 0.8;
    if (kbd) document.documentElement.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
    else document.documentElement.style.removeProperty('--app-h');
    document.body.classList.toggle('kbd', kbd);
    if (window.scrollY || vv.offsetTop) window.scrollTo(0, 0);
  };
  const later = () => { fit(); setTimeout(fit, 250); setTimeout(fit, 800); };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  window.addEventListener('resize', later);
  window.addEventListener('orientationchange', later);
  window.addEventListener('pageshow', later);
  document.addEventListener('focusout', later);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) later(); });
  fit();
}

// ---- PC: atajos de teclado y clic derecho en una canción ----
{
  const typing = (el) => !!el && (el.tagName === 'TEXTAREA' || el.isContentEditable || (el.tagName === 'INPUT' && el.type !== 'range' && el.type !== 'checkbox'));
  const spaceKey = (e) => e.code === 'Space' && isPC() && !e.ctrlKey && !e.metaKey && !e.altKey && !typing(document.activeElement) && !!player.current();
  // Espacio = pausa/seguir, aunque el foco esté en un botón (así no vuelve a activar el último botón que tocaste)
  document.addEventListener('keydown', (e) => { if (spaceKey(e)) { e.preventDefault(); if (!e.repeat) player.toggle(); } });
  document.addEventListener('keyup', (e) => { if (spaceKey(e)) e.preventDefault(); });
  document.addEventListener('keydown', (e) => {
    if (!isPC() || e.ctrlKey || e.metaKey || e.altKey || typing(document.activeElement) || !player.current() || document.querySelector('.sheet, .player')) return;
    if (e.code === 'ArrowRight') { e.preventDefault(); e.shiftKey ? player.next() : player.seek(player.position() + 5); }
    else if (e.code === 'ArrowLeft') { e.preventDefault(); e.shiftKey ? player.prev() : player.seek(Math.max(0, player.position() - 5)); }
    else if (e.code === 'KeyM') { e.preventDefault(); player.setVolume(player.getVolume() > 0 ? 0 : 1); }
  });
  document.addEventListener('contextmenu', (e) => { // clic derecho en una canción = su menú de opciones
    if (!isPC()) return;
    const btn = e.target.closest('.row[data-tid]')?.querySelector('button[aria-label^="Más opciones"]');
    if (btn) { e.preventDefault(); btn.click(); }
  });
}

// ---- aviso arriba cuando el servidor deja de responder mientras usas la app (y se va solo al volver) ----
{
  const bar = h('div', { class: 'net-banner', role: 'status', 'aria-live': 'polite', hidden: true });
  document.body.append(bar);
  let probe = null;
  const text = () => (navigator.onLine === false ? 'Tu aparato no tiene internet.' : 'Sin conexión con el servidor de El Búnker. Puede estar apagado o reiniciándose. Reintentando…');
  const show = (down) => {
    bar.hidden = !down; document.body.classList.toggle('net-down', down);
    if (down) { bar.textContent = text(); }
    clearInterval(probe); probe = null;
    if (down) probe = setInterval(() => { bar.textContent = text(); get('/api/auth/config').catch(() => {}); }, 6000); // al contestar, el aviso se quita solo
  };
  window.addEventListener('ebs:net', (e) => show(e.detail.down));
  window.addEventListener('online', () => { if (isServerDown()) get('/api/auth/config').catch(() => {}); });
}

// ---- pantalla de carga: el logo se ve un momento y luego se desvanece ----
const splash = document.getElementById('splash');
const t0 = performance.now();
async function start() {
  await boot();
  await Promise.race([router?.ready, new Promise((r) => setTimeout(r, 4000))]);
  const rest = Math.max(0, 1600 - (performance.now() - t0));
  await new Promise((r) => setTimeout(r, rest));
  splash?.classList.add('hide');
  setTimeout(() => splash?.remove(), 600);
}
start();
