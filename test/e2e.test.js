// Prueba de punta a punta en un navegador de verdad (Chromium con tamaño de celular).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { loadConfig } from '../server/config.js';
import { buildApp } from '../server/app.js';
import { testMusicDir } from './helpers.js';
import { startFakeOnkyo } from './fake-onkyo.js';

function loadPlaywright() {
  const candidates = [import.meta.url, path.join(execSync('npm root -g').toString().trim(), 'x.js')];
  for (const base of candidates) { try { return createRequire(base)('playwright'); } catch { /* siguiente */ } }
  return null;
}
const pw = loadPlaywright();
const SHOTS = path.resolve('test-output');
fs.mkdirSync(SHOTS, { recursive: true });

let server, base, dataDir, browser, fakeOnkyo;
const errors = [];

before(async () => {
  if (!pw) return;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebs-e2e-'));
  fakeOnkyo = await startFakeOnkyo({ playMs: 60000 });
  const config = loadConfig({
    MUSIC_DIR: testMusicDir('8'), DATA_DIR: dataDir, BASE_URL: 'http://127.0.0.1:3917', PORT: '3917', HOST: '127.0.0.1',
    ADMIN_EMAILS: 'admin@test.cl', MAIL_MODE: 'file', SCAN_INTERVAL_MIN: '0',
    ONKYO_IP: '127.0.0.1', ONKYO_LAN_IP: '127.0.0.1', ONKYO_LAN_PORT: '39199', ONKYO_LAN_HOST: '127.0.0.1',
    ONKYO_EISCP_PORT: String(fakeOnkyo.eiscpPort), ONKYO_UPNP_PORT: String(fakeOnkyo.upnpPort),
    ONKYO_POLL_MS: '300', ONKYO_BOOT_WAIT_MS: '100', ONKYO_INPUT_WAIT_MS: '50',
  });
  server = await buildApp(config, { logger: false });
  await server.ctx.library.scan();
  await server.ctx.transcoder.whenIdle();
  await server.app.listen({ port: 3917, host: '127.0.0.1' });
  await server.ctx.onkyo.listen();
  base = 'http://127.0.0.1:3917';
  browser = await pw.chromium.launch();
});
after(async () => { await browser?.close(); await server?.app.close(); fakeOnkyo?.close(); });

const codeFor = (email) => {
  const dir = path.join(dataDir, 'outbox');
  for (const f of fs.readdirSync(dir).sort().reverse()) {
    const m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (m.to === email) { const c = /es (\d{6})\./.exec(m.text); if (c) return c[1]; }
  }
};

async function newPage(name, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'es-CL', serviceWorkers: 'block', ...opts });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of (401|403)|net::ERR_(FAILED|INTERNET_DISCONNECTED)/.test(m.text())) errors.push(`[${name}] ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[${name}] ${e.message}`));
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().includes('/api/')) errors.push(`[${name}] ${r.status()} ${r.url()}`); });
  await page.addInitScript(() => {
    window.__audios = [];
    const orig = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { if (!window.__audios.includes(this)) window.__audios.push(this); return orig.call(this); };
    // Anota qué botones de la pantalla de bloqueo registra la app (iOS muestra anterior/siguiente solo si NO hay botones de ±10 s).
    window.__msh = {};
    if (window.MediaSession) { const setH = MediaSession.prototype.setActionHandler; MediaSession.prototype.setActionHandler = function (n, f) { window.__msh[n] = f; return setH.call(this, n, f); }; }
    // Permite simular el teléfono bloqueado: el aviso "terminó la canción" no llega (iOS congela la app justo ahí).
    const addL = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, cb, opts) {
      if (type === 'ended' && this instanceof HTMLMediaElement) { const orig2 = cb; cb = function (e) { if (window.__suppressEnded) return; return orig2.call(this, e); }; }
      return addL.call(this, type, cb, opts);
    };
    // El reproductor que suena ahora (hay dos que se turnan).
    window.__a = () => { const l = window.__audios.filter((a) => a.src.startsWith('blob:')); return l.find((a) => !a.paused) || l.sort((x, y) => y.currentTime - x.currentTime)[0] || window.__audios[0]; };
  });
  return { page, ctx };
}
/** Espera a que terminen las animaciones de cambio de pantalla. */
const noSplash = (page) => page.locator('#splash').waitFor({ state: 'detached', timeout: 8000 }).catch(() => {});
const settled = async (page) => {
  await page.waitForTimeout(380); // deja arrancar y terminar la transición de pantalla
  await page.waitForFunction(() => !document.getAnimations().some((a) => a.playState === 'running' && (a.effect?.target?.closest?.('.page') && !a.effect.target.closest('.eq, .loading, .skel'))), null, { timeout: 5000 });
};
const P = (page) => page.locator('.page:not(.off)');
const shot = async (page, name) => {
  await settled(page).catch(() => {});
  await page.waitForTimeout(250);
  const text = await page.locator('body').innerText();
  assert.ok(!/\bnull\b|\bundefined\b|\[object|NaN/.test(text), `texto raro en pantalla ${name}: ${text.match(/.{0,20}(null|undefined|\[object|NaN).{0,20}/)?.[0]}`);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

async function login(page, email) {
  await page.goto(base);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await page.getByLabel('Tu correo').fill(email);
  await page.getByRole('button', { name: 'Enviarme un código' }).click();
  await page.getByLabel('Código de 6 dígitos').waitFor();
  await page.getByLabel('Código de 6 dígitos').fill(codeFor(email));
}

let admin, friend;
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error('tiempo agotado: ' + fn.toString().slice(0, 90)); await new Promise((r) => setTimeout(r, 50)); } };

test('pantalla de bienvenida y acceso', { skip: !pw }, async () => {
  admin = await newPage('admin');
  const { page } = admin;
  await page.goto(base);
  await page.getByRole('img', { name: 'El Búnker Sound' }).waitFor();
  await shot(page, '01-bienvenida');
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await page.waitForTimeout(250);
  await shot(page, '02-entrar');
  await page.getByLabel('Tu correo').fill('mal');
  await page.getByRole('button', { name: 'Enviarme un código' }).click();
  assert.match(await page.locator('.err').innerText(), /correo válido/);
  await page.getByLabel('Tu correo').fill('admin@test.cl');
  await page.getByRole('button', { name: 'Enviarme un código' }).click();
  await page.getByLabel('Código de 6 dígitos').waitFor();
  await page.getByLabel('Código de 6 dígitos').fill('000000');
  await page.locator('.err', { hasText: 'no sirve' }).waitFor();
  await shot(page, '03-codigo-error');
  await page.getByLabel('Código de 6 dígitos').fill(codeFor('admin@test.cl'));
  await page.getByRole('heading', { name: 'Tu música. Tu refugio.' }).waitFor();
  assert.equal(await page.evaluate(() => document.fonts.ready.then(() => document.fonts.check('700 24px Sora') && document.fonts.check('400 15px Inter'))), true, 'las fuentes Sora e Inter deben cargar');
});

test('inicio, explorar, biblioteca y buscar', { skip: !pw }, async () => {
  const { page } = admin;
  await P(page).locator('.hero').waitFor();
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await shot(page, '04-inicio');
  await page.getByRole('link', { name: 'Explorar' }).click();
  await page.getByRole('heading', { name: 'Explorar' }).waitFor();
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await shot(page, '05-explorar');
  await page.getByRole('link', { name: 'Biblioteca' }).click();
  await page.getByRole('heading', { name: 'Mi biblioteca' }).waitFor();
  await shot(page, '06-biblioteca');
  await page.getByRole('link', { name: 'Buscar' }).click();
  await P(page).getByLabel('Buscar', { exact: true }).fill('MAÑANA');
  await P(page).locator('.row', { hasText: 'Mañana' }).waitFor();
  await P(page).getByLabel('Buscar', { exact: true }).fill('zzzz');
  await P(page).getByText('No encontramos nada').waitFor();
  await P(page).getByLabel('Buscar', { exact: true }).fill('piu veloce');
  await P(page).locator('.card', { hasText: 'PIÙ VELOCE' }).first().waitFor();
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await shot(page, '07-buscar');
});

