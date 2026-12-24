// Reconocimiento por imagen: compara lo que ve la cámara con las imágenes de las
// cartas candidatas. De cada imagen se saca una huella de 16×22 celdas de color
// (sin brillo medio ni contraste, para que no dependa de la luz) y se mide el
// parecido entre huellas. Como no se sabe con exactitud dónde está la carta en
// la foto, se prueban varias posiciones y tamaños y vale la mejor.

const GW = 16;
const GH = 22;
const BASE_W = 96; // la imagen se reduce a este ancho antes de promediar
const CARD_RATIO = 63 / 88;

// Imagen reducida + tabla de sumas acumuladas por canal: permite promediar
// cualquier rectángulo al instante.
function integral(source, sw, sh) {
  const w = BASE_W;
  const h = Math.max(8, Math.round((BASE_W * sh) / sw));
  let cur = source;
  let cw = sw;
  let ch = sh;
  // Se reduce a mitades para no perder detalle de golpe (evita ruido).
  while (cw / 2 >= w) {
    const c = document.createElement('canvas');
    c.width = Math.round(cw / 2);
    c.height = Math.round(ch / 2);
    c.getContext('2d').drawImage(cur, 0, 0, c.width, c.height);
    cur = c; cw = c.width; ch = c.height;
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(cur, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const W1 = w + 1;
  const sum = new Float64Array(W1 * (h + 1) * 3);
  const gray = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let r = 0, g = 0, b = 0;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      gray[y * w + x] = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
      r += d[i]; g += d[i + 1]; b += d[i + 2];
      const o = ((y + 1) * W1 + x + 1) * 3;
      const up = (y * W1 + x + 1) * 3;
      sum[o] = sum[up] + r; sum[o + 1] = sum[up + 1] + g; sum[o + 2] = sum[up + 2] + b;
    }
  }
  return { sum, w, h, W1, gray };
}

// Dónde está la carta en la imagen: se busca el rectángulo con proporción de
// carta cuyos cuatro lados caen sobre bordes marcados. Así da igual que la carta
// quede pequeña o descentrada. Devuelve hasta `max` rectángulos en fracciones.
function locate(I, max = 2) {
  const { w, h, gray } = I;
  const W1 = w + 1;
  // Sumas acumuladas del cambio horizontal (bordes verticales) y del vertical.
  const ex = new Float32Array(W1 * (h + 1));
  const ey = new Float32Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let rx = 0, ry = 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      rx += x > 0 && x < w - 1 ? Math.abs(gray[i + 1] - gray[i - 1]) : 0;
      ry += y > 0 && y < h - 1 ? Math.abs(gray[i + w] - gray[i - w]) : 0;
      ex[(y + 1) * W1 + x + 1] = ex[y * W1 + x + 1] + rx;
      ey[(y + 1) * W1 + x + 1] = ey[y * W1 + x + 1] + ry;
    }
  }
  const box = (T, x0, y0, x1, y1) => {
    x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(w, x1); y1 = Math.min(h, y1);
    if (x1 <= x0 || y1 <= y0) return 0;
    return (T[y1 * W1 + x1] - T[y0 * W1 + x1] - T[y1 * W1 + x0] + T[y0 * W1 + x0]) / ((x1 - x0) * (y1 - y0));
  };
  const found = [];
  for (let rh = Math.round(h * 0.32); rh <= h; rh += 2) {
    const rw = Math.round(rh * CARD_RATIO);
    if (rw > w) break;
    const my = Math.round(rh * 0.1), mx = Math.round(rw * 0.1);
    for (let y0 = 0; y0 + rh <= h; y0 += 2) {
      for (let x0 = 0; x0 + rw <= w; x0 += 2) {
        const x1 = x0 + rw, y1 = y0 + rh;
        const l = box(ex, x0 - 1, y0 + my, x0 + 2, y1 - my);
        if (l < 6) continue;
        const r = box(ex, x1 - 2, y0 + my, x1 + 1, y1 - my);
        if (r < 6) continue;
        const t = box(ey, x0 + mx, y0 - 1, x1 - mx, y0 + 2);
        const b = box(ey, x0 + mx, y1 - 2, x1 - mx, y1 + 1);
        // Tres lados claros bastan: uno puede quedar tapado o fuera de la imagen.
        const s = l + r + t + b - Math.min(l, r, t, b) + 2 * Math.min(l, r, t, b);
        if (Math.min(t, b) < 3) continue;
        // A igualdad de bordes gana el rectángulo mayor: el recuadro del dibujo
        // también tiene bordes marcados, pero la carta es lo de fuera.
        found.push({ s: s * (0.45 + 0.55 * (rh / h)), x0, y0, rw, rh });
      }
    }
  }
  found.sort((a, b) => b.s - a.s);
  const out = [];
  for (const f of found) {
    const far = out.every(o => Math.abs(o.x0 - f.x0) + Math.abs(o.y0 - f.y0) + Math.abs(o.rh - f.rh) > h * 0.12);
    if (far) out.push(f);
    if (out.length >= max) break;
  }
  return out.map(f => ({ x: f.x0 / w, y: f.y0 / h, w: f.rw / w, h: f.rh / h }));
}

