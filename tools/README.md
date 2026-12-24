# Pipeline de datos (local)

Construye en tu PC la base de datos de cartas y las huellas que usa el escáner.
No forma parte de la web: `tcg_database.db` e `images/` están en `.gitignore`.

```
pip install -r tools/requirements.txt
python tools/fetch_data.py                    # 1. catálogos → tcg_database.db
python tools/download_images.py               # 2. imágenes → images/{tcg}/{set}/{id}
python tools/build_index.py --export data     # 3. huellas + índice de la web
```

Cada paso admite `--help`. Los tres son reanudables: lo ya hecho no se repite.

| Paso | Qué hace | Opciones útiles |
|---|---|---|
| `fetch_data.py` | Pokémon (TCGdex), Magic (Scryfall, archivo masivo en streaming) y Yu-Gi-Oh! (YGOPRODeck) a una tabla `cards` | `--tcg`, `--pokemon-langs en es ja`, `--mtg-bulk all_cards` |
| `download_images.py` | Descarga asíncrona con límite por servicio | `--tcg`, `--lang`, `--limit`, `--concurrency` |
| `build_index.py` | pHash de 64 bits y huella de color 8×11×3 por imagen; exporta `data/*.idx` | `--export`, `--find foto.jpg`, `--redo`, `--force` |

Notas:

- `default_cards` de Scryfall es casi todo inglés. Para todas las cartas en
  español y otros idiomas usa `--mtg-bulk all_cards` (219 MB comprimido).
- El catálogo completo son más de 150.000 imágenes. Empieza con `--limit` o con
  un solo juego.
- `--export` no sobrescribe un índice si el nuevo sale con menos del 90 % de
  las cartas (imágenes a medio descargar), salvo con `--force`.
- Magic en español (índice `s`): `fetch_data.py --tcg mtg --mtg-bulk all_cards --mtg-langs en es`,
  `download_images.py --tcg mtg --lang es` y `build_index.py --export data --only s`.
- La huella de color es la misma que calcula `js/match.js`; si cambias una,
  cambia la otra.
- Pokémon japonés: TCGdex solo da imagen de unas 4.000 de sus 13.000 cartas.
  `python tools/add_ja_images.py` añade al índice `j` las que tienen imagen en
  el servidor de TCGdex sin anunciarla o en Limitless TCG (en `data/j.json`
  su ruta empieza por `L:`). Es reanudable.
- `data/ver.json` dice la versión de cada archivo de índice; la web guarda los
  índices en el dispositivo y solo vuelve a bajar los que cambian. Lo escriben
  `build_index.py --export` y `add_ja_images.py`; si tocas `data/` a mano,
  ejecuta `python tools/data_versions.py`.
