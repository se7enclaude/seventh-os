/* Seventh OS — l'interface : code d'accès, bibliothèque des applis, fiche, installer / ouvrir / mettre à jour / désinstaller. */
'use strict';
const { ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');
const A = window.S7Access, O = window.OSApps, N = window.S7Net;

const VERSION = ipcRenderer.sendSync('os:version');
const PATHS = ipcRenderer.sendSync('os:paths');
const $ = (s, el) => (el || document).querySelector(s);
const state = { apps: [], st: {}, latest: {}, err: {}, busy: {}, online: false, hub: null };

// ------------------------------------------------------------------ petits outils
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
// notes de version (Markdown simple des releases) -> éléments, sans jamais injecter de HTML
function inline(text) {
  return String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map(p =>
    p.startsWith('**') ? h('b', {}, p.slice(2, -2)) : p.startsWith('`') ? h('code', {}, p.slice(1, -1)) : p);
}
function md(text) {
  const out = [];
  let list = null;
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const l = raw.trim();
    const item = l.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (item) { if (!list) { list = h('ul', {}); out.push(list); } list.append(h('li', {}, inline(item[1]))); continue; }
    list = null;
    if (!l) continue;
    const head = l.match(/^#{1,6}\s+(.*)$/);
    out.push(head ? h('h5', {}, inline(head[1])) : h('p', {}, inline(l)));
  }
  return out;
}
const size = (n) => !n ? '' : n >= 1e9 ? (n / 1e9).toFixed(1).replace('.', ',') + ' Go' : Math.round(n / 1e6) + ' Mo';
function toast(msg, err) {
  const t = h('div', { class: 'toast' + (err ? ' err' : '') }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), err ? 9000 : 5000);
}
// icône d'une appli : celle du dépôt (icons/<id>.png sur main) gagne sur celle livrée avec le hub,
// pour qu'un nouveau logo arrive sans nouvelle version de Seventh OS
// (gardée en mémoire : relire le .png du disque à chaque rendu coûtait cher ; fetchIcon l'oublie quand elle change)
const icons = new Map();
function iconOf(app) {
  if (icons.has(app.id)) return icons.get(app.id);
  let src = 'icons/seventh-os.png';
  const cached = path.join(PATHS.data, 'icons', app.id + '.png');
  const local = path.join(PATHS.root, 'ui', 'icons', app.id + '.png');
  try {
    if (fs.existsSync(cached)) src = 'data:image/png;base64,' + fs.readFileSync(cached).toString('base64');
    else if (fs.existsSync(local)) src = 'icons/' + app.id + '.png';
  } catch (e) { /* icône par défaut */ }
  icons.set(app.id, src);
  return src;
}
// revalidée à chaque lancement (ETag) : retéléchargée seulement si elle a changé sur main
async function fetchIcon(app) {
  const f = path.join(PATHS.data, 'icons', app.id + '.png');
  try { if (await N.fetchTo('https://raw.githubusercontent.com/se7enclaude/seventh-os/main/ui/icons/' + encodeURIComponent(app.id) + '.png', f, { etagFile: f + '.etag' })) { icons.delete(app.id); render(); } } catch (e) { /* icône en cache ou livrée */ }
}

// ------------------------------------------------------------------ code d'accès
function showLock() {
  $('#hub').hidden = true;
  $('#lock').hidden = false;
  setTimeout(() => $('#lock-code').focus(), 50);
}
$('#lock-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = $('#lock-code').value;
  if (!code.trim()) return;
  const b = $('#lock-form button');
  b.disabled = true;
  $('#lock-msg').textContent = 'Vérification…';
  try {
    const r = await A.unlock(PATHS.root, code);
    if (!r.ok) { $('#lock-msg').textContent = r.message; return; }
    $('#lock-msg').textContent = '';
    $('#lock').hidden = true;
    start();
  } catch (err) {
    $('#lock-msg').textContent = 'Impossible de vérifier le code : ' + err.message;
  } finally { b.disabled = false; }
});

