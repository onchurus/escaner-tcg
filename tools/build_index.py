"""Paso 3: calcula las huellas de cada imagen descargada y exporta el índice.

    python tools/build_index.py                 # calcula lo que falte
    python tools/build_index.py --export data   # y escribe el índice de la web
    python tools/build_index.py --find foto.jpg # busca una imagen en la base de datos

De cada imagen se guardan dos huellas:
  phash       hash perceptual de 64 bits (DCT): búsqueda rápida por distancia de Hamming.
  descriptor  8x11 celdas de color sin brillo medio: es la que usa el escáner web,
              más discriminante entre cartas con el mismo marco.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image
from tqdm import tqdm

from common import DEFAULT_DB, connect

GW, GH, BASE_W = 8, 11, 96  # deben coincidir con js/match.js

# Matriz de la transformada del coseno (DCT-II) de 32 puntos, para el pHash.
_N = 32
_DCT = np.cos(np.pi * (2 * np.arange(_N)[None, :] + 1) * np.arange(_N)[:, None] / (2 * _N))


def phash(img: Image.Image) -> str:
    g = np.asarray(img.convert("L").resize((_N, _N), Image.LANCZOS), np.float64)
    low = (_DCT @ g @ _DCT.T)[:8, :8]
    bits = (low > np.median(low.ravel()[1:])).ravel()  # sin el término de brillo medio
    return f"{int(''.join('1' if b else '0' for b in bits), 2):016x}"


def descriptor(img: Image.Image) -> np.ndarray:
    img = img.convert("RGB")
    h = max(8, round(BASE_W * img.height / img.width))
    a = np.asarray(img.resize((BASE_W, h), Image.BOX), np.float64)
    o = np.zeros((GH, GW, 3))
    for gy in range(GH):
        y0 = round(gy * h / GH)
        y1 = max(y0 + 1, round((gy + 1) * h / GH))
        for gx in range(GW):
            x0 = round(gx * BASE_W / GW)
            x1 = max(x0 + 1, round((gx + 1) * BASE_W / GW))
            o[gy, gx] = a[y0:y1, x0:x1].mean(axis=(0, 1))
    o -= o.mean(axis=(0, 1))
    n = np.sqrt((o ** 2).sum()) or 1.0
    return np.clip(np.round(o.reshape(-1) / n * 508), -127, 127).astype(np.int8)


def compute(con, redo=False):
    cond = "image_path IS NOT NULL" + ("" if redo else " AND (phash IS NULL OR descriptor IS NULL)")
    rows = con.execute(f"SELECT uid, image_path FROM cards WHERE {cond}").fetchall()
    if not rows:
        print("No hay huellas pendientes.")
        return
    batch, bad = [], 0
    for uid, path in tqdm(rows, desc="Huellas", unit="img"):
        try:
            with Image.open(path) as im:
                im.load()
                batch.append((phash(im), descriptor(im).tobytes(), uid))
        except Exception:
            bad += 1  # imagen dañada: se marca para volver a descargarla
            con.execute("UPDATE cards SET image_path = NULL WHERE uid = ?", (uid,))
        if len(batch) >= 1000:
            with con:
                con.executemany("UPDATE cards SET phash = ?, descriptor = ? WHERE uid = ?", batch)
            batch = []
    with con:
        con.executemany("UPDATE cards SET phash = ?, descriptor = ? WHERE uid = ?", batch)
    print(f"Huellas calculadas: {len(rows) - bad}. Imágenes ilegibles: {bad}.")


# ---------- exportación para la web ----------

def pack4(desc: np.ndarray) -> bytes:
    """4 bits por valor, dos por byte: el formato de data/*.idx."""
    q = np.clip(np.round(desc.astype(np.int16) / 8.0), -8, 7).astype(np.int16)
    return (((q[:, 0::2] & 15) << 4) | (q[:, 1::2] & 15)).astype(np.uint8).tobytes()


def tcgdex_route(url, lang):
    return url.replace(f"https://assets.tcgdex.net/{lang}/", "").replace("/low.webp", "")


def export(con, out: Path, force=False, only=None):
    out.mkdir(parents=True, exist_ok=True)
    base = "SELECT card_id, name, collector_number, image_url, art_id, descriptor FROM cards WHERE descriptor IS NOT NULL AND "
    plans = {
        "p": (base + "tcg = 'pokemon' AND language = 'en'", lambda r: [r[0], r[1], r[2], tcgdex_route(r[3], "en")]),
        "j": (base + "tcg = 'pokemon' AND language = 'ja'", lambda r: [r[0], r[1], r[2], tcgdex_route(r[3], "ja")]),
        # Yu-Gi-Oh!: [carta, nombre] y, en las ilustraciones alternativas, la imagen.
        "y": (base + "tcg = 'yugioh'",
              lambda r: [r[4] or r[0], r[1]] + ([r[0]] if r[4] and r[4] != r[0] else [])),
        # Magic: una carta por ilustración, en inglés.
        "m": (base + "tcg = 'mtg' AND language = 'en' ORDER BY art_id", lambda r: [r[0], r[1], r[2]]),
        # Magic en español: todas las ediciones, para acertar también la edición.
        # El cuarto dato es el nombre en inglés (misma edición y número), para
        # emparejarla con su gemela inglesa.
        "s": ("SELECT c.card_id, c.name, c.collector_number, c.image_url, c.art_id, c.descriptor, "
              "COALESCE((SELECT e.name FROM cards e WHERE e.tcg = 'mtg' AND e.language = 'en' "
              "AND e.set_code = c.set_code AND e.collector_number = c.collector_number LIMIT 1), '') "
              "FROM cards c WHERE c.descriptor IS NOT NULL AND c.tcg = 'mtg' AND c.language = 'es'",
              lambda r: [r[0], r[1], r[2], r[6]]),
    }
    for key, (sql, meta) in plans.items():
        if only and key not in only:
            continue
        rows = con.execute(sql).fetchall()
        if key == "m":
            seen, unique = set(), []
            for r in rows:
                art = r[4] or r[0]
                if art not in seen:
                    seen.add(art)
                    unique.append(r)
            rows = unique
        if not rows:
            print(f"  {key}: sin huellas, no se toca el índice existente")
            continue
        old = out / f"{key}.json"
        if old.exists() and not force:
            # Con las imágenes a medio descargar el índice saldría recortado.
            before = len(json.loads(old.read_text(encoding="utf-8")))
            if len(rows) < before * 0.9:
                print(f"  {key}: solo {len(rows)} cartas frente a las {before} del índice actual; "
                      "no se sobrescribe (usa --force si es lo que quieres)")
                continue
        desc = np.frombuffer(b"".join(r[5] for r in rows), np.int8).reshape(len(rows), GW * GH * 3)
        (out / f"{key}.idx").write_bytes(pack4(desc))
        (out / f"{key}.json").write_text(
            json.dumps([meta(r) for r in rows], ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print(f"  {key}: {len(rows)} cartas en {out / (key + '.idx')}")


# ---------- búsqueda por similitud ----------

def find(con, image: Path, top=5):
    with Image.open(image) as im:
        im.load()
        ph, d = int(phash(im), 16), descriptor(im).astype(np.float32)
    rows = con.execute("SELECT uid, name, phash, descriptor FROM cards WHERE descriptor IS NOT NULL").fetchall()
    if not rows:
        print("La base de datos no tiene huellas todavía.")
        return
    hashes = np.array([int(r[2], 16) for r in rows], np.uint64)
    hamming = np.array([bin(int(x)).count("1") for x in hashes ^ np.uint64(ph)])
    desc = np.frombuffer(b"".join(r[3] for r in rows), np.int8).reshape(len(rows), -1).astype(np.float32)
    cos = desc @ d / (np.linalg.norm(desc, axis=1) * np.linalg.norm(d) + 1e-9)
    print("Más parecidas por huella de color (coseno) | distancia pHash:")
    for i in np.argsort(-cos)[:top]:
        print(f"  {cos[i]:.3f} | {hamming[i]:2d}  {rows[i][0]}  {rows[i][1]}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--redo", action="store_true", help="recalcular también las huellas ya guardadas")
    ap.add_argument("--export", metavar="CARPETA", help="escribir el índice de la web (p, j, y, m, s) en esta carpeta")
    ap.add_argument("--only", nargs="+", metavar="CLAVE", help="exportar solo estos índices (p, j, y, m, s)")
    ap.add_argument("--force", action="store_true", help="exportar aunque salgan menos cartas que en el índice actual")
    ap.add_argument("--find", metavar="IMAGEN", help="buscar esta imagen en la base de datos")
    args = ap.parse_args()
    con = connect(args.db)
    if args.find:
        find(con, Path(args.find))
    else:
        compute(con, args.redo)
        if args.export:
            export(con, Path(args.export), args.force, args.only)
            from data_versions import write_versions
            write_versions(Path(args.export))  # la web solo vuelve a bajar lo que cambia
    con.close()


if __name__ == "__main__":
    main()
