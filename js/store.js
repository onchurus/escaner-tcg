// Colección guardada en este dispositivo (localStorage).

export const GAMES = { p: 'Pokémon', m: 'Magic', y: 'Yu-Gi-Oh!' };
export const COND = ['Mint', 'Near Mint', 'Excellent', 'Good', 'Light Played', 'Played', 'Poor'];
export const CURRENCIES = ['EUR', 'USD', 'MXN'];
export const STATUS = ['Solo colección', 'Para cambio', 'En venta', 'Cambio o venta'];
// Empresas de gradeo y notas posibles (de 10 a 1, con medios puntos).
export const GRADERS = ['PSA', 'BGS', 'CGC'];
export const GRADES = ['10', '9.5', '9', '8.5', '8', '7.5', '7', '6.5', '6', '5.5', '5', '4.5', '4', '3.5', '3', '2.5', '2', '1.5', '1'];
// Carta escrita a mano (no existe en las bases de datos): su id empieza por «x-».
export const isOwn = it => typeof it.id === 'string' && it.id.startsWith('x-');

const K_COL = 'tcg.collection.v1';
const K_PROFILE = 'tcg.profile.v1';
const K_SETTINGS = 'tcg.settings.v1';
const K_RATES = 'tcg.rates.v1';

// Idiomas de carta de Pokémon que se distinguen (cada uno tiene su ficha y su precio).
export const pkLangOf = l => (l === 'es' || l === 'ja' ? l : 'en');
// En Yu-Gi-Oh! cada edición (código y rareza) es una carta distinta y vale distinto.
export const keyOf = it => it.g + ':' + it.id + ':' + (it.g === 'p' ? pkLangOf(it.lang) : it.g === 'y' && it.num ? it.num + '/' + (it.rar || '') : '');

// Cada entrada de la colección es una carta en un estado concreto: dos copias
// de la misma carta con estados distintos son dos entradas. Lo mismo si una
// está gradeada (PSA 10) y otra no.
export const gradeOf = it => (GRADERS.includes(it.gr) && GRADES.includes(it.gn) ? it.gr + ' ' + it.gn : '');
export const itemKey = it => keyOf(it) + ':' + (COND.includes(it.cond) ? it.cond : 'Near Mint') + (gradeOf(it) ? ':' + gradeOf(it) : '');

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const https = v => (typeof v === 'string' && v.startsWith('https://') ? v.slice(0, 400) : '');
const num = v => (typeof v === 'number' && isFinite(v) && v > 0 && v < 1e7 ? Math.round(v * 100) / 100 : null);

// Valida y limpia un elemento (también los que llegan de una copia importada).
export function sanitizeItem(o) {
  if (!o || typeof o !== 'object' || !Object.hasOwn(GAMES, o.g)) return null;
  const id = str(o.id, 64);
  if (!id) return null;
  const qty = Math.min(999, Math.max(1, Math.floor(Number(o.qty)) || 1));
  const st = [0, 1, 2, 3].includes(o.st) ? o.st : 0;
  const graded = gradeOf(o) !== '';
  return {
    g: o.g, id, lang: str(o.lang, 5) || 'en',
    name: str(o.name, 120) || id, alt: str(o.alt, 120), set: str(o.set, 120), num: str(o.num, 20),
    rar: o.g === 'y' ? str(o.rar, 40) : '', art: o.g === 'y' && /^\d{1,12}$/.test(o.art) ? o.art : '', // edición e ilustración (Yu-Gi-Oh!)
    img: https(o.img), imgLarge: https(o.imgLarge), url: https(o.url),
    eur: num(o.eur), usd: num(o.usd),
    qty, cond: COND.includes(o.cond) ? o.cond : 'Near Mint', st, ask: num(o.ask),
    askCur: CURRENCIES.includes(o.askCur) ? o.askCur : 'EUR', // moneda en la que se escribió el precio pedido
    gr: graded ? o.gr : '', gn: graded ? o.gn : '', // gradeo de estas copias (empresa y nota)
    // Valor puesto a mano: sustituye al precio de mercado (que no existe para gradeadas).
    val: num(o.val), valCur: CURRENCIES.includes(o.valCur) ? o.valCur : 'EUR',
    ts: typeof o.ts === 'number' ? o.ts : Date.now(),
  };
}

function read(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false; // sin espacio o almacenamiento bloqueado
  }
}

let items = (Array.isArray(read(K_COL, [])) ? read(K_COL, []) : []).map(sanitizeItem).filter(Boolean);

export const store = {
  all: () => items,
  get: key => items.find(it => itemKey(it) === key),
  save: () => write(K_COL, items),

  // Añade; si ya estaba (misma carta y mismo estado), suma la cantidad.
  add(raw) {
    const it = sanitizeItem(raw);
    if (!it) return false;
    const prev = this.get(itemKey(it));
    if (prev) Object.assign(prev, it, { qty: Math.min(999, prev.qty + it.qty), ts: prev.ts });
    else items.unshift(it);
    return this.save();
  },

  // Cambia una entrada. Si al cambiar el estado coincide con otra entrada de la
  // misma carta, se juntan.
  update(key, raw) {
    const i = items.findIndex(it => itemKey(it) === key);
    const it = sanitizeItem(raw);
    if (i < 0 || !it) return false;
    const twin = items.findIndex((o, j) => j !== i && itemKey(o) === itemKey(it));
    if (twin >= 0) {
      it.qty = Math.min(999, it.qty + items[twin].qty);
      items[i] = it;
      items.splice(twin, 1);
    } else {
      items[i] = it;
    }
    return this.save();
  },

  remove(key) {
    items = items.filter(it => itemKey(it) !== key);
    return this.save();
  },

  // Fusiona una copia importada: lo importado sustituye a lo que coincida.
  merge(list) {
    const incoming = list.map(sanitizeItem).filter(Boolean);
    const keys = new Set(incoming.map(itemKey));
    items = incoming.concat(items.filter(it => !keys.has(itemKey(it))));
    this.save();
    return incoming.length;
  },

  profile() {
    const p = read(K_PROFILE, {}) || {};
    return { name: str(p.name, 40), contact: str(p.contact, 120) };
  },
  setProfile(p) { write(K_PROFILE, { name: str(p.name, 40), contact: str(p.contact, 120) }); },

  settings() {
    const s = read(K_SETTINGS, {}) || {};
    return {
      game: ['auto', 'p', 'm', 'y'].includes(s.game) ? s.game : 'auto',
      pkLang: s.pkLang === 'en' ? 'en' : 'es',
      auto: s.auto !== false,
      cur: CURRENCIES.includes(s.cur) ? s.cur : 'EUR',
    };
  },
  setSettings(s) { write(K_SETTINGS, s); },

  // Tipos de cambio por euro: { USD, MXN, t (cuándo se consultaron) }.
  rates() {
    const r = read(K_RATES, {}) || {};
    const ok = v => typeof v === 'number' && v > 0 && v < 1e4;
    return ok(r.USD) && ok(r.MXN) ? { USD: r.USD, MXN: r.MXN, t: Number(r.t) || 0 } : null;
  },
  setRates(r) { write(K_RATES, r); },
};
