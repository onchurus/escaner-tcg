import * as api from './api.js';
import { store, keyOf, itemKey, sanitizeItem, gradeOf, isOwn, pkLangOf, GAMES, COND, STATUS, CURRENCIES, GRADERS, GRADES } from './store.js';
import { encodeShare, decodeShare } from './share.js';
import { Scanner, cardFromImage, readCard, readName, readNumber, readStrip, warmUp, sigDiff } from './scanner.js';
import { matchCards, findCards, findByArt, loadIndex, indexReady, nameMatches } from './match.js';

/* ---------- utilidades ---------- */

const $ = (sel, root = document) => root.querySelector(sel);

// Crea elementos sin innerHTML: los textos de las APIs y de los enlaces nunca se interpretan como HTML.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

const norm = s => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

/* ---------- moneda ---------- */

// Los precios de mercado llegan en euros (Cardmarket) y dólares (TCGplayer).
// Se muestran en la moneda elegida, convirtiendo con el tipo de cambio del día.
const settings = store.settings();
const LOCALE = { EUR: 'es-ES', USD: 'en-US', MXN: 'en-US' }; // con en-US los pesos salen como «MX$», sin confundirse con dólares
const formats = Object.fromEntries(CURRENCIES.map(c => [c, new Intl.NumberFormat(LOCALE[c], { style: 'currency', currency: c })]));
let rates = store.rates() || { USD: 1.07, MXN: 21.4, t: 0 }; // valores de reserva hasta consultar

const perEur = cur => (cur === 'EUR' ? 1 : rates[cur]);
const convert = (amount, from, to) => (amount * perEur(to)) / perEur(from);
const money = (amount, from = settings.cur) => formats[settings.cur].format(convert(amount, from, settings.cur));
// Precio de mercado de una carta en la moneda elegida (número o null). En euros
// manda Cardmarket (mercado europeo); en dólares y pesos, el Market Price de
// TCGplayer, que sale de ventas reales y es la referencia en América.
function priceVal(c) {
  // El valor puesto a mano (carta gradeada, o sin precio de mercado) manda.
  if (c.val != null) return convert(c.val, c.valCur || 'EUR', settings.cur);
  const own = settings.cur === 'EUR' ? [c.eur, 'EUR', c.usd, 'USD'] : [c.usd, 'USD', c.eur, 'EUR'];
  if (own[0] != null) return convert(own[0], own[1], settings.cur);
  if (own[2] != null) return convert(own[2], own[3], settings.cur);
  return null;
}
const priceText = c => (priceVal(c) != null ? formats[settings.cur].format(priceVal(c)) : '');
const askText = c => money(c.ask, c.askCur || 'EUR');

async function refreshRates() {
  if (Date.now() - rates.t < 12 * 3600e3) return;
  try {
    const r = await fetch('https://api.frankfurter.dev/v1/latest?from=EUR&to=USD,MXN');
    const d = await r.json();
    if (d && d.rates && d.rates.USD > 0 && d.rates.MXN > 0) {
      rates = { USD: d.rates.USD, MXN: d.rates.MXN, t: Date.now() };
      store.setRates(rates);
    }
  } catch { /* se sigue con el último tipo de cambio conocido */ }
}

let toastTimer = 0;
function toast(msg) {
  let t = $('#toast');
  if (!t) { t = h('div', { id: 'toast', role: 'status' }); document.body.append(t); }
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 2200);
}

function chips(root, options, current, onPick) {
  root.replaceChildren(...options.map(([value, label]) => h('button', {
    type: 'button', class: 'chip' + (value === current ? ' on' : ''), text: label,
    'aria-pressed': String(value === current),
    onclick: () => onPick(value),
  })));
}

const COND_SHORT = { 'Mint': 'M', 'Near Mint': 'NM', 'Excellent': 'EX', 'Good': 'GD', 'Light Played': 'LP', 'Played': 'PL', 'Poor': 'PO' };

function tile(card, onClick) {
  const pic = card.img
    ? h('img', { src: card.img, alt: '', loading: 'lazy', onerror: e => e.target.replaceWith(h('div', { class: 'noimg', text: 'Sin imagen' })) })
    : h('div', { class: 'noimg', text: 'Sin imagen' });
  const sub = [card.lang === 'ja' && 'JP', card.g !== 'y' && card.lang === 'es' && 'ES', card.set, card.num && '#' + card.num].filter(Boolean).join(' · ');
  const condTag = card.qty && card.cond ? gradeOf(card) || COND_SHORT[card.cond] : '';
  const status = card.st > 0 && STATUS[card.st] + (card.ask && card.st >= 2 ? ' · ' + askText(card) : '');
  return h('button', { class: 'card', type: 'button', onclick: onClick },
    h('div', { class: 'pic' }, pic,
      h('span', { class: 'game g-' + card.g, text: GAMES[card.g] }),
      card.qty > 1 && h('span', { class: 'qty', text: '×' + card.qty }),
      condTag && h('span', { class: 'cond' + (gradeOf(card) ? ' graded' : ''), text: condTag, title: card.cond })),
    h('span', { class: 'name', text: card.name }),
    sub && h('span', { class: 'sub', text: sub }),
    priceText(card) && h('span', { class: 'price', text: priceText(card) }),
    status && h('span', { class: 'st st-' + card.st, text: status }));
}

/* ---------- ficha de carta ---------- */

const sheet = $('#sheet');
let sheetToken = 0;
sheet.addEventListener('click', e => { if (e.target === sheet) sheet.close(); });

// mode: 'add' (resultado de búsqueda) · 'edit' (mi colección) · 'view' (inventario ajeno)
async function openSheet(card, mode) {
  const token = ++sheetToken;
  renderSheet(card, mode, card.brief);
  if (!sheet.open) sheet.showModal();
  if (card.brief) {
    let full = card;
    try { full = await api.pkDetail(card.id, card.lang); } catch { full = { ...card, brief: false }; }
    if (token === sheetToken && sheet.open) renderSheet(full, mode, false);
  } else if (card.g === 'y' && !card.sets && mode !== 'view' && !isOwn(card)) {
    // Las ediciones no se guardan con la carta: se piden al abrir la ficha.
    const full = (await api.fetchByIds('y', [card]).catch(() => []))[0];
    if (full && token === sheetToken && sheet.open) renderSheet({ ...card, sets: full.sets, base: full.base }, mode, false);
  }
}

// Enlaces para contrastar el precio fuera de la app. Se busca por el nombre en
// inglés cuando se conoce, que es como lo listan esas tiendas.
// grade: «PSA 10» si la copia está gradeada; se añade donde se venden gradeadas.
function priceLinks(card, grade = '') {
  const q = encodeURIComponent([card.g === 'm' && card.alt ? card.alt : card.name, card.g !== 'm' && card.num].filter(Boolean).join(' '));
  const gq = grade ? '+' + encodeURIComponent(grade) : '';
  const game = { p: ['pokemon', 'Pokemon', 'pokemon'], m: ['magic', 'Magic', 'mtg'], y: ['yugioh', 'YuGiOh', 'yugioh'] }[card.g];
  if (!game) return [];
  if (grade) {
    return [
      ['eBay vendidos', 'https://www.ebay.com/sch/i.html?LH_Sold=1&LH_Complete=1&_nkw=' + q + '+' + game[2] + gq, 'Ventas reales de ' + grade + ': mira varias, no una sola'],
      ['PriceCharting', 'https://www.pricecharting.com/search-products?type=prices&q=' + q + '+' + game[2], 'Precio por nota (PSA, BGS, CGC) e historial'],
      ['TCGplayer', 'https://www.tcgplayer.com/search/' + game[0] + '/product?q=' + q, 'La misma carta sin gradear, como suelo'],
    ];
  }
  return [
    ['TCGplayer', 'https://www.tcgplayer.com/search/' + game[0] + '/product?q=' + q, 'Referencia principal para cartas sueltas en inglés'],
    ['PriceCharting', 'https://www.pricecharting.com/search-products?type=prices&q=' + q + '+' + game[2], 'Cartas graduadas (PSA/CGC) e historial'],
    ['eBay vendidos', 'https://www.ebay.com/sch/i.html?LH_Sold=1&LH_Complete=1&_nkw=' + q + '+' + game[2], 'Ventas reales: mira varias, no una sola'],
    ['Cardmarket', 'https://www.cardmarket.com/es/' + game[1] + '/Products/Search?searchString=' + q, 'Referencia europea, en euros'],
  ];
}

