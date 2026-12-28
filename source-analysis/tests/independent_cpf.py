"""獨立驗算：只用標準函式庫，從原始 CSV 直接算 CPF，不引用 app 的任何程式。"""
from __future__ import annotations

import csv
import gzip
import math
from pathlib import Path

SEASON_OF = {3: "spring", 4: "spring", 5: "spring", 6: "summer", 7: "summer", 8: "summer",
             9: "autumn", 10: "autumn", 11: "autumn", 12: "winter", 1: "winter", 2: "winter"}
COLUMN = {"pm25": "pm2.5", "so2": "so2", "no2": "no2"}


def number(text: str) -> float | None:
    try:
        v = float(text)
    except ValueError:
        return None
    return v if math.isfinite(v) and v >= 0 else None


def read_station(path: Path, siteid: str) -> dict[str, dict[str, float | None]]:
    """時間 → 數值；同一小時重複時取有值欄位最多的一筆。"""
    best: dict[str, tuple[int, dict[str, float | None]]] = {}
    fields = ("pm2.5", "pm10", "so2", "no2", "nox", "co", "o3", "windspeed", "winddirec")
    with gzip.open(path, "rt", encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            if r["siteid"] != siteid:
                continue
            vals = {k: number(r[k]) for k in fields}
            filled = sum(v is not None for v in vals.values())
            old = best.get(r["datacreationdate"])
            if old is None or filled >= old[0]:
                best[r["datacreationdate"]] = (filled, vals)
    return {t: v for t, (_, v) in best.items()}


def cpf(hours: dict[str, dict[str, float | None]], pollutant: str, season: str, percentile: float = 75, min_ws: float = 1.0) -> dict[int, tuple[int, int]]:
    """風向格 → (總小時, 高濃度小時)。"""
    rows: list[tuple[int, float]] = []
    for t, v in hours.items():
        c, ws, wd = v[COLUMN[pollutant]], v["windspeed"], v["winddirec"]
        if c is None or ws is None or wd is None or ws < min_ws:
            continue
        if season != "all" and SEASON_OF[int(t[5:7])] != season:
            continue
        rows.append((int((wd + 11.25) % 360 // 22.5), c))
    values = sorted(c for _, c in rows)
    pos = (len(values) - 1) * percentile / 100
    lo = math.floor(pos)
    hi = min(lo + 1, len(values) - 1)
    threshold = values[lo] + (values[hi] - values[lo]) * (pos - lo)
    out = {s: (0, 0) for s in range(16)}
    for s, c in rows:
        n, k = out[s]
        out[s] = (n + 1, k + (c >= threshold))
    return out
