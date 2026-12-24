// Búsqueda y precios en las bases de datos públicas de cada juego.
// Carta normalizada: { g, id, lang, name, alt, set, num, img, imgLarge, eur, usd, url, brief }
//   g: 'p' Pokémon (TCGdex) · 'm' Magic (Scryfall) · 'y' Yu-Gi-Oh! (YGOPRODeck)

const SCRYFALL = 'https://api.scryfall.com/';
const TCGDEX = 'https://api.tcgdex.net/v2/';
const YGO = 'https://db.ygoprodeck.com/api/v7/cardinfo.php';
// Imágenes de cartas japonesas de Pokémon que TCGdex no tiene (Limitless TCG).
const JA_IMG = 'https://limitlesstcg.nyc3.cdn.digitaloceanspaces.com/tpc/';
const JA_SET = { BW8a: 'BW8f', 'SV-P': 'SVP', 'M-P': 'MP' };

// path: «SET/SET_número», como lo guarda el índice japonés.
export const jaImage = (path, size = 'SM') => JA_IMG + path + '_R_JP_' + size + '.png';

async function getJSON(url, opt) {
  const r = await fetch(url, opt);
  if (!r.ok) {
    const e = new Error('HTTP ' + r.status);
    e.status = r.status;
    throw e;
  }
  return r.json();
}