function renderSheet(card, mode, loading) {
  const owned = mode === 'add' ? store.get(itemKey(card)) : null;
  // cur: la carta tal como se guardará. Cambia al elegir edición (Yu-Gi-Oh!) o idioma (Pokémon).
  let cur = card;
  let grade = mode === 'add' ? '' : gradeOf(card); // «PSA 10», para los enlaces de comparación
  const title = h('h2', { text: card.name });
  const info = h('p', { class: 'muted' });
  const priceP = h('p', { class: 'prices' });
  const links = h('ul', {});
  const paint = () => {
    const c = cur;
    title.textContent = c.name;
    info.textContent = [GAMES[c.g], c.set, c.num && '#' + c.num, c.g !== 'y' && !isOwn(c) && c.lang && c.lang.toUpperCase()].filter(Boolean).join(' · ');
    const prices = [c.eur != null && 'Cardmarket ≈ ' + money(c.eur, 'EUR'), c.usd != null && 'TCGplayer ≈ ' + money(c.usd, 'USD')].filter(Boolean);
    if (settings.cur !== 'EUR') prices.reverse(); // primero, la fuente que se usa para el valor
    priceP.textContent = loading ? 'Cargando datos y precio…' : (prices.join('  ·  ') || 'Sin precio de mercado disponible');
    links.replaceChildren(...priceLinks(c, grade).map(([name, url, note]) => h('li', {},
      h('a', { href: url, target: '_blank', rel: 'noopener', text: name }), h('span', { class: 'muted', text: ' ' + note }))));
  };
  paint();

  const body = h('div', { class: 'sheet-body' },
    h('button', { class: 'close', type: 'button', 'aria-label': 'Cerrar', text: '×', onclick: () => sheet.close() }),
    card.imgLarge || card.img
      ? h('img', { class: 'big', src: card.imgLarge || card.img, alt: card.name, onerror: e => e.target.replaceWith(h('div', { class: 'noimg big', text: 'Sin imagen' })) })
      : h('div', { class: 'noimg big', text: 'Sin imagen' }),
    title,
    info,
    card.alt && h('p', { class: 'muted', text: card.alt }),
    priceP,
    card.url && card.url.startsWith('https://') && h('a', { href: card.url, target: '_blank', rel: 'noopener', text: 'Ver ficha completa' }),
    h('details', { class: 'compare' },
      h('summary', { text: 'Comparar precio en otras webs' }),
      links,
      h('p', { class: 'muted', text: 'El precio de mercado es orientativo y es el de la carta suelta, sin gradear. Si la tuya está gradeada, mira ventas reales y escribe su valor a mano.' })));

  if (mode === 'view') {
    body.append(h('dl', { class: 'facts' },
      h('dt', { text: 'Cantidad' }), h('dd', { text: String(card.qty) }),
      h('dt', { text: 'Estado' }), h('dd', { text: card.cond }),
      grade && [h('dt', { text: 'Gradeo' }), h('dd', { text: grade })],
      card.val && [h('dt', { text: 'Valor según su dueño' }), h('dd', { text: money(card.val, card.valCur || 'EUR') })],
      h('dt', { text: 'Disponibilidad' }), h('dd', { text: STATUS[card.st] }),
      card.ask && card.st >= 2 && [h('dt', { text: 'Precio que pide' }), h('dd', { text: askText(card) })]));
  } else {
    let qty = mode === 'edit' ? card.qty : 1;
    const qtyOut = h('output', { text: String(qty) });
    const setQty = n => { qty = Math.min(999, Math.max(1, n)); qtyOut.textContent = String(qty); syncSome(); };
    const cond = h('select', {}, COND.map(c => h('option', { value: c, text: c })));
    cond.value = (mode === 'edit' ? card.cond : owned && owned.cond) || 'Near Mint';
    const st = h('select', {}, STATUS.map((s, i) => h('option', { value: String(i), text: s })));
    st.value = String((mode === 'edit' ? card.st : owned && owned.st) || 0);
    const ask = h('input', { type: 'number', min: '0', step: '0.01', inputMode: 'decimal', placeholder: 'Opcional' });
    const prevAsk = mode === 'edit' ? card.ask : owned && owned.ask;
    const prevCur = (mode === 'edit' ? card.askCur : owned && owned.askCur) || 'EUR';
    if (prevAsk) ask.value = String(Math.round(convert(prevAsk, prevCur, settings.cur) * 100) / 100);
    const askField = h('label', { class: 'field' }, 'Precio que pides (' + settings.cur + ')', ask);
    const syncAsk = () => { askField.hidden = Number(st.value) < 2; };
    st.addEventListener('change', syncAsk);
    syncAsk();

    // Gradeo: empresa y nota. Una copia gradeada va en su propia entrada.
    const gr = h('select', {}, h('option', { value: '', text: 'Sin gradear' }), GRADERS.map(g => h('option', { value: g, text: g })));
    const gn = h('select', {}, GRADES.map(g => h('option', { value: g, text: g })));
    if (mode === 'edit' && grade) { gr.value = card.gr; gn.value = card.gn; }
    const gnField = h('label', { class: 'field grow' }, 'Nota', gn);
    const val = h('input', { type: 'number', min: '0', step: '0.01', inputMode: 'decimal', placeholder: 'Opcional' });
    if (mode === 'edit' && card.val) val.value = String(Math.round(convert(card.val, card.valCur || 'EUR', settings.cur) * 100) / 100);
    const valHint = h('span', { class: 'hint' });
    const syncGrade = () => {
      grade = gr.value ? gr.value + ' ' + gn.value : '';
      gnField.hidden = !gr.value;
      valHint.textContent = gr.value
        ? 'No hay precio de mercado para cartas gradeadas: mira ventas reales en «Comparar precio» y escríbelo aquí.'
        : 'Si lo rellenas, sustituye al precio de mercado en tu colección.';
      paint();
      syncSome();
    };
    gr.addEventListener('change', syncGrade);
    gn.addEventListener('change', syncGrade);

    // Con varias copias, el cambio de estado o de gradeo se puede aplicar solo a
    // algunas: el resto se queda como estaba, en una entrada aparte.
    const some = h('select', {});
    const someField = h('label', { class: 'field' }, '¿A cuántas copias aplicas el cambio?', some);
    function syncSome() {
      const show = mode === 'edit' && qty > 1 && (cond.value !== card.cond || grade !== gradeOf(card));
      someField.hidden = !show;
      if (!show) return;
      const prev = some.value;
      some.replaceChildren(
        ...Array.from({ length: Math.min(qty - 1, 30) }, (_, i) => h('option', { value: String(i + 1), text: i === 0 ? 'Solo a 1 copia' : 'A ' + (i + 1) + ' copias' })),
        h('option', { value: 'all', text: 'A las ' + qty + ' copias' }));
      some.value = [...some.options].some(o => o.value === prev) ? prev : '1';
    }
    cond.addEventListener('change', syncSome);
    syncGrade();

    // Yu-Gi-Oh!: la edición decide el precio. Sin elegir, vale el general de la carta.
    let edField = null;
    if (card.g === 'y' && card.sets && card.sets.length) {
      const sets = card.sets.slice().sort((a, b) => a.code.localeCompare(b.code));
      const ed = h('select', {},
        h('option', { value: '', text: 'Sin elegir (precio general de la carta)' }),
        sets.map((s, i) => h('option', { value: String(i), text: [s.code, s.name, s.rar].filter(Boolean).join(' · ') + (s.usd != null ? ' — ' + money(s.usd, 'USD') : '') })));
      const at = sets.findIndex(s => s.code === card.num && s.rar === (card.rar || ''));
      ed.value = at >= 0 ? String(at) : '';
      ed.addEventListener('change', () => { cur = api.ygoEdition(cur, ed.value === '' ? null : sets[Number(ed.value)]); paint(); });
      edField = h('label', { class: 'field' }, 'Edición (' + sets.length + ')', ed);
    }

    // Pokémon: la misma carta en español y en inglés son entradas distintas.
    if (card.g === 'p' && !isOwn(card) && card.lang !== 'ja' && !loading) {
      const lg = h('select', {}, h('option', { value: 'es', text: 'Español' }), h('option', { value: 'en', text: 'Inglés' }));
      lg.value = pkLangOf(card.lang);
      lg.addEventListener('change', async () => {
        const want = lg.value;
        lg.disabled = true;
        const fc = await api.pkDetail(card.id, want).catch(() => null);
        lg.disabled = false;
        if (!fc) { lg.value = pkLangOf(cur.lang); toast('Esta carta no está en ese idioma en la base de datos'); return; }
        cur = { ...cur, lang: want, name: fc.name, set: fc.set || cur.set, num: fc.num || cur.num, eur: fc.eur ?? cur.eur, usd: fc.usd ?? cur.usd };
        paint();
      });
      edField = h('label', { class: 'field' }, 'Idioma de la carta', lg);
    }

    const values = () => ({
      ...cur, brief: undefined, qty, cond: cond.value, st: Number(st.value),
      ask: Number(st.value) >= 2 ? parseFloat(ask.value) || null : null, askCur: settings.cur,
      gr: gr.value, gn: gr.value ? gn.value : '', val: parseFloat(val.value) || null, valCur: settings.cur,
    });

    if (edField) body.append(edField);
    body.append(
      h('div', { class: 'field' }, 'Cantidad',
        h('div', { class: 'stepper' },
          h('button', { type: 'button', 'aria-label': 'Una menos', text: '−', onclick: () => setQty(qty - 1) }),
          qtyOut,
          h('button', { type: 'button', 'aria-label': 'Una más', text: '+', onclick: () => setQty(qty + 1) }))),
      h('label', { class: 'field' }, 'Estado de la carta', cond),
      h('div', { class: 'row pair' }, h('label', { class: 'field grow' }, 'Gradeo', gr), gnField),
      someField,
      h('label', { class: 'field' }, 'Valor de esta copia (' + settings.cur + ')', val, valHint),
      h('label', { class: 'field' }, 'Disponibilidad', st),
      askField);

    if (mode === 'add') {
      if (owned) body.append(h('p', { class: 'muted', text: 'Ya tienes ×' + owned.qty + ' en tu colección; se sumarán.' }));
      body.append(h('button', {
        class: 'btn primary block', type: 'button', disabled: loading, text: 'Añadir a mi colección',
        onclick: () => {
          const ok = store.add(values());
          toast(ok ? 'Añadida a tu colección' : 'No se pudo guardar (almacenamiento lleno o bloqueado)');
          sheet.close();
          updateCount();
          if (currentTab === 'col') renderCollection();
        },
      }));
    } else {
      const key = itemKey(card);
      body.append(h('div', { class: 'row' },
        h('button', {
          class: 'btn primary grow', type: 'button', text: 'Guardar',
          onclick: () => {
            const v = values();
            const n = someField.hidden || some.value === 'all' ? qty : Number(some.value);
            if (n >= qty) {
              store.update(key, v);
            } else {
              // n copias reciben el cambio; las demás se quedan como estaban.
              store.update(key, { ...card, qty: qty - n });
              store.add({ ...v, qty: n });
            }
            sheet.close();
            renderCollection();
            updateCount();
          },
        }),
        h('button', {
          class: 'btn danger', type: 'button', text: 'Eliminar',
          onclick: () => {
            if (!confirm('¿Eliminar «' + card.name + '» (' + (gradeOf(card) || card.cond) + ') de tu colección?')) return;
            store.remove(key);
            sheet.close();
            renderCollection();
          },
        })));
    }
  }
  sheet.replaceChildren(body);
}

