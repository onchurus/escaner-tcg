"""Paso 2 (opcional): descarga las imágenes de las cartas del catálogo.

    python tools/download_images.py --tcg pokemon --lang ja
    python tools/download_images.py --tcg yugioh --concurrency 4
    python tools/download_images.py --limit 200          # prueba rápida

Se guardan en ./images/{tcg}/{set_code}/{card_id}.{ext} y la ruta queda en la
columna image_path. Es reanudable: lo ya descargado no se vuelve a pedir.

Ojo con el tamaño: el catálogo completo son más de 150.000 imágenes y varios GB.
"""
from __future__ import annotations

import argparse
import asyncio
from pathlib import Path
from urllib.parse import urlparse

import aiohttp
from tqdm import tqdm

from common import DEFAULT_DB, DEFAULT_IMAGES, USER_AGENT, connect, safe_name

# Peticiones simultáneas por servicio. YGOPRODeck pide ir despacio y no enlazar
# sus imágenes en caliente: por eso se bajan una vez y se usan en local.
HOST_LIMIT = {"images.ygoprodeck.com": 4, "cards.scryfall.io": 8, "assets.tcgdex.net": 16}
EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}


def target(images: Path, tcg, set_code, card_id, lang, url) -> Path:
    ext = Path(urlparse(url).path).suffix.lower()
    if ext not in EXTENSIONS:
        ext = ".jpg"
    # En Pokémon el mismo id existe en varios idiomas con imagen distinta.
    name = safe_name(card_id) + ("" if tcg != "pokemon" or lang == "en" else "." + safe_name(lang))
    return images / tcg / safe_name(set_code or "_") / (name + ext)


async def fetch(http, url, dest: Path, tries=4):
    for attempt in range(tries):
        try:
            async with http.get(url) as r:
                if r.status == 404:
                    return False
                if r.status in (429, 500, 502, 503, 504):
                    raise aiohttp.ClientResponseError(r.request_info, r.history, status=r.status)
                r.raise_for_status()
                data = await r.read()
            if len(data) < 200:
                raise ValueError("respuesta vacía")
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(dest.suffix + ".part")
            tmp.write_bytes(data)
            tmp.replace(dest)  # nunca queda un archivo a medias con el nombre final
            return True
        except (aiohttp.ClientError, asyncio.TimeoutError, ValueError):
            if attempt == tries - 1:
                return False
            await asyncio.sleep(1.5 * 2 ** attempt)
    return False


async def run(db, images: Path, tcgs, langs, limit, concurrency):
    con = connect(db)
    where, params = ["image_url <> ''", "image_path IS NULL"], []
    if tcgs:
        where.append("tcg IN (%s)" % ",".join("?" * len(tcgs)))
        params += tcgs
    if langs:
        where.append("language IN (%s)" % ",".join("?" * len(langs)))
        params += langs
    sql = "SELECT uid, tcg, set_code, card_id, language, image_url FROM cards WHERE " + " AND ".join(where)
    if limit:
        sql += f" LIMIT {int(limit)}"
    todo = con.execute(sql, params).fetchall()
    if not todo:
        print("No queda nada por descargar con ese filtro.")
        return

    general = asyncio.Semaphore(concurrency)
    per_host = {h: asyncio.Semaphore(min(n, concurrency)) for h, n in HOST_LIMIT.items()}
    done, ok, failed = [], 0, 0
    bar = tqdm(total=len(todo), desc="Imágenes", unit="img")

    async def work(http, uid, tcg, set_code, card_id, lang, url):
        nonlocal ok, failed
        dest = target(images, tcg, set_code, card_id, lang, url)
        host = per_host.get(urlparse(url).hostname, general)
        async with general, host:
            good = dest.exists() or await fetch(http, url, dest)
        if good:
            ok += 1
            done.append((str(dest.as_posix()), uid))
            if len(done) >= 500:  # se va guardando: una interrupción no pierde el avance
                batch = done[:]
                done.clear()
                with con:
                    con.executemany("UPDATE cards SET image_path = ? WHERE uid = ?", batch)
        else:
            failed += 1
        bar.update(1)

    timeout = aiohttp.ClientTimeout(total=60)
    connector = aiohttp.TCPConnector(limit=concurrency * 2)
    async with aiohttp.ClientSession(timeout=timeout, connector=connector, headers={"User-Agent": USER_AGENT}) as http:
        await asyncio.gather(*(work(http, *r) for r in todo))
    bar.close()
    with con:
        con.executemany("UPDATE cards SET image_path = ? WHERE uid = ?", done)
    con.close()
    print(f"Descargadas {ok}, fallidas {failed} (se reintentan al volver a ejecutar).")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--db", default=str(DEFAULT_DB))
    ap.add_argument("--images", default=str(DEFAULT_IMAGES))
    ap.add_argument("--tcg", nargs="+", choices=["pokemon", "mtg", "yugioh"])
    ap.add_argument("--lang", nargs="+", help="solo estos idiomas (en, es, ja…)")
    ap.add_argument("--limit", type=int, help="como mucho N imágenes (para probar)")
    ap.add_argument("--concurrency", type=int, default=16)
    args = ap.parse_args()
    asyncio.run(run(args.db, Path(args.images), args.tcg, args.lang, args.limit, max(1, args.concurrency)))


if __name__ == "__main__":
    main()