test('álbum: reproducir, mini reproductor, pantalla bloqueada (Media Session)', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/lista/album`);
  await settled(page);
  await P(page).locator('.card', { hasText: 'Musica per te' }).click();
  await page.getByRole('heading', { name: 'Musica per te' }).waitFor();
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await shot(page, '08-album');
  await page.getByRole('button', { name: 'Reproducir', exact: true }).first().click();
  await page.locator('.mini').waitFor();
  // el audio avanza de verdad
  await page.waitForFunction(() => window.__a() && window.__a().currentTime > 1.2, null, { timeout: 15000 });
  const meta = await page.evaluate(() => ({ t: navigator.mediaSession.metadata.title, a: navigator.mediaSession.metadata.artist, al: navigator.mediaSession.metadata.album, art: navigator.mediaSession.metadata.artwork.length, state: navigator.mediaSession.playbackState }));
  assert.deepEqual({ t: meta.t, a: meta.a, al: meta.al, state: meta.state }, { t: 'Che Livello!', a: 'PIÙ VELOCE', al: 'Musica per te', state: 'playing' });
  assert.equal(meta.art, 3);
  await shot(page, '09-mini');
  // los botones del celular (siguiente / pausa) llegan a la app
  await page.getByRole('button', { name: 'Siguiente' }).first().click();
  await page.waitForFunction(() => navigator.mediaSession.metadata.title === 'Neon');
  await page.getByRole('button', { name: 'Pausar' }).first().click();
  await page.waitForFunction(() => window.__a().paused && navigator.mediaSession.playbackState === 'paused');
  await page.getByRole('button', { name: 'Reproducir' }).first().click();
  await page.waitForFunction(() => !window.__a().paused);
});

test('si algo reanuda el audio por su cuenta (iOS, accesorios), no suena: ni la canción pausada ni la siguiente', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Musica per te' }).click();
  await page.getByRole('heading', { name: 'Musica per te' }).waitFor();
  await page.getByRole('button', { name: 'Reproducir', exact: true }).first().click();
  await page.waitForFunction(() => window.__a() && window.__a().currentTime > 0.8, null, { timeout: 15000 });
  await page.waitForFunction(() => window.__audios.filter((a) => a.src.startsWith('blob:')).length >= 2, null, { timeout: 15000 }); // la siguiente ya está lista
  await page.getByRole('button', { name: 'Pausar' }).first().click();
  await page.waitForFunction(() => window.__audios.every((a) => a.paused));
  // el sistema "reanuda" los dos reproductores sin que nadie apriete play
  await page.evaluate(() => window.__audios.filter((a) => a.src.startsWith('blob:')).forEach((a) => a.play().catch(() => {})));
  await page.waitForTimeout(700);
  assert.equal(await page.evaluate(() => window.__audios.filter((a) => !a.paused).length), 0, 'todo sigue en pausa');
  // y al apretar play de verdad, suena solo la canción actual
  await page.getByRole('button', { name: 'Reproducir' }).first().click();
  await page.waitForFunction(() => window.__audios.some((a) => !a.paused && a.src.startsWith('blob:')));
  assert.equal(await page.evaluate(() => window.__audios.filter((a) => !a.paused && a.src.startsWith('blob:')).length), 1, 'suena una sola');
  await page.getByRole('button', { name: 'Pausar' }).first().click();
});

test('con la pantalla bloqueada, si iOS pausó la canción antes de que cargara, se vuelve a intentar al cargar', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Musica per te' }).click();
  await page.getByRole('heading', { name: 'Musica per te' }).waitFor();
  await page.getByRole('button', { name: 'Reproducir', exact: true }).first().click();
  await page.waitForFunction(() => window.__a() && window.__a().currentTime > 0.5, null, { timeout: 15000 });
  // se simula: pantalla bloqueada + iOS pausa la canción por su cuenta (sin que nadie lo pida)
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    const a = window.__a(); a.pause();
  });
  await page.waitForFunction(() => window.__a().paused);
  await page.evaluate(() => window.__a().dispatchEvent(new Event('loadedmetadata'))); // llega el aviso de "ya cargó"
  await page.waitForFunction(() => !window.__a().paused, null, { timeout: 4000 });
  await page.evaluate(() => { delete document.hidden; });
  await page.getByRole('button', { name: 'Pausar' }).first().click();
});

test('reproductor expandido: progreso, favorito, cola, aleatorio, repetir', { skip: !pw }, async () => {
  const { page } = admin;
  await page.locator('.mini .main').click();
  await page.locator('.player').waitFor();
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await page.waitForTimeout(450); // termina la animación de subida
  await shot(page, '10-reproductor');
  // buscar en la canción
  await page.locator('.range').evaluate((el) => { el.value = 500; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForFunction(() => window.__a().currentTime > 3);
  // favorito
  await page.getByRole('button', { name: 'Agregar a favoritos' }).click();
  await page.getByRole('button', { name: 'Quitar de favoritos' }).waitFor();
  // aleatorio y repetir
  const pl = page.locator('.player');
  await pl.getByRole('button', { name: 'Aleatorio' }).click();
  assert.equal(await pl.getByRole('button', { name: 'Aleatorio' }).getAttribute('aria-pressed'), 'true');
  await pl.getByRole('button', { name: /Repetir/ }).click();
  await pl.getByRole('button', { name: 'Repetir toda la cola' }).waitFor();
  await pl.getByRole('button', { name: 'Aleatorio' }).click();
  // cola
  await pl.getByRole('button', { name: 'En cola' }).click();
  await page.locator('.sheet .row.current').waitFor();
  await page.waitForTimeout(450);
  await shot(page, '11-cola');
  await page.locator('.sheet .row .main').nth(3).click();
  await page.locator('.sheet-backdrop').click({ position: { x: 10, y: 10 } });
  await page.getByRole('button', { name: 'Cerrar reproductor' }).click();
  await page.locator('.player').waitFor({ state: 'detached' });
});

test('canciones: menú, favoritos, playlist', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/lista/album`);
  await P(page).locator('.card', { hasText: 'Lasciati Andare' }).click();
  await page.getByRole('heading', { name: 'Lasciati Andare' }).waitFor();
  await page.getByRole('button', { name: 'Más opciones de Il Matto' }).click();
  await page.waitForFunction(() => document.querySelector('.sheet .menu-head'));
  await page.waitForTimeout(450);
  await shot(page, '12-menu-cancion');
  await page.getByRole('button', { name: 'Agregar a una playlist' }).click();
  await page.getByRole('button', { name: 'Nueva playlist' }).click();
  await page.getByLabel('Nombre de la playlist').fill('Para el auto');
  await page.getByRole('button', { name: 'Crear' }).click();
  await page.getByText('Agregada a “Para el auto”').waitFor();
  await page.getByRole('button', { name: 'Más opciones de Nessuna Risposta' }).click();
  await page.getByRole('button', { name: 'Agregar a una playlist' }).click();
  await page.locator('.sheet .menu-item', { hasText: 'Para el auto' }).click();
  await page.goto(`${base}/#/playlists`);
  await page.locator('.pl-row .t', { hasText: 'Para el auto' }).waitFor();
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await shot(page, '13-playlists');
  await page.locator('.pl-row .t', { hasText: 'Para el auto' }).click();
  await page.getByRole('heading', { name: 'Para el auto' }).waitFor();
  await P(page).locator('.row', { hasText: 'Nessuna Risposta' }).waitFor();
  await shot(page, '14-playlist');
  await page.goto(`${base}/#/favoritos`);
  await P(page).locator('.row', { hasText: 'Che Livello!' }).waitFor();
  await page.goto(`${base}/#/recientes`);
  await P(page).locator('.row').first().waitFor();
  await page.goto(`${base}/#/artista/1`);
  await P(page).locator('.detail-head').waitFor();
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await shot(page, '15-artista');
});

/** Simula un dedo: delay bajo = empujón rápido; delay alto = arrastre lento. */
async function touch(page, points, { end = true, delay = 16 } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const [first, ...rest] = points;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: first[0], y: first[1] }] });
  for (const [x, y] of rest) { await page.waitForTimeout(delay); await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] }); }
  if (end) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await page.waitForTimeout(520); } // deja terminar la animación
  return cdp;
}
const line = (x0, y0, x1, y1, n = 10) => Array.from({ length: n + 1 }, (_, i) => [x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n]);

test('pantalla de carga: aparece al instante con el logo y luego se va', { skip: !pw }, async () => {
  const f = await newPage('splash');
  await f.page.goto(base, { waitUntil: 'commit' });
  await f.page.locator('#splash').waitFor({ state: 'visible', timeout: 3000 });
  assert.equal(await f.page.locator('#splash img').getAttribute('src'), '/img/logo.webp');
  await f.page.waitForTimeout(700);
  await f.page.screenshot({ path: path.join(SHOTS, '00-pantalla-de-carga.png') });
  await f.page.locator('#splash').waitFor({ state: 'detached', timeout: 6000 });
  await f.page.getByRole('button', { name: 'Entrar', exact: true }).waitFor();
  await f.ctx.close();
});

test('se comporta como app: sin zoom, sin scroll de la página, sin selección', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(base);
  await noSplash(page);
  await settled(page).catch(() => {});
  const r = await page.evaluate(() => {
    window.scrollBy(0, 400); document.documentElement.scrollTop = 300;
    return {
      viewport: document.querySelector('meta[name=viewport]').content,
      scrollY: window.scrollY, docScroll: document.scrollingElement.scrollTop,
      select: getComputedStyle(document.body).userSelect, callout: getComputedStyle(document.body).webkitTouchCallout,
      overflow: getComputedStyle(document.body).overflow, bodyPos: getComputedStyle(document.body).position,
      visiblePages: document.querySelectorAll('.page:not(.off)').length,
      standalone: document.querySelector('meta[name=apple-mobile-web-app-capable]').content,
      tabbarInFlow: getComputedStyle(document.querySelector('.tabbar')).position,
    };
  });
  assert.match(r.viewport, /user-scalable=no/);
  assert.match(r.viewport, /maximum-scale=1/);
  assert.equal(r.scrollY, 0);
  assert.equal(r.docScroll, 0);
  assert.equal(r.select, 'none');
  assert.equal(r.overflow, 'hidden');
  assert.equal(r.bodyPos, 'fixed');
  assert.equal(r.visiblePages, 1);
  assert.equal(r.standalone, 'yes');
});