// Carta que no sale en ninguna base de datos: se escriben sus datos y pasa a la
// ficha normal para ponerle cantidad, estado, gradeo y valor.
function openCustom(name = '') {
  sheetToken++;
  const g = h('select', {}, Object.entries(GAMES).map(([k, v]) => h('option', { value: k, text: v })));
  g.value = settings.game === 'auto' ? 'p' : settings.game;
  const nm = h('input', { type: 'text', maxLength: 120, value: name, autocomplete: 'off' });
  const set = h('input', { type: 'text', maxLength: 120, autocomplete: 'off', placeholder: 'Opcional' });
  const num = h('input', { type: 'text', maxLength: 20, autocomplete: 'off', placeholder: 'Opcional' });
  const msg = h('p', { class: 'status' });
  const form = h('form', { class: 'sheet-body' },
    h('button', { class: 'close', type: 'button', 'aria-label': 'Cerrar', text: '×', onclick: () => sheet.close() }),
    h('h2', { text: 'Añadir carta a mano' }),
    h('p', { class: 'muted', text: 'Para cartas que no salen al escanear ni al buscar. No tendrá imagen ni precio de mercado; el valor lo escribes tú en el paso siguiente.' }),
    h('label', { class: 'field' }, 'Juego', g),
    h('label', { class: 'field' }, 'Nombre de la carta', nm),
    h('label', { class: 'field' }, 'Expansión', set),
    h('label', { class: 'field' }, 'Número o código', num),
    msg,
    h('button', { class: 'btn primary block', type: 'submit', text: 'Continuar' }));
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (nm.value.trim().length < 2) { msg.textContent = 'Escribe el nombre de la carta.'; nm.focus(); return; }
    renderSheet({
      g: g.value, id: 'x-' + Date.now().toString(36), lang: 'en', name: nm.value.trim(), alt: '',
      set: set.value.trim(), num: num.value.trim(), img: '', imgLarge: '', eur: null, usd: null, url: '',
    }, 'add', false);
  });
  sheet.replaceChildren(form);
  if (!sheet.open) sheet.showModal();
}

/* ---------- escanear y buscar ---------- */

const scanner = new Scanner($('#video'), $('#guide'));
const scanStatus = msg => { $('#scanStatus').textContent = msg; };
let searchToken = 0;

function renderGameChips() {
  chips($('#gameChips'), [['auto', 'Todos'], ['p', 'Pokémon'], ['m', 'Magic'], ['y', 'Yu-Gi-Oh!']], settings.game, g => {
    settings.game = g;
    store.setSettings(settings);
    renderGameChips();
    auto.lastName = ''; auto.doneSig = null; auto.rejected.clear();
    if ($('#q').value.trim()) runSearch($('#q').value);
  });
}

// Cada juego prueba las variantes del texto por orden hasta dar resultados.
async function searchGame(g, tries, pkLang) {
  for (let i = 0; i < tries.length; i++) {
    const list = await api.search(g, tries[i], { pkLang: pkLang || settings.pkLang });
    if (list.length) return { list, step: i };
  }
  return { list: [], step: Infinity };
}

// Las búsquedas recientes se guardan unos minutos: repetir carta no vuelve a consultar.
const searchCache = new Map();

function searchGames(tries, pkLang, onlyGame) {
  const key = [settings.game, pkLang || settings.pkLang, onlyGame || '', ...tries.map(norm)].join('|');
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.t < 5 * 60000) return hit.p;
  const p = searchGamesNow(tries, pkLang, onlyGame);
  searchCache.set(key, { t: Date.now(), p });
  if (searchCache.size > 60) searchCache.delete(searchCache.keys().next().value);
  p.then(r => { if (r.failed.length) searchCache.delete(key); }, () => searchCache.delete(key));
  return p;
}

async function searchGamesNow(tries, pkLang, onlyGame) {
  const games = onlyGame ? [onlyGame] : settings.game === 'auto' ? ['p', 'm', 'y'] : [settings.game];
  const settled = await Promise.allSettled(games.map(g => searchGame(g, tries, pkLang)));
  const failed = games.filter((g, i) => settled[i].status === 'rejected').map(g => GAMES[g]);
  const ok = settled.filter(s => s.status === 'fulfilled').map(s => s.value);
  // Solo cuentan los juegos que acertaron con la variante más fiel al texto:
  // si Pokémon encuentra «Mewtwo V», no se mezclan cartas de otro juego halladas con una palabra suelta.
  const step = Math.min(...ok.map(r => r.step), Infinity);
  return { list: ok.filter(r => r.step === step).flatMap(r => r.list), failed, step };
}

// texts: el texto leído y la variante que dio resultados; puntúa la que mejor encaje.
function rank(list, texts, hintNum) {
  const want = hintNum ? parseInt(hintNum, 10) : NaN;
  const queries = texts.map(t => ({ q: norm(t), words: api.words(norm(t)) }));
  const textScore = (names, { q, words }) => {
    let s = 0;
    if (names.includes(q)) s += 3;
    else if (names.some(n => n.startsWith(q))) s += 2;
    else if (names.some(n => n.includes(q))) s += 1;
    // Palabras del texto que aparecen en el nombre («Pot GREED» → «Pot of Greed»).
    const shared = Math.max(0, ...names.map(n => {
      const nw = api.words(n);
      return words.filter(w => nw.includes(w)).length;
    }));
    return words.length ? s + (3 * shared) / words.length : s;
  };
  const score = c => {
    const names = [norm(c.name), norm(c.alt)].filter(Boolean);
    // El texto leído pesa el doble que la variante de reintento, y el nombre
    // impreso en la carta desempata frente al nombre en otro idioma.
    let s = 2 * textScore(names, queries[0]) + textScore(names, queries[queries.length - 1]);
    if (queries.some(qq => names[0] === qq.q)) s += 0.25;
    if (want === parseInt(c.num, 10)) s += 5;
    if (c.img) s += 0.5;
    return s;
  };
  return list.map((c, i) => ({ c, i, s: score(c) })).sort((a, b) => b.s - a.s || a.i - b.i).map(x => x.c);
}

// El lector suele colar palabras de más o pegar el sufijo al nombre («MewtwoV»,
// «Charizardex»): se prueba el texto tal cual, con el sufijo separado, sin las
// palabras cortas y, por último, con las palabras más largas una a una.
function queryTries(text) {
  const ws = api.words(text);
  const split = text.replace(/(\p{Ll})(VMAX|VSTAR|V|EX|GX|ex)(?=\s|$)/gu, '$1 $2');
  const byLength = ws.filter(w => w.length >= 4).sort((x, y) => y.length - x.length).slice(0, 3);
  // La «V» final en cursiva a veces se lee como «y» o «v» pegada: «Raichuy» → «Raichu V».
  const asV = text.replace(/(\p{Ll})[yvY]$/u, '$1 V');
  // Una letra mal leída («DARK MIAGICIAN»): si el texto no es el nombre de
  // ninguna carta conocida pero se parece mucho a uno, se prueba ese nombre
  // antes de caer en las palabras sueltas, que traen cartas que no son.
  const close = nameMatches(text, indexGames());
  const fuzzy = close.length && close[0].d > 0 ? close.map(x => x.name) : [];
  return [text, split, asV, ...fuzzy, ws.filter(w => w.length > 2).join(' '), ...byLength]
    .filter((t, i, a) => t && a.findIndex(x => norm(x) === norm(t)) === i);
}

async function runSearch(text, hintNum, pkLang) {
  text = String(text).trim();
  if (text.length < 2) { scanStatus('Escribe al menos 2 letras.'); return; }
  const token = ++searchToken;
  scanStatus('Buscando «' + text + '»…');
  const tries = queryTries(text);
  const { list, failed, step } = await searchGames(tries, pkLang);
  if (token !== searchToken) return;
  const used = tries[step] || text;
  const ranked = rank(list, [text, used], hintNum).slice(0, 60);
  $('#results').replaceChildren(...ranked.map(c => tile(c, () => openSheet(c, 'add'))));
  let msg = ranked.length
    ? ranked.length + ' resultado' + (ranked.length > 1 ? 's' : '') + ' para «' + used + '». Toca tu carta.'
    : 'Sin resultados para «' + text + '». Corrige el nombre y vuelve a buscar.';
  if (failed.length) msg += ' No se pudo consultar: ' + failed.join(', ') + '.';
  scanStatus(msg);
  $('#searchNote').textContent = ranked.length ? '' : msg; // con la cámara apagada el aviso de arriba no se ve
  $('#addOwn').hidden = false;
}

// Miniatura de lo que se ha capturado: si la lectura falla, se ve por qué.
function showSeen(canvas) {
  const el = $('#seen');
  el.width = 128;
  el.height = Math.round((128 * canvas.height) / canvas.width);
  el.getContext('2d').drawImage(canvas, 0, 0, el.width, el.height);
  el.hidden = false;
}

async function doScan(canvas) {
  $('#scanBtn').disabled = true;
  manualBusy = true; // el escaneo automático espera mientras tanto
  showSeen(canvas);
  try {
    const r = await readCard(canvas, scanStatus);
    if (!r.name) {
      scanStatus('No he podido leer el nombre. Prueba con más luz y sin reflejos, o escríbelo abajo.');
      return;
    }
    $('#q').value = r.name;
    await runSearch(r.name, r.num, r.lang);
  } catch (e) {
    scanStatus('No se pudo leer la carta: ' + e.message);
  } finally {
    manualBusy = false;
    $('#scanBtn').disabled = !scanner.active;
  }
}

/* ---------- escaneo automático ---------- */

// Decide la carta sin preguntar. Solo acepta si el nombre leído coincide con el
// de una carta; r = { name, lang, num, total }. Devuelve { card, exact } o null.
// exact = la edición quedó confirmada por el número de coleccionista.
// lookup() solo necesita el nombre: se lanza mientras se lee el número.
function lookup(r) {
  // Si la carta lleva rótulos de Pokémon («BASIC», «Evoluciona de…») no hace
  // falta consultar los otros juegos: la respuesta llega antes.
  const onlyGame = settings.game === 'auto' && r.lang ? 'p' : '';
  return searchGames(queryTries(r.name), r.lang, onlyGame);
}

// Dónde puede estar la carta dentro de lo capturado: llenando el marco o, si se
// leyó el nombre, entre el nombre (arriba) y el último texto (abajo).
function cardHints(r, canvas) {
  const hints = [{ x: 0, y: 0, w: 1, h: 1 }];
  if (r.box && r.span) {
    const cy = r.box.y + r.box.h / 2;
    const hh = (r.foot - cy) / 0.9;
    const w = (hh * 63 / 88) / (canvas.width / canvas.height);
    if (hh > 0.3) hints.push({ x: (r.span.x0 + r.span.x1) / 2 - w / 2, y: cy - 0.055 * hh, w, h: hh });
  }
  return hints;
}

const imagePool = list => list.filter(c => c.img && c.g !== 'y').slice(0, 60);

/* ---------- reconocimiento por imagen, sin leer texto ---------- */

// 'j' es el índice de cartas de Pokémon japonesas y va siempre con el de
// Pokémon; 's' es el de Magic en español y va con el de Magic.
const indexGames = () => (settings.game === 'auto' ? ['p', 'j', 'y', 'm', 's'] : settings.game === 'p' ? ['p', 'j'] : settings.game === 'm' ? ['m', 's'] : [settings.game]);
const INDEX_NAMES = { p: 'Pokémon', j: 'Pokémon japonés', y: 'Yu-Gi-Oh!', m: 'Magic', s: 'Magic en español' };
const INDEX_GAME = { j: 'p', s: 'm' };
const INDEX_LANG = { j: 'ja', s: 'es' };