// Huella del rectángulo (x, y, rw, rh en fracciones 0..1 de la imagen).
function describe(I, x, y, rw, rh, GW = 16, GH = 22) {
  const out = new Float32Array(GW * GH * 3);
  const { sum, w, h, W1 } = I;
  const clampX = v => Math.min(w, Math.max(0, Math.round(v)));
  const clampY = v => Math.min(h, Math.max(0, Math.round(v)));
  let k = 0;
  for (let gy = 0; gy < GH; gy++) {
    const y0 = clampY((y + (rh * gy) / GH) * h);
    const y1 = Math.max(y0 + 1, clampY((y + (rh * (gy + 1)) / GH) * h));
    for (let gx = 0; gx < GW; gx++) {
      const x0 = clampX((x + (rw * gx) / GW) * w);
      const x1 = Math.max(x0 + 1, clampX((x + (rw * (gx + 1)) / GW) * w));
      const yy1 = Math.min(h, y1);
      const xx1 = Math.min(w, x1);
      const a = (y0 * W1 + x0) * 3, b = (y0 * W1 + xx1) * 3, c = (yy1 * W1 + x0) * 3, e = (yy1 * W1 + xx1) * 3;
      const n = Math.max(1, (xx1 - x0) * (yy1 - y0));
      out[k++] = (sum[e] - sum[b] - sum[c] + sum[a]) / n;
      out[k++] = (sum[e + 1] - sum[b + 1] - sum[c + 1] + sum[a + 1]) / n;
      out[k++] = (sum[e + 2] - sum[b + 2] - sum[c + 2] + sum[a + 2]) / n;
    }
  }
  // Sin la media de cada canal y con longitud 1: el parecido es un coseno.
  const mean = [0, 0, 0];
  for (let i = 0; i < out.length; i++) mean[i % 3] += out[i];
  for (let ch = 0; ch < 3; ch++) mean[ch] /= GW * GH;
  let len = 0;
  for (let i = 0; i < out.length; i++) { out[i] -= mean[i % 3]; len += out[i] * out[i]; }
  len = Math.sqrt(len) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= len;
  return out;
}

const refs = new Map(); // url → Promise<Float32Array | null>

function refDescriptor(url) {
  if (!refs.has(url)) {
    refs.set(url, new Promise(resolve => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          resolve(describe(integral(img, img.naturalWidth, img.naturalHeight), 0, 0, 1, 1));
        } catch { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = url;
    }));
    if (refs.size > 1500) refs.delete(refs.keys().next().value);
  }
  return refs.get(url);
}

// Descarga por adelantado las huellas de unas cartas (mientras se hace otra cosa).
export function preload(cards) {
  return Promise.all(cards.map(c => (c.img ? refDescriptor(c.img) : null)));
}

// canvas: lo capturado. hints: rectángulos { x, y, w, h } (fracciones) donde se
// cree que está la carta. Devuelve las cartas ordenadas por parecido:
// [{ card, score, rect }], score de -1 a 1.
export async function matchCards(canvas, cards, hints) {
  const withImg = cards.filter(c => c.img);
  const descs = await preload(withImg);
  const I = integral(canvas, canvas.width, canvas.height);
  const aspect = canvas.width / canvas.height;

  const variants = [];
  for (const hint of hints) {
    for (const s of [0.88, 1, 1.13]) {
      const rh = hint.h * s;
      const rw = (rh * CARD_RATIO) / aspect;
      const cx = hint.x + hint.w / 2;
      const cy = hint.y + hint.h / 2;
      for (const dy of [-0.08, -0.04, 0, 0.04, 0.08]) {
        for (const dx of [-0.08, -0.04, 0, 0.04, 0.08]) {
          const x = cx - rw / 2 + dx * rw;
          const y = cy - rh / 2 + dy * rh;
          variants.push({ rect: { x, y, w: rw, h: rh }, d: describe(I, x, y, rw, rh) });
        }
      }
    }
  }

  const out = [];
  withImg.forEach((card, i) => {
    const ref = descs[i];
    if (!ref) return;
    let best = -2;
    let rect = null;
    for (const v of variants) {
      let dot = 0;
      for (let k = 0; k < ref.length; k++) dot += ref[k] * v.d[k];
      if (dot > best) { best = dot; rect = v.rect; }
    }
    out.push({ card, score: best, rect });
  });
  return out.sort((a, b) => b.score - a.score);
}