test('gestos: arrastrar para cambiar de pestaña y para volver', { skip: !pw }, async () => {
  const { page } = admin;
  await noSplash(page);
  await page.goto(`${base}/#/biblioteca`);
  await P(page).getByRole('heading', { name: 'Mi biblioteca' }).waitFor();
  await settled(page);
  // arrastre corto: se cancela y vuelve a su sitio
  await touch(page, line(200, 400, 250, 402, 4), { delay: 90 });
  assert.equal(await page.evaluate(() => location.hash), '#/biblioteca');
  // a mitad de arrastre se ven las dos pantallas
  const cdp = await touch(page, line(330, 400, 150, 402, 10), { end: false, delay: 40 });
  await page.waitForTimeout(100);
  assert.equal(await page.locator('.page:not(.off)').count(), 2, 'durante el arrastre se ven la pantalla actual y la siguiente');
  await shot(page, '19-arrastre-a-medias');
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction(() => location.hash === '#/buscar');
  await page.waitForTimeout(450);
  await settled(page);
  assert.equal(await page.locator('.page:not(.off)').count(), 1);
  assert.equal(await page.locator('.tab[aria-current=page]').innerText(), 'Buscar');
  // hacia el otro lado
  await touch(page, line(60, 400, 340, 402, 10));
  await page.waitForFunction(() => location.hash === '#/biblioteca');
  await settled(page);
  assert.equal(await page.locator('.tab[aria-current=page]').innerText(), 'Biblioteca');
  // en la última pestaña no hay más a la derecha (rebota y se queda)
  await page.goto(`${base}/#/buscar`); await settled(page);
  await touch(page, line(340, 400, 60, 402, 8)); await settled(page);
  assert.equal(await page.evaluate(() => location.hash), '#/buscar');

  // entrar a un álbum y volver arrastrando desde la izquierda
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Lasciati Andare' }).click(); await settled(page);
  await P(page).getByRole('heading', { name: 'Lasciati Andare' }).waitFor();
  const before = await page.evaluate(() => document.querySelectorAll('.page').length);
  await touch(page, line(20, 300, 330, 304, 10));
  await page.waitForFunction(() => location.hash === '#/lista/album');
  await settled(page);
  await P(page).getByRole('heading', { name: 'Álbumes' }).waitFor();
  assert.ok(await page.evaluate(() => document.querySelectorAll('.page').length) < before, 'la pantalla de abajo se descarta al volver');
  // el botón atrás hace lo mismo (con animación)
  await P(page).locator('.card', { hasText: 'Neon, Fumo' }).click(); await settled(page);
  await page.getByRole('button', { name: 'Volver' }).click();
  await P(page).getByRole('heading', { name: 'Álbumes' }).waitFor();
  assert.equal(await page.locator('.page:not(.off)').count() >= 1, true);
  // tocar la pestaña activa con una pantalla encima vuelve a la raíz
  await P(page).locator('.card').first().click(); await settled(page);
  await page.getByRole('link', { name: 'Explorar' }).click(); await settled(page);
  await P(page).getByRole('heading', { name: 'Explorar' }).waitFor();
});

test('el scroll de una lista no mueve el resto de la app', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Musica per te' }).click(); await settled(page);
  await touch(page, line(200, 650, 200, 250, 10));
  await page.waitForTimeout(500);
  const r = await page.evaluate(() => ({
    pageScroll: document.querySelector('.page:not(.off)').scrollTop, win: window.scrollY,
    tabbarY: Math.round(document.querySelector('.tabbar').getBoundingClientRect().bottom), vh: innerHeight, topbarY: Math.round(document.querySelector('.topbar').getBoundingClientRect().top),
  }));
  assert.ok(r.pageScroll > 100, 'la lista sí se desplaza');
  assert.equal(r.win, 0);
  assert.equal(r.tabbarY, r.vh, 'la barra de abajo queda fija');
  assert.equal(r.topbarY, 0, 'la barra de arriba queda fija');
});