// ------------------------------------------------------------------ données
// erreur de latest() -> texte court ; « hors ligne » seulement pour une vraie coupure réseau
const NET_ERR = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EPIPE)$/;
const OFFLINE = 'hors ligne';
function errText(e) {
  if (e.rateLimited) return 'GitHub limite les vérifications, réessaie ' + (e.reset ? 'vers ' + new Date(e.reset).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : 'dans une heure');
  if (e.status === 401 || e.status === 403) return 'accès refusé (code à refaire ?)';
  if (e.why === 'locked') return 'code d\'accès nécessaire';
  if (NET_ERR.test(e.code || '') || /délai dépassé/.test(e.message || '')) return OFFLINE;
  return (e && e.message) || String(e);
}
async function refreshApp(app) {
  try { state.st[app.id] = await O.installed(app); } catch (e) { state.st[app.id] = { installed: false }; }
  render();
  try { state.latest[app.id] = await O.latest(app); delete state.err[app.id]; }
  catch (e) { state.err[app.id] = errText(e); }
  render();
}
async function load() {
  setStatus('wait', 'Connexion…');
  checkHub(); // en parallèle du chargement des applis
  const c = await O.catalog(PATHS.catalog);
  state.apps = c.apps;
  state.online = c.online;
  render();
  await Promise.all(state.apps.map(a => refreshApp(a)));
  state.apps.forEach(fetchIcon);
  const n = Object.values(state.err).filter(t => t === OFFLINE).length;
  setStatus(n === state.apps.length && n ? 'off' : 'ok', n === state.apps.length && n ? 'Hors ligne · versions installées seulement' : 'En ligne · ' + state.apps.length + ' applis');
}
function setStatus(kind, txt) {
  const s = $('#status');
  s.className = 'status ' + kind;
  $('.txt', s).textContent = txt;
  $('#wifi').classList.toggle('off', kind === 'off');
}

// ------------------------------------------------------------------ état d'une appli
function view(app) {
  const st = state.st[app.id], l = state.latest[app.id], busy = state.busy[app.id];
  const v = { st, l, busy, installed: !!(st && st.installed), update: false, chip: '', chipKind: '' };
  if (!st) { v.chip = 'Vérification…'; return v; }
  if (v.installed) {
    // Installée sous un ancien nom : toujours à mettre à jour (même version), pour passer au nouveau nom.
    v.update = !!(l && l.version && st.version && (O.newer(l.version, st.version) || (st.formerName && l.asset)));
    v.chip = v.update ? (st.formerName ? 'Nouveau nom · mise à jour ' + l.version : 'Mise à jour ' + l.version + ' disponible') : 'Installée · ' + (st.version || '?');
    v.chipKind = v.update ? 'up' : 'ok';
  } else {
    v.chip = l ? 'Pas installée · ' + l.version + (l.size ? ' · ' + size(l.size) : '') : (state.err[app.id] ? 'Pas installée · ' + state.err[app.id] : 'Pas installée');
    v.chipKind = state.err[app.id] && !l ? 'err' : '';
  }
  return v;
}
function busyInfo(busy) {
  const pct = busy.total ? Math.round(busy.done / busy.total * 100) : null;
  const txt = busy.phase === 'download' ? 'Téléchargement' + (pct != null ? ' · ' + pct + ' % · ' + size(busy.done) + ' / ' + size(busy.total) : '…')
    : busy.phase === 'install' ? 'Installation…' : busy.phase === 'uninstall' ? 'Désinstallation…' : 'Préparation…';
  return { pct, txt };
}
function busyBox(app, busy) {
  const { pct, txt } = busyInfo(busy);
  return h('div', { class: 'busy', 'data-busy': app.id }, h('div', { class: 'progress' + (pct == null ? ' indet' : '') }, h('i', { style: pct != null ? 'width:' + pct + '%' : null })), h('div', { class: 'busy-txt' }, txt));
}
// Tic de progression (~4 / s) : on met à jour la barre et le texte déjà affichés, sans tout reconstruire
// (le défilement des Nouveautés et les clics en cours restent). -> false s'il n'y a rien à mettre à jour.
function patchBusy(app) {
  const busy = state.busy[app.id];
  if (!busy) return false;
  const { pct, txt } = busyInfo(busy);
  const tile = tiles.get(app.id);
  if (tile) updateTile(app, tile);
  const boxes = [...document.querySelectorAll('[data-busy]')].filter(el => el.getAttribute('data-busy') === app.id);
  if (!boxes.length) return !!tile && state.sheet !== app && selected() !== app;
  for (const box of boxes) {
    const bar = $('.progress', box), fill = $('.progress i', box), t = $('.busy-txt', box);
    if (!bar || !fill || !t) return false;
    bar.classList.toggle('indet', pct == null);
    fill.style.width = pct != null ? pct + '%' : '';
    if (t.textContent !== txt) t.textContent = txt;
  }
  return true;
}
const KEY_A = () => h('span', { class: 'key' }, 'A');
function mainButton(app, v) {
  if (v.busy) return null;
  if (v.installed && v.update) return h('button', { class: 'btn update', onclick: (e) => { e.stopPropagation(); doInstall(app); } }, KEY_A(), 'Mettre à jour');
  if (v.installed) return h('button', { class: 'btn primary', onclick: (e) => { e.stopPropagation(); doOpen(app); } }, KEY_A(), 'Ouvrir');
  return h('button', { class: 'btn primary', disabled: !(v.l && v.l.asset), onclick: (e) => { e.stopPropagation(); doInstall(app); } }, KEY_A(), 'Installer');
}
// l'action de la touche A / Entrée sur l'appli choisie
function mainAction(app) {
  const v = view(app);
  if (v.busy) return;
  sfx('ok');
  if (v.installed && !v.update) doOpen(app);
  else if (v.l && v.l.asset) doInstall(app);
  else openSheet(app);
}