function price(v) {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return typeof n === 'number' && isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

export function words(text) {
  return (String(text).normalize('NFC').match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).slice(0, 8);
}

async function pool(list, n, fn) {
  const out = new Array(list.length).fill(null);
  let i = 0;
  const run = async () => {
    while (i < list.length) {
      const k = i++;
      try { out[k] = await fn(list[k]); } catch { out[k] = null; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, run));
  return out;
}

/* ---------- Magic: Scryfall ---------- */

function mtgCard(c) {
  const face = c.image_uris || (c.card_faces && c.card_faces[0] && c.card_faces[0].image_uris) || {};
  const p = c.prices || {};
  return {
    g: 'm', id: c.id, lang: c.lang || 'en',
    name: c.printed_name || c.name, alt: c.printed_name ? c.name : '',
    set: c.set_name || '', num: c.collector_number || '',
    img: face.small || '', imgLarge: face.normal || '',
    eur: price(p.eur) ?? price(p.eur_foil), usd: price(p.usd) ?? price(p.usd_foil),
    url: c.scryfall_uri || '',
    setCode: c.set || '',
  };
}

// Scryfall solo da precio a la impresión en inglés. A las cartas en otro idioma
// sin precio se les pone el de la misma edición y número en inglés, como referencia.
async function mtgFillPrices(cards) {
  const need = cards.filter(c => c.lang !== 'en' && c.eur == null && c.usd == null && c.setCode && c.num);
  for (let i = 0; i < need.length; i += 75) {
    const part = need.slice(i, i + 75);
    try {
      const d = await getJSON(SCRYFALL + 'cards/collection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifiers: part.map(c => ({ set: c.setCode, collector_number: c.num })) }),
      });
      const en = new Map(d.data.map(c => [c.set + '/' + c.collector_number, mtgCard(c)]));
      for (const c of part) {
        const e = en.get(c.setCode + '/' + c.num);
        if (e) { c.eur = e.eur; c.usd = e.usd; }
      }
    } catch { /* sin precio de referencia: se queda sin precio */ }
  }
  return cards;
}

async function mtgQuery(q, extra = '') {
  const url = SCRYFALL + 'cards/search?unique=prints&order=released&dir=desc&q=' + encodeURIComponent(q) + extra;
  try {
    const d = await getJSON(url);
    return d.data.slice(0, 40).map(mtgCard);
  } catch (e) {
    if (e.status === 404) return [];
    throw e;
  }
}

async function mtgSearch(text) {
  const q = words(text).map(w => '"' + w + '"').join(' ');
  if (!q) return [];
  // Nombre en inglés y nombre impreso en español, a la vez.
  const [en, es] = await Promise.all([mtgQuery(q), mtgQuery(q + ' lang:es').catch(() => [])]);
  const seen = new Set(es.map(c => c.id));
  let res = es.concat(en.filter(c => !seen.has(c.id)));
  if (!res.length) res = await mtgQuery(q, '&include_multilingual=true');
  if (!res.length) {
    // Último intento: nombre aproximado (tolera letras mal leídas).
    try {
      const c = await getJSON(SCRYFALL + 'cards/named?fuzzy=' + encodeURIComponent(words(text).join(' ')));
      res = await mtgQuery('!"' + c.name.replace(/"/g, '') + '"');
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  return mtgFillPrices(res);
}

async function mtgByIds(refs) {
  const out = [];
  for (let i = 0; i < refs.length; i += 75) {
    const identifiers = refs.slice(i, i + 75).map(r => ({ id: r.id }));
    const d = await getJSON(SCRYFALL + 'cards/collection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers }),
    });
    out.push(...d.data.map(mtgCard));
  }
  return mtgFillPrices(out);
}

/* ---------- Pokémon: TCGdex ---------- */

// TCGdex también lista Pokémon TCG Pocket (cartas digitales): se descartan.
const POCKET = /^(P-[A-Z]|[A-Z]\d[a-z]?)-/;

function pkBrief(c, lang) {
  return {
    // La lista no trae el nombre de la expansión: se muestra su código hasta abrir la ficha.
    g: 'p', id: c.id, lang, name: c.name || '', alt: '',
    set: String(c.id).includes('-') ? String(c.id).slice(0, String(c.id).lastIndexOf('-')).toUpperCase() : '',
    num: c.localId || '',
    img: c.image ? c.image + '/low.webp' : '', imgLarge: c.image ? c.image + '/high.webp' : '',
    eur: null, usd: null, url: '', brief: true,
  };
}

function pkFull(c, lang) {
  const card = pkBrief(c, lang);
  card.brief = false;
  // Japonesa sin imagen en TCGdex: se supone la de Limitless por set y número
  // (guess: puede no existir; quien la muestra lo comprueba).
  if (!card.img && lang === 'ja' && c.set && c.set.id && /^\d+$/.test(c.localId || '')) {
    const s = JA_SET[c.set.id] || c.set.id;
    const path = s + '/' + s + '_' + Number(c.localId);
    card.img = jaImage(path);
    card.imgLarge = jaImage(path, 'LG');
    card.guess = true;
  }
  card.set = (c.set && c.set.name) || '';
  const total = c.set && c.set.cardCount && c.set.cardCount.official;
  if (total) { card.num = card.num + '/' + total; card.total = total; }
  const pr = c.pricing || {};
  if (pr.cardmarket) card.eur = price(pr.cardmarket.trend) ?? price(pr.cardmarket.avg);
  if (pr.tcgplayer) {
    for (const v of Object.values(pr.tcgplayer)) {
      if (v && typeof v === 'object' && price(v.marketPrice) != null) { card.usd = price(v.marketPrice); break; }
    }
  }
  return card;
}

async function pkSearchLang(text, lang) {
  const q = words(text).join(' ');
  if (!q) return [];
  // Página grande: un nombre como «Pikachu» tiene más de cien ediciones y la
  // que se busca por número tiene que venir en la lista.
  const url = TCGDEX + lang + '/cards?name=' + encodeURIComponent(q) + '&pagination:itemsPerPage=250';
  const d = await getJSON(url);
  return (Array.isArray(d) ? d : []).filter(c => !POCKET.test(c.id)).map(c => pkBrief(c, lang));
}

async function pkSearch(text, lang) {
  let res = await pkSearchLang(text, lang);
  if (!res.length) res = await pkSearchLang(text, lang === 'es' ? 'en' : 'es');
  return res;
}

export async function pkDetail(id, lang) {
  const l = lang === 'es' || lang === 'ja' ? lang : 'en';
  const c = await getJSON(TCGDEX + l + '/cards/' + encodeURIComponent(id));
  return pkFull(c, l);
}

/* ---------- Yu-Gi-Oh!: YGOPRODeck ---------- */

// Una carta sale en muchas ediciones y cada una vale distinto. La carta trae la
// lista (sets) y, mientras no se elige una, el precio general de la carta, que
// es el de sus ediciones baratas. ref: { art, num, rar } elige ilustración y edición.
function ygoCard(c, ref = {}, auto = false) {
  const ims = c.card_images || [];
  const im = ims.find(i => String(i.id) === String(ref.art)) || ims[0] || {};
  const p = (c.card_prices && c.card_prices[0]) || {};
  const seen = new Set();
  const sets = (c.card_sets || [])
    .map(s => ({ code: String(s.set_code || ''), name: s.set_name || '', rar: s.set_rarity || '', usd: price(s.set_price) }))
    .filter(s => s.code && !seen.has(s.code + '|' + s.rar) && seen.add(s.code + '|' + s.rar));
  const base = { set: sets.length > 1 ? 'Edición sin elegir' : c.humanReadableCardType || c.type || '', eur: price(p.cardmarket_price), usd: price(p.tcgplayer_price) };
  const card = {
    g: 'y', id: String(ref.id || c.id), lang: 'en', name: c.name || '', alt: '',
    set: base.set, num: '', rar: '', art: ref.art && String(im.id) === String(ref.art) ? String(ref.art) : '',
    img: im.image_url_small || '', imgLarge: im.image_url || '',
    eur: base.eur, usd: base.usd,
    url: c.ygoprodeck_url || '', sets, base,
  };
  const chosen = ref.num
    ? sets.find(s => s.code === ref.num && s.rar === (ref.rar || '')) || sets.find(s => s.code === ref.num)
    : auto && sets.length === 1 ? sets[0] : null;
  return chosen ? ygoEdition(card, chosen) : card;
}

// La misma carta en la edición s (una de card.sets), o sin edición si s falta.
export function ygoEdition(card, s) {
  const base = card.base || { set: '', eur: card.eur, usd: card.usd };
  if (!s) return { ...card, set: base.set, num: '', rar: '', eur: base.eur, usd: base.usd };
  // El precio de una edición viene solo en dólares (TCGplayer).
  return { ...card, set: [s.name, s.rar].filter(Boolean).join(' · '), num: s.code, rar: s.rar, eur: null, usd: s.usd };
}

// Edición que corresponde al código impreso en la carta («MAGO-EN002»), leído
// con posibles confusiones entre O y 0. Si el código exacto no está en la lista
// (solo trae los ingleses), vale el de otra región: «LDK2-SPK01» es «LDK2-ENK01».
// Con varias rarezas del mismo código, la más barata.
export function ygoSetByCode(card, text) {
  const flat = t => String(t).toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1');
  const m = flat(text).match(/([A-Z0-9]{2,5})\s*-\s*([A-Z0-9]{3,5})(?![A-Z0-9])/);
  if (!m || !card.sets) return null;
  const parts = card.sets.map(s => ({ s, k: flat(s.code).match(/^([A-Z0-9]+)-([A-Z0-9]+)$/) })).filter(x => x.k && x.k[1] === m[1]);
  const cheapest = list => list.map(x => x.s).sort((a, b) => (a.usd ?? 1e9) - (b.usd ?? 1e9))[0] || null;
  return cheapest(parts.filter(x => x.k[2] === m[2])) || cheapest(parts.filter(x => x.k[2].slice(-3) === m[2].slice(-3)));
}

async function ygoRaw(params) {
  try {
    return (await getJSON(YGO + '?' + params)).data || [];
  } catch (e) {
    if (e.status === 400) return []; // "sin resultados" en esta API
    throw e;
  }
}

async function ygoQuery(params) {
  try {
    const d = await getJSON(YGO + '?' + params);
    return (d.data || []).map(c => ygoCard(c, {}, true));
  } catch (e) {
    if (e.status === 400) return []; // "sin resultados" en esta API
    throw e;
  }
}

function ygoSearch(text) {
  const q = words(text).join(' ');
  if (!q) return Promise.resolve([]);
  return ygoQuery('fname=' + encodeURIComponent(q) + '&num=40&offset=0');
}

// Una carta por cada referencia distinta (misma carta en dos ediciones = dos).
async function ygoByIds(refs, auto) {
  // Pedida por el número de una ilustración alternativa, la API devuelve la
  // misma carta con esa imagen (y ese número como id).
  const ask = r => String(r.art || r.id);
  const ids = [...new Set(refs.map(ask))];
  const raw = new Map();
  for (let i = 0; i < ids.length; i += 40) {
    for (const c of await ygoRaw('id=' + encodeURIComponent(ids.slice(i, i + 40).join(',')))) raw.set(String(c.id), c);
  }
  const seen = new Set();
  const out = [];
  for (const r of refs) {
    const k = [r.id, r.num || '', r.rar || '', r.art || ''].join('|');
    if (seen.has(k) || !raw.has(ask(r))) continue;
    seen.add(k);
    out.push(ygoCard(raw.get(ask(r)), r, auto));
  }
  return out;
}

/* ---------- Interfaz común ---------- */

export function search(g, text, opts = {}) {
  if (g === 'm') return mtgSearch(text);
  if (g === 'p') return pkSearch(text, opts.pkLang || 'es');
  if (g === 'y') return ygoSearch(text);
  return Promise.resolve([]);
}

// refs: [{ id, lang }] → cartas completas (las que no existan se omiten).
// auto: en Yu-Gi-Oh!, si la carta solo tiene una edición, se da por elegida.
export async function fetchByIds(g, refs, auto = false) {
  if (!refs.length) return [];
  if (g === 'm') return mtgByIds(refs);
  if (g === 'y') return ygoByIds(refs, auto);
  if (g === 'p') return (await pool(refs, 6, r => pkDetail(r.id, r.lang))).filter(Boolean);
  return [];
}