test('reproducción: pasa sola a la siguiente, la barra salta de verdad y retoma donde ibas', { skip: !pw }, async () => {
  const { page } = admin;
  await noSplash(page);
  await page.evaluate(() => { window.__suppressEnded = true; }); // simula el teléfono bloqueado: nunca llega el aviso de "terminó"
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Neon, Fumo' }).click(); await settled(page);
  await P(page).getByRole('button', { name: 'Reproducir', exact: true }).first().click();
  await page.waitForFunction(() => navigator.mediaSession.metadata?.title === 'Luci Accese');
  await page.waitForFunction(() => window.__a().currentTime > 1 && !window.__a().paused);

  // 1) la barra de reproducción salta de verdad (al 80% de una canción de 8 s)
  await page.locator('.mini .main').click();
  const pl = page.locator('.player');
  await pl.waitFor();
  await pl.locator('.range').evaluate((el) => { el.value = 800; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForFunction(() => window.__a().currentTime > 6 && window.__a().currentTime < 7.9);
  // 2) al terminar, empieza sola la siguiente (sin tocar nada)
  await page.waitForFunction(() => navigator.mediaSession.metadata?.title === 'Velocità', null, { timeout: 8000 });
  await page.waitForFunction(() => !window.__a().paused && window.__a().currentTime < 3);
  assert.equal(await pl.locator('h2').innerText(), 'Velocità');
  // 3) y la que sigue después de esa también
  await pl.locator('.range').evaluate((el) => { el.value = 900; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForFunction(() => navigator.mediaSession.metadata?.title === 'Corpi Elettrici', null, { timeout: 8000 });
  await page.getByRole('button', { name: 'Cerrar reproductor' }).click();
  await page.locator('.player').waitFor({ state: 'detached' });
  // la pantalla de diagnóstico confirma que la siguiente arrancó ANTES de que terminara la anterior (sin depender del aviso de "terminó")
  await page.goto(`${base}/#/diagnostico`); await settled(page);
  assert.match(await P(page).locator('.diag').innerText(), /traspaso .* a id=/);
  await page.goto(`${base}/#/lista/album`); await settled(page);

  await page.evaluate(() => { window.__suppressEnded = false; });
  // 4) retomar: se guarda la posición al salir y, al volver y apretar play, sigue desde ahí (no desde cero)
  await page.waitForFunction(() => window.__a().currentTime > 3);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('ebs_player_v1')));
  assert.ok(saved.pos >= 3, `se guardó la posición (${saved.pos})`);
  await page.reload();
  await noSplash(page);
  await page.locator('.mini').waitFor();
  assert.equal(await page.locator('.mini .t').innerText(), 'Corpi Elettrici');
  const shownBefore = await page.evaluate(() => getComputedStyle(document.querySelector('.mini')).getPropertyValue('--p'));
  assert.ok(Number(shownBefore) > 0.3, 'la barra muestra el avance guardado');
  await page.locator('#mini-toggle').click();
  await page.waitForFunction((pos) => window.__a() && !window.__a().paused && window.__a().currentTime >= pos - 0.6, saved.pos, { timeout: 8000 });
});

test('al terminar el álbum sigue solo un mix de toda la música (no se queda en silencio)', { skip: !pw }, async () => {
  const { page } = admin;
  await noSplash(page);
  await page.evaluate(() => { window.__suppressEnded = false; });
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Scusa... Sono Io' }).click(); await settled(page);
  await P(page).locator('.row', { hasText: 'Pista Tres' }).first().click(); // la última del álbum
  await page.waitForFunction(() => navigator.mediaSession.metadata?.title === 'Pista Tres');
  await page.waitForFunction(() => window.__a().currentTime > 1 && !window.__a().paused);
  await page.locator('.mini .main').click();
  const pl = page.locator('.player'); await pl.waitFor();
  for (let n = 0; n < 3 && (await pl.getByRole('button', { name: 'Repetir: apagado' }).count()) === 0; n++) await pl.getByRole('button', { name: /^Repetir/ }).click(); // sin repetir: al terminar la cola entra el mix
  await pl.getByRole('button', { name: 'Repetir: apagado' }).waitFor();
  await pl.locator('.range').evaluate((el) => { el.value = 930; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForFunction(() => { const t = navigator.mediaSession.metadata?.title; return t && !/^Pista /.test(t); }, null, { timeout: 12000 });
  await page.waitForFunction(() => !window.__a().paused && window.__a().currentTime >= 0, null, { timeout: 8000 });
  await page.getByRole('button', { name: 'Cerrar reproductor' }).click();
  await page.locator('.player').waitFor({ state: 'detached' });
});

test('diagnóstico del audio: está dentro de Administración y muestra el estado y los eventos', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/admin`); await settled(page);
  await P(page).getByRole('heading', { name: 'Administración' }).waitFor();
  await P(page).getByText('Herramientas').waitFor();
  await P(page).locator('.libcard', { hasText: 'Diagnóstico del audio' }).click(); await settled(page);
  await P(page).getByRole('heading', { name: 'Diagnóstico del audio' }).waitFor();
  // ya no está en el menú del perfil
  await page.getByRole('button', { name: 'Tu perfil' }).click();
  await page.waitForFunction(() => document.querySelector('.sheet .menu-head'));
  assert.equal(await page.getByText('Diagnóstico del audio').count() > 0 && await page.locator('.sheet').getByText('Diagnóstico').count(), 0);
  await page.keyboard.press('Escape');
  const txt = await P(page).locator('.diag').innerText();
  assert.match(txt, /memoria \(blob\)/);
  assert.match(txt, /Últimos eventos/);
  assert.match(txt, /descarga lista/);
});

test('pantalla de bloqueo: botones anterior/siguiente como Spotify (no ±10 s) y funcionan', { skip: !pw }, async () => {
  const { page } = admin;
  await noSplash(page);
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Musica per te' }).click(); await settled(page);
  await P(page).getByRole('button', { name: 'Reproducir', exact: true }).first().click();
  await page.waitForFunction(() => navigator.mediaSession.metadata?.title === 'Che Livello!');
  const h = await page.evaluate(() => Object.fromEntries(Object.entries(window.__msh).map(([k, v]) => [k, typeof v])));
  assert.equal(h.nexttrack, 'function');
  assert.equal(h.previoustrack, 'function');
  assert.equal(h.seekbackward, 'object', 'sin botón de retroceder 10 s (null)');
  assert.equal(h.seekforward, 'object', 'sin botón de avanzar 10 s (null)');
  await page.evaluate(() => window.__msh.nexttrack());
  await page.waitForFunction(() => navigator.mediaSession.metadata?.title === 'Neon');
  await page.evaluate(() => window.__msh.previoustrack());
  await page.waitForFunction(() => navigator.mediaSession.metadata?.title === 'Che Livello!' || window.__a().currentTime < 3);
});

test('gestos: mini reproductor, tarjeta del reproductor y hojas se manejan deslizando', { skip: !pw }, async () => {
  const { page } = admin;
  await noSplash(page);
  const title = () => page.evaluate(() => navigator.mediaSession.metadata?.title);
  await page.waitForFunction(() => navigator.mediaSession.metadata?.title);
  // mini: deslizar a la izquierda = siguiente; a la derecha = anterior
  const m = await page.locator('.mini').boundingBox();
  const y = m.y + m.height / 2;
  const t0 = await title();
  await touch(page, line(m.x + m.width - 60, y, m.x + 40, y, 8), { delay: 20 });
  await page.waitForFunction((a) => navigator.mediaSession.metadata?.title !== a, t0);
  const t1 = await title();
  await touch(page, line(m.x + 40, y, m.x + m.width - 60, y, 8), { delay: 20 });
  await page.waitForFunction((a) => navigator.mediaSession.metadata?.title !== a, t1);
  // mini: deslizar hacia arriba abre el reproductor
  await touch(page, line(m.x + 200, y, m.x + 200, y - 120, 8), { delay: 20 });
  await page.locator('.player').waitFor();
  await settled(page).catch(() => {});
  // reproductor: deslizar la carátula a un lado cambia de canción
  const t2 = await title();
  const art = await page.locator('.player .art .cover').boundingBox();
  await touch(page, line(art.x + art.width - 20, art.y + art.height / 2, art.x + 20, art.y + art.height / 2, 8), { delay: 20 });
  await page.waitForFunction((a) => navigator.mediaSession.metadata?.title !== a, t2);
  await page.waitForTimeout(350);
  // reproductor: deslizar hacia abajo la tarjeta, la cierra (sin tocar el botón de la flecha)
  const mid = await touch(page, line(200, 160, 200, 520, 8), { end: false, delay: 20 });
  await page.waitForTimeout(80);
  const moved = await page.evaluate(() => new DOMMatrixReadOnly(getComputedStyle(document.querySelector('.player')).transform).m42);
  assert.ok(moved > 100, `la tarjeta sigue al dedo (bajó ${Math.round(moved)} px)`);
  await shot(page, '20-arrastrando-tarjeta');
  await mid.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.locator('.player').waitFor({ state: 'detached', timeout: 3000 });
  // un arrastre corto la deja donde estaba
  await page.locator('.mini .main').click();
  await page.locator('.player').waitFor();
  await touch(page, line(200, 160, 200, 200, 4), { delay: 60 });
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.player').count(), 1);
  await page.getByRole('button', { name: 'Cerrar reproductor' }).click();
  await page.locator('.player').waitFor({ state: 'detached' });

  // hojas inferiores: se cierran deslizando hacia abajo
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Lasciati Andare' }).click(); await settled(page);
  await page.getByRole('button', { name: 'Más opciones de Il Matto' }).click();
  await page.locator('.sheet').waitFor();
  await page.waitForTimeout(450);
  const sh = await page.locator('.sheet').boundingBox();
  await touch(page, line(sh.x + sh.width / 2, sh.y + 14, sh.x + sh.width / 2, sh.y + 260, 8), { delay: 20 });
  await page.locator('.sheet').waitFor({ state: 'detached', timeout: 3000 });
});

test('teléfono de lado (horizontal): la app se reordena (columna de navegación, más columnas, reproductor en dos) y funciona igual', { skip: !pw }, async () => {
  const { page, ctx } = await newPage('horizontal', { viewport: { width: 844, height: 390 }, screen: { width: 844, height: 390 } });
  const fits = async (loc, what) => {
    const b = await loc.boundingBox();
    assert.ok(b && b.x >= -1 && b.y >= -1 && b.x + b.width <= 845 && b.y + b.height <= 391, `${what} cabe en pantalla (${JSON.stringify(b)})`);
    return b;
  };
  // entrada
  await page.goto(base);
  await page.locator('#splash').waitFor({ state: 'detached', timeout: 8000 });
  await fits(page.getByRole('button', { name: 'Entrar', exact: true }), 'botón Entrar');
  await page.screenshot({ path: path.join(SHOTS, '21-horizontal-entrada.png') });
  await login(page, 'admin@test.cl');
  await P(page).getByRole('heading', { name: 'Tu música. Tu refugio.' }).waitFor();
  await settled(page).catch(() => {});

  // la barra de abajo pasa a ser una columna a la izquierda
  const rail = await page.locator('.tabbar').boundingBox();
  assert.ok(rail.x <= 1 && rail.width < 140 && rail.height > 250, `columna de navegación a la izquierda (${JSON.stringify(rail)})`);
  const stage = await page.locator('#stage').boundingBox();
  assert.ok(stage.x >= rail.width - 1 && stage.width > 600, `el contenido usa el resto del ancho (${Math.round(stage.width)} px)`);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'sin desplazamiento lateral');
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await page.screenshot({ path: path.join(SHOTS, '22-horizontal-inicio.png') });

  // se navega igual
  await page.getByRole('link', { name: 'Explorar' }).click(); await settled(page);
  await P(page).getByRole('heading', { name: 'Explorar' }).waitFor();
  await page.goto(`${base}/#/lista/album`); await settled(page);
  const cols = await page.evaluate(() => getComputedStyle(document.querySelector('.page:not(.off) .grid')).gridTemplateColumns.split(' ').length);
  assert.equal(cols, 4, 'la grilla de álbumes usa 4 columnas');

  // álbum: carátula a la izquierda, datos a la derecha
  await P(page).locator('.card', { hasText: 'Musica per te' }).click(); await settled(page);
  const cover = await P(page).locator('.detail-head .cover').boundingBox();
  const title = await P(page).locator('.detail-head h1').boundingBox();
  assert.ok(cover.x + cover.width <= title.x + 1, 'la carátula queda a la izquierda del título');
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await page.screenshot({ path: path.join(SHOTS, '23-horizontal-album.png') });

  // reproducir: el mini reproductor va al lado de la columna, no encima
  await P(page).getByRole('button', { name: 'Reproducir', exact: true }).first().click();
  await page.locator('.mini').waitFor();
  await page.waitForFunction(() => navigator.mediaSession.metadata?.title === 'Che Livello!');
  const mini = await fits(page.locator('.mini'), 'mini reproductor');
  assert.ok(mini.x >= rail.width, 'el mini reproductor no tapa la columna de navegación');

  // reproductor expandido en dos columnas
  await page.locator('.mini .main').click();
  await page.locator('.player').waitFor();
  await page.waitForTimeout(450);
  const art = await fits(page.locator('.player .art .cover'), 'carátula del reproductor');
  const info = await page.locator('.player .info').boundingBox();
  assert.ok(art.x + art.width <= info.x + 1, 'carátula a la izquierda, datos a la derecha');
  await fits(page.locator('.player .controls .play'), 'botón de play');
  await fits(page.locator('.player .range'), 'barra de reproducción');
  await fits(page.getByRole('button', { name: 'Cerrar reproductor' }), 'botón para cerrar');
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await page.screenshot({ path: path.join(SHOTS, '24-horizontal-reproductor.png') });
  // sigue funcionando: la barra salta y el cierre por gesto
  await page.locator('.player .range').evaluate((el) => { el.value = 600; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForFunction(() => window.__a().currentTime > 3);
  await page.getByRole('button', { name: 'Cerrar reproductor' }).click();
  await page.locator('.player').waitFor({ state: 'detached' });

  // hojas inferiores caben
  await page.getByRole('button', { name: 'Más opciones de Neon' }).first().click();
  await page.locator('.sheet').waitFor();
  await page.waitForTimeout(450);
  await fits(page.locator('.sheet'), 'menú de la canción');
  await page.screenshot({ path: path.join(SHOTS, '25-horizontal-menu.png') });
  await ctx.close();
});

test('vertical y horizontal no se mezclan: al volver a vertical todo vuelve a su lugar', { skip: !pw }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'es-CL', serviceWorkers: 'block' });
  const page = await ctx.newPage();
  await login(page, 'admin@test.cl');
  await P(page).getByRole('heading', { name: 'Tu música. Tu refugio.' }).waitFor();
  await page.locator('#splash').waitFor({ state: 'detached', timeout: 8000 });
  const where = () => page.evaluate(() => { const r = document.querySelector('.tabbar').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, vh: innerHeight, vw: innerWidth }; });
  let t = await where();
  assert.ok(t.y > t.vh - 120 && t.w >= t.vw - 2, 'vertical: barra de abajo');
  await page.setViewportSize({ width: 844, height: 390 }); await page.waitForTimeout(400);
  t = await where();
  assert.ok(t.x <= 1 && t.w < 140, 'horizontal: columna a la izquierda');
  await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(400);
  t = await where();
  assert.ok(t.y > t.vh - 120 && t.w >= t.vw - 2, 'de vuelta a vertical: barra de abajo');
  await ctx.close();
});

test('aviso para instalar: iPhone con pasos, Android con botón "Instalar" (o pasos del menú)', { skip: !pw }, async () => {
  const UAS = {
    android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
    iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  };
  for (const [name, ua] of Object.entries(UAS)) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'es-CL', serviceWorkers: 'block', userAgent: ua });
    const page = await ctx.newPage();
    await login(page, 'admin@test.cl');
    await page.locator('#splash').waitFor({ state: 'detached', timeout: 8000 });
    const banner = P(page).locator('.install-banner');
    await banner.waitFor();
    if (name === 'iphone') {
      assert.match(await banner.innerText(), /Compartir.*Agregar a pantalla de inicio/s);
    } else {
      assert.match(await banner.innerText(), /menú ⋮.*Instalar app/s, 'sin aviso del navegador: se explican los pasos');
      assert.equal(await banner.getByRole('button', { name: 'Instalar' }).count(), 0);
      // Chrome avisa que se puede instalar: aparece el botón y al tocarlo se abre la ventana de instalación
      await page.evaluate(() => {
        const ev = new Event('beforeinstallprompt', { cancelable: true });
        window.__prompted = 0;
        ev.prompt = () => { window.__prompted++; return Promise.resolve(); };
        ev.userChoice = Promise.resolve({ outcome: 'dismissed' });
        window.dispatchEvent(ev);
      });
      await banner.getByRole('button', { name: 'Instalar', exact: true }).click();
      await page.waitForFunction(() => window.__prompted === 1);
      await page.screenshot({ path: path.join(SHOTS, '22-aviso-instalar-android.png') });
    }
    // se puede ocultar y no vuelve
    await banner.getByRole('button', { name: 'Ocultar aviso' }).click();
    await banner.waitFor({ state: 'detached' });
    await ctx.close();
  }
});