// ------------------------------------------------------------------ rendu : l'écran d'accueil façon console
// Une rangée de tuiles (l'icône de l'appli en grand) ; la tuile choisie grossit, avec un halo, et l'appli
// est détaillée dessous. Les tuiles sont gardées d'un rendu à l'autre (l'animation de sélection et le
// défilement restent fluides) : on ne change que leurs classes.
const SVG = (d) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.innerHTML = d; return s; };
const ICO = {
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><path d="M12 7.5v.5"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4.5h6V7"/><path d="M6.5 7l1 13h9l1-13"/>',
  folder: '<path d="M3 7.5V18a1.5 1.5 0 0 0 1.5 1.5h15A1.5 1.5 0 0 0 21 18V9a1.5 1.5 0 0 0-1.5-1.5H12L10 5H4.5A1.5 1.5 0 0 0 3 6.5z"/>',
};
const tiles = new Map();
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(3).filter(c => c != null && c !== false));
state.selId = null;
state.all = false;
const selected = () => state.apps.find(a => a.id === state.selId) || state.apps[0] || null;
function select(app, scroll) {
  if (!app) return;
  const changed = state.selId !== app.id;
  state.selId = app.id;
  if (changed) { sfx('move'); render(); }
  if (scroll !== false) requestAnimationFrame(() => { const t = tiles.get(app.id); if (t) t.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' }); });
}
function move(dx, dy) {
  if (!state.apps.length) return;
  let i = Math.max(0, state.apps.indexOf(selected()));
  if (dy && state.all) {
    // rayonnage : une rangée au-dessus / en dessous (cartouches de la même hauteur à l'écran)
    const carts = [...$('#grid').children], top0 = carts[0] ? carts[0].offsetTop : 0;
    const per = Math.max(1, carts.filter(c => c.offsetTop === top0).length);
    i += dy * per;
  } else i += dx;
  const j = Math.min(state.apps.length - 1, Math.max(0, i));
  if (j === state.apps.indexOf(selected())) sfx('edge');
  select(state.apps[j]);
}
function setTab(all) {
  if (state.all === all) return;
  state.all = all;
  sfx('tab');
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', (t.dataset.tab === 'all') === all));
  const stage = $('#stage');
  stage.classList.remove('swap');
  void stage.offsetWidth; // relance l'animation
  stage.classList.add('swap');
  render();
  select(selected());
}
document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => setTab(t.dataset.tab === 'all')));

