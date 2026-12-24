"""Piezas compartidas del pipeline: base de datos, red con reintentos y rutas.

Todo es local: la base de datos y las imágenes no se suben al repositorio.
"""
from __future__ import annotations

import re
import sqlite3
import sys
from pathlib import Path

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

# Los servicios piden que los clientes automáticos se identifiquen.
USER_AGENT = "escaner-tcg-pipeline/1.0"
DEFAULT_DB = Path("tcg_database.db")
DEFAULT_IMAGES = Path("images")

SCHEMA = """
CREATE TABLE IF NOT EXISTS cards (
    uid              TEXT PRIMARY KEY,   -- tcg:card_id:language
    tcg              TEXT NOT NULL,      -- pokemon | mtg | yugioh
    card_id          TEXT NOT NULL,
    name             TEXT NOT NULL,
    set_code         TEXT NOT NULL DEFAULT '',
    collector_number TEXT NOT NULL DEFAULT '',
    language         TEXT NOT NULL DEFAULT 'en',
    image_url        TEXT NOT NULL DEFAULT '',
    art_id           TEXT NOT NULL DEFAULT '',  -- Magic: misma ilustración = mismo valor
    image_path       TEXT,                      -- ruta local, la rellena download_images.py
    phash            TEXT,                      -- hash perceptual de 64 bits, en hexadecimal
    descriptor       BLOB                       -- huella de color 8x11x3 (int8), la del escáner web
);
CREATE INDEX IF NOT EXISTS cards_tcg ON cards (tcg, language);
CREATE INDEX IF NOT EXISTS cards_name ON cards (name);
CREATE INDEX IF NOT EXISTS cards_print ON cards (tcg, language, set_code, collector_number);
"""

# La consola de Windows no siempre es UTF-8: que un nombre japonés no corte el programa.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="replace")
    except (AttributeError, ValueError):
        pass

_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def clean(value) -> str:
    """Texto sin caracteres nulos ni de control, y sin espacios sobrantes."""
    if value is None:
        return ""
    return _CONTROL.sub("", str(value)).strip()


def connect(db: Path | str = DEFAULT_DB) -> sqlite3.Connection:
    con = sqlite3.connect(str(db))
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.executescript(SCHEMA)
    return con


def session() -> requests.Session:
    """Sesión HTTP que reintenta sola los fallos de red y los 429/5xx."""
    retry = Retry(
        total=5, connect=5, read=5, backoff_factor=1.5,
        status_forcelist=(429, 500, 502, 503, 504),
        allowed_methods=("GET",), respect_retry_after_header=True,
    )
    s = requests.Session()
    s.headers.update({"User-Agent": USER_AGENT, "Accept": "application/json"})
    s.mount("https://", HTTPAdapter(max_retries=retry))
    return s


def safe_name(value: str) -> str:
    """Nombre válido para una carpeta o archivo en Windows, macOS y Linux."""
    out = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", value).strip(" .")
    return out or "_"