test('amigo nuevo: queda pendiente y el admin lo aprueba desde la app', { skip: !pw }, async () => {
  friend = await newPage('amigo');
  await login(friend.page, 'amigo@test.cl');
  await friend.page.getByRole('heading', { name: 'Tu acceso está pendiente' }).waitFor();
  await shot(friend.page, '16-pendiente');
  // sin sesión aprobada no se puede pedir nada
  const r = await friend.page.evaluate(() => fetch('/api/albums').then((x) => x.status));
  assert.equal(r, 403);

  const { page } = admin;
  await page.goto(`${base}/#/admin`);
  await page.getByRole('heading', { name: 'Administración' }).waitFor();
  await P(page).locator('.user', { hasText: 'amigo@test.cl' }).waitFor();
  await page.waitForFunction(() => document.querySelector('.stat'));
  await shot(page, '17-admin');
  await P(page).locator('.user', { hasText: 'amigo@test.cl' }).getByRole('button', { name: 'Aprobar' }).click();
  await page.getByText('ya puede entrar').waitFor();
  // "Con acceso" viene plegado: se abre con un toque y muestra los correos; otro toque lo pliega
  const acc = P(page).getByRole('button', { name: /Con acceso \(\d+\)/ });
  await acc.waitFor();
  assert.equal(await P(page).locator('.user', { hasText: 'amigo@test.cl' }).isVisible(), false, 'plegado al inicio');
  await acc.click();
  await P(page).locator('.user', { hasText: 'amigo@test.cl' }).waitFor({ state: 'visible' });
  await acc.click();
  assert.equal(await P(page).locator('.user', { hasText: 'amigo@test.cl' }).isVisible(), false, 'se vuelve a plegar');
  await acc.click(); // se deja abierto para lo que sigue

  await friend.page.getByRole('button', { name: 'Revisar de nuevo' }).click();
  await friend.page.getByRole('heading', { name: 'Tu música. Tu refugio.' }).waitFor();
  await friend.page.getByRole('button', { name: 'Tu perfil' }).click();
  assert.equal(await friend.page.getByText('Administración').count(), 0, 'un amigo no debe ver Administración');
  await friend.page.keyboard.press('Escape');
  const adminDenied = await friend.page.evaluate(() => fetch('/api/admin/users').then((x) => x.status));
  assert.equal(adminDenied, 403);

  // bloquear: se le cierra la sesión
  await P(page).locator('.user', { hasText: 'amigo@test.cl' }).getByRole('button', { name: 'Bloquear' }).click();
  await page.getByRole('button', { name: 'Bloquear', exact: true }).last().click();
  await page.getByText('fue bloqueado').waitFor();
  await friend.page.goto(base);
  await friend.page.getByRole('heading', { name: 'Entrar' }).or(friend.page.getByRole('button', { name: 'Entrar', exact: true })).waitFor();
});

test('apenas tocas una canción suena (por streaming) mientras baja la copia; luego cambia a la copia sin cortarse', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/lista/album`);
  await settled(page);
  await P(page).locator('.card', { hasText: 'Musica per te' }).click();
  await page.getByRole('heading', { name: 'Musica per te' }).waitFor();
  await settled(page);
  // la bajada completa (sin Range) se retrasa; el audio (con Range) pasa normal
  await page.route('**/api/stream/**', async (route) => {
    if (!route.request().headers().range) await new Promise((r) => setTimeout(r, 2500));
    try { await route.continue(); } catch { /* la ruta ya se quitó */ }
  });
  await P(page).locator('.row .main').nth(6).click(); // una canción lejana: no está precargada
  await page.waitForFunction(() => window.__audios.some((a) => a.src.includes('/api/stream/') && !a.paused && a.currentTime > 0.3), null, { timeout: 4000 }); // ya suena, sin esperar la descarga
  const before = await page.evaluate(() => Math.max(...window.__audios.filter((a) => !a.paused).map((a) => a.currentTime)));
  // al terminar la descarga, cambia a la copia en memoria y sigue donde iba
  await page.waitForFunction(() => window.__audios.some((a) => a.src.startsWith('blob:') && !a.dataset.shadow && !a.paused && a.currentTime > 0), null, { timeout: 15000 });
  const after = await page.evaluate(() => Math.max(...window.__audios.filter((a) => a.src.startsWith('blob:') && !a.paused).map((a) => a.currentTime)));
  assert.ok(after >= before - 0.3, `sigue donde iba (${before} → ${after})`);
  await page.unroute('**/api/stream/**');
});

test('al abrir un álbum, la primera canción queda lista en memoria: "Reproducir" suena de la copia al instante (sin streaming)', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Lasciati Andare' }).click();
  await page.getByRole('heading', { name: 'Lasciati Andare' }).waitFor();
  await settled(page);
  await page.waitForTimeout(1500); // le da tiempo a bajar
  await P(page).getByRole('button', { name: 'Reproducir', exact: true }).first().click();
  await page.waitForFunction(() => window.__audios.some((a) => a.src.startsWith('blob:') && !a.dataset.shadow && !a.paused && a.currentTime > 0.2), null, { timeout: 4000 });
  assert.ok(!(await page.evaluate(() => window.__audios.some((a) => a.src.includes('/api/stream/') && !a.paused))), 'no sonó por streaming');
  await page.keyboard.press('Escape');
});

test('novedades: el administrador crea una y aparece arriba en Inicio (destacado más pequeño)', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/admin`); await settled(page);
  await P(page).getByRole('button', { name: 'Nueva novedad' }).click();
  await page.locator('.sheet h3', { hasText: 'Nueva novedad' }).waitFor();
  await page.getByLabel('Título').fill('Próximo lanzamiento');
  await page.getByLabel('Texto').fill('Cuatro singles del nuevo álbum.');
  await page.getByLabel('Álbum que se abre al tocar').selectOption({ index: 1 });
  await page.getByLabel('Enviar aviso al celular de todos').waitFor(); // por defecto, las novedades nuevas se avisan
  assert.equal(await page.getByLabel('Enviar aviso al celular de todos').isChecked(), true);
  await page.getByLabel('Enviar aviso al celular de todos').uncheck(); // en la prueba nadie tiene avisos activados
  await page.waitForTimeout(450);
  await shot(page, '70-novedad-formulario');
  await page.getByRole('button', { name: 'Guardar' }).click();
  await page.getByText('Novedad guardada').waitFor();
  await P(page).getByText('VISIBLE').first().waitFor();
  await P(page).getByRole('button', { name: 'Probar en mi celular' }).waitFor();
  await P(page).getByLabel('Avisar solo cuando llegue música nueva').waitFor();
  await page.goto(`${base}/#/`); await settled(page);
  await P(page).locator('.hero.news h2', { hasText: 'Próximo lanzamiento' }).waitFor();
  await P(page).locator('.feat-row').waitFor();
  assert.equal(await P(page).locator('.hero:not(.news)').count(), 0, 'el destacado grande se reemplaza por la fila pequeña');
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await shot(page, '71-novedad-inicio');
  await P(page).getByRole('button', { name: 'Avísame' }).waitFor(); // los avisos están apagados en este navegador de prueba
  await P(page).getByRole('link', { name: 'Ver álbum' }).click();
  await page.locator('.detail-head h1').waitFor();
  await page.goto(`${base}/#/admin`); await settled(page);
  await P(page).getByRole('button', { name: /^Ocultar Próximo lanzamiento/ }).click();
  await P(page).getByText('OCULTA').waitFor();
  await page.goto(`${base}/#/`); await settled(page);
  assert.equal(await P(page).locator('.hero.news').count(), 0);
  await P(page).locator('.hero').first().waitFor(); // vuelve el destacado grande
});

