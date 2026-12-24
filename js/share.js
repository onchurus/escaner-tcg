// Enlace compartido: la lista de cartas viaja comprimida dentro del propio enlace
// (#v=...), así que no hace falta servidor ni cuenta. Lo que llega de un enlace
// es dato ajeno: se valida todo antes de usarlo.

import { GAMES, COND, GRADERS, GRADES, pkLangOf, isOwn, gradeOf } from './store.js';

const MAX_ITEMS = 2000;
const MAX_BYTES = 2_000_000;

function toB64u(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64u(text) {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function pipe(bytes, transform) {
  const reader = new Blob([bytes]).stream().pipeThrough(transform).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) throw new Error('Enlace demasiado grande');
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

export async function encodeShare(profile, items) {
  const payload = {
    v: 1,
    n: profile.name || '',
    c: profile.contact || '',
    m: profile.cur || 'EUR', // moneda de los precios pedidos
    // Tercer dato: idioma en Pokémon; en Yu-Gi-Oh!, «código|rareza|ilustración».
    i: items.map(it => [...[it.g, it.id, it.g === 'p' ? pkLangOf(it.lang) : it.g === 'y' && (it.num || it.art) ? [it.num || '', it.rar || '', it.art || ''].join('|') : 0,
      it.qty, it.st, it.ask || 0, Math.max(0, COND.indexOf(it.cond))],
      // Solo si hacen falta: gradeo («PSA 10»), valor puesto a mano y, en las
      // cartas escritas a mano, sus datos.
      ...[gradeOf(it) || 0, it.val || 0, isOwn(it) ? [it.name || '', it.set || '', it.num || ''] : 0]
        .reduceRight((row, v) => (row.length || v ? [v, ...row] : row), [])]),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  if ('CompressionStream' in window) return 'z' + toB64u(await pipe(bytes, new CompressionStream('deflate-raw')));
  return 'r' + toB64u(bytes);
}

export async function decodeShare(code) {
  if (typeof code !== 'string' || code.length < 2 || code.length > 400_000 || !/^[zr][A-Za-z0-9_-]+$/.test(code)) {
    throw new Error('Enlace no válido');
  }
  let bytes = fromB64u(code.slice(1));
  if (code[0] === 'z') {
    if (!('DecompressionStream' in window)) throw new Error('Este navegador no puede abrir el enlace');
    bytes = await pipe(bytes, new DecompressionStream('deflate-raw'));
  }
  const p = JSON.parse(new TextDecoder().decode(bytes));
  if (!p || typeof p !== 'object' || !Array.isArray(p.i)) throw new Error('Enlace no válido');

  const cur = ['EUR', 'USD', 'MXN'].includes(p.m) ? p.m : 'EUR';
  const items = [];
  for (const row of p.i.slice(0, MAX_ITEMS)) {
    if (!Array.isArray(row)) continue;
    const [g, id, lang, qty, st, ask, cond, grade, val, own] = row;
    if (!Object.hasOwn(GAMES, g) || typeof id !== 'string' || !id || id.length > 64) continue;
    const mine = isOwn({ id }) && /^x-[a-z0-9]{1,20}$/.test(id) && Array.isArray(own);
    if (!mine && g === 'y' && !/^\d+$/.test(id)) continue;
    if (!mine && g === 'm' && !/^[0-9a-f-]{36}$/.test(id)) continue;
    const gp = typeof grade === 'string' ? grade.split(' ') : [];
    const graded = GRADERS.includes(gp[0]) && GRADES.includes(gp[1]);
    const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
    const ed = g === 'y' && typeof lang === 'string' && lang.length <= 80 ? lang.split('|') : [];
    items.push({
      g, id, lang: g === 'y' ? 'en' : pkLangOf(lang),
      num: mine ? text(own[2], 20) : (ed[0] || '').slice(0, 20), rar: (ed[1] || '').slice(0, 40), art: /^\d{1,12}$/.test(ed[2] || '') ? ed[2] : '',
      ...(mine ? { name: text(own[0], 120) || 'Carta', set: text(own[1], 120) } : {}),
      gr: graded ? gp[0] : '', gn: graded ? gp[1] : '',
      val: typeof val === 'number' && isFinite(val) && val > 0 && val < 1e7 ? Math.round(val * 100) / 100 : null,
      valCur: cur,
      qty: Math.min(999, Math.max(1, Math.floor(Number(qty)) || 1)),
      st: [0, 1, 2, 3].includes(st) ? st : 0,
      ask: typeof ask === 'number' && isFinite(ask) && ask > 0 && ask < 1e7 ? Math.round(ask * 100) / 100 : null,
      cond: COND[cond] || 'Near Mint',
      askCur: cur,
    });
  }
  return {
    name: typeof p.n === 'string' ? p.n.slice(0, 40) : '',
    contact: typeof p.c === 'string' ? p.c.slice(0, 120) : '',
    items,
  };
}
