"""Paso 1: descarga los catálogos y los guarda normalizados en SQLite.

    python tools/fetch_data.py                       # los tres juegos
    python tools/fetch_data.py --tcg pokemon yugioh  # solo algunos
    python tools/fetch_data.py --pokemon-langs en es ja

Fuentes (gratuitas, sin clave):
  Pokémon   TCGdex      https://api.tcgdex.net/v2/<idioma>/cards
  Magic     Scryfall    https://api.scryfall.com/bulk-data  (archivo default_cards)
  Yu-Gi-Oh! YGOPRODeck  https://db.ygoprodeck.com/api/v7/cardinfo.php
"""
from __future__ import annotations

import argparse
import gzip
import json
import re
import tempfile
from pathlib import Path

from tqdm import tqdm

from common import DEFAULT_DB, clean, connect, session

TCGDEX = "https://api.tcgdex.net/v2/{lang}/cards"
SCRYFALL_BULK = "https://api.scryfall.com/bulk-data"
YGOPRODECK = "https://db.ygoprodeck.com/api/v7/cardinfo.php"

# TCGdex también lista Pokémon TCG Pocket (cartas solo digitales): se descartan.
POCKET = re.compile(r"^(P-[A-Z]|[A-Z]\d[a-z]?)-")

UPSERT = """
INSERT INTO cards (uid, tcg, card_id, name, set_code, collector_number, language, image_url, art_id)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(uid) DO UPDATE SET
    name = excluded.name, set_code = excluded.set_code,
    collector_number = excluded.collector_number, art_id = excluded.art_id,
    -- si cambia la imagen, lo descargado y calculado deja de valer
    image_path = CASE WHEN image_url = excluded.image_url THEN image_path END,
    phash = CASE WHEN image_url = excluded.image_url THEN phash END,
    descriptor = CASE WHEN image_url = excluded.image_url THEN descriptor END,
    image_url = excluded.image_url
"""


def row(tcg, card_id, name, set_code, number, lang, image_url, art_id=""):
    card_id, lang = clean(card_id), clean(lang) or "en"
    return (f"{tcg}:{card_id}:{lang}", tcg, card_id, clean(name), clean(set_code),
            clean(number), lang, clean(image_url), clean(art_id))


def save(con, rows, label):
    rows = [r for r in rows if r[2] and r[3]]
    with con:
        con.executemany(UPSERT, rows)
    print(f"  {label}: {len(rows)} cartas guardadas")
    return len(rows)


# ---------- Pokémon ----------

def fetch_pokemon(con, http, langs, keep_pocket=False):
    total = 0
    for lang in langs:
        r = http.get(TCGDEX.format(lang=lang), timeout=120)
        r.raise_for_status()
        rows = []
        for c in tqdm(r.json(), desc=f"Pokémon [{lang}]", unit="carta"):
            cid = clean(c.get("id"))
            if not cid or (not keep_pocket and lang != "ja" and POCKET.match(cid)):
                continue
            image = c.get("image")
            rows.append(row(
                "pokemon", cid, c.get("name"),
                cid.rsplit("-", 1)[0] if "-" in cid else "",
                c.get("localId"), lang,
                image + "/low.webp" if image else "",
            ))
        total += save(con, rows, f"Pokémon [{lang}]")
    return total


# ---------- Magic ----------

def download_stream(http, url, dest: Path, label):
    """Baja un archivo grande a disco por trozos, sin tenerlo entero en memoria."""
    with http.get(url, stream=True, timeout=120) as r:
        r.raise_for_status()
        size = int(r.headers.get("Content-Length") or 0) or None
        with open(dest, "wb") as f, tqdm(total=size, unit="B", unit_scale=True, desc=label) as bar:
            for chunk in r.iter_content(chunk_size=1 << 20):
                f.write(chunk)
                bar.update(len(chunk))


def iter_bulk(path: Path):
    """Recorre el archivo de Scryfall carta a carta. Va una carta por línea
    (JSONL, o el JSON antiguo con una carta por línea), así que no hace falta
    cargar el archivo completo (varios GB de memoria). Admite .gz."""
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as f:
        for line in f:
            line = line.strip().rstrip(",")
            if line.startswith("{"):
                try:
                    yield json.loads(line)
                except json.JSONDecodeError:
                    continue