/* ---------- índice de todas las cartas ---------- */

// data/<juego>.bin: una huella pequeña (8×11 celdas, 264 bytes) por carta.
// data/<juego>.json: [[id, nombre, número, …], …] en el mismo orden.
const CW = 8;
const CH = 11;
const CLEN = CW * CH * 3;
// Celdas de la huella que caen sobre la ilustración de una carta de Pokémon.
const ART = [];
for (let gy = 1; gy <= 5; gy++) for (let gx = 1; gx <= 6; gx++) for (let ch = 0; ch < 3; ch++) ART.push((gy * CW + gx) * 3 + ch);

const indexes = {}; // juego → Promise<{ g, meta, data, n } | null>

// Los índices pesan varios megas y cambian poco: se guardan en el dispositivo y
// solo se vuelven a bajar cuando cambia su contenido. data/ver.json dice la
// versión de cada archivo; sin conexión vale la última lista conocida.
const K_VER = 'tcg.dataver.v1';
let versions = null;
function dataVersions() {
  if (!versions) {
    versions = fetch('data/ver.json', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
      .then(v => { try { localStorage.setItem(K_VER, JSON.stringify(v)); } catch { /* sin espacio */ } return v; })
      .catch(() => { try { return JSON.parse(localStorage.getItem(K_VER)) || {}; } catch { return {}; } });
  }
  return versions;
}

async function dataFile(file, kind) {
  const ver = (await dataVersions())[file];
  const url = 'data/' + file + (ver ? '?h=' + ver : '');
  let cache = null;
  try { cache = ver && self.caches ? await caches.open('tcg-data') : null; } catch { /* navegación privada */ }
  const kept = cache && (await cache.match(url).catch(() => null));
  if (kept) return kept[kind]();
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  if (cache) {
    const copy = r.clone();
    // Se guarda la nueva y se borran las versiones viejas del mismo archivo.
    cache.put(url, copy)
      .then(() => cache.keys())
      .then(keys => Promise.all(keys.filter(k => k.url.includes('/data/' + file) && !k.url.endsWith(url)).map(k => cache.delete(k))))
      .catch(() => {});
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }
  return r[kind]();
}

export function loadIndex(g) {
  if (!indexes[g]) {
    indexes[g] = Promise.all([dataFile(g + '.json', 'json'), dataFile(g + '.idx', 'arrayBuffer')]).then(([meta, buf]) => {
      // El archivo guarda 4 bits por valor (dos por byte) para pesar la mitad;
      // aquí se despliega y se anota la longitud de cada huella.
      const src = new Uint8Array(buf);
      const data = new Int8Array(src.length * 2);
      for (let i = 0; i < src.length; i++) {
        data[2 * i] = ((src[i] >> 4) ^ 8) - 8;
        data[2 * i + 1] = ((src[i] & 15) ^ 8) - 8;
      }
      const n = Math.min(meta.length, Math.floor(data.length / CLEN));
      const inv = new Float32Array(n);
      for (let c = 0; c < n; c++) {
        let len = 0;
        for (let k = c * CLEN, e = k + CLEN; k < e; k++) len += data[k] * data[k];
        inv[c] = 1 / (Math.sqrt(len) || 1);
      }
      // Longitud de la parte de la ilustración, para comparar solo esa zona.
      const invArt = new Float32Array(n);
      for (let c = 0; c < n; c++) {
        let len = 0;
        const o = c * CLEN;
        for (let j = 0; j < ART.length; j++) len += data[o + ART[j]] * data[o + ART[j]];
        invArt[c] = 1 / (Math.sqrt(len) || 1);
      }
      return { g, meta, data, n, inv, invArt, ready: true };
    });
    const mine = indexes[g];
    // Si falla, no se reintenta hasta pasado un minuto.
    mine.then(ix => { mine.value = ix; }, () => { setTimeout(() => { if (indexes[g] === mine) delete indexes[g]; }, 60000); });
  }
  return indexes[g];
}

/* ---------- nombres parecidos ---------- */

const flatName = t => String(t || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Nombres de las cartas de un índice, sin tildes ni signos → nombre tal cual.
function namesOf(ix) {
  if (!ix.names) {
    ix.names = new Map();
    for (const m of ix.meta) {
      // El índice de Magic en español guarda también el nombre en inglés.
      for (const name of ix.g === 's' ? [m[1], m[3]] : [m[1]]) {
        const k = flatName(name);
        if (k.length >= 3 && !ix.names.has(k)) ix.names.set(k, name);
      }
    }
  }
  return ix.names;
}

// Letras que hay que cambiar, quitar o poner para pasar de a a b; más de max → max + 1.
function editDistance(a, b, max) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      row.push(v);
      if (v < low) low = v;
    }
    if (low > max) return max + 1;
    prev = row;
  }
  return prev[b.length];
}