function indexImage(g, meta) {
  const id = meta[0];
  if (g === 'p') return 'https://assets.tcgdex.net/en/' + meta[3] + '/low.webp';
  // «L:…»: la imagen no está en TCGdex sino en Limitless (no se puede comparar desde la web).
  if (g === 'j') return meta[3].startsWith('L:') ? api.jaImage(meta[3].slice(2)) : 'https://assets.tcgdex.net/ja/' + meta[3] + '/low.webp';
  if (g === 'm' || g === 's') return 'https://cards.scryfall.io/small/front/' + id[0] + '/' + id[1] + '/' + id + '.jpg';
  return ''; // Yu-Gi-Oh!: su servicio de imágenes no deja compararlas desde la web
}

// Trozo de una carta de Yu-Gi-Oh! donde va el código de edición, ampliado para
// que se lea: bajo el dibujo, a la derecha (a la izquierda en las Péndulo).
// r: dónde está la carta, en fracciones de la imagen.
function codeStrip(canvas, r, left) {
  const sx = (r.x + r.w * (left ? 0.04 : 0.48)) * canvas.width;
  const sy = (r.y + r.h * 0.68) * canvas.height;
  const sw = r.w * 0.48 * canvas.width;
  const sh = r.h * 0.12 * canvas.height;
  if (sw < 40 || sh < 6) return null;
  const strip = document.createElement('canvas');
  strip.width = 1000;
  strip.height = Math.round(1000 * sh / sw);
  const ctx = strip.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, strip.width, strip.height);
  return strip;
}

async function fullCard(c) {
  if (c.g === 'p') {
    if (c.lang === 'ja') {
      const fc = await api.pkDetail(c.id, 'ja');
      // La imagen del índice está comprobada; la de la ficha puede ser una suposición.
      if (c.img && (fc.guess || !fc.img)) { fc.img = c.img; fc.imgLarge = c.imgLarge || c.img; }
      return fc;
    }
    return (await api.pkDetail(c.id, settings.pkLang).catch(() => null)) || api.pkDetail(c.id, 'en');
  }
  return (await api.fetchByIds(c.g, [{ id: c.id, art: c.art }], true))[0];
}

// Busca lo capturado en el índice de todas las cartas. Devuelve { card, exact,
// rect } o null si ninguna carta gana con claridad.
async function identifyByImage(canvas, guideCanvas) {
  // Las descartadas no vuelven a competir: así sale la siguiente mejor.
  const skip = c => auto.rejected.has(keyOf({ g: c.g, id: c.id, lang: c.lang || settings.pkLang }));
  const found = findCards(canvas, indexGames(), 12);
  if (!found.length) return null;
  // Cartas claras y de poco color (marco blanco, borde negro) se parecen a
  // cientos de otras a esta escala: si muchas cartas distintas empatan arriba,
  // la imagen no sirve para decidir y se pasa a leer el nombre, sin proponer.
  const tied = new Set(found.filter(f => found[0].score - f.score < 0.012).map(f => norm(f.g === 's' ? f.meta[3] || f.meta[1] : f.meta[1])));
  if (tied.size >= 6) return null;
  const cands = found.map(f => ({ g: INDEX_GAME[f.g] || f.g, lang: INDEX_LANG[f.g] || '', en: f.g === 's' ? f.meta[3] || '' : '', art: f.g === 'y' ? f.meta[2] || '' : '', id: f.meta[0], name: f.meta[1], num: f.g === 'y' ? '' : f.meta[2], img: indexImage(f.g, f.meta), blind: f.g === 'j' && f.meta[3].startsWith('L:'), imgLarge: f.g === 'j' && f.meta[3].startsWith('L:') ? api.jaImage(f.meta[3].slice(2), 'LG') : '', coarse: f.score, rect: f.rect }));
  // Si la que más se parece es la que se acaba de descartar, no se propone
  // otra por imagen (saldría una parecida equivocada): se pasa a leer el nombre.
  if (skip(cands[0])) return null;
  // Magic: la misma carta en inglés y en español es casi idéntica a esta
  // escala, así que la imagen no dice el idioma. Lo decide el nombre leído, y
  // las del otro idioma dejan de competir.
  let unsure = false;
  let nameRead; // nombre leído durante la decisión, si hizo falta (se reutiliza al final)
  const first = cands[0];
  if (first.g === 'm' && first.coarse >= 0.8) {
    const enName = norm(first.lang === 'es' ? first.en : first.name);
    const pair = c => c.g === 'm' && first.coarse - c.coarse < 0.06 && enName && norm(c.lang === 'es' ? c.en : c.name) === enName;
    const es = cands.filter(c => pair(c) && c.lang === 'es');
    const en = cands.filter(c => pair(c) && c.lang !== 'es');
    if (es.length && en.length) {
      const r = auto.engine && guideCanvas ? await readName(guideCanvas).catch(() => null) : null;
      nameRead = r;
      const read = r && r.name ? api.words(norm(r.name)).filter(w => w.length >= 4) : [];
      const hits = c => read.filter(w => norm(c.name).includes(w)).length;
      // «Serra Angel» / «Ángel de Serra» comparten palabras: desempata el nombre entero.
      const whole = c => (r && r.name && norm(r.name) === norm(c.name) ? 1 : 0);
      const edge = hits(es[0]) - hits(en[0]) || whole(es[0]) - whole(en[0]);
      const lang = edge > 0 ? 'es' : edge < 0 ? 'en' : '';
      unsure = !lang; // sin lectura clara se propone la más parecida, sin confirmar
      const drop = new Set(lang === 'es' || (!lang && first.lang === 'es') ? en : es);
      cands.splice(0, cands.length, ...cands.filter(c => !drop.has(c)));
    }
  }
  cands.splice(8);
  // Se afina comparando con la imagen de cada candidata, a más detalle. Las de
  // Yu-Gi-Oh! no tienen imagen comparable: solo valen si ganan de sobra en la
  // primera pasada.
  const clear = (list, min) => {
    if (!list.length || list[0].score < min) return false;
    // La misma carta en otro idioma (Pokémon japonés, Magic español) tiene otro
    // nombre pero el mismo dibujo: solo cuenta como rival si queda tan cerca
    // que el idioma no está claro.
    const twin = x => x.card.g === list[0].card.g && x.card.g !== 'y' && (x.card.lang || '') !== (list[0].card.lang || '');
    const other = list.find(x => norm(x.card.name) !== norm(list[0].card.name) && !(twin(x) && list[0].score - x.score >= 0.05));
    const gap = other ? list[0].score - other.score : 1;
    // Con un parecido casi perfecto basta menos distancia a la siguiente.
    return gap >= 0.06 || (list[0].score >= 0.9 && gap >= 0.04);
  };
  // Como la carta se confirma antes de añadirla, se propone con menos certeza
  // que si se añadiera sola. Si se descarta, se pasa a leer el nombre.
  const withImg = cands.filter(c => c.img);
  const rough = cands.map(c => ({ card: c, score: c.coarse, rect: c.rect }));
  const sure = cands[0].img && rough[0].score >= 0.88 && clear(rough, 0.88) && (!rough[1] || rough[0].score - rough[1].score >= 0.1);
  // Si entre las primeras hay una japonesa cuya imagen no se puede comparar,
  // la comparación fina la dejaría fuera: se decide por la ilustración.
  const blind = cands.some(c => c.blind && cands[0].coarse - c.coarse < 0.06);
  let scored = sure ? rough : blind ? [] : withImg.length ? await matchCards(canvas, withImg, [withImg[0].rect]).catch(() => []) : [];
  if (!clear(scored, 0.74)) {
    scored = rough;
    if (scored[0].card.g !== 'y' || !clear(scored, 0.85)) scored = null;
  }
  // Última opción: solo la ilustración. Sirve para fotos difíciles y para cartas
  // de Pokémon en otro idioma, que comparten dibujo con la edición inglesa.
  let foreign = false;
  if (!scored) {
    if (!indexGames().includes('p')) return null;
    // Si lo que más se parece es una carta de otro juego, no es una de Pokémon en otro idioma.
    if (rough[0].card.g !== 'p' && rough[0].score >= 0.76) return null;
    const byArt = ix => findByArt(canvas, [ix], 6).map(f => ({
      card: { g: 'p', lang: ix === 'j' ? 'ja' : '', id: f.meta[0], name: f.meta[1], num: f.meta[2], img: indexImage(ix, f.meta), imgLarge: ix === 'j' && f.meta[3].startsWith('L:') ? api.jaImage(f.meta[3].slice(2), 'LG') : '', coarse: f.score, rect: f.rect },
      score: f.score, rect: f.rect,
    }));
    const gapOf = list => { const o = list.find(x => norm(x.card.name) !== norm(list[0].card.name)); return o ? list[0].score - o.score : 1; };
    const en = byArt('p');
    const ja = byArt('j');
    if ([en[0], ja[0]].some(x => x && skip(x.card))) return null;
    const enOk = en.length > 0 && en[0].score >= 0.8 && gapOf(en) >= 0.07;
    // La japonesa vale sola si gana con claridad, o con menos si la inglesa del mismo dibujo ya ganó.
    const jaOk = ja.length > 0 && ((ja[0].score >= 0.8 && gapOf(ja) >= 0.07) || (enOk && ja[0].score >= 0.74 && gapOf(ja) >= 0.025));
    if (!enOk && !jaOk) return null;
    let useJa = jaOk && !enOk;
    if (jaOk && enOk) {
      // Mismo dibujo en los dos idiomas: decide el texto. El lector solo entiende
      // letras latinas, así que si no lee un nombre que encaje, es la japonesa.
      const r = auto.engine && guideCanvas ? await readName(guideCanvas).catch(() => null) : null;
      nameRead = r;
      const read = r && r.name ? api.words(norm(r.name)).filter(w => w.length >= 4) : [];
      const latin = read.some(w => norm(en[0].card.name).includes(w));
      useJa = auto.engine ? !latin : ja[0].score >= en[0].score;
    }
    scored = useJa ? ja : en;
    foreign = !useJa;
    if (useJa && gapOf(ja) < 0.04) foreign = true; // edición japonesa dudosa: sin confirmar
  }
  const top = scored[0];

  // Reediciones con la misma ilustración: decide el número de coleccionista.
  let pick = top;
  let exact = top.card.g !== 'm' || top.card.lang === 'es'; // de Magic en inglés el índice guarda una edición por ilustración
  const ties = scored.filter(x => x.card.g === top.card.g && norm(x.card.name) === norm(top.card.name) && top.score - x.score < 0.05);
  if (foreign || unsure) exact = false; // es la edición equivalente, no la del idioma de la carta
  else if (ties.length > 1) {
    const n = await readNumber(canvas, Math.min(1, top.rect.y + top.rect.h * 0.98));
    const byNum = n.num && ties.find(x => parseInt(x.card.num, 10) === parseInt(n.num, 10));
    if (byNum) pick = byNum;
    exact = !!byNum;
  }
  // Se propone ya con lo que guarda el índice (nombre e imagen); la expansión y
  // el precio se piden a la vez y se rellenan al llegar.
  const q = pick.card;
  const quick = {
    g: q.g, id: q.id, lang: q.lang || (q.g === 'p' ? settings.pkLang : 'en'), name: q.name, alt: q.en || '', set: '', num: q.num || '',
    img: q.img, imgLarge: q.imgLarge || '', eur: null, usd: null, url: '',
  };
  // El contorno se dibuja respecto al marco, no a toda la imagen.
  const gd = canvas.guide;
  const r = pick.rect;
  const rect = gd ? { x: (r.x - gd.x) / gd.w, y: (r.y - gd.y) / gd.h, w: r.w / gd.w, h: r.h / gd.h } : r;
  let full = fullCard(q);
  if (q.g === 'y') {
    quick.art = q.art || '';
    // La edición va impresa bajo el dibujo («MAGO-EN002»). Se recorta ya esa
    // franja (la imagen de la cámara cambia) y se lee mientras llega la ficha.
    const strips = auto.engine ? [codeStrip(canvas, pick.rect, false), codeStrip(canvas, pick.rect, true)].filter(Boolean) : [];
    full = full.then(async fc => {
      if (!fc || fc.num || fc.sets.length < 2) return fc;
      for (const strip of strips) {
        const s = api.ygoSetByCode(fc, await readStrip(strip));
        if (s) return api.ygoEdition(fc, s);
      }
      return fc;
    });
  }
  // Mientras la propuesta está en pantalla se lee el nombre impreso, para dos
  // cosas: saber si una carta de Pokémon está en español o en inglés (el dibujo
  // es el mismo) y retirar la propuesta si lo leído es otra carta conocida.
  const weak = !sure && top.score < 0.86;
  const latinPk = q.g === 'p' && q.lang !== 'ja';
  const reading = nameRead !== undefined ? Promise.resolve(nameRead)
    : auto.engine && guideCanvas && (latinPk || weak) ? readName(guideCanvas).catch(() => null) : Promise.resolve(null);
  const fix = latinPk ? reading.then(r => (r && r.lang && r.lang !== quick.lang ? api.pkDetail(q.id, r.lang).catch(() => null) : null)) : null;
  const doubt = weak ? reading.then(r => otherName(r, quick)) : null;
  return { card: quick, exact, rect, full: full.catch(() => null), fix, doubt };
}