def fetch_mtg(con, http, bulk_type="default_cards", paper_only=True, keep_file=None, langs=None):
    r = http.get(SCRYFALL_BULK, timeout=60)
    r.raise_for_status()
    entry = next((b for b in r.json()["data"] if b["type"] == bulk_type), None)
    if not entry:
        raise SystemExit(f"Scryfall no ofrece el archivo «{bulk_type}».")
    # Scryfall publica ahora JSONL comprimido; antes era un JSON sin comprimir.
    url = entry.get("jsonl_download_uri") or entry.get("download_uri")
    if not url:
        raise SystemExit("Scryfall no da la dirección de descarga del archivo.")
    suffix = ".jsonl.gz" if url.endswith(".gz") else ".json"
    tmp = Path(keep_file) if keep_file else Path(tempfile.gettempdir()) / f"scryfall-{bulk_type}{suffix}"
    download_stream(http, url, tmp, f"Magic ({bulk_type})")

    rows, total = [], 0
    for c in tqdm(iter_bulk(tmp), desc="Magic", unit="carta"):
        if paper_only and "paper" not in (c.get("games") or []):
            continue
        if langs and c.get("lang") not in langs:
            continue
        faces = c.get("card_faces") or []
        uris = c.get("image_uris") or (faces[0].get("image_uris") if faces else None) or {}
        # Sin escaneo propio Scryfall sirve un cartel de relleno: no vale como imagen.
        if c.get("image_status") in ("missing", "placeholder"):
            uris = {}
        art = c.get("illustration_id") or (faces[0].get("illustration_id") if faces else "") or ""
        rows.append(row(
            "mtg", c.get("id"), c.get("printed_name") or c.get("name"),
            c.get("set"), c.get("collector_number"), c.get("lang"),
            uris.get("small") or uris.get("normal") or "", art,
        ))
        if len(rows) >= 20000:
            with con:
                con.executemany(UPSERT, rows)
            total += len(rows)
            rows = []
    total += save(con, rows, "Magic (último lote)")
    print(f"  Magic: {total} cartas guardadas")
    if not keep_file:
        tmp.unlink(missing_ok=True)
    return total


# ---------- Yu-Gi-Oh! ----------

def fetch_yugioh(con, http):
    r = http.get(YGOPRODECK, timeout=180)
    r.raise_for_status()
    rows = []
    for c in tqdm(r.json()["data"], desc="Yu-Gi-Oh!", unit="carta"):
        images = c.get("card_images") or [{}]
        sets = c.get("card_sets") or [{}]
        code = clean(sets[0].get("set_code"))  # p. ej. «LOB-EN001»
        set_code, _, number = code.partition("-")
        # Una fila por ilustración: card_id es el de la imagen y art_id el de la
        # carta, así las ilustraciones alternativas también entran en el índice.
        for im in images:
            rows.append(row(
                "yugioh", im.get("id") or c.get("id"), c.get("name"), set_code, number, "en",
                im.get("image_url_small") or im.get("image_url") or "", c.get("id"),
            ))
    return save(con, rows, "Yu-Gi-Oh!")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--tcg", nargs="+", choices=["pokemon", "mtg", "yugioh"], default=["pokemon", "mtg", "yugioh"])
    ap.add_argument("--pokemon-langs", nargs="+", default=["en", "es", "ja"], help="idiomas de TCGdex")
    ap.add_argument("--mtg-bulk", default="default_cards", help="default_cards, oracle_cards, unique_artwork o all_cards")
    ap.add_argument("--mtg-langs", nargs="+", help="guardar solo estos idiomas de Magic (en, es…)")
    ap.add_argument("--mtg-digital", action="store_true", help="incluir también cartas solo digitales")
    ap.add_argument("--mtg-keep", help="guardar aquí el archivo de Scryfall en vez de borrarlo")
    args = ap.parse_args()

    con, http = connect(args.db), session()
    failed = []
    steps = {
        "pokemon": lambda: fetch_pokemon(con, http, args.pokemon_langs),
        "mtg": lambda: fetch_mtg(con, http, args.mtg_bulk, not args.mtg_digital, args.mtg_keep, args.mtg_langs),
        "yugioh": lambda: fetch_yugioh(con, http),
    }
    for tcg in args.tcg:
        try:
            steps[tcg]()
        except Exception as e:  # un juego caído no impide los demás
            failed.append(tcg)
            print(f"  ERROR en {tcg}: {e}")

    print("\nResumen de la base de datos:")
    for tcg, lang, n, img in con.execute(
            "SELECT tcg, language, COUNT(*), SUM(image_url <> '') FROM cards GROUP BY tcg, language ORDER BY tcg, COUNT(*) DESC"):
        print(f"  {tcg:8} {lang:6} {n:7} cartas, {img:7} con imagen")
    con.close()
    if failed:
        raise SystemExit("No se pudo descargar: " + ", ".join(failed))


if __name__ == "__main__":
    main()
