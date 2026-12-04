// Pantalla del ecualizador (hoja inferior): activar, estilos listos y 10 deslizadores.
import { h, icon } from './dom.js';
import * as eq from './eq.js';
import * as player from './player.js';
import { openSheet, toast } from './ui.js';

export function openEq() {
  openSheet((box, o) => {
    const sw = h('input', { type: 'checkbox', checked: eq.isOn(), 'aria-label': 'Activar ecualizador' });
    const bands = h('div', { class: 'eq-bands' });
    const presets = h('div', { class: 'eq-presets' });
    const note = h('div', { class: 'muted small eq-note' });
    const sliders = [], labels = [];

    const paint = () => {
      const on = eq.isOn(), gs = eq.gains();
      sw.checked = on;
      bands.classList.toggle('off', !on);
      sliders.forEach((s, i) => { s.disabled = !on; s.value = String(gs[i]); labels[i].textContent = gs[i] > 0 ? `+${gs[i]}` : String(gs[i]); });
      const cur = eq.presetName();
      for (const b of presets.children) b.classList.toggle('on', b.dataset.name === cur);
      note.textContent = player.isRemote() ? 'Ahora suena en el Onkyo: el ecualizador solo cambia lo que suena en este aparato.'
        : eq.isIOS() ? 'En iPhone, si la música se pausa al minimizar o bloquear, apaga el ecualizador (la app se reinicia sola y vuelve a la normalidad).'
          : !eq.supported() ? 'Este navegador no permite ecualizador.' : '';
    };

    sw.addEventListener('change', () => {
      const wasBuilt = eq.built();
      eq.setOn(sw.checked); paint();
      // En iPhone, una vez activado el ecualizador el audio sigue pasando por él hasta reiniciar la app: al apagarlo se reinicia sola (la canción queda donde iba).
      if (!sw.checked && wasBuilt && eq.isIOS()) { toast('Volviendo al modo normal…'); setTimeout(() => location.reload(), 900); }
    }); // (este toque es el que le da permiso al navegador para usar el audio)
    for (const name of Object.keys(eq.PRESETS)) {
      presets.append(h('button', { class: 'chip', dataset: { name }, onclick: () => { if (!eq.isOn()) eq.setOn(true); eq.setPreset(name); paint(); } }, name));
    }
    eq.BANDS.forEach((_, i) => {
      const lab = h('div', { class: 'eq-db' }, '0');
      const inp = h('input', { type: 'range', min: -eq.MAX_DB, max: eq.MAX_DB, step: 0.5, value: 0, 'aria-label': `${eq.LABELS[i]} hercios`,
        oninput: (e) => { eq.setGain(i, Number(e.target.value)); paint(); } });
      sliders.push(inp); labels.push(lab);
      bands.append(h('div', { class: 'eq-col' }, lab, h('div', { class: 'eq-slide' }, inp), h('div', { class: 'eq-hz' }, eq.LABELS[i])));
    });

    box.append(h('h3', null, 'Ecualizador'),
      h('div', { class: 'body' },
        h('label', { class: 'check' }, sw, 'Activar ecualizador'),
        presets, bands, note,
        h('div', { class: 'btns', style: { 'margin-top': '10px' } },
          h('button', { class: 'btn btn-ghost', onclick: () => { eq.setPreset('Plano'); paint(); } }, icon('refresh'), 'Restablecer'),
          h('button', { class: 'btn btn-primary', onclick: () => o.close() }, 'Listo'))));
    paint();
  });
}