// Nombre de otra carta conocida, si lo leído en la carta no encaja con la
// propuesta y sí con el nombre de otra (con una letra de margen). '' si no.
function otherName(r, card) {
  if (!r || !r.name) return '';
  const flat = t => norm(t).replace(/[^a-z0-9]+/g, ' ').trim();
  const read = flat(r.name);
  if (read.replace(/ /g, '').length < 5) return '';
  // Un nombre en japonés se queda vacío al quitarle lo que no son letras latinas.
  const mine = [card.name, card.alt].map(flat).filter(Boolean);
  const ws = read.split(' ').filter(w => w.length >= 4);
  if (mine.some(n => n.includes(read) || read.includes(n) || ws.some(w => n.includes(w)))) return '';
  // Sin nombre latino con el que comparar, solo vale una lectura exacta.
  const known = nameMatches(r.name, indexGames()).find(k => k.d <= (mine.length ? 1 : 0));
  return known && !mine.includes(flat(known.name)) ? known.name : '';
}

async function identify(r, found, canvas) {
  const tries = queryTries(r.name);
  const { list, step } = await (found || lookup(r));
  if (!list.length) return null;
  const texts = [r.name, tries[step] || r.name];
  const ranked = rank(list, texts, r.num);
  const top = ranked[0];
  // Sin signos: el lector no siempre ve comas, apóstrofos o guiones.
  const plain = t => norm(t).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const sameName = c => texts.some(t => [plain(c.name), plain(c.alt)].includes(plain(t)));
  const want = r.num ? parseInt(r.num, 10) : NaN;

  // Primero, por imagen: entre las cartas cuyo nombre contiene lo leído se busca
  // la que más se parece a lo que ve la cámara. Así da igual que no se lea la
  // «V» o el número. Solo vale si gana con margen claro.
  if (canvas) {
    // Con el número leído bastan las cartas que lo llevan: no hay que bajar más imágenes.
    const numbered = imagePool(ranked.filter(c => parseInt(c.num, 10) === want));
    const m = await matchCards(canvas, numbered.length ? numbered : imagePool(ranked), cardHints(r, canvas)).catch(() => []);
    const total = x => x.score + (sameName(x.card) ? 0.08 : 0) + (want === parseInt(x.card.num, 10) ? 0.15 : 0);
    m.sort((a, b) => total(b) - total(a));
    if (m.length && m[0].score >= 0.48 && (m.length === 1 || total(m[0]) - total(m[1]) >= 0.08)) {
      let card = m[0].card;
      if (card.g === 'p') card = (await api.pkDetail(card.id, card.lang).catch(() => null)) || { ...card, brief: undefined };
      return { card, exact: true, rect: m[0].rect };
    }
  }
  if (!sameName(top)) return null;

  const byNum = ranked.filter(c => c.g === top.g && sameName(c) && parseInt(c.num, 10) === want);
  if (top.g === 'y') return { card: top, exact: true }; // sus datos van por carta, no por edición
  if (top.g === 'm') return { card: byNum[0] || top, exact: byNum.length > 0 };

  // Pokémon: la lista no trae expansión ni precio. Se piden las fichas de las
  // candidatas y se elige la que tiene el mismo total («57/124»).
  const pool = (byNum.length ? byNum : [top]).slice(0, 6);
  const full = (await Promise.all(pool.map(c => api.pkDetail(c.id, c.lang).catch(() => null)))).filter(Boolean);
  if (!full.length) return { card: { ...top, brief: undefined }, exact: false };
  const byTotal = full.find(c => r.total && c.total === parseInt(r.total, 10));
  return { card: byTotal || full[0], exact: !!byTotal || (byNum.length === 1 && full.length === 1) };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const session = []; // cartas añadidas en esta sesión de escaneo: { key, card, exact }
// pending: nombre dudoso a la espera de una segunda lectura. doneSig: huella de
// la escena ya resuelta (no se vuelve a leer hasta doneUntil). hitSig: huella
// cuando se añadió la última carta.
const auto = { confirm: null, rejected: new Set(), running: false, pending: '', lastName: '', lastKey: '', gap: 0, prevSig: null, doneSig: null, doneUntil: 0, hitSig: null, still: 0, lastRead: 0 };
let manualBusy = false;
let audio = null;
let wakeLock = null;
const MOVING = 5;  // diferencia media entre fotogramas a partir de la cual hay movimiento
const SAME = 7;    // por debajo, la escena es la misma de antes

const setScan = state => { document.body.dataset.scan = state; };

// Sonido corto y suave (dos notas que se apagan solas), no un pitido seco.
function chime(notes = [784, 1175]) {
  if (!audio) return;
  try {
    const t0 = audio.currentTime;
    notes.forEach((f, i) => {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      const t = t0 + i * 0.07;
      osc.type = 'sine';
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.12, t + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
      osc.connect(gain).connect(audio.destination);
      osc.start(t);
      osc.stop(t + 0.3);
    });
  } catch { /* sin sonido */ }
}

// Contorno sobre la carta. rect: fracciones 0..1 del marco; kind: 'ok' | 'ask'.
function showLock(rect, _text, kind = 'ok') {
  const el = $('#lock');
  if (!rect) { el.hidden = true; return; }
  el.style.left = rect.x * 100 + '%';
  el.style.top = rect.y * 100 + '%';
  el.style.width = rect.w * 100 + '%';
  el.style.height = rect.h * 100 + '%';
  el.className = 'lock ' + kind;
  el.hidden = true; void el.offsetWidth; el.hidden = false;
}

function setGuide(kind) {
  const g = $('#guide');
  g.classList.remove('hit', 'ask');
  if (kind) { void g.offsetWidth; g.classList.add(kind); }
}

// La carta reconocida sale del marco y vuela hasta el botón de la colección.
function flyToCollection(card) {
  if (!card.img || !document.body.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const from = $('#guide').getBoundingClientRect();
  const to = $('#tabs [data-tab="col"] .ico').getBoundingClientRect();
  const w = from.width * 0.5;
  const hgt = w * 88 / 63;
  const img = h('img', { class: 'fly', src: card.img, alt: '' });
  img.style.cssText = `left:${from.left + (from.width - w) / 2}px;top:${from.top + (from.height - hgt) / 2}px;width:${w}px;height:${hgt}px`;
  document.body.append(img);
  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);
  img.animate([
    { transform: 'scale(.6) rotateY(90deg)', opacity: 0 },
    { transform: 'scale(1) rotateY(0)', opacity: 1, offset: 0.3 },
    { transform: 'scale(1)', opacity: 1, offset: 0.55 },
    { transform: `translate(${dx}px, ${dy}px) scale(.12)`, opacity: 0.3 },
  ], { duration: 900, easing: 'ease-in-out' }).finished.then(() => {
    img.remove();
    const n = $('#colCount');
    n.classList.remove('pop'); void n.offsetWidth; n.classList.add('pop');
  }, () => img.remove());
}

function showLive(hit) {
  const el = $('#live');
  if (!hit) { el.hidden = true; auto.confirm = null; return; }
  const c = hit.card;
  const sub = [GAMES[c.g], c.set, c.num && '#' + c.num].filter(Boolean).join(' · ');
  el.replaceChildren(
    c.img ? h('img', { src: c.img, alt: '' }) : h('div', { class: 'noimg' }),
    h('div', { class: 'live-text' },
      h('strong', { text: c.name }),
      h('span', { text: sub + (hit.exact ? '' : ' · edición sin confirmar') })),
    h('span', { class: 'live-price', text: priceText(c) || '—' }));
  el.classList.remove('confirm', 'yes', 'no');
  el.hidden = true; void el.offsetWidth; el.hidden = false; // repite la animación de entrada
}

// Carta reconocida: se pregunta antes de añadirla. Se contesta con los botones
// o deslizando la ficha: a la derecha sí, a la izquierda no.
function propose(hit) {
  const el = $('#live');
  const c = hit.card;
  // El idioma se muestra cuando ya llegó la ficha (hasta entonces es una suposición).
  const langTag = k => k.g === 'p' && k.set && (k.lang === 'ja' ? 'JP' : k.lang === 'es' ? 'ES' : 'EN');
  const subOf = k => [GAMES[k.g], langTag(k), k.set, k.num && '#' + k.num].filter(Boolean).join(' · ') + (hit.exact ? '' : ' · edición sin confirmar');
  const sub = subOf(c);
  auto.confirm = hit;
  // read: nombre leído en la carta cuando no coincide con la propuesta.
  const answer = async (yes, read = '') => {
    if (auto.confirm !== hit) return;
    auto.confirm = null;
    el.classList.remove('confirm', 'yes', 'no');
    el.style.transform = '';
    el.style.opacity = '';
    el.hidden = true;
    if (yes) {
      // La cámara queda libre ya; la carta se guarda en cuanto llega su ficha.
      const full = (hit.fix && (await hit.fix)) || (hit.full ? await hit.full : null);
      addScanned(full ? { ...hit, card: full } : hit);
      return;
    }
    auto.rejected.add(keyOf(c));
    auto.lastKey = ''; auto.lastName = norm(read || c.name); auto.pending = '';
    showLive(null); showLock(null); setGuide('');
    if (read) {
      scanStatus('En la carta pone «' + read + '», que no es la que iba a proponer. Elige la tuya abajo.');
      chime([440]);
      $('#q').value = read;
      runSearch(read).catch(() => {});
      return;
    }
    scanStatus('Descartada. Si era otra edición, elígela abajo.');
    // Las demás ediciones quedan a mano sin volver a leer la carta.
    $('#q').value = c.name;
    runSearch(c.name, c.num, c.g === 'p' ? (c.lang === 'ja' ? 'ja' : settings.pkLang) : undefined).catch(() => {});
  };
  el.replaceChildren(
    h('p', { class: 'confirm-q', text: '¿Añadir a la colección?' }),
    c.img ? h('img', { src: c.img, alt: '', draggable: false }) : h('div', { class: 'noimg' }),
    h('div', { class: 'live-text' },
      h('strong', { text: c.name }),
      h('span', { class: 'confirm-sub', text: sub })),
    h('span', { class: 'live-price', text: priceText(c) || (hit.full ? '…' : '—') }),
    h('div', { class: 'confirm-btns' },
      h('button', { type: 'button', class: 'btn no', text: '← No', onclick: () => answer(false) }),
      h('button', { type: 'button', class: 'btn yes', text: 'Sí →', onclick: () => answer(true) })));
  el.classList.add('confirm');
  el.hidden = true; void el.offsetWidth; el.hidden = false;
  if (hit.full) {
    hit.full.then(fc => {
      if (auto.confirm !== hit || hit.fixed) return;
      $('.live-price', el).textContent = (fc && priceText(fc)) || '—';
      if (fc) { $('.confirm-sub', el).textContent = subOf(fc); $('strong', el).textContent = fc.name; }
      // De Yu-Gi-Oh! el índice no trae imagen: llega con la ficha.
      const blank = $('.noimg', el);
      if (fc && fc.img && blank) blank.replaceWith(h('img', { src: fc.img, alt: '', draggable: false }));
    });
  }

  // La carta está en el otro idioma: se cambia la ficha por la de ese idioma.
  if (hit.fix) {
    hit.fix.then(fc => {
      if (!fc || auto.confirm !== hit) return;
      hit.fixed = fc;
      $('strong', el).textContent = fc.name;
      $('.confirm-sub', el).textContent = subOf(fc);
      $('.live-price', el).textContent = priceText(fc) || '—';
    });
  }
  if (hit.doubt) hit.doubt.then(name => { if (name && auto.confirm === hit) answer(false, name); });

  let startX = null;
  let dx = 0;
  el.onpointerdown = e => {
    if (auto.confirm !== hit || e.target.closest('button')) return;
    startX = e.clientX; dx = 0;
    el.setPointerCapture(e.pointerId);
    el.style.transition = 'none';
  };
  el.onpointermove = e => {
    if (startX == null) return;
    dx = e.clientX - startX;
    el.style.transform = 'translateX(' + dx + 'px) rotate(' + dx / 25 + 'deg)';
    el.classList.toggle('yes', dx > 30);
    el.classList.toggle('no', dx < -30);
  };
  el.onpointerup = el.onpointercancel = () => {
    if (startX == null) return;
    startX = null;
    el.style.transition = '';
    if (Math.abs(dx) > 80) {
      const yes = dx > 0;
      el.style.transform = 'translateX(' + (yes ? 120 : -120) + '%) rotate(' + (yes ? 12 : -12) + 'deg)';
      el.style.opacity = '0';
      setTimeout(() => answer(yes), 160);
    } else {
      el.style.transform = '';
      el.classList.remove('yes', 'no');
    }
  };
}

function renderSession(fresh) {
  $('#session').hidden = session.length === 0;
  const total = formats[settings.cur].format(session.reduce((s, x) => s + (priceVal(x.card) || 0), 0));
  $('#sessHead').replaceChildren(
    h('strong', { text: session.length + (session.length === 1 ? ' carta escaneada' : ' cartas escaneadas') }),
    h('span', { class: 'total', text: total }));
  $('#sessTotal').textContent = session.length ? total : '';
  $('#sessList').replaceChildren(...session.map((x, i) => {
    const c = x.card;
    const sub = [c.set, c.num && '#' + c.num].filter(Boolean).join(' · ') + (x.exact ? '' : ' · edición sin confirmar');
    return h('div', { class: 'sess-row' + (fresh && i === 0 ? ' new' : '') },
      h('button', {
        class: 'sess-main', type: 'button',
        onclick: () => { const it = store.get(x.key); if (it) openSheet(it, 'edit'); },
      },
        c.img ? h('img', { src: c.img, alt: '', loading: 'lazy' }) : h('div', { class: 'noimg' }),
        h('span', { class: 'sess-text' }, h('strong', { text: c.name }), h('span', { text: sub })),
        h('span', { class: 'price', text: priceText(c) || '—' })),
      h('button', {
        class: 'sess-undo', type: 'button', 'aria-label': 'Quitar ' + c.name, text: '×',
        onclick: () => undoScan(x),
      }));
  }));
}

function undoScan(x) {
  const it = store.get(x.key);
  if (it) {
    if (it.qty > 1) store.update(x.key, { ...it, qty: it.qty - 1 });
    else store.remove(x.key);
  }
  session.splice(session.indexOf(x), 1);
  renderSession();
  updateCount();
}

function addScanned(hit) {
  const ok = store.add({ ...hit.card, brief: undefined, qty: 1, cond: 'Near Mint', st: 0 });
  if (!ok) { scanStatus('No se pudo guardar (almacenamiento lleno o bloqueado).'); return; }
  session.unshift({ key: itemKey(hit.card), card: hit.card, exact: hit.exact });
  renderSession(true);
  updateCount();
  showLive(null);
  showLock(null);
  setGuide('hit');
  flyToCollection(hit.card);
  chime();
  scanStatus('Añadida: ' + hit.card.name + '. Pasa la siguiente carta.');
}

// La escena de esta huella queda resuelta durante ms milisegundos.
function settle(sig, ms) { auto.doneSig = sig; auto.doneUntil = performance.now() + ms; }

// Una lectura. Si nombre y número cuadran con una carta, se añade a la primera;
// lo dudoso (sin resultados o sin edición confirmada) exige una segunda lectura igual.
async function autoTick(sig) {
  setScan('read');
  const canvas = scanner.capture();
  if (indexReady(indexGames())) {
    const byImage = await identifyByImage(scanner.capture(true), canvas).catch(e => { console.warn('imagen:', e); return null; });
    if (!scanner.active || !settings.auto) return;
    if (byImage) {
      auto.gap = 0; auto.pending = '';
      auto.lastName = norm(byImage.card.name);
      auto.hitSig = sig;
      settle(sig, 3000);
      accept(byImage, canvas);
      return;
    }
    // La carta ya añadida sigue ahí: no hace falta leerla.
    if (auto.lastKey && sigDiff(sig, auto.hitSig) < SAME * 2) { settle(sig, 1500); return; }
  }
  // El lector de texto aún se está cargando: no se le espera, para que la
  // búsqueda por imagen siga funcionando mientras tanto.
  if (!auto.engine) { settle(sig, 400); setScan('idle'); return; }
  const r = await readName(canvas);
  if (!scanner.active || !settings.auto) return;
  if (!r.name) {
    // Sin texto = han retirado la carta: la siguiente puede ser otra copia de la misma.
    const gone = !auto.hitSig || sigDiff(sig, auto.hitSig) > SAME * 2;
    if (++auto.gap >= (gone ? 1 : 3)) {
      auto.pending = ''; auto.lastName = ''; auto.lastKey = ''; auto.rejected.clear();
      showLive(null); showLock(null); setGuide('');
    }
    settle(sig, 1200);
    setScan('idle');
    return;
  }
  auto.gap = 0;
  const name = norm(r.name);
  if (name === auto.lastName) { settle(sig, 3000); return; } // la misma carta sigue bajo la cámara
  // Recién descartada: aunque el nombre se lea a medias, es la misma carta.
  if (auto.rejected.size && auto.lastName && name.split(' ')[0] === auto.lastName.split(' ')[0]) { settle(sig, 3000); setScan('idle'); return; }
  showSeen(canvas);
  const found = lookup(r);
  found.catch(() => {});
  const numInfo = await readNumber(canvas, r.foot);
  const hit = await identify({ ...r, ...numInfo }, found, canvas).catch(() => null);
  if (!scanner.active || !settings.auto) return;
  const usable = hit && !auto.rejected.has(keyOf(hit.card));
  if (!usable || !hit.exact) {
    if (name !== auto.pending) { auto.pending = name; return; } // se confirma con otra lectura
    auto.lastName = name;
    auto.hitSig = sig;
    settle(sig, 3000);
    // Debajo quedan las demás ediciones, por si la propuesta no es la tuya.
    $('#q').value = r.name;
    await runSearch(r.name, numInfo.num, r.lang);
    if (usable) { accept(hit, canvas, true); return; }
    showLive(null); showLock(null);
    if ($('#results').children.length) {
      scanStatus('«' + r.name + '»: elige tu edición en la lista de abajo.');
      setGuide('ask');
      setScan('ask');
      chime([440]);
    }
    return;
  }
  auto.pending = '';
  auto.lastName = name;
  auto.hitSig = sig;
  settle(sig, 3000);
  accept(hit, canvas);
}

function accept(hit, canvas, keepResults) {
  const key = keyOf(hit.card);
  showLock(hit.rect || null, '', 'ok');
  setScan('hit');
  if (key === auto.lastKey) return; // la misma carta sigue bajo la cámara
  auto.lastKey = key;
  showSeen(canvas);
  if (!keepResults) $('#results').replaceChildren();
  chime([880]);
  propose(hit);
}

// Se mira una huella diminuta de la imagen varias veces por segundo y solo se
// lee cuando se queda quieta y no es la escena ya resuelta. Con el móvil en la
// mano nunca está quieta del todo: entonces se lee igualmente cada medio segundo.
async function autoLoop() {
  if (auto.running) return;
  auto.running = true;
  while (scanner.active && settings.auto) {
    if (sheet.open || manualBusy || document.hidden || auto.confirm) { await sleep(200); continue; }
    const sig = scanner.signature();
    if (!sig) { await sleep(150); continue; }
    // Hasta que llegue el índice o el lector de texto no hay con qué reconocer.
    if (!indexReady(indexGames()) && !auto.engine) { await sleep(150); continue; }
    auto.still = sigDiff(sig, auto.prevSig) > MOVING ? 0 : auto.still + 1;
    auto.prevSig = sig;
    const now = performance.now();
    const ready = auto.still >= 1 || now - auto.lastRead > 350;
    const solved = auto.doneSig && now < auto.doneUntil && sigDiff(sig, auto.doneSig) < SAME;
    if (!ready || solved) { await sleep(60); continue; }
    try {
      await autoTick(sig);
    } catch (e) {
      scanStatus('El lector ha fallado: ' + e.message);
      await sleep(2000);
    }
    auto.lastRead = performance.now();
    auto.prevSig = null; // tras una lectura la imagen anterior ya es vieja
    auto.still = 1;
    await sleep(40);
  }
  auto.running = false;
  setScan('idle');
}

async function startAuto() {
  if (!scanner.active || !settings.auto) return;
  scanStatus('Preparando el escáner (la primera vez descarga el índice de cartas)…');
  setScan('read');
  // El índice de imágenes y el lector de texto se bajan a la vez; se empieza a
  // escanear con lo primero que llegue.
  const games = indexGames();
  const state = Object.fromEntries(games.map(g => [g, 'wait']));
  // Dice qué juegos se reconocen ya y cuáles siguen bajando.
  const report = () => {
    if (!scanner.active || !settings.auto || auto.confirm) return;
    const done = games.filter(g => state[g] === 'ok').map(g => INDEX_NAMES[g]);
    const left = games.filter(g => state[g] === 'wait').map(g => INDEX_NAMES[g]);
    if (!done.length && !auto.engine) return;
    scanStatus(left.length
      ? (done.length ? 'Listo para ' + done.join(' y ') + '. ' : '') + 'Cargando ' + left.join(' y ') + '…'
      : 'Pasa las cartas por el marco.');
  };
  // Uno detrás de otro: el primero (Pokémon en «Todos») queda listo cuanto antes.
  games.reduce((prev, g) => prev.then(() => loadIndex(g).then(() => { state[g] = 'ok'; }, () => { state[g] = 'fail'; }).then(report)), Promise.resolve());
  warmUp().then(() => { auto.engine = true; report(); }, e => { if (!indexReady(games)) scanStatus('No se pudo cargar el lector: ' + e.message); });
  autoLoop();
}

function stopCamera() {
  scanner.stop();
  $('#camStart').hidden = false;
  $('#scanBtn').disabled = true;
  showLive(null);
  showLock(null);
  setGuide('');
  setScan('idle');
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

function initScan() {
  renderGameChips();
  $('#pkLang').value = settings.pkLang;
  $('#pkLang').addEventListener('change', e => {
    settings.pkLang = e.target.value === 'en' ? 'en' : 'es';
    store.setSettings(settings);
  });

  $('#cur').value = settings.cur;
  $('#cur').addEventListener('change', e => {
    settings.cur = CURRENCIES.includes(e.target.value) ? e.target.value : 'EUR';
    store.setSettings(settings);
    renderSession();
    if ($('#q').value.trim() && $('#results').children.length) runSearch($('#q').value);
  });
  refreshRates().then(() => { renderSession(); if (currentTab === 'col') renderCollection(); });

  $('#autoScan').checked = settings.auto;
  $('#autoScan').addEventListener('change', e => {
    settings.auto = e.target.checked;
    store.setSettings(settings);
    if (settings.auto) startAuto();
    else { showLive(null); showLock(null); setGuide(''); setScan('idle'); scanStatus(''); }
  });

  $('#camBtn').addEventListener('click', async () => {
    try {
      // El sonido solo se puede activar desde un toque del usuario.
      if (!audio && (window.AudioContext || window.webkitAudioContext)) audio = new (window.AudioContext || window.webkitAudioContext)();
      await scanner.start();
      $('#camStart').hidden = true;
      $('#scanBtn').disabled = false;
      scanStatus('');
      // Pantalla encendida mientras se escanea con el móvil apoyado.
      if (navigator.wakeLock) navigator.wakeLock.request('screen').then(l => { wakeLock = l; }).catch(() => {});
      startAuto();
    } catch (e) {
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      scanStatus(denied
        ? 'Permiso de cámara denegado. Actívalo en el navegador o usa «Subir foto».'
        : 'No se pudo abrir la cámara (' + (e.message || e.name) + '). Usa «Subir foto».');
    }
  });

  $('#scanBtn').addEventListener('click', () => { if (scanner.active) doScan(scanner.capture()); });

  $('#fileInput').addEventListener('change', e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); doScan(cardFromImage(img)); };
    img.onerror = () => { URL.revokeObjectURL(url); scanStatus('No se pudo abrir esa imagen.'); };
    img.src = url;
  });

  $('#searchForm').addEventListener('submit', e => { e.preventDefault(); runSearch($('#q').value); });
  $('#addOwn').addEventListener('click', () => openCustom($('#q').value.trim()));
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopCamera(); });
}