const nameCache = new Map();

// Nombres de carta conocidos que coinciden con el texto o se le parecen mucho
// (una letra mal leída cada cinco, como mucho tres). Devuelve los de menor
// distancia: [{ name, d }], d = 0 si el texto es un nombre exacto. Solo mira
// los índices ya descargados.
export function nameMatches(text, games) {
  const q = flatName(text);
  const ixs = ready(games);
  if (q.length < 5 || !ixs.length) return [];
  const key = ixs.map(ix => ix.g).join('') + '|' + q;
  if (nameCache.has(key)) return nameCache.get(key);
  const max = Math.min(3, Math.floor(q.length / 5));
  let found = [];
  for (const ix of ixs) {
    const names = namesOf(ix);
    if (names.has(q)) { found.push({ name: names.get(q), d: 0 }); continue; }
    for (const [k, name] of names) {
      if (Math.abs(k.length - q.length) > max) continue;
      const d = editDistance(q, k, max);
      if (d <= max) found.push({ name, d });
    }
  }
  found.sort((a, b) => a.d - b.d);
  const seen = new Set();
  found = found.filter(x => x.d === found[0].d && !seen.has(flatName(x.name)) && seen.add(flatName(x.name))).slice(0, 3);
  if (nameCache.size > 200) nameCache.clear();
  nameCache.set(key, found);
  return found;
}

// Índices ya descargados de estos juegos (los que falten se van bajando).
function ready(games) {
  return games.map(g => loadIndex(g).value).filter(Boolean);
}

export function indexReady(games) { return ready(games).length > 0; }

function rectsFor(hint, aspect, shifts) {
  const out = [];
  for (const s of [0.9, 1, 1.11]) {
    const rh = hint.h * s;
    const rw = (rh * CARD_RATIO) / aspect;
    const cx = hint.x + hint.w / 2;
    const cy = hint.y + hint.h / 2;
    for (const dy of shifts) for (const dx of shifts) out.push({ x: cx - rw / 2 + dx * rw, y: cy - rh / 2 + dy * rh, w: rw, h: rh });
  }
  return out;
}

function quant(d) {
  const q = new Int8Array(d.length);
  for (let i = 0; i < d.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round(d[i] * 508)));
  return q;
}

// Busca lo capturado entre todas las cartas de los juegos dados, sin leer texto.
// La carta puede llenar el marco o quedar más pequeña en el centro: se prueban
// varios tamaños. Devuelve hasta `keep` candidatas [{ g, meta, score, rect }].
export function locateCard(canvas) { return locate(integral(canvas, canvas.width, canvas.height), 3); }

