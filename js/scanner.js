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
const MAX_W = 900;          // ancho al que se reduce la carta antes de leer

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

  // Recorta del vídeo lo que cae dentro del marco guía (el vídeo usa object-fit: cover).
  capture() {
    const v = this.video;
    const box = v.getBoundingClientRect();
    const g = this.guide.getBoundingClientRect();
    const scale = Math.max(box.width / v.videoWidth, box.height / v.videoHeight);
    const offX = (v.videoWidth * scale - box.width) / 2;
    const offY = (v.videoHeight * scale - box.height) / 2;
    const sx = (g.left - box.left + offX) / scale;
    const sy = (g.top - box.top + offY) / scale;
    const sw = g.width / scale;
    const sh = g.height / scale;
    const c = document.createElement('canvas');
    c.width = Math.round(sw);
    c.height = Math.round(sh);
    c.getContext('2d').drawImage(v, sx, sy, sw, sh, 0, 0, c.width, c.height);
    return c;
  }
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

// Franja horizontal de la carta (y0..y1 en fracción de su alto), reducida a MAX_W.
function band(card, y0, y1) {
  const k = Math.min(1, MAX_W / card.width);
  const c = document.createElement('canvas');
  c.width = Math.round(card.width * k);
  c.height = Math.max(8, Math.round(card.height * (y1 - y0) * k));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(card, 0, card.height * y0, card.width, card.height * (y1 - y0), 0, 0, c.width, c.height);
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

async function readLines(engine, canvas) {
  const res = await inTurn(() => engine.ocr(canvas));
  return (res.src || [])
    .filter(l => l.text && l.text.trim() && l.mean >= 0.6)
    .map(l => {
      // Caja: ↖ ↗ ↘ ↙. El alto es la longitud de sus lados cortos, no la altura
      // que ocupa en pantalla: una línea larga un poco inclinada (el móvil nunca
      // está del todo recto) ocuparía mucho alto y pasaría por texto grande.
      const [a, b, c, d] = l.box;
      const side = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
      return {
        text: l.text.trim(), conf: l.mean,
        x: Math.min(a[0], d[0]),
        cy: (a[1] + b[1] + c[1] + d[1]) / 4,
        h: (side(a, d) + side(b, c)) / 2,
      };
    });
}

// Rótulos que comparten la franja con el nombre y no forman parte de él.
const LABEL = /^(basic|b[aá]sico|stage|fase|hp|ps|pv|entrenador|trainer|partidario|supporter|objeto|item|estadio|stadium|energ[ií]a|energy|pok[eé]mon)$/iu;
const EVOLVES = /^(evolves|evoluciona)\b/iu;
const ES_HINT = /\b(b[aá]sico|fase|evoluciona|entrenador|partidario|objeto|estadio|ps)\b/iu;
const EN_HINT = /\b(basic|stage|evolves|trainer|supporter|item|stadium|hp)\b/iu;

function cleanName(text) {
  return text
    .split(/\s+/)
    .map(w => w.replace(/[^\p{L}\p{N}'’-]/gu, '').replace(/^[-'’]+|[-'’]+$/g, ''))
    .filter(w => w && !/^\D{0,2}\d+$/.test(w) && !LABEL.test(w.replace(/\d+$/, '')))
    .join(' ');
}

// El nombre es el texto más grande de la parte alta de la carta. A veces el
// detector lo parte en varias cajas (una por palabra): se unen las de la misma fila.
function pickName(lines) {
  const cands = lines
    .filter(l => !EVOLVES.test(l.text))
    .map(l => ({ ...l, name: cleanName(l.text) }))
    .filter(l => (l.name.match(/\p{L}/gu) || []).length >= 3);
  if (!cands.length) return '';
  const best = cands.reduce((a, b) => (b.h * b.conf > a.h * a.conf ? b : a));
  const row = cands.filter(l => Math.abs(l.cy - best.cy) < best.h * 0.6 && l.h > best.h * 0.6);
  return row.sort((a, b) => a.x - b.x).map(l => l.name).join(' ');
}

// Descarga y prepara el lector por adelantado (al abrir la cámara).
export function warmUp() { return getEngine(); }

// Nombre e idioma, leídos del 30 % superior (deja margen si la carta no está
// bien encajada en el marco). card: canvas con la carta encuadrada.
export async function readName(card) {
  const engine = await getEngine();
  const top = await readLines(engine, band(card, 0, 0.3));
  const all = top.map(l => l.text).join(' ');
  return { name: pickName(top), lang: ES_HINT.test(all) ? 'es' : EN_HINT.test(all) ? 'en' : '' };
}

// Número de coleccionista «057/124», leído del pie de la carta.
export async function readNumber(card) {
  try {
    const engine = await getEngine();
    const bottom = await readLines(engine, band(card, 0.84, 1));
    const m = bottom.map(l => l.text).join(' ').match(/(\d{1,3})\s*\/\s*(\d{2,3})/);
    if (m) return { num: String(parseInt(m[1], 10)), total: String(parseInt(m[2], 10)) };
  } catch { /* el número es solo una ayuda para afinar la edición */ }
  return { num: '', total: '' };
}

// Devuelve { name, lang, num, total }.
export async function readCard(card, onStatus) {
  if (onStatus) onStatus('Preparando el lector (la primera vez descarga unos 13 MB)…');
  await getEngine();
  if (onStatus) onStatus('Leyendo la carta…');
  const name = await readName(card);
  return { ...name, ...(await readNumber(card)) };
}
