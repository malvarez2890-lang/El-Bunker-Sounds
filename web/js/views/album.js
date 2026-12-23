import { h, icon, fmtMinutes, plural, KIND_LABEL } from '../dom.js';
import { get, coverUrl } from '../api.js';
import { cover, trackRow, backBar, albumCard, section, lightbox, emptyState } from '../ui.js';
import * as player from '../player.js';
import * as offline from '../offline.js';
import { startDownload, confirmDialog, toast, shareLink } from '../ui.js';

export async function album(ctx, id, trackId) {
  const a = await get(`/api/albums/${id}`);
  const root = h('div', null, backBar());
  const ready = a.tracks.filter((t) => t.ready).length;
  const real = a.tracks.filter((t) => !t.upcoming).length;
  const pending = a.totalCount > a.trackCount;
  const fecha = (iso) => { const [y, m, d] = String(iso || '').split('-').map(Number); return y ? new Date(y, m - 1, d).toLocaleDateString('es-CL', { day: 'numeric', month: 'long' }) : ''; };
  // Descargar el álbum para escucharlo sin conexión
  const dlTracks = a.tracks.filter((t) => t.ready && !t.upcoming);
  const dlStatus = h('div', { class: 'muted small dl-status', style: { 'text-align': 'center', 'margin-bottom': '8px' }, hidden: true, 'aria-live': 'polite' });
  const dlBtn = h('button', { class: 'icon-btn ring dl-btn', onclick: async () => {
    const all = dlTracks.length && dlTracks.every((t) => offline.has(t.id));
    if (offline.currentJob()) { offline.cancelJob(); return; }
    if (all) { if (await confirmDialog({ title: 'Quitar descargas', text: `“${a.title}” dejará de estar disponible sin conexión.`, confirm: 'Quitar', danger: true })) { await offline.removeMany(dlTracks.map((t) => t.id)); toast('Descargas quitadas'); } return; }
    startDownload(dlTracks, { name: a.title });
  } });
  const paintDl = () => {
    if (!dlBtn.isConnected && dlBtn.dataset.mounted) { unsub(); return; }
    const done = dlTracks.filter((t) => offline.has(t.id)).length, job = offline.currentJob();
    const all = dlTracks.length > 0 && done === dlTracks.length;
    dlBtn.disabled = !offline.supported() || !dlTracks.length;
    dlBtn.classList.toggle('on', all);
    dlBtn.replaceChildren(icon(all ? 'check' : 'download'));
    dlBtn.setAttribute('aria-label', job ? 'Cancelar la descarga' : all ? 'Quitar descargas del álbum' : 'Descargar álbum para escuchar sin conexión');
    dlStatus.hidden = !(job || all || done);
    dlStatus.textContent = job ? `Descargando… ${job.done} de ${job.total} (toca el botón para cancelar)` : all ? 'Descargado: suena sin conexión' : done ? `${done} de ${dlTracks.length} descargadas` : '';
  };
  const unsub = offline.on(paintDl);
  paintDl();
  setTimeout(() => { dlBtn.dataset.mounted = '1'; }, 0);
  const actions = h('div', { class: 'actions' },
    h('button', { class: 'btn btn-primary', disabled: !ready, onclick: () => player.playTracks(a.tracks, 0, { shuffle: false }) }, icon('play'), 'Reproducir'),
    h('button', { class: 'icon-btn ring', disabled: !ready, 'aria-label': 'Reproducir en orden aleatorio', onclick: () => player.playTracks(a.tracks, 0, { shuffle: true }) }, icon('shuffle')),
    dlBtn,
    h('button', { class: 'icon-btn ring', 'aria-label': 'Compartir enlace del álbum', onclick: () => shareLink({ title: a.title, text: `Escucha el ${KIND_LABEL[a.kind]?.toLowerCase() || 'álbum'} “${a.title}” de ${a.artistName} en El Búnker Sound:`, hash: `#/album/${a.id}` }) }, icon('share')),
    a.hasBack ? h('button', { class: 'icon-btn ring', 'aria-label': 'Ver contraportada', onclick: () => lightbox(coverUrl(a.id, 'back', a.backV), `Contraportada · ${a.title}`) }, icon('photo')) : null);
  root.append(h('div', { class: 'detail-head' }, cover(a, 'l'), h('h1', null, a.title),
    h('div', { class: 'meta' }, h('a', { href: `#/artista/${a.artistId}` }, a.artistName), ` · ${KIND_LABEL[a.kind]} · ${pending ? `${a.trackCount} de ${a.totalCount} canciones` : plural(a.trackCount, 'canción', 'canciones')} · ${fmtMinutes(a.duration)}`),
    actions));
  root.append(dlStatus);
  if (pending && a.releaseDate) root.append(h('div', { class: 'muted small', style: { 'margin-bottom': '8px', 'text-align': 'center' } }, `Álbum completo el ${fecha(a.releaseDate)}`));
  if (ready < real) root.append(h('div', { class: 'muted small', style: { 'margin-bottom': '8px', 'text-align': 'center' } }, `Preparando audio: ${real - ready} canciones en proceso…`));
  player.warm(a.tracks.find((t) => t.ready)); // la primera canción ya queda lista en memoria: "Reproducir" suena al instante
  root.append(h('div', { class: 'tracklist' }, ...a.tracks.map((t, i) => trackRow(t, { list: a.tracks, index: i, number: t.trackNo ?? i + 1 }))));
  if (trackId) { // enlace a una canción: se deja destacada y a la vista
    setTimeout(() => { const r = root.querySelector(`.row[data-tid="${Number(trackId)}"]`); if (r) { r.classList.add('shared'); r.scrollIntoView({ block: 'center' }); } }, 60);
  }
  return root;
}

export async function artist(ctx, id) {
  const a = await get(`/api/artists/${id}`);
  const root = h('div', null, backBar());
  const lead = a.albums.find((x) => x.hasCover) || { id: a.id, hasCover: false };
  root.append(h('div', { class: 'detail-head artist-head' }, cover({ albumId: lead.id, hasCover: lead.hasCover, coverV: lead.coverV }, 'm', 'round'), h('h1', { style: { 'text-transform': 'none' } }, a.name),
    h('div', { class: 'meta' }, `${plural(a.albums.length, 'lanzamiento', 'lanzamientos')} · ${plural(a.trackCount, 'canción', 'canciones')}`),
    h('div', { class: 'actions' },
      h('button', { class: 'btn btn-primary', onclick: () => player.playTracks(a.tracks, 0, { shuffle: false }) }, icon('play'), 'Reproducir'),
      h('button', { class: 'icon-btn ring', 'aria-label': 'Reproducir en orden aleatorio', onclick: () => player.playTracks(a.tracks, 0, { shuffle: true }) }, icon('shuffle')))));
  if (!a.albums.length) { root.append(emptyState('disc', 'Sin lanzamientos')); return root; }
  root.append(section('Discografía', h('div', { class: 'grid' }, ...a.albums.map(albumCard))));
  const top = a.tracks.slice(0, 8);
  root.append(section('Canciones', h('div', { class: 'tracklist' }, ...top.map((t, i) => trackRow(t, { list: a.tracks, index: i, showCover: true })))));
  return root;
}
