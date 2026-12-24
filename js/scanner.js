// Cámara y lectura del nombre y del número de la carta.
// El lector es PP-OCR (modelos de PaddleOCR) ejecutado en el propio dispositivo con
// onnxruntime-web: detecta y lee texto sobre ilustraciones, cosa que un OCR de
// documentos no consigue. Se descarga la primera vez que se escanea (~13 MB).

const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
const OCR_LIB = 'https://cdn.jsdelivr.net/npm/esearch-ocr@8.5.2/+esm';
const MODELS = 'https://huggingface.co/snowfluke/ppu-paddle-ocr-models/resolve/main/';
const DET = MODELS + 'detection/PP-OCRv5_mobile_det_infer.onnx';
const REC = MODELS + 'recognition/multi/latin/v5/latin_PP-OCRv5_mobile_rec_infer.onnx';
const DICT = MODELS + 'recognition/multi/latin/v5/ppocrv5_latin_dict.txt';

const CARD_RATIO = 63 / 88; // ancho / alto de una carta estándar
const NAME_W = 560;         // ancho al que se reduce la imagen para leer el nombre (rápido)
const NUM_W = 1100;         // ancho para leer el número de coleccionista (letra pequeña)

let enginePromise = null;

function getEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const [ort, lib, dictText] = await Promise.all([
        import(ORT + 'ort.wasm.min.mjs'),
        import(OCR_LIB),
        fetch(DICT).then(r => {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.text();
        }),
      ]);
      ort.env.wasm.wasmPaths = ORT;
      ort.env.wasm.numThreads = 1;
      // La librería cuenta el diccionario desde una posición más que este archivo:
      // sin quitar la primera línea, todas las letras salen desplazadas.
      const decodeDic = dictText.split('\n').slice(1).join('\n');
      return lib.init({
        ort,
        det: { input: DET },
        rec: { input: REC, decodeDic, optimize: { space: false } },
      });
    })();
    enginePromise.catch(() => { enginePromise = null; });
  }
  return enginePromise;
}

export class Scanner {
  constructor(video, guide) {
    this.video = video;
    this.guide = guide;
    this.stream = null;
  }

  get active() { return !!this.stream; }

  async start() {
    if (this.stream) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Este navegador no da acceso a la cámara (hace falta HTTPS)');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    this.video.srcObject = this.stream;
    await this.video.play();
  }