/* ---------- colección ---------- */

let colFilter = 'all';

function updateCount() {
  const n = store.all().reduce((s, it) => s + it.qty, 0);
  $('#colCount').textContent = n ? String(n) : '';
}

function renderCollection() {
  updateCount();
  const all = store.all();
  chips($('#colChips'), [['all', 'Todas'], ['p', 'Pokémon'], ['m', 'Magic'], ['y', 'Yu-Gi-Oh!'], ['avail', 'Cambio / venta']], colFilter, v => {
    colFilter = v;
    renderCollection();
  });
  const q = norm($('#colFilter').value);
  const list = all.filter(it =>
    (colFilter === 'all' || (colFilter === 'avail' ? it.st > 0 : it.g === colFilter)) &&
    (!q || norm(it.name).includes(q) || norm(it.alt).includes(q) || norm(it.set).includes(q)));

  const count = all.reduce((s, it) => s + it.qty, 0);
  const value = all.reduce((s, it) => s + (priceVal(it) || 0) * it.qty, 0);
  const noPrice = all.filter(it => priceVal(it) == null).length;
  const graded = all.filter(it => gradeOf(it)).reduce((s, it) => s + it.qty, 0);
  $('#colSummary').replaceChildren(
    h('span', { class: 'muted small', text: 'Valor aproximado' }),
    h('strong', { text: formats[settings.cur].format(value) }),
    h('span', { class: 'muted small', text: [count + (count === 1 ? ' carta' : ' cartas'), all.length + ' distintas', graded > 0 && graded + (graded === 1 ? ' gradeada' : ' gradeadas'), noPrice > 0 && noPrice + ' sin precio'].filter(Boolean).join(' · ') }));

  const sort = $('#colSort').value;
  const val = it => priceVal(it) ?? -1;
  if (sort === 'new') list.sort((a, b) => b.ts - a.ts);
  else if (sort === 'price') list.sort((a, b) => val(b) - val(a));
  else if (sort === 'cheap') list.sort((a, b) => (priceVal(a) ?? Infinity) - (priceVal(b) ?? Infinity));
  else if (sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name, 'es'));
  else if (sort === 'qty') list.sort((a, b) => b.qty - a.qty);

  $('#colGrid').replaceChildren(...list.map(colTile));
  $('#colEmpty').hidden = list.length > 0;
  $('#colEmpty').textContent = all.length ? 'Ninguna carta coincide con el filtro.' : 'Todavía no hay cartas. Escanea la primera.';
}

