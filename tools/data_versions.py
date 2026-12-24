"""Escribe data/ver.json: la versión (resumen del contenido) de cada archivo de índice.

La web guarda los índices en el dispositivo y solo vuelve a bajar los que
cambian de versión. Hay que ejecutarlo después de tocar cualquier archivo de
data/ (build_index.py --export ya lo hace solo).

    python tools/data_versions.py
"""
import hashlib
import json
from pathlib import Path


def write_versions(data_dir: Path) -> dict:
    ver = {
        f.name: hashlib.sha1(f.read_bytes()).hexdigest()[:10]
        for f in sorted(data_dir.iterdir())
        if f.suffix in (".idx", ".json") and f.name != "ver.json"
    }
    (data_dir / "ver.json").write_text(json.dumps(ver, separators=(",", ":")), encoding="utf-8")
    return ver


if __name__ == "__main__":
    out = write_versions(Path(__file__).resolve().parent.parent / "data")
    print(f"data/ver.json: {len(out)} archivos")