  stop() {
    if (!this.stream) return;
    this.stream.getTracks().forEach(t => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  // Huella diminuta del fotograma (en grises): sirve para saber si la imagen se
  // mueve o si es la misma escena de antes, sin gastar una lectura completa.
  signature() {
    const v = this.video;
    if (!v.videoWidth) return null;
    if (!this.tiny) {
      this.tiny = document.createElement('canvas');
      this.tiny.width = 24;
      this.tiny.height = 32;
    }
    const ctx = this.tiny.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(v, 0, 0, 24, 32);
    const d = ctx.getImageData(0, 0, 24, 32).data;
    const out = new Uint8Array(24 * 32);
    for (let i = 0; i < out.length; i++) out[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
    return out;
  }

  // Devuelve lo que cae dentro del marco guía (el vídeo usa object-fit: cover).
  // Primero se copia el fotograma entero y luego se recorta esa copia: en iPhone,
  // recortar directamente del vídeo devuelve una zona distinta de la que se ve.
  capture(wide = false) {
    const v = this.video;
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const k = Math.min(1, 1600 / Math.max(vw, vh));
    const full = document.createElement('canvas');
    full.width = Math.round(vw * k);
    full.height = Math.round(vh * k);
    full.getContext('2d').drawImage(v, 0, 0, full.width, full.height);

    const box = v.getBoundingClientRect();
    const g = this.guide.getBoundingClientRect();
    // Píxeles de pantalla por píxel de la copia.
    const scale = Math.max(box.width / full.width, box.height / full.height);
    const offX = (full.width * scale - box.width) / 2;
    const offY = (full.height * scale - box.height) / 2;
    const sx = (g.left - box.left + offX) / scale;
    const sy = (g.top - box.top + offY) / scale;
    const sw = g.width / scale;
    const sh = g.height / scale;
    if (wide) {
      // Toda la zona visible de la cámara; `guide` dice dónde cae el marco dentro.
      const vx = offX / scale, vy = offY / scale, vw = box.width / scale, vh = box.height / scale;
      const c = document.createElement('canvas');
      c.width = Math.round(vw);
      c.height = Math.round(vh);
      c.getContext('2d').drawImage(full, vx, vy, vw, vh, 0, 0, c.width, c.height);
      c.guide = { x: (sx - vx) / vw, y: (sy - vy) / vh, w: sw / vw, h: sh / vh };
      return c;
    }
    const c = document.createElement('canvas');
    c.width = Math.round(sw);
    c.height = Math.round(sh);
    c.getContext('2d').drawImage(full, sx, sy, sw, sh, 0, 0, c.width, c.height);
    return c;
  }
}

// Diferencia media (0..255) entre dos huellas.
export function sigDiff(a, b) {
  if (!a || !b) return 255;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

// Foto subida: se toma el mayor rectángulo con proporción de carta, centrado.
export function cardFromImage(img) {
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  let cw = w;
  let ch = w / CARD_RATIO;
  if (ch > h) { ch = h; cw = h * CARD_RATIO; }
  const c = document.createElement('canvas');
  c.width = Math.round(cw);
  c.height = Math.round(ch);
  c.getContext('2d').drawImage(img, (w - cw) / 2, (h - ch) / 2, cw, ch, 0, 0, c.width, c.height);
  return c;
}

// Copia de la imagen reducida a un ancho máximo.
function scaled(card, maxW) {
  const k = Math.min(1, maxW / card.width);
  const c = document.createElement('canvas');
  c.width = Math.round(card.width * k);
  c.height = Math.round(card.height * k);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(card, 0, 0, c.width, c.height);
  return c;
}

// El motor no admite dos lecturas a la vez (el escaneo automático y el manual
// pueden coincidir): se encadenan.
let queue = Promise.resolve();
function inTurn(job) {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
}

// Caja: ↖ ↗ ↘ ↙. El alto es la longitud de sus lados cortos, no la altura que
// ocupa en pantalla: una línea larga un poco inclinada (el móvil nunca está del
// todo recto) ocuparía mucho alto y pasaría por texto grande.
function geometry(box) {
  const [a, b, c, d] = box;
  const side = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  return {
    x: Math.min(a[0], d[0]),
    cy: (a[1] + b[1] + c[1] + d[1]) / 4,
    h: (side(a, d) + side(b, c)) / 2,
    w: (side(a, b) + side(d, c)) / 2,
  };
}

// Paso 1: dónde hay texto (rápido, una pasada sobre la imagen).
async function detect(engine, canvas) {
  const image = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  const found = await inTurn(() => engine.det(image));
  return found.map(d => ({ det: d, ...geometry(d.box) }));
}

// Paso 2: leer solo las cajas elegidas (lo lento es leer, no detectar).
async function recognize(engine, boxes) {
  if (!boxes.length) return [];
  const res = await inTurn(() => engine.rec(boxes.map(b => b.det)));
  return res
    .filter(l => l.text && l.text.trim() && l.mean >= 0.6)
    .map(l => ({ text: l.text.trim(), conf: l.mean, ...geometry(l.box) }));
}

// Rótulos que comparten la franja con el nombre y no forman parte de él.
const LABEL = /^(\p{L}?asic|b[aá]sico|stage\p{L}?|fase|hp|ps|pv|entrenador|trainer|partidario|supporter|objeto|item|estadio|stadium|energ[ií]a|energy|pok[eé]mon)$/iu;
const EVOLVES = /^(evolves|evoluciona)\b/iu;
const ES_HINT = /\b(b[aá]sico|fase|evoluciona|entrenador|partidario|objeto|estadio|ps)\b/iu;
const EN_HINT = /\b(basic|stage|evolves|trainer|supporter|item|stadium|hp)\b/iu;

function cleanName(text) {
  return text
    .split(/\s+/)
    .map(w => w.replace(/[^\p{L}\p{N}'’-]/gu, '').replace(/^[-'’]+|[-'’]+$/g, ''))
    .filter(w => w && !/^\D{0,2}\d+$/.test(w) && !LABEL.test(w.replace(/\d+$/, '')))
    // «Gengarex350»: los PS a veces salen pegados al nombre.
    .map(w => ((w.match(/\p{L}/gu) || []).length >= 3 ? w.replace(/\d+$/, '') : w))
    .join(' ');
}

// Se lee la imagen entera, así da igual que la carta llene el marco o quede
// pequeña o descentrada. El nombre es, de los textos grandes, el que está más
// arriba: los ataques y el tipo tienen letra parecida pero van por debajo, y los
// rótulos y el texto de reglas son más pequeños. A veces el detector parte el
// nombre en varias cajas (una por palabra): se unen las de la misma fila.
function pickName(lines) {
  const cands = lines
    .filter(l => !EVOLVES.test(l.text))
    .map(l => ({ ...l, name: cleanName(l.text) }))
    .filter(l => (l.name.match(/\p{L}/gu) || []).length >= 3);
  if (!cands.length) return { name: '', box: null };
  const maxH = Math.max(...cands.map(l => l.h));
  const best = cands.filter(l => l.h >= maxH * 0.7).reduce((a, b) => (b.cy < a.cy ? b : a));
  const row = cands.filter(l => Math.abs(l.cy - best.cy) < best.h * 0.6 && l.h > best.h * 0.6);
  row.sort((a, b) => a.x - b.x);
  const x0 = row[0].x;
  const x1 = Math.max(...row.map(l => l.x + l.w));
  return { name: row.map(l => l.name).join(' '), box: { x: x0, y: best.cy - best.h / 2, w: x1 - x0, h: best.h } };
}

// Descarga y prepara el lector por adelantado (al abrir la cámara).
export function warmUp() { return getEngine(); }

// Nombre, idioma y dónde está el nombre (box, en fracciones 0..1 de la imagen,
// para dibujar el recuadro encima de la cámara). card: canvas con lo capturado (la carta puede no llenarlo).
// foot = altura (0..1) del texto más bajo: ahí está el pie de la carta.
export async function readName(card) {
  const engine = await getEngine();
  const small = scaled(card, NAME_W);
  const boxes = await detect(engine, small);
  if (!boxes.length) return { name: '', lang: '', foot: 1, box: null, span: null };
  const foot = Math.max(...boxes.map(b => b.cy)) / small.height;
  // Solo se leen las cajas que pueden ser el nombre: las grandes que están más
  // arriba, y lo que comparte fila con ellas (el rótulo «BASIC» delata el idioma).
  const wide = boxes.filter(b => b.w > b.h * 1.8);
  const top = (wide.length ? wide : boxes).slice().sort((a, b) => b.h - a.h).slice(0, 6);
  const chosen = boxes
    .filter(b => top.includes(b) || top.some(t => b.h >= t.h * 0.3 && Math.abs(t.cy - b.cy) < t.h * 0.7))
    .slice(0, 12);
  const lines = await recognize(engine, chosen);
  const all = lines.map(l => l.text).join(' ');
  const picked = pickName(lines);
  const b = picked.box;
  const box = b && { x: b.x / small.width, y: b.y / small.height, w: b.w / small.width, h: b.h / small.height };
  // span: de dónde a dónde llega el texto, a lo ancho (sirve para situar la carta).
  const span = { x0: Math.min(...boxes.map(q => q.x)) / small.width, x1: Math.max(...boxes.map(q => q.x + q.w)) / small.width };
  return { name: picked.name, lang: ES_HINT.test(all) ? 'es' : EN_HINT.test(all) ? 'en' : '', foot, box, span };
}

// Número de coleccionista «057/124». Va en letra pequeña: se lee con más
// resolución, pero solo la franja del pie para no tardar. Si hay varios textos
// con esa forma, vale el que está más abajo.
export async function readNumber(card, foot = 1) {
  try {
    const engine = await getEngine();
    const y0 = Math.max(0, foot - 0.14);
    const y1 = Math.min(1, foot + 0.04);
    const k = Math.min(1, NUM_W / card.width);
    const strip = document.createElement('canvas');
    strip.width = Math.round(card.width * k);
    strip.height = Math.max(8, Math.round(card.height * (y1 - y0) * k));
    strip.getContext('2d', { willReadFrequently: true })
      .drawImage(card, 0, card.height * y0, card.width, card.height * (y1 - y0), 0, 0, strip.width, strip.height);
    let found = null;
    for (const l of await recognize(engine, await detect(engine, strip))) {
      const m = l.text.match(/(\d{1,3})\s*\/\s*(\d{2,3})/);
      if (m && (!found || l.cy > found.cy)) found = { cy: l.cy, num: String(parseInt(m[1], 10)), total: String(parseInt(m[2], 10)) };
    }
    if (found) return { num: found.num, total: found.total };
  } catch { /* el número es solo una ayuda para afinar la edición */ }
  return { num: '', total: '' };
}

// Texto de un recorte pequeño (el código de edición de Yu-Gi-Oh!). strip:
// canvas ya recortado. Devuelve las líneas leídas unidas por espacios.
export async function readStrip(strip) {
  try {
    const engine = await getEngine();
    return (await recognize(engine, await detect(engine, strip))).map(l => l.text).join(' ');
  } catch { return ''; }
}

// Devuelve { name, lang, num, total }.
export async function readCard(card, onStatus) {
  if (onStatus) onStatus('Preparando el lector (la primera vez descarga unos 13 MB)…');
  await getEngine();
  if (onStatus) onStatus('Leyendo la carta…');
  const name = await readName(card);
  return { ...name, ...(await readNumber(card, name.foot)) };
}