// Carta de la colección con sus botones de una copia menos / una más.
function colTile(it) {
  const key = itemKey(it);
  const step = d => {
    const now = store.get(key);
    if (!now) return;
    if (now.qty + d < 1) {
      if (!confirm('¿Quitar «' + now.name + '» de tu colección?')) return;
      store.remove(key);
    } else {
      store.update(key, { ...now, qty: now.qty + d });
    }
    renderCollection();
  };
  return h('div', { class: 'cell' },
    tile(it, () => openSheet(it, 'edit')),
    h('div', { class: 'mini-step' },
      h('button', { type: 'button', 'aria-label': 'Una copia menos de ' + it.name, text: '−', onclick: () => step(-1) }),
      h('span', { text: '×' + it.qty }),
      h('button', { type: 'button', 'aria-label': 'Una copia más de ' + it.name, text: '+', onclick: () => step(1) })));
}

// Hoja de cálculo: una fila por entrada, con el valor en la moneda elegida.
function exportCsv() {
  const cell = v => { const t = v == null ? '' : String(v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const n2 = v => (v == null ? '' : (Math.round(v * 100) / 100).toFixed(2));
  const rows = [['Juego', 'Nombre', 'Nombre en inglés', 'Expansión', 'Número', 'Idioma', 'Cantidad', 'Estado', 'Gradeo', 'Valor unitario (' + settings.cur + ')', 'Valor total (' + settings.cur + ')', 'Origen del valor', 'Disponibilidad', 'Precio pedido (' + settings.cur + ')']];
  for (const it of store.all()) {
    const v = priceVal(it);
    rows.push([GAMES[it.g], it.name, it.alt, it.set, it.num, it.g === 'y' || isOwn(it) ? '' : it.lang.toUpperCase(), it.qty, it.cond, gradeOf(it),
      n2(v), n2(v == null ? null : v * it.qty), v == null ? '' : it.val != null ? 'A mano' : 'Mercado',
      STATUS[it.st], it.ask && it.st >= 2 ? n2(convert(it.ask, it.askCur || 'EUR', settings.cur)) : '']);
  }
  // Con la marca inicial, Excel abre bien las tildes.
  download('\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n'), 'text/csv;charset=utf-8', 'csv');
}

function download(text, type, ext) {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: 'coleccion-tcg-' + new Date().toISOString().slice(0, 10) + '.' + ext });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function refreshPrices() {
  const status = $('#colStatus');
  const btn = $('#refreshPrices');
  btn.disabled = true;
  status.textContent = 'Actualizando precios…';
  let updated = 0;
  const failed = [];
  for (const g of Object.keys(GAMES)) {
    const mine = store.all().filter(it => it.g === g && !isOwn(it)); // las escritas a mano no están en ninguna fuente
    if (!mine.length) continue;
    try {
      for (const fresh of await api.fetchByIds(g, mine)) {
        for (const it of store.all().filter(o => keyOf(o) === keyOf(fresh))) {
          it.eur = fresh.eur;
          it.usd = fresh.usd;
          if (!it.img) { it.img = fresh.img; it.imgLarge = fresh.imgLarge; }
          if (!it.set) it.set = fresh.set;
          updated++;
        }
      }
    } catch {
      failed.push(GAMES[g]);
    }
  }
  store.save();
  renderCollection();
  status.textContent = 'Precios actualizados en ' + updated + ' cartas.' + (failed.length ? ' Falló: ' + failed.join(', ') + '.' : '');
  btn.disabled = false;
}