test('Onkyo: el administrador lo ve, envía la cola, controla y el amigo no tiene botón', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/`); await settled(page);
  await page.locator('.mini .main').click();
  await page.locator('.player').waitFor();
  await page.waitForTimeout(450);
  await page.locator('.player').getByRole('button', { name: 'Onkyo' }).click();
  await page.locator('.sheet h3', { hasText: 'Onkyo TX-8130' }).waitFor();
  await page.locator('.onk-status', { hasText: 'Apagado' }).waitFor();
  await page.waitForTimeout(450);
  await shot(page, '60-onkyo-apagado');
  await page.getByRole('button', { name: 'Enviar lo que suena al Onkyo' }).click();
  await page.locator('.onk-now .t').waitFor();
  await page.locator('.onk-status', { hasText: 'Sonando' }).waitFor();
  assert.equal(fakeOnkyo.dev.power, true);
  assert.equal(fakeOnkyo.dev.input, '2B');
  assert.equal(fakeOnkyo.av.fetched.length >= 1 && fakeOnkyo.av.fetched[0].status, 206);
  const phoneQuiet = () => page.evaluate(() => !window.__audios.some((a) => a.src.startsWith('blob:') && !a.dataset.shadow && !a.paused));
  assert.equal(await phoneQuiet(), true, 'el teléfono no reproduce la canción');
  // Pantalla bloqueada: el teléfono reproduce silencio en bucle y la tarjeta muestra lo que suena en el Onkyo
  // la "sombra": audio silencioso de la misma duración que la canción del Onkyo, que avanza junto con él
  await page.waitForFunction(() => window.__audios.some((a) => a.dataset.shadow && !a.paused && a.duration > 5 && a.duration < 20));
  const ms = () => page.evaluate(() => ({ state: navigator.mediaSession.playbackState, title: navigator.mediaSession.metadata?.title, artist: navigator.mediaSession.metadata?.artist }));
  const nowTitle = await page.locator('.onk-now .t').innerText();
  const m1 = await ms();
  assert.equal(m1.state, 'playing');
  assert.equal(m1.title, nowTitle);
  await page.waitForTimeout(450);
  await shot(page, '61-onkyo-sonando');
  // volumen (con tope), pausa y siguiente
  await page.locator('.onk-vol .range').evaluate((el) => { el.value = 30; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForFunction(() => document.querySelector('.onk-vol-n')?.textContent === '30');
  await until(() => fakeOnkyo.dev.volume === 30);
  const first = await page.locator('.onk-now .t').innerText();
  await page.locator('.sheet').getByRole('button', { name: 'Pausar' }).click();
  await page.locator('.onk-status', { hasText: 'En pausa' }).waitFor();
  await page.locator('.sheet').getByRole('button', { name: 'Siguiente' }).click();
  await page.waitForFunction((t) => document.querySelector('.onk-now .t')?.textContent !== t, first);
  // Los botones normales de la app (tarjeta del reproductor y mini reproductor) manejan al Onkyo
  await page.keyboard.press('Escape');
  await page.locator('.sheet').waitFor({ state: 'detached' });
  const card = page.locator('.player');
  await card.getByText('Sonando en el Onkyo').waitFor();
  const avCount = () => fakeOnkyo.log.filter((c) => c === 'AV:SetAVTransportURI').length;
  const n0 = avCount();
  await card.getByRole('button', { name: 'Siguiente' }).click();
  await until(() => avCount() === n0 + 1);
  await card.getByRole('button', { name: 'Anterior' }).click();
  await until(() => avCount() === n0 + 2);
  await card.getByRole('button', { name: 'Pausar' }).click();
  await until(() => fakeOnkyo.av.state === 'PAUSED_PLAYBACK');
  await card.getByRole('button', { name: 'Reproducir' }).click();
  await until(() => fakeOnkyo.av.state === 'PLAYING');
  assert.equal(await phoneQuiet(), true, 'el teléfono sigue callado');
  // los botones de la pantalla de bloqueo (Media Session) mandan al Onkyo y la tarjeta sigue la canción del Onkyo
  const nBefore = avCount();
  await page.evaluate(() => window.__msh.nexttrack());
  await until(() => avCount() === nBefore + 1);
  await page.waitForFunction((t) => navigator.mediaSession.metadata?.title && navigator.mediaSession.metadata.title !== t, m1.title);
  await page.evaluate(() => window.__msh.pause());
  await until(() => fakeOnkyo.av.state === 'PAUSED_PLAYBACK');
  await page.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
  await page.waitForFunction(() => window.__audios.some((a) => a.dataset.shadow && a.paused), null, { timeout: 5000 }); // la sombra también se pausa (la tarjeta muestra pausa)
  await page.evaluate(() => window.__msh.play());
  await until(() => fakeOnkyo.av.state === 'PLAYING');
  await page.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
  await page.waitForFunction(() => window.__audios.some((a) => a.dataset.shadow && !a.paused)); // y vuelve a avanzar al seguir
  // Otra app (nota de voz de WhatsApp, llamada) nos quita el audio: la app NO pelea por recuperarlo, y el Onkyo sigue sonando
  await page.evaluate(() => window.__audios.find((a) => a.dataset.shadow).pause());
  await page.waitForTimeout(1800);
  assert.equal(await page.evaluate(() => window.__audios.find((a) => a.dataset.shadow).paused), true, 'no recupera el audio por su cuenta');
  assert.equal(fakeOnkyo.av.state, 'PLAYING', 'el Onkyo sigue sonando');
  await page.evaluate(() => window.__msh.play()); // tú aprietas play en la tarjeta: solo se reanuda la sombra, no se toca al Onkyo
  await page.waitForFunction(() => !window.__audios.find((a) => a.dataset.shadow).paused);
  assert.equal(fakeOnkyo.av.state, 'PLAYING');
  // la barra de la tarjeta salta de minuto en el Onkyo (y no se devuelve)
  await page.waitForFunction(() => document.querySelector('.player .times span:last-child')?.textContent === '0:08');
  await page.locator('.range').evaluate((el) => { el.value = 750; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  await until(() => fakeOnkyo.av.seeks.includes('0:00:06'));
  await page.waitForTimeout(1200);
  assert.ok(Number(await page.locator('.range').inputValue()) >= 700, 'la barra se queda en el nuevo minuto');
  await page.waitForTimeout(450);
  await shot(page, '62-onkyo-control-remoto');
  await card.getByRole('button', { name: 'Cerrar reproductor' }).click();
  await page.locator('.player').waitFor({ state: 'detached' });
  await page.locator('#mini-toggle').click(); // el mini reproductor también pausa al Onkyo
  await until(() => fakeOnkyo.av.state === 'PAUSED_PLAYBACK');
  await page.waitForTimeout(500);
  await page.locator('#mini-toggle').click();
  await until(() => fakeOnkyo.av.state === 'PLAYING');
  // iOS puede dormir o matar la app mientras el Onkyo sigue sonando: al volver, la app retoma su control (no suena el teléfono)
  await page.reload();
  await page.locator('.mini').waitFor();
  await page.locator('.mini').evaluate((el) => !el.hidden || new Promise((r) => setTimeout(r, 0)));
  await until(async () => (await page.evaluate(() => window.__audios.some((a) => a.dataset.shadow))), 8000);
  await page.locator('.mini .main').click();
  await page.locator('.player').waitFor();
  await page.getByText('Sonando en el Onkyo').waitFor();
  assert.equal(await phoneQuiet(), true, 'tras recargar, el teléfono sigue callado');
  const nPause = fakeOnkyo.log.filter((c) => c === 'AV:Pause').length;
  await page.locator('.player').getByRole('button', { name: 'Pausar' }).click(); // el play del teléfono ahora pausa al Onkyo (antes sonaba el teléfono)
  await until(() => fakeOnkyo.log.filter((c) => c === 'AV:Pause').length === nPause + 1);
  await page.locator('.player').getByRole('button', { name: 'Reproducir' }).click();
  await until(() => fakeOnkyo.av.state === 'PLAYING');
  // Con el Onkyo elegido, lo que pongas en OTRO disco suena allá, al tiro (no en el teléfono)
  await page.getByRole('button', { name: 'Cerrar reproductor' }).click();
  await page.locator('.player').waitFor({ state: 'detached' });
  const nSet = avCount();
  await page.goto(`${base}/#/lista/album`);
  await settled(page);
  await P(page).locator('.card').nth(1).click();
  await settled(page);
  await page.getByRole('button', { name: 'Reproducir', exact: true }).first().click();
  await until(() => avCount() === nSet + 1);
  assert.equal(await phoneQuiet(), true, 'el disco nuevo no suena en el teléfono');
  await page.locator('.mini .s', { hasText: 'en el Onkyo' }).waitFor();
  await page.waitForTimeout(450);
  await shot(page, '63-onkyo-otro-disco');
  await page.locator('.mini .main').click();
  await page.locator('.player').waitFor();
  await page.waitForTimeout(450);
  await page.locator('.player').getByRole('button', { name: 'Onkyo' }).click();
  await page.locator('.sheet h3', { hasText: 'Onkyo TX-8130' }).waitFor();
  await page.getByRole('button', { name: 'Apagar el Onkyo' }).click();
  await page.locator('.onk-status', { hasText: 'Apagado' }).waitFor();
  await page.waitForFunction(() => !document.body.textContent.includes('Sonando en el Onkyo'));
  assert.equal(fakeOnkyo.dev.power, false);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
});

test('perfil: opción para activar los avisos de novedades', { skip: !pw }, async () => {
  const { page } = admin;
  await page.getByRole('button', { name: 'Tu perfil' }).click();
  await page.getByRole('button', { name: /Activar avisos de novedades/ }).waitFor();
  await page.waitForTimeout(450);
  await shot(page, '72-perfil-avisos');
  await page.keyboard.press('Escape');
});

test('entrar desde la PC con la cuenta del celular: código «Conectar otro dispositivo» → «Ya tengo cuenta»', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(base); await settled(page);
  await page.getByRole('button', { name: 'Tu perfil' }).click();
  await page.getByRole('button', { name: /Conectar otro dispositivo/ }).click();
  await page.locator('.sheet h3', { hasText: 'Conectar otro dispositivo' }).waitFor();
  const code = (await page.locator('.sheet div', { hasText: /^[A-Z2-9]{4}-[A-Z2-9]{4}$/ }).first().innerText()).trim();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await shot(page, '73-conectar-dispositivo');
  await page.keyboard.press('Escape');

  const pc = await newPage('pc');
  await pc.page.goto(base);
  await pc.page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await pc.page.getByRole('button', { name: /Ya tengo cuenta/ }).click();
  await shot(pc.page, '74-entrar-con-codigo');
  await pc.page.getByLabel('Código del celular').fill('ZZZZ-ZZZZ');
  await pc.page.getByText('no sirve o ya venció').waitFor(); // un código falso no entra
  await pc.page.getByLabel('Código del celular').fill(code);
  await pc.page.getByRole('heading', { name: 'Tu música. Tu refugio.' }).waitFor(); // entró, con la misma cuenta
  assert.equal((await pc.page.evaluate(() => fetch('/api/me').then((r) => r.json()))).user.email, 'admin@test.cl');
  await pc.page.context().close();
});

