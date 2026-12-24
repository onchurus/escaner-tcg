"""Añade al índice japonés (data/j.*) las cartas que TCGdex lista sin imagen.

TCGdex tiene la ficha de unas 13.000 cartas japonesas pero solo da imagen de
unas 4.000. Para el resto se prueban, por este orden:

  1. El propio servidor de imágenes de TCGdex (hay sets con imagen aunque la
     ficha no la anuncie).
  2. Limitless TCG, que publica la lista de cartas de cada set japonés.

De cada imagen se guarda solo la huella; la web enlaza la imagen original.
Es reanudable: las imágenes ya bajadas (images/ja_extra/) no se repiten y las
cartas que ya están en el índice se saltan.

    python tools/add_ja_images.py            # todo
    python tools/add_ja_images.py --limit 50 # una prueba corta
"""
import argparse
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import requests
import urllib3.util.connection as u3
from PIL import Image

from build_index import descriptor, pack4
from data_versions import write_versions

u3.HAS_IPV6 = False  # por IPv6 TCGdex responde lentísimo en algunas redes

ROOT = Path(__file__).resolve().parent.parent
API = "https://api.tcgdex.net/v2/ja/"
ASSETS = "https://assets.tcgdex.net/ja/"
LIMITLESS = "https://limitlesstcg.com/cards/jp/"
LIMITLESS_IMG = "https://limitlesstcg.nyc3.cdn.digitaloceanspaces.com/tpc/"
# Sets que Limitless nombra distinto que TCGdex.
LIMITLESS_SET = {"BW8a": "BW8f", "SV-P": "SVP", "M-P": "MP"}

S = requests.Session()
S.headers["User-Agent"] = "card-index-builder/1.0"


def get(url, **kw):
    for attempt in range(3):
        try:
            r = S.get(url, timeout=60, **kw)
            if r.status_code < 500:
                return r
        except requests.RequestException:
            pass
        time.sleep(2 + 3 * attempt)
    return None


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--limit", type=int, default=0, help="como mucho estas cartas (para probar)")
    ap.add_argument("--threads", type=int, default=4)
    args = ap.parse_args()

    data = ROOT / "data"
    cache = ROOT / "images" / "ja_extra"
    cache.mkdir(parents=True, exist_ok=True)
    meta = json.loads((data / "j.json").read_text(encoding="utf-8"))
    have = {m[0] for m in meta}

    cards = get(API + "cards?pagination:itemsPerPage=100000").json()
    missing = [c for c in cards if not c.get("image") and c["id"] not in have and "-" in c["id"]]
    by_set = {}
    for c in missing:
        by_set.setdefault(c["id"].rsplit("-", 1)[0], []).append(c)
    print(f"Sin imagen en TCGdex y fuera del índice: {len(missing)} cartas en {len(by_set)} sets")

    # Qué imagen tiene cada carta: (carta, ruta para el índice, URL de descarga)
    plan = []
    for n, (set_id, group) in enumerate(sorted(by_set.items()), 1):
        left = list(group)
        # 1) TCGdex: se sondean tres cartas; si alguna está, se miran todas.
        info = get(API + "sets/" + set_id)
        serie = (info.json().get("serie") or {}).get("id") if info is not None and info.ok else None
        if serie:
            path = lambda c: f"{serie}/{set_id}/{c['localId']}"
            exists = lambda c: (lambda r: r is not None and r.status_code == 200)(
                _head(ASSETS + path(c) + "/low.webp"))
            if any(exists(c) for c in left[:3]):
                with ThreadPoolExecutor(args.threads) as ex:
                    ok = list(ex.map(exists, left))
                plan += [(c, path(c), ASSETS + path(c) + "/low.webp") for c, k in zip(left, ok) if k]
                left = [c for c, k in zip(left, ok) if not k]
        # 2) Limitless: la página del set trae todas sus imágenes.
        found_l = 0
        if left:
            ls = LIMITLESS_SET.get(set_id, set_id)
            page = get(LIMITLESS + ls)
            nums = set(re.findall(rf"tpc/{re.escape(ls)}/{re.escape(ls)}_(\d+)_R_JP", page.text)) if page is not None and page.ok else set()
            for c in left:
                num = c["localId"].lstrip("0")
                if c["localId"].isdigit() and num in nums:
                    plan.append((c, f"L:{ls}/{ls}_{num}", f"{LIMITLESS_IMG}{ls}/{ls}_{num}_R_JP_SM.png"))
                    found_l += 1
            time.sleep(0.5)
        print(f"[{n}/{len(by_set)}] {set_id}: {len(group)} sin imagen, {len(group) - len(left)} en TCGdex, {found_l} en Limitless", flush=True)
        if args.limit and len(plan) >= args.limit:
            plan = plan[:args.limit]
            break

    print(f"Con imagen localizada: {len(plan)}. Descargando…", flush=True)

    def fingerprint(item):
        c, path, url = item
        f = cache / (re.sub(r"[^\w.-]", "_", c["id"]) + Path(url).suffix)
        try:
            if not f.exists():
                r = get(url)
                if r is None or r.status_code != 200 or len(r.content) < 2000:
                    return None
                f.write_bytes(r.content)
                time.sleep(0.15)
            with Image.open(f) as im:
                im.load()
                return descriptor(im.convert("RGBA"))
        except Exception:
            return None

    done = 0
    rows, descs = [], []
    with ThreadPoolExecutor(args.threads) as ex:
        for item, d in zip(plan, ex.map(fingerprint, plan)):
            done += 1
            if done % 500 == 0:
                print(f"  {done}/{len(plan)}", flush=True)
            if d is not None:
                c, path, _ = item
                rows.append([c["id"], c.get("name", ""), c["localId"], path])
                descs.append(d)

    if rows:
        with open(data / "j.idx", "ab") as f:
            f.write(pack4(np.stack(descs)))
        meta += rows
        (data / "j.json").write_text(json.dumps(meta, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        write_versions(data)
    print(f"Añadidas {len(rows)} cartas. Índice japonés: {len(meta)} cartas, {(data / 'j.idx').stat().st_size // 132} huellas.")


def _head(url):
    try:
        return S.head(url, timeout=30)
    except requests.RequestException:
        return None


if __name__ == "__main__":
    main()