function initCollection() {
  $('#colFilter').addEventListener('input', renderCollection);
  $('#colSort').addEventListener('change', renderCollection);
  $('#refreshPrices').addEventListener('click', refreshPrices);

  $('#exportBtn').addEventListener('click', () => download(JSON.stringify({ v: 1, items: store.all() }), 'application/json', 'json'));
  $('#csvBtn').addEventListener('click', exportCsv);
  $('#addOwnCol').addEventListener('click', () => openCustom());

  $('#importInput').addEventListener('change', async e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const status = $('#colStatus');
    try {
      if (file.size > 5_000_000) throw new Error('archivo demasiado grande');
      const data = JSON.parse(await file.text());
      const list = (Array.isArray(data) ? data : data && data.items) || [];
      const valid = list.map(sanitizeItem).filter(Boolean);
      if (!valid.length) throw new Error('no contiene cartas');
      if (!confirm('Se van a cargar ' + valid.length + ' cartas. Las que ya tengas se sustituyen por las de la copia. ¿Continuar?')) return;
      store.merge(valid);
      renderCollection();
      status.textContent = 'Copia cargada: ' + valid.length + ' cartas.';
    } catch (err) {
      status.textContent = 'No se pudo cargar la copia: ' + err.message + '.';
    }
  });
}

/* ---------- compartir ---------- */

function initShare() {
  const p = store.profile();
  $('#pName').value = p.name;
  $('#pContact').value = p.contact;
  const status = $('#shareStatus');

  $('#makeLink').addEventListener('click', async () => {
    const profile = { name: $('#pName').value.trim(), contact: $('#pContact').value.trim() };
    store.setProfile(profile);
    const items = store.all().filter(it => !$('#onlyAvail').checked || it.st > 0);
    $('#linkBox').hidden = true;
    if (!items.length) {
      status.textContent = store.all().length
        ? 'No tienes cartas marcadas para cambio o venta.'
        : 'Tu colección está vacía: escanea alguna carta primero.';
      return;
    }
    const url = location.origin + location.pathname + '#v=' + await encodeShare(
      { ...profile, cur: settings.cur },
      // Los precios pedidos viajan todos en la moneda elegida.
      items.map(it => ({
        ...it,
        ask: it.ask ? Math.round(convert(it.ask, it.askCur || 'EUR', settings.cur) * 100) / 100 : it.ask,
        val: it.val ? Math.round(convert(it.val, it.valCur || 'EUR', settings.cur) * 100) / 100 : it.val,
      })));
    $('#linkOut').value = url;
    $('#openLink').href = url;
    $('#nativeShare').hidden = !navigator.share;
    $('#linkBox').hidden = false;
    const notes = [items.length + ' cartas distintas en el enlace.'];
    if (['localhost', '127.0.0.1', ''].includes(location.hostname)) {
      notes.push('Ojo: ahora la web solo está en este ordenador, así que el enlace no se abre desde otros dispositivos hasta publicarla en internet.');
    }
    if (url.length > 8000) notes.push('El enlace es muy largo (' + url.length + ' caracteres) y algunas apps de mensajería pueden cortarlo; comparte solo las de cambio o venta para acortarlo.');
    status.textContent = notes.join(' ');
  });

  $('#copyLink').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#linkOut').value);
      toast('Enlace copiado');
    } catch {
      $('#linkOut').select();
      toast('Selecciónalo y cópialo a mano');
    }
  });

  $('#nativeShare').addEventListener('click', () => {
    navigator.share({ title: 'Mi inventario de cartas', url: $('#linkOut').value }).catch(() => {});
  });
}

/* ---------- inventario de otra persona ---------- */

let sharedFilter = 'all';
let sharedCards = [];

function renderShared() {
  chips($('#sharedChips'), [['all', 'Todas'], ['trade', 'Para cambio'], ['sale', 'En venta']], sharedFilter, v => {
    sharedFilter = v;
    renderShared();
  });
  const list = sharedCards.filter(c =>
    sharedFilter === 'all' || (sharedFilter === 'trade' ? c.st === 1 || c.st === 3 : c.st >= 2));
  $('#sharedGrid').replaceChildren(...list.map(c => tile(c, () => openSheet(c, 'view'))));
}

async function showShared(code) {
  const status = $('#sharedStatus');
  $('#tabs').hidden = true;
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== 'view-shared'; });
  let data;
  try {
    data = await decodeShare(code);
  } catch (e) {
    $('#sharedHead').replaceChildren(h('strong', { text: 'Este enlace no se puede abrir' }));
    status.textContent = 'El enlace está incompleto o dañado. Pide a quien te lo envió que lo copie entero.';
    return;
  }
  $('#topNote').textContent = 'Inventario compartido';
  $('#sharedHead').replaceChildren(
    h('strong', { text: 'Cartas de ' + (data.name || 'un coleccionista') }),
    data.contact && h('span', { text: 'Contacto: ' + data.contact }),
    h('span', { class: 'muted', text: data.items.reduce((s, it) => s + it.qty, 0) + ' cartas' }));
  status.textContent = 'Cargando ' + data.items.length + ' cartas…';

  const found = new Map();
  await Promise.all(Object.keys(GAMES).map(async g => {
    const refs = data.items.filter(it => it.g === g && !isOwn(it));
    try {
      for (const c of await api.fetchByIds(g, refs)) found.set(keyOf(c), c);
    } catch { /* se muestran como no encontradas */ }
  }));
  const blank = { alt: '', img: '', imgLarge: '', eur: null, usd: null, url: '' };
  sharedCards = data.items.map(it => ({
    ...(isOwn(it) ? { ...blank, g: it.g, id: it.id, lang: 'en', name: it.name, set: it.set, num: it.num }
      : found.get(keyOf(it)) || { ...blank, g: it.g, id: it.id, lang: it.lang, name: 'Carta no encontrada', set: it.id, num: '' }),
    qty: it.qty, st: it.st, ask: it.ask, askCur: it.askCur, cond: it.cond, gr: it.gr, gn: it.gn, val: it.val, valCur: it.valCur,
  }));
  const missing = data.items.filter(it => !isOwn(it) && !found.has(keyOf(it))).length;
  status.textContent = missing > 0 ? missing + ' cartas no se pudieron cargar.' : '';
  renderShared();
}

/* ---------- navegación ---------- */

let currentTab = 'scan';

function showTab(tab) {
  currentTab = tab;
  $('#tabs').hidden = false;
  $('#topNote').textContent = '';
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== 'view-' + tab; });
  document.querySelectorAll('#tabs button').forEach(b => {
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  if (tab !== 'scan') stopCamera();
  if (tab === 'col') renderCollection();
  if (tab === 'share') {
    const all = store.all();
    const avail = all.filter(it => it.st > 0).length;
    $('#shareCount').textContent = all.length
      ? all.length + ' cartas distintas en tu colección; ' + (avail ? avail + ' marcadas para cambio o venta.' : 'ninguna marcada para cambio o venta todavía.')
      : 'Tu colección está vacía: escanea alguna carta primero.';
  }
}

function route() {
  const m = location.hash.match(/^#v=(.+)$/);
  if (m) showShared(m[1]);
  else showTab(currentTab);
}

initScan();
initCollection();
initShare();
updateCount();
document.querySelectorAll('#tabs button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
window.addEventListener('hashchange', route);
route();

/* ---------- aviso de versión nueva ---------- */

// La app instalada no tiene botón de recargar y el navegador guarda la página
// unos minutos: se pregunta al servidor qué versión hay y se ofrece actualizar.
let updateSeen = 0;
async function checkUpdate() {
  if (performance.now() - updateSeen < 60000 && updateSeen) return;
  updateSeen = performance.now();
  try {
    const html = await (await fetch('./index.html?check=' + Date.now(), { cache: 'no-store' })).text();
    const m = html.match(/id="ver"[^>]*>v(\d+)</);
    const mine = Number($('#ver').dataset.v || $('#ver').textContent.replace(/\D/g, ''));
    if (!m || Number(m[1]) <= mine) return;
    const el = $('#ver');
    el.dataset.v = String(mine);
    el.textContent = 'Actualizar a v' + m[1];
    el.classList.add('update');
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.onclick = () => location.replace(location.pathname + '?u=' + m[1] + location.hash);
  } catch { /* sin conexión: se intenta la próxima vez */ }
}
checkUpdate();
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkUpdate(); });