export function findCards(canvas, games, keep = 8) {
  const ixs = ready(games);
  if (!ixs.length) return [];
  const I = integral(canvas, canvas.width, canvas.height);
  const aspect = canvas.width / canvas.height;
  // Posiciones por defecto: la carta llenando el marco o algo más pequeña.
  const gd = canvas.guide || { x: 0, y: 0, w: 1, h: 1 };
  const centred = hs => hs.map(hh => ({ x: gd.x, y: gd.y + (gd.h * (1 - hh)) / 2, w: gd.w, h: gd.h * hh }));
  // Un rectángulo que se sale de la imagen da una huella sin sentido.
  const inside = r => r.x > -0.03 && r.y > -0.03 && r.x + r.w < 1.03 && r.y + r.h < 1.03;
  const seen = locate(I);
  // Un borde negro sobre fondo oscuro no se ve: se prueba también el rectángulo
  // algo mayor, por si lo localizado era el marco interior de la carta.
  const grow = (r, k) => ({ x: r.x - (r.w * (k - 1)) / 2, y: r.y - (r.h * (k - 1)) / 2, w: r.w * k, h: r.h * k });
  const hints = seen.length ? [...seen, grow(seen[0], 1.1), ...centred(seen.length > 1 ? [1, 0.72] : [1, 0.86, 0.72])] : centred([1, 0.86, 0.72, 0.6]);
  const mk = rects => rects.filter(inside).map(rect => ({ rect, q: quant(describe(I, rect.x, rect.y, rect.w, rect.h, CW, CH)) }));

  // Pasada 1: pocas posiciones contra todas las cartas; se guardan las mejores.
  const coarse = mk(hints.map(hn => rectsFor(hn, aspect, [0])[1]));
  if (!coarse.length) return [];
  const pool = [];
  for (const ix of ixs) {
    const { data, n, inv } = ix;
    const best = new Float32Array(n);
    for (let c = 0; c < n; c++) {
      const o = c * CLEN;
      let top = -1e9;
      for (let v = 0; v < coarse.length; v++) {
        const q = coarse[v].q;
        let dot = 0;
        for (let k = 0; k < CLEN; k++) dot += q[k] * data[o + k];
        if (dot > top) top = dot;
      }
      best[c] = top * inv[c];
    }
    const order = Array.from(best.keys()).sort((a, b) => best[b] - best[a]).slice(0, 250);
    for (const c of order) pool.push({ ix, c });
  }

  // Pasada 2: todas las posiciones, solo contra las mejores de la primera.
  const fine = mk(hints.flatMap(hn => rectsFor(hn, aspect, [-0.07, 0, 0.07])));
  const out = pool.map(({ ix, c }) => {
    const o = c * CLEN;
    let top = -1e9;
    let rect = null;
    for (const v of fine) {
      let dot = 0;
      for (let k = 0; k < CLEN; k++) dot += v.q[k] * ix.data[o + k];
      if (dot > top) { top = dot; rect = v.rect; }
    }
    return { g: ix.g, meta: ix.meta[c], score: (top * ix.inv[c]) / 508, rect };
  });
  return out.sort((a, b) => b.score - a.score).slice(0, keep);
}

// Busca solo por la ilustración. Sirve para cartas en otro idioma (japonés,
// coreano…): el texto cambia pero el dibujo es el de la edición del índice.
export function findByArt(canvas, games, keep = 6) {
  const ixs = ready(games);
  if (!ixs.length) return [];
  const I = integral(canvas, canvas.width, canvas.height);
  const seen = locate(I, 1);
  if (!seen.length) return [];
  const loc = seen[0];
  const variants = [];
  for (const s of [0.94, 1, 1.06]) {
    for (const dy of [-0.03, 0, 0.03]) {
      for (const dx of [-0.03, 0, 0.03]) {
        const rect = { w: loc.w * s, h: loc.h * s };
        rect.x = loc.x + loc.w / 2 - rect.w / 2 + dx * loc.w;
        rect.y = loc.y + loc.h / 2 - rect.h / 2 + dy * loc.h;
        const d = describe(I, rect.x, rect.y, rect.w, rect.h, CW, CH);
        const q = new Float32Array(ART.length);
        let len = 0;
        for (let j = 0; j < ART.length; j++) { q[j] = d[ART[j]]; len += q[j] * q[j]; }
        len = Math.sqrt(len) || 1;
        for (let j = 0; j < q.length; j++) q[j] /= len;
        variants.push({ rect, q });
      }
    }
  }
  const out = [];
  for (const ix of ixs) {
    const { data, n, invArt } = ix;
    for (let c = 0; c < n; c++) {
      const o = c * CLEN;
      let top = -9;
      let rect = null;
      for (const v of variants) {
        let dot = 0;
        for (let j = 0; j < ART.length; j++) dot += v.q[j] * data[o + ART[j]];
        if (dot > top) { top = dot; rect = v.rect; }
      }
      const score = top * invArt[c];
      if (score > 0.6) out.push({ g: ix.g, meta: ix.meta[c], score, rect });
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, keep);
}