test('servidor caído: la app abre igual, lo explica, reintenta sola y avisa arriba mientras la usas', { skip: !pw }, async () => {
  // 1) al abrir: el servidor no contesta → pantalla clara (no una página en blanco) y se recupera sola
  const pc = await newPage('sin-servidor');
  await pc.page.route('**/api/**', (r) => r.abort());
  await pc.page.goto(base);
  await pc.page.getByRole('heading', { name: 'Sin conexión con el servidor' }).waitFor();
  await pc.page.locator('.gate').getByText('Puede estar apagado o reiniciándose').waitFor();
  await noSplash(pc.page);
  await shot(pc.page, '75-servidor-caido');
  await pc.page.unroute('**/api/**');
  await pc.page.getByRole('button', { name: 'Entrar', exact: true }).waitFor({ timeout: 15000 }); // volvió: sigue el flujo normal sin tocar nada
  await pc.page.context().close();

  // 2) usando la app: si se cae, aparece el aviso arriba, y se quita solo al volver
  const { page } = admin;
  await page.goto(base); await settled(page);
  await page.route('**/api/version*', (r) => r.abort());
  await page.evaluate(() => import('/js/api.js').then((m) => m.get('/api/version').catch(() => {})));
  await page.locator('.net-banner').waitFor({ state: 'visible' });
  await noSplash(page);
  await shot(page, '76-aviso-sin-servidor');
  await page.unroute('**/api/version*');
  await page.locator('.net-banner').waitFor({ state: 'hidden', timeout: 15000 });
});

test('sin servidor ni internet, la app instalada igual abre (copia guardada) y avisa', { skip: !pw }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'es-CL', serviceWorkers: 'allow' });
  const page = await ctx.newPage();
  await page.goto(base);
  await page.getByRole('button', { name: 'Entrar', exact: true }).waitFor();
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => new Promise((r) => (navigator.serviceWorker.controller ? r() : navigator.serviceWorker.addEventListener('controllerchange', r)))));
  await page.waitForTimeout(500);
  await page.reload(); // así el service worker ya controla la página y guarda todos los archivos
  await page.getByRole('button', { name: 'Entrar', exact: true }).waitFor();
  await ctx.setOffline(true);
  await page.reload();
  await page.getByRole('heading', { name: 'Sin conexión con el servidor' }).waitFor({ timeout: 15000 });
  await ctx.close();
});