// couleur d'une appli -> { acc, ink } : le texte posé dessus est noir ou blanc selon sa clarté
function colors(app) {
  const acc = /^#[0-9a-f]{6}$/i.test(app.accent || '') ? app.accent : '#E9E6DF';
  const [r, g, b] = [1, 3, 5].map(i => parseInt(acc.slice(i, i + 2), 16) / 255).map(c => c <= 0.04 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return { acc, ink: 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.32 ? '#0B0C10' : '#FFFFFF' };
}
const shortName = (app) => String(app.name || '').replace(/^se7en\s+/i, '') || app.name;

// une cartouche : l'icône en vignette, le nom imprimé sur l'étiquette, un voyant, le liseré de couleur
function makeTile(app) {
  const c = colors(app);
  const t = h('div', { class: 'cart', role: 'option', title: app.name, style: '--c:' + c.acc + ';--ci:' + c.ink,
    onclick: () => { if (state.selId === app.id) openSheet(app); else select(app); }, ondblclick: () => mainAction(app) },
    h('span', { class: 'glow' }),
    h('div', { class: 'shell' },
      h('div', { class: 'art' }, h('img', { src: iconOf(app), alt: '' })),
      h('div', { class: 'label' }, h('small', {}, /^se7en\s/i.test(app.name) ? 'se7en' : 'Seventh'), h('b', {}, shortName(app))),
      h('span', { class: 'grip' })),
    h('span', { class: 'led' }), h('span', { class: 'ribbon' }), h('div', { class: 'mini', hidden: true }, h('i', {})));
  return t;
}
function updateTile(app, t) {
  const v = view(app), sel = state.selId === app.id;
  t.classList.toggle('sel', sel);
  t.classList.toggle('off', !v.installed && !!v.st);
  t.setAttribute('aria-selected', sel ? 'true' : 'false');
  const img = $('img', t), src = iconOf(app);
  if (img.getAttribute('src') !== src) img.setAttribute('src', src);
  const rib = $('.ribbon', t), ribTxt = v.busy ? (v.busy.phase === 'uninstall' ? 'Retrait' : v.busy.phase === 'download' ? 'Téléchargement' : 'Installation') : v.update ? 'Mise à jour' : v.st && !v.installed ? 'Nouveau' : '';
  rib.textContent = ribTxt;
  rib.classList.toggle('on', !!ribTxt);
  $('.led', t).className = 'led ' + (v.update ? 'up' : v.installed ? 'ok' : '');
  const mini = $('.mini', t);
  mini.hidden = !v.busy;
  if (v.busy) { const { pct } = busyInfo(v.busy); mini.classList.toggle('indet', pct == null); $('i', mini).style.width = pct != null ? pct + '%' : ''; }
}

let renderQueued = 0;
function render() {
  if (renderQueued) return;
  renderQueued = requestAnimationFrame(() => { renderQueued = 0; renderNow(); });
}
function renderNow() {
  const rail = $('#grid');
  if (!state.apps.some(a => a.id === state.selId) && state.apps.length) state.selId = state.apps[0].id;
  // cartouches : créées une fois, dans l'ordre du catalogue
  const ids = state.apps.map(a => a.id);
  for (const [id, t] of tiles) if (!ids.includes(id)) { t.remove(); tiles.delete(id); }
  state.apps.forEach((app, i) => {
    let t = tiles.get(app.id);
    if (!t) { t = makeTile(app); tiles.set(app.id, t); }
    if (rail.children[i] !== t) rail.insertBefore(t, rail.children[i] || null);
    updateTile(app, t);
  });
  $('#stage').classList.toggle('all', state.all);
  renderFocus();

  const ups = state.apps.filter(a => view(a).update && !state.busy[a.id]);
  const inst = state.apps.filter(a => view(a).installed).length;
  $('#hero-sub').textContent = state.apps.length ? inst + '/' + state.apps.length : '';
  $('#hero-sub').title = inst + ' installée' + (inst > 1 ? 's' : '') + ' sur ' + state.apps.length;
  $('#update-all').disabled = !ups.length;
  $('#update-all').title = ups.length ? 'Tout mettre à jour (' + ups.length + ')' : 'Tout est à jour';
  $('#ups-badge').hidden = !ups.length;
  $('#ups-badge').textContent = ups.length;
  renderHints();
  if (state.sheet) openSheet(state.sheet, true);
}
let focusKey = '';
function renderFocus() {
  const app = selected(), f = $('#focus');
  if (!app) { fill(f, h('div', {}, h('div', { class: 'kicker' }, 'Seventh OS'), h('h2', {}, state.apps.length ? '' : 'Démarrage…'))); return; }
  const c = colors(app), root = document.documentElement.style;
  root.setProperty('--acc', c.acc);
  root.setProperty('--acc-ink', c.ink);
  const v = view(app);
  const sameApp = focusKey === app.id;
  focusKey = app.id;
  fill(f,
    h('div', {},
      h('div', { class: 'kicker' }, app.subtitle || ''),
      h('h2', { style: sameApp ? 'animation:none' : null }, /^se7en\s/i.test(app.name) ? h('small', {}, 'se7en') : null, shortName(app)),
      h('div', { class: 'line' }, h('span', { class: 'chip ' + v.chipKind }, v.chip), h('span', {}, app.tagline || ''))),
    h('div', { class: 'acts' },
      v.installed && !v.busy ? h('button', { class: 'sq danger', title: 'Désinstaller ' + app.name, onclick: () => askUninstall(app) }, SVG(ICO.trash)) : null,
      v.installed && v.st.exe ? h('button', { class: 'sq', title: 'Ouvrir le dossier', onclick: () => ipcRenderer.send('os:show-folder', v.st.exe) }, SVG(ICO.folder)) : null,
      h('button', { class: 'sq', title: 'Détails', onclick: () => openSheet(app) }, SVG(ICO.info)),
      v.installed && v.update && !v.busy ? h('button', { class: 'btn', onclick: () => doOpen(app) }, 'Ouvrir') : null,
      mainButton(app, v)),
    v.busy ? busyBox(app, v.busy) : null);
}
// la barre du bas : les touches utiles (clavier et manette)
function renderHints() {
  const app = selected(), v = app ? view(app) : null;
  const hint = (k, label, cls) => h('span', { class: 'h ' + (cls || '') }, h('span', { class: 'key' + (k.length === 1 ? ' round' : '') }, k), label);
  const sheetOpen = !!state.sheet, confirmOpen = isOpen($('#confirm'));
  const a = !v || v.busy ? null : v.installed && !v.update ? 'Ouvrir' : v.update ? 'Mettre à jour' : 'Installer';
  fill($('#hints'),
    h('span', {}, 'Seventh OS ' + VERSION + (state.online ? '' : ' · liste hors ligne')),
    h('span', { class: 'grow' }),
    confirmOpen ? [hint('A', 'Confirmer', 'a'), hint('B', 'Annuler')]
      : [sheetOpen ? null : hint(state.all ? '✥' : '◀ ▶', 'Choisir'), sheetOpen ? null : hint('LB RB', state.all ? 'Accueil' : 'Bibliothèque'),
        a ? hint('A', a, 'a') : null, sheetOpen ? hint('B', 'Fermer') : hint('X', 'Détails'),
        v && v.installed && !v.busy ? hint('Y', 'Désinstaller') : null]);
}

// ------------------------------------------------------------------ sons de l'interface
// Petits sons synthétisés (aucun fichier) : déplacement, onglet, validation, retour. Coupables (bouton en haut),
// le choix est gardé sur ce PC.
let audio = null;
let soundOn = true;
try { soundOn = localStorage.getItem('os-sound') !== 'off'; } catch (e) { /* par défaut : activés */ }
function sfx(kind) {
  if (!soundOn) return;
  try {
    audio = audio || new AudioContext();
    const t0 = audio.currentTime;
    const notes = { move: [[1320, 0.035]], edge: [[220, 0.06]], tab: [[880, 0.04], [1175, 0.05]], ok: [[660, 0.05], [990, 0.08]], back: [[740, 0.04], [494, 0.06]] }[kind] || [];
    let t = t0;
    for (const [f, d] of notes) {
      const o = audio.createOscillator(), g = audio.createGain();
      o.type = kind === 'edge' ? 'triangle' : 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(kind === 'move' ? 0.035 : 0.05, t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      o.connect(g).connect(audio.destination);
      o.start(t);
      o.stop(t + d + 0.02);
      t += d * 0.8;
    }
  } catch (e) { /* pas de son */ }
}
function setSound(on) {
  soundOn = on;
  $('#sound').classList.toggle('off', !on);
  $('#sound').title = on ? 'Sons de l\'interface : activés' : 'Sons de l\'interface : coupés';
  try { localStorage.setItem('os-sound', on ? 'on' : 'off'); } catch (e) { /* rien */ }
}
setSound(soundOn);
const warmAudio = () => { if (soundOn && !audio) { try { audio = new AudioContext(); } catch (e) { /* pas de son */ } } };
if (window.requestIdleCallback) requestIdleCallback(warmAudio, { timeout: 3000 }); else setTimeout(warmAudio, 1500);
$('#sound').addEventListener('click', () => { setSound(!soundOn); sfx('ok'); });

function openSheet(app, keep) {
  state.sheet = app;
  if (!keep) { sfx('ok'); select(app); renderHints(); }
  const v = view(app), l = v.l;
  const card = $('#sheet-card');
  const top = keep ? card.scrollTop : 0; // rafraîchie : on garde l'endroit où on lisait
  fill(card,
    h('button', { class: 'icon-btn close', title: 'Fermer', onclick: closeSheet }, '✕'),
    h('div', { class: 'card-head' },
      h('img', { class: 'app-icon', src: iconOf(app), alt: '' }),
      h('div', {}, h('h2', {}, app.name), h('div', { class: 'sub' }, app.subtitle || ''), h('div', { style: 'margin-top:10px' }, h('span', { class: 'chip ' + v.chipKind }, v.chip)))),
    h('div', { class: 'sec' }, (app.description || []).map(p => h('p', {}, p))),
    app.features && app.features.length ? h('div', { class: 'sec' }, h('h4', {}, 'Ce qu\'elle fait'), h('div', { class: 'feat' }, app.features.map(f => h('span', {}, f)))) : null,
    h('div', { class: 'sec' }, h('h4', {}, 'Infos'), h('dl', { class: 'meta' },
      h('dt', {}, 'Version installée'), h('dd', {}, v.installed ? (v.st.version || '?') : 'aucune'),
      h('dt', {}, 'Dernière version'), h('dd', {}, l ? l.version + (l.published ? ' · ' + new Date(l.published).toLocaleDateString('fr-FR') : '') + (l.size ? ' · ' + size(l.size) : '') : (state.err[app.id] || '…')),
      app.requires ? [h('dt', {}, 'Il faut'), h('dd', {}, app.requires)] : null,
      v.installed && v.st.exe ? [h('dt', {}, 'Emplacement'), h('dd', {}, h('button', { class: 'btn link', onclick: () => ipcRenderer.send('os:show-folder', v.st.exe) }, path.dirname(v.st.exe)))] : null)),
    l && l.notes ? h('div', { class: 'sec' }, h('h4', {}, 'Nouveautés ' + l.version), h('div', { class: 'notes' }, md(l.notes))) : null,
    v.busy ? h('div', { class: 'sec' }, busyBox(app, v.busy)) : h('div', { class: 'actions' },
      mainButton(app, v),
      v.installed && v.update ? h('button', { class: 'btn', onclick: () => doOpen(app) }, 'Ouvrir') : null,
      h('div', { class: 'grow' }),
      v.installed ? h('button', { class: 'btn ghost', onclick: () => askUninstall(app) }, 'Désinstaller') : null));
  if (keep) card.scrollTop = top;
  else showAnimated($('#sheet'));
}
// fermeture en glissé + fondu (180 ms), puis cachée ; rouverte entre-temps : l'animation est annulée
function hideAnimated(el) {
  if (el.hidden) return;
  el.classList.add('out');
  clearTimeout(el._out);
  el._out = setTimeout(() => { el.hidden = true; el.classList.remove('out'); }, 180);
}
const isOpen = (el) => !el.hidden && !el.classList.contains('out'); // pas en train de se fermer
function showAnimated(el) { clearTimeout(el._out); el.classList.remove('out'); el.hidden = false; }
function closeSheet() { if (state.sheet) sfx('back'); state.sheet = null; hideAnimated($('#sheet')); renderHints(); }
$('#sheet').addEventListener('click', (e) => { if (e.target.hasAttribute('data-close')) closeSheet(); });

// fenêtre de confirmation -> Promise<bool> (Annuler, Échap ou clic à côté : false)
let confirmDone = null;
function closeConfirm(ok) {
  hideAnimated($('#confirm'));
  renderHints();
  const d = confirmDone;
  confirmDone = null;
  if (d) d(ok);
}
function ask(title, text, okLabel, danger) {
  if (confirmDone) closeConfirm(false);
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  const ok = $('#confirm-ok');
  ok.textContent = okLabel;
  ok.className = 'btn ' + (danger ? 'danger' : 'primary');
  ok.onclick = () => closeConfirm(true);
  showAnimated($('#confirm'));
  renderHints();
  return new Promise(resolve => { confirmDone = resolve; });
}

// ------------------------------------------------------------------ actions
async function doInstall(app) {
  if (state.busy[app.id]) return; // déjà en cours (ex. « Tout mettre à jour » pendant une installation)
  const l = state.latest[app.id];
  if (!l || !l.asset) { toast('Rien à installer pour ' + app.name + ' (' + (state.err[app.id] || 'pas de fichier publié') + ').', true); return; }
  const wasInstalled = view(app).installed;
  const formerName = wasInstalled && state.st[app.id] && state.st[app.id].formerName;
  state.busy[app.id] = { phase: 'prep' };
  render();
  // Appli portable ouverte : on demande avant de la fermer (jamais sans accord)
  let allowKill = false;
  try {
    if (wasInstalled && await O.running(app)) {
      if (!await ask(app.name + ' est ouverte', 'Pour la mettre à jour, Seventh OS doit la fermer. Pense à enregistrer ce que tu fais dedans.', 'Fermer et mettre à jour')) {
        delete state.busy[app.id];
        render();
        return;
      }
      allowKill = true;
    }
  } catch (e) { /* vérification impossible : on ne ferme rien */ }
  try {
    state.st[app.id] = await O.install(app, l, (s) => { state.busy[app.id] = Object.assign({}, state.busy[app.id], s); if (!patchBusy(app)) render(); }, { allowKill });
    if (!state.st[app.id].installed) throw new Error('l\'installation n\'a pas abouti');
    toast((formerName ? formerName + ' devient ' + app.name + ' ' + (state.st[app.id].version || l.version) + ' : mise à jour faite.'
      : app.name + ' ' + (state.st[app.id].version || l.version) + (wasInstalled ? ' : mise à jour faite.' : ' est installée.'))
      + (state.st[app.id].formerLeft ? ' L\'ancienne version (' + state.st[app.id].formerLeft.join(', ') + ') est encore ouverte : ferme-la puis supprime son dossier.' : '')
      + (state.st[app.id].restartNeeded ? ' Elle est encore ouverte : quitte-la et relance-la pour passer à la nouvelle version.' : ''));
  } catch (e) {
    toast(app.name + ' : ' + e.message, true);
    try { state.st[app.id] = await O.installed(app); } catch (err) { /* rien */ }
  } finally { delete state.busy[app.id]; render(); }
}
async function doOpen(app) {
  try { await O.open(app); toast(app.name + ' s\'ouvre…'); } catch (e) { toast(e.message, true); }
}
async function askUninstall(app) {
  if (state.busy[app.id]) return;
  let open = false;
  try { open = await O.running(app); } catch (e) { /* inconnu : rien ne sera fermé */ }
  const ok = await ask('Désinstaller ' + app.name + ' ?',
    (open ? 'Elle est ouverte : Seventh OS va la fermer. ' : '') + (app.kind === 'portable' ? 'Son dossier et ses raccourcis vont à la Corbeille. ' : 'Le logiciel est retiré de ce PC. ') + (app.keeps || '') + ' Tu pourras la réinstaller ici quand tu veux.',
    open ? 'Fermer et désinstaller' : 'Désinstaller', true);
  if (!ok || state.busy[app.id]) return;
  state.busy[app.id] = { phase: 'uninstall' };
  render();
  try {
    state.st[app.id] = await O.uninstall(app, () => {}, { allowKill: open });
    toast(state.st[app.id].installed ? app.name + ' : la désinstallation n\'a pas abouti.' : app.name + ' est désinstallée.', state.st[app.id].installed);
  } catch (e) { toast(app.name + ' : ' + e.message, true); }
  finally { delete state.busy[app.id]; render(); }
}
$('#confirm').addEventListener('click', (e) => { if (e.target.hasAttribute('data-cancel')) closeConfirm(false); });
$('#refresh').addEventListener('click', () => load());
$('#update-all').addEventListener('click', async () => {
  for (const a of state.apps.filter(x => view(x).update && !state.busy[x.id])) await doInstall(a);
});

// ------------------------------------------------------------------ mise à jour de Seventh OS (bouton rond du bas)
async function checkHub() {
  try {
    const r = await O.hubUpdate(VERSION);
    if (!r.newer) return;
    state.hub = r.latest;
    $('#hub-badge').hidden = false;
    hubLabel('Seventh OS ' + r.latest.version + ' disponible');
    toast('Seventh OS ' + r.latest.version + ' est disponible : bouton Seventh OS en bas pour l\'installer.');
  } catch (e) { /* pas encore publié ou hors ligne */ }
}
let hubBusy = false;
// le bouton rond n'a pas d'étiquette visible : l'état passe par son infobulle (et l'anneau de progression en CSS)
function hubLabel(t) { const b = $('#hub-btn'); if (b) b.title = t; }
$('#hub-btn').addEventListener('click', async () => {
  const m = state.hub;
  if (!m) { toast('Seventh OS ' + VERSION + ' est à jour.'); return; }
  if (hubBusy) return;
  if (!await ask('Seventh OS ' + m.version, (m.notes ? m.notes + ' ' : '') + 'Seventh OS va se fermer, s\'installer puis se rouvrir tout seul.', 'Installer')) return;
  hubBusy = true;
  const btn = $('#hub-btn');
  btn.classList.add('busy');
  toast('Téléchargement de Seventh OS ' + m.version + '…');
  try {
    const file = await O.downloadHub(m, (d, t) => { const p = t ? Math.round(d / t * 100) : 0; btn.style.setProperty('--p', p + '%'); hubLabel('Téléchargement · ' + p + ' %'); });
    hubLabel('Installation de Seventh OS ' + m.version + '…');
    ipcRenderer.send('os:quit-and-run', { file, args: O.HUB_ARGS });
  } catch (err) { toast('Mise à jour de Seventh OS : ' + err.message, true); btn.classList.remove('busy'); hubLabel('Seventh OS ' + m.version + ' disponible'); }
  finally { hubBusy = false; }
});

// ------------------------------------------------------------------ horloge
function tick() {
  const d = new Date();
  $('#clock').textContent = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  $('#date').textContent = d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' }).replace(/\./g, '');
}
tick();
setInterval(tick, 10000);

// ------------------------------------------------------------------ clavier et manette
// ◀ ▶ (▲ ▼ en grille) : choisir · A / Entrée : action · X / Espace / I : détails · Y / Suppr : désinstaller
// B / Échap / Retour arrière : fermer
function press(btn) {
  if ($('#hub').hidden) return false;
  if (isOpen($('#confirm'))) {
    if (btn === 'A') $('#confirm-ok').click();
    else if (btn === 'B') closeConfirm(false);
    return true;
  }
  const app = selected();
  if (state.sheet) {
    if (btn === 'B' || btn === 'X') closeSheet();
    else if (btn === 'A') mainAction(state.sheet);
    else if (btn === 'Y' && view(state.sheet).installed) askUninstall(state.sheet);
    else return false;
    return true;
  }
  if (btn === 'LB') setTab(false);
  else if (btn === 'RB') setTab(true);
  else if (btn === 'left') move(-1, 0);
  else if (btn === 'right') move(1, 0);
  else if (btn === 'up') { if (state.all) move(0, -1); else return false; }
  else if (btn === 'down') { if (state.all) move(0, 1); else return false; }
  else if (btn === 'A' && app) mainAction(app);
  else if (btn === 'X' && app) openSheet(app);
  else if (btn === 'Y' && app && view(app).installed) askUninstall(app);
  else return false;
  return true;
}
document.addEventListener('keydown', (e) => {
  if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
  // un bouton qui a le focus garde son Entrée / Espace (clic au clavier)
  const onButton = e.target && e.target.tagName === 'BUTTON' && !e.target.classList.contains('tile');
  const map = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', Escape: 'B', Backspace: 'B', Delete: 'Y', i: 'X', I: 'X', q: 'LB', Q: 'LB', e: 'RB', E: 'RB', PageUp: 'LB', PageDown: 'RB' };
  let btn = map[e.key];
  if (!onButton && e.key === 'Enter') btn = 'A';
  if (!onButton && e.key === ' ') btn = 'X';
  if (btn && press(btn)) e.preventDefault();
});
// Molette sur l'Accueil : une cartouche par cran, vers la gauche ou la droite (pavé tactile : on cumule
// les petits mouvements). Dans la Bibliothèque, la molette fait défiler le rayonnage comme d'habitude.
let wheelSum = 0, wheelAt = 0;
$('#stage').addEventListener('wheel', (e) => {
  if (state.all || state.sheet || isOpen($('#confirm'))) return;
  e.preventDefault();
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  const now = performance.now();
  if (now - wheelAt > 300) wheelSum = 0;
  wheelSum += e.deltaMode === 1 ? d * 40 : d;
  if (Math.abs(wheelSum) < 50 || now - wheelAt < 70) return;
  wheelAt = now;
  move(wheelSum > 0 ? 1 : -1, 0);
  wheelSum = 0;
}, { passive: false });
// Manette (API Gamepad) : boutons standard (0 = A / croix, 1 = B / rond, 2 = X / carré, 3 = Y / triangle),
// croix directionnelle ou stick gauche, avec répétition quand on reste appuyé.
// Seules les manettes reconnues (mapping « standard ») comptent ; ce qui est déjà enfoncé quand une manette
// apparaît (stick qui dérive, gâchette lue comme un axe) est ignoré jusqu'à ce que ce soit relâché.
// Fenêtre pas au premier plan (un jeu devant, par exemple) : la manette est ignorée. Au retour, ce qui est encore
// enfoncé est ignoré aussi jusqu'à ce que ce soit relâché (« resync »).
const pad = { prev: {}, next: {}, seen: new Set(), resync: false };
window.addEventListener('focus', () => { pad.resync = true; }); // la boucle a pu être en pause, fenêtre cachée
const PAD_BTN = { 0: 'A', 1: 'B', 2: 'X', 3: 'Y', 4: 'LB', 5: 'RB', 12: 'up', 13: 'down', 14: 'left', 15: 'right' };
function pollPad() {
  const gps = navigator.getGamepads ? [...navigator.getGamepads()].filter(Boolean) : [];
  const now = performance.now(), cur = {};
  for (const g of gps) {
    if (g.mapping !== 'standard') continue;
    const fresh = !pad.seen.has(g.index);
    pad.seen.add(g.index);
    for (const [i, name] of Object.entries(PAD_BTN)) if (g.buttons[i] && g.buttons[i].pressed) cur[name] = true;
    const x = g.axes[0] || 0, y = g.axes[1] || 0;
    if (x < -0.6) cur.left = true; if (x > 0.6) cur.right = true;
    if (y < -0.6) cur.up = true; if (y > 0.6) cur.down = true;
    if (fresh) Object.assign(pad.prev, cur);
  }
  const ignore = !document.hasFocus() || pad.resync;
  pad.resync = false;
  for (const name of Object.keys(cur)) {
    if (ignore) { pad.next[name] = Infinity; continue; } // pas de répétition non plus
    const dir = /^(left|right|up|down)$/.test(name);
    if (!pad.prev[name]) { press(name); pad.next[name] = now + 380; }
    else if (dir && now >= pad.next[name]) { press(name); pad.next[name] = now + 130; }
  }
  pad.prev = cur;
  if (gps.length) requestAnimationFrame(pollPad);
  else pad.polling = false;
}
function startPad() { if (!pad.polling) { pad.polling = true; requestAnimationFrame(pollPad); } }
let padToast = false;
window.addEventListener('gamepadconnected', () => {
  startPad();
  if (!padToast) { padToast = true; toast('Manette connectée : ◀ ▶ pour choisir, A pour valider, LB / RB pour changer de vue.'); }
});
startPad(); // une manette déjà branchée au lancement

// ------------------------------------------------------------------ démarrage
function start() {
  $('#hub').hidden = false;
  O.purgeDownloads().catch(() => { /* rien */ }); // vieux installeurs téléchargés
  load();
}
// développement (tools/run.js --dev) : sans code ; --sheet <id> : fiche ouverte (captures de vérification)
// la licence est lue sans bloquer l'interface (PowerShell / DPAPI)
A.loadLicence().then((l) => { if (process.env.OS_DEV || l) start(); else showLock(); });
if (process.env.OS_SHEET) setTimeout(() => { const a = state.apps.find(x => x.id === process.env.OS_SHEET); if (a) openSheet(a); }, 6000);
