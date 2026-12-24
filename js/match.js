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
  for (let y = 0; y < h; y++) {
    let r = 0, g = 0, b = 0;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      r += d[i]; g += d[i + 1]; b += d[i + 2];
      const o = ((y + 1) * W1 + x + 1) * 3;
      const up = (y * W1 + x + 1) * 3;
      sum[o] = sum[up] + r; sum[o + 1] = sum[up + 1] + g; sum[o + 2] = sum[up + 2] + b;
    }
  }
  return { sum, w, h, W1 };
}

// Huella del rectángulo (x, y, rw, rh en fracciones 0..1 de la imagen).
function describe(I, x, y, rw, rh) {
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
