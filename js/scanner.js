// Cámara y lectura (OCR) del nombre y del número de la carta.
// El OCR es Tesseract.js, que se descarga de jsDelivr la primera vez que se escanea.

const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const CARD_RATIO = 63 / 88; // ancho / alto de una carta estándar

let workerPromise = null;
let onProgress = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('No se pudo descargar el lector de texto'));
    document.head.append(s);
  });
}

function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      if (!window.Tesseract) await loadScript(TESSERACT_URL);
      return window.Tesseract.createWorker(['eng', 'spa'], 1, {
        logger: m => { if (onProgress && m.status) onProgress(m); },
      });
    })();
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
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

// Franja de la carta, ampliada, en grises y con el contraste estirado.
function strip(card, x0, y0, x1, y1, targetW) {
  const sw = card.width * (x1 - x0);
  const sh = card.height * (y1 - y0);
  const k = targetW / sw;
  const c = document.createElement('canvas');
  c.width = Math.round(targetW);
  c.height = Math.max(1, Math.round(sh * k));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(card, card.width * x0, card.height * y0, sw, sh, 0, 0, c.width, c.height);
  const im = ctx.getImageData(0, 0, c.width, c.height);
  const d = im.data;
  let lo = 255;
  let hi = 0;
  for (let i = 0; i < d.length; i += 4) {
    const y = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    d[i] = y;
    if (y < lo) lo = y;
    if (y > hi) hi = y;
  }
  const range = Math.max(1, hi - lo);
  for (let i = 0; i < d.length; i += 4) {
    const y = ((d[i] - lo) * 255) / range;
    d[i] = d[i + 1] = d[i + 2] = y;
  }
  ctx.putImageData(im, 0, 0);
  return c;
}

const NOISE = /^(basic|b[aá]sico|stage|fase|hp|ps|pv)$/iu;
const SHORT_OK = /^(ex|gx|v|x|of|de|el|la|le|du|to|in|on|my|mr|dr|no|y)$/iu;
const MIN_CONF = 75;
// Líneas que no son el nombre: rótulo del tipo de carta y "Evoluciona de…".
const LABEL_LINE = /^(evolves from|evoluciona de)\b|^(entrenador|trainer|partidario|supporter|objeto|item|estadio|stadium|energ[ií]a|energy|\s)+$/iu;

function cleanWord(text) {
  const w = String(text).replace(/[^\p{L}\p{N}'’-]/gu, '').replace(/^[-'’]+|[-'’]+$/g, '');
  if (!w || /^\d+$/.test(w) || NOISE.test(w)) return '';
  const letters = (w.match(/\p{L}/gu) || []).length;
  return letters >= 3 || SHORT_OK.test(w) ? w : '';
}

// El nombre es el texto más grande de la franja superior: gana la línea cuyas
// palabras fiables son más altas. Lo demás (símbolos de coste, PS, "Evoluciona
// de…") suele leerse con poca confianza o en letra más pequeña.
function bestLine(data) {
  let best = '';
  let bestH = 0;
  for (const line of data.lines || []) {
    const good = (line.words || [])
      .filter(w => w.confidence >= MIN_CONF)
      .map(w => ({ text: cleanWord(w.text), h: w.bbox ? w.bbox.y1 - w.bbox.y0 : 1 }))
      .filter(w => w.text);
    if (!good.some(w => w.text.length >= 3)) continue;
    const joined = good.map(w => w.text).join(' ');
    if (LABEL_LINE.test(joined)) continue;
    const hs = good.filter(w => w.text.length >= 3).map(w => w.h).sort((a, b) => a - b);
    const median = hs[Math.floor(hs.length / 2)];
    if (median > bestH) { bestH = median; best = good.map(w => w.text).join(' '); }
  }
  return best;
}

// card: canvas con la carta encuadrada. Devuelve { name, num }.
export async function readCard(card, onStatus) {
  onProgress = m => {
    if (!onStatus) return;
    if (m.status.startsWith('loading') || m.status.startsWith('initializ')) onStatus('Preparando el lector (solo la primera vez)…');
  };
  const worker = await getWorker();
  if (onStatus) onStatus('Leyendo el nombre…');
  const top = await worker.recognize(strip(card, 0.04, 0.025, 0.96, 0.15, 1400));
  const name = bestLine(top.data);

  if (onStatus) onStatus('Leyendo el número…');
  let num = '';
  try {
    const bottom = await worker.recognize(strip(card, 0.02, 0.85, 0.98, 0.985, 1600));
    const m = String(bottom.data.text || '').match(/(\d{1,3})\s*\/\s*(\d{2,3})/);
    if (m) num = String(parseInt(m[1], 10));
  } catch { /* el número es solo una ayuda */ }
  return { name, num };
}