test('perfil: botón «Compartir la app» abre el menú de compartir con el enlace de la app', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(base); await settled(page);
  await page.evaluate(() => { window.__shared = []; navigator.share = async (d) => { window.__shared.push(d); }; });
  await page.getByRole('button', { name: 'Tu perfil' }).click();
  await page.getByRole('button', { name: 'Compartir la app' }).click();
  await page.waitForFunction(() => window.__shared.length === 1);
  const d = await page.evaluate(() => window.__shared[0]);
  assert.equal(d.url, new URL(base).origin);
  assert.match(d.text, /aprueba tu acceso/);
  // sin menú de compartir (PC): copia el enlace
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(base).origin });
  await page.evaluate(() => { navigator.share = undefined; });
  await page.getByRole('button', { name: 'Tu perfil' }).click();
  await page.getByRole('button', { name: 'Compartir la app' }).click();
  await page.getByText('Enlace copiado').waitFor();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), new RegExp(new URL(base).origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('compartir enlace de un álbum y de una canción; el enlace de canción abre el álbum con esa canción destacada', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await page.evaluate(() => { window.__shared = []; navigator.share = async (d) => { window.__shared.push(d); }; });
  await P(page).locator('.card', { hasText: 'Lasciati Andare' }).click();
  await page.getByRole('heading', { name: 'Lasciati Andare' }).waitFor();
  const origin = new URL(base).origin;
  await page.getByRole('button', { name: 'Compartir enlace del álbum' }).click();
  await page.waitForFunction(() => window.__shared.length === 1);
  const a = await page.evaluate(() => window.__shared[0]);
  assert.match(a.url, new RegExp(`^${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/#/album/\\d+$`));
  assert.match(a.text, /Lasciati Andare/);
  await page.getByRole('button', { name: 'Más opciones de Il Matto' }).click();
  await page.getByRole('button', { name: 'Compartir enlace', exact: true }).click();
  await page.waitForFunction(() => window.__shared.length === 2);
  const t = await page.evaluate(() => window.__shared[1]);
  assert.match(t.url, /\/#\/album\/\d+\/\d+$/);
  assert.match(t.text, /Il Matto/);
  // abrir el enlace de la canción: queda el álbum con esa canción destacada
  await page.goto(t.url.replace(origin, base)); await settled(page);
  await page.getByRole('heading', { name: 'Lasciati Andare' }).waitFor();
  await P(page).locator('.row.shared', { hasText: 'Il Matto' }).waitFor();
  assert.equal(await P(page).locator('.row.shared').count(), 1);
});

test('PC: menú a la izquierda con tus listas, reproductor flotante con volumen y barra, atajos de teclado y clic derecho', { skip: !pw }, async () => {
  const state = await admin.page.context().storageState();
  const pc = await newPage('pc-ancho', { viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1, storageState: state });
  const { page } = pc;
  await page.goto(base);
  await page.locator('.side').waitFor();
  await noSplash(page);
  const side = await page.locator('.side').boundingBox();
  const stage = await page.locator('#stage').boundingBox();
  assert.ok(side.width > 200 && side.width < 300 && stage.x > side.x + side.width, 'menú a la izquierda y contenido a su derecha');
  assert.equal(await page.locator('.tabbar .tab').count(), 4);
  await page.locator('.side-lists').getByRole('link', { name: 'Favoritos' }).waitFor(); // "tus listas" en el menú
  const art = await page.locator('.hero .art').first().boundingBox(); // la foto de la tarjeta es una columna cuadrada (se ve completa, no recortada)
  assert.ok(art && Math.abs(art.width - 250) < 2 && art.height >= 240 && art.height <= 330, `foto de la tarjeta (${JSON.stringify(art)})`);
  await page.locator('.side-foot').getByRole('button', { name: 'Ecualizador' }).click(); // el ecualizador está a la vista en el menú de la izquierda
  await page.locator('.sheet h3', { hasText: 'Ecualizador' }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.sheet').waitFor({ state: 'detached' });
  await shot(page, '77-pc-inicio');

  // reproducir un álbum: aparece el reproductor flotante con barra y volumen
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Lasciati Andare' }).click();
  await page.getByRole('heading', { name: 'Lasciati Andare' }).waitFor(); await settled(page);
  await P(page).getByRole('button', { name: 'Reproducir', exact: true }).first().click();
  await page.waitForFunction(() => document.querySelector('.mini .m-range') && window.__a() && !window.__a().paused);
  await page.locator('.mini .m-vol').waitFor();
  await page.locator('.mini').getByRole('button', { name: 'Ecualizador' }).click(); // y en el reproductor de abajo
  await page.locator('.sheet h3', { hasText: 'Ecualizador' }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.sheet').waitFor({ state: 'detached' });
  await shot(page, '78-pc-reproduciendo');
  // volumen
  await page.locator('.mini .m-vol').evaluate((el) => { el.value = '40'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.waitForFunction(() => window.__audios.length > 0 && window.__audios.every((a) => Math.abs(a.volume - 0.4) < 0.01));
  assert.equal(await page.evaluate(() => localStorage.getItem('ebs_vol')), '0.4');
  // clic en el reproductor flotante (fuera de la carátula) NO abre el reproductor grande
  await page.locator('.mini .mini-c').click({ position: { x: 5, y: 5 }, force: true });
  assert.equal(await page.locator('.player').count(), 0);
  // atajos: espacio pausa y vuelve a sonar; shift + flecha cambia de canción
  await page.locator('body').click({ position: { x: 640, y: 2 } });
  await page.keyboard.press('Space');
  await page.waitForFunction(() => window.__a().paused);
  await page.locator('#mini-toggle[aria-label="Reproducir"]').waitFor(); // espera a que la barra ya muestre "pausado"
  await page.keyboard.press('Space');
  await page.waitForFunction(() => !window.__a().paused);
  const before = await page.evaluate(() => navigator.mediaSession.metadata?.title);
  await page.keyboard.press('Shift+ArrowRight');
  await page.waitForFunction((t) => navigator.mediaSession.metadata?.title !== t, before);
  // clic derecho sobre una canción abre su menú
  await P(page).locator('.row').first().click({ button: 'right' });
  await page.locator('.sheet').waitFor();
  await page.keyboard.press('Escape');
  // la carátula/título del reproductor flotante abre el reproductor grande, centrado
  await page.locator('.mini .mini-l').click();
  await page.locator('.player').waitFor();
  const inner = await page.locator('.player .inner').boundingBox();
  assert.ok(inner.width <= 540, 'el reproductor grande no se estira por toda la pantalla');
  await page.keyboard.press('Escape');
  await pc.page.context().close();
});

test('la barra de abajo responde al tiro: el botón se marca al tocarlo (sin esperar la animación) y la app ocupa toda la pantalla', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(base); await noSplash(page); await settled(page);
  const vh = await page.evaluate(() => window.innerHeight);
  const box = await page.locator('#app').boundingBox();
  assert.ok(Math.abs(box.y) < 1 && Math.abs(box.height - vh) < 1, `la app llega hasta abajo (${box.height} de ${vh})`);
  const nav = page.locator('.tabbar');
  const tab = nav.getByRole('link', { name: 'Explorar' });
  await tab.dispatchEvent('click');
  // el botón queda marcado de inmediato, mientras la pantalla todavía se está deslizando
  assert.equal(await tab.getAttribute('aria-current'), 'page');
  assert.equal(await nav.getByRole('link', { name: 'Inicio' }).getAttribute('aria-current'), null);
  await settled(page);
  await nav.getByRole('link', { name: 'Inicio' }).click();
  await settled(page);
});

test('arrastrar el dedo por la barra de abajo cambia de pestaña (se marca la que está bajo el dedo y se abre al soltar)', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(base); await noSplash(page); await settled(page); // (mientras se ve el logo de carga, la pantalla no recibe toques)
  const nav = page.locator('.tabbar');
  const a = await nav.getByRole('link', { name: 'Inicio' }).boundingBox();
  const b = await nav.getByRole('link', { name: 'Biblioteca' }).boundingBox();
  const y = a.y + a.height / 2;
  const cdp = await touch(page, line(a.x + a.width / 2, y, b.x + b.width / 2, y, 12), { end: false, delay: 20 });
  assert.equal(await nav.getByRole('link', { name: 'Biblioteca' }).getAttribute('aria-current'), 'page', 'mientras arrastras, se marca la pestaña bajo el dedo');
  assert.equal(new URL(page.url()).hash.replace(/^#/, '') === '/biblioteca', false, 'todavía no cambió de pantalla');
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction(() => location.hash === '#/biblioteca');
  await settled(page);
  assert.equal(await nav.getByRole('link', { name: 'Biblioteca' }).getAttribute('aria-current'), 'page');
  // soltar sobre la misma pestaña de la que saliste no cambia nada
  const c = await nav.getByRole('link', { name: 'Biblioteca' }).boundingBox();
  const cdp2 = await touch(page, [...line(c.x + c.width / 2, y, c.x + c.width / 2 + 70, y, 5), ...line(c.x + c.width / 2 + 70, y, c.x + c.width / 2, y, 5)]);
  assert.equal(new URL(page.url()).hash, '#/biblioteca');
  await page.goto(base); await settled(page);
});

test('descargas: se baja un álbum y, sin servidor ni internet, se escucha desde «Escuchar mis descargas» (con carátulas)', { skip: !pw }, async () => {
  const state = await admin.page.context().storageState();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'es-CL', serviceWorkers: 'allow', storageState: state });
  const page = await ctx.newPage();
  await page.addInitScript(() => {
    window.__audios = [];
    const orig = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { if (!window.__audios.includes(this)) window.__audios.push(this); return orig.call(this); };
  });
  await page.goto(base); await noSplash(page);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload(); await noSplash(page); // ya con el service worker al mando (guarda la app y las carátulas)
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Lasciati Andare' }).click();
  await page.getByRole('heading', { name: 'Lasciati Andare' }).waitFor(); await settled(page);
  await page.getByRole('button', { name: 'Descargar álbum para escuchar sin conexión' }).click();
  await page.getByRole('button', { name: 'Quitar descargas del álbum' }).waitFor({ timeout: 40000 });
  await shot(page, '79-album-descargado');
  const saved = await page.evaluate(async () => ({ meta: Object.keys(JSON.parse(localStorage.getItem('ebs_off_meta') || '{}')).length, keys: (await (await caches.open('ebs-offline-v1')).keys()).length }));
  assert.ok(saved.meta >= 3 && saved.keys > saved.meta, `quedaron guardadas (${JSON.stringify(saved)})`);
  assert.ok(await page.locator('.row.dl').count() >= 3, 'las canciones descargadas llevan su marca');

  await ctx.setOffline(true); // sin internet ni servidor
  await page.reload();
  await page.getByRole('heading', { name: 'Sin conexión con el servidor' }).waitFor({ timeout: 20000 });
  await page.getByRole('button', { name: /Escuchar mis descargas/ }).click();
  await page.locator('.row').first().waitFor();
  await page.waitForFunction(() => { const i = document.querySelector('.row .cover img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 10000 }); // la carátula también está guardada
  await shot(page, '80-descargas-sin-conexion');
  await page.locator('.row .main').first().click();
  await page.waitForFunction(() => window.__audios.some((a) => a.src.startsWith('blob:') && !a.paused && a.currentTime > 0.3), null, { timeout: 8000 }); // suena sin red
  await ctx.close();
});

test('ecualizador: se activa desde el perfil, cambia las bandas y la música sigue sonando', { skip: !pw }, async () => {
  const state = await admin.page.context().storageState();
  const pc = await newPage('eq', { storageState: state });
  const { page } = pc;
  await page.goto(base); await noSplash(page); await settled(page);
  await page.goto(`${base}/#/lista/album`); await settled(page);
  await P(page).locator('.card', { hasText: 'Lasciati Andare' }).click();
  await page.getByRole('heading', { name: 'Lasciati Andare' }).waitFor(); await settled(page);
  await P(page).getByRole('button', { name: 'Reproducir', exact: true }).first().click();
  await page.waitForFunction(() => window.__a() && !window.__a().paused && window.__a().currentTime > 0.5);
  assert.equal((await page.evaluate(async () => (await import('/js/eq.js')).debug())).built, false, 'apagado: la música no pasa por Web Audio');
  await page.getByRole('button', { name: 'Tu perfil' }).click();
  await page.getByRole('button', { name: 'Ecualizador' }).click();
  await page.locator('.sheet h3', { hasText: 'Ecualizador' }).waitFor();
  await page.getByLabel('Activar ecualizador').check();
  await page.getByRole('button', { name: 'Más graves' }).click();
  const eqNow = () => page.evaluate(async () => (await import('/js/eq.js')).debug());
  const eqWait = async (ok) => { for (let n = 0; n < 40; n++) { const x = await eqNow(); if (ok(x)) return x; await page.waitForTimeout(100); } return eqNow(); }; // (los cambios se aplican con una pequeña rampa, sin chasquidos)
  const d = await eqWait((x) => Math.abs(x.gains[0] - 7) < 0.1);
  assert.equal(d.built, true);
  assert.ok(Math.abs(d.gains[0] - 7) < 0.1 && Math.abs(d.gains[9]) < 0.1, `graves arriba, agudos planos (${d.gains})`);
  assert.ok(d.pre < 1, 'baja el volumen general para no recortar');
  await shot(page, '81-ecualizador');
  // un deslizador a mano
  await page.getByLabel('1k hercios').fill('-6');
  assert.ok(Math.abs((await eqWait((x) => Math.abs(x.gains[5] + 6) < 0.1)).gains[5] + 6) < 0.1);
  // la música sigue avanzando con el ecualizador puesto
  const t0 = await page.evaluate(() => window.__a().currentTime);
  await page.waitForTimeout(1500);
  const info = await page.evaluate(() => ({ t: window.__a().currentTime, paused: window.__a().paused, st: window.__st }));
  assert.ok(!info.paused && info.t > t0 + 0.8 || info.t < t0, `sigue sonando (${t0} → ${info.t})`); // (si cambió de canción, el tiempo vuelve a empezar)
  // apagado: todo queda plano
  await page.getByLabel('Activar ecualizador').uncheck();
  assert.ok((await eqWait((x) => x.gains.every((g) => Math.abs(g) < 0.1))).gains.every((g) => Math.abs(g) < 0.1), 'apagado = plano');
  await page.keyboard.press('Escape');
  await pc.page.context().close();
});

test('iPhone: el ecualizador vuelve a quedar apagado tras actualizar; al activarlo pide audio de "reproducción"; al apagarlo la app se reinicia', { skip: !pw }, async () => {
  const state = await admin.page.context().storageState();
  const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'es-CL', serviceWorkers: 'block', userAgent: UA, storageState: state });
  const page = await ctx.newPage();
  await page.addInitScript(() => {
    try { if (!localStorage.getItem('ebs_eq')) localStorage.setItem('ebs_eq', JSON.stringify({ on: true, gains: [7, 6, 5, 3, 1, 0, 0, 0, 0, 0] })); } catch { /* sin guardado */ } // lo que dejó la versión anterior
    navigator.audioSession = { type: 'auto' }; // (Chromium no la trae; Safari 16.4+ sí)
  });
  await page.goto(base); await noSplash(page); await settled(page);
  assert.equal(await page.evaluate(async () => (await import('/js/eq.js')).isOn()), false, 'tras actualizar, apagado');
  assert.equal(await page.evaluate(() => localStorage.getItem('ebs_eq_reset')), '2');
  await page.getByRole('button', { name: 'Tu perfil' }).click();
  await page.getByRole('button', { name: 'Ecualizador' }).click();
  await page.getByLabel('Activar ecualizador').check();
  assert.equal(await page.evaluate(() => navigator.audioSession.type), 'playback');
  assert.ok((await page.evaluate(async () => (await import('/js/eq.js')).debug())).built);
  await page.evaluate(() => { window.__antes = 1; });
  await page.getByLabel('Activar ecualizador').uncheck(); // en iPhone se reinicia sola para soltar el audio del ecualizador
  await page.waitForFunction(() => window.__antes === undefined, null, { timeout: 8000 });
  await ctx.close();
});

test('perfil y cierre de sesión', { skip: !pw }, async () => {
  const { page } = admin;
  await page.goto(base);
  await page.getByRole('button', { name: 'Tu perfil' }).click();
  await page.waitForFunction(() => document.querySelector('.sheet .menu-head'));
  await page.waitForTimeout(450);
  await shot(page, '18-perfil');
  await page.getByRole('button', { name: 'Cerrar sesión' }).click();
  await page.getByRole('button', { name: 'Entrar', exact: true }).waitFor();
});

test('sin errores en la consola ni respuestas fallidas inesperadas', { skip: !pw }, () => {
  assert.deepEqual(errors, []);
});
