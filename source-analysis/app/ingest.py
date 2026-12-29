"""讀環境部 aqx_p_488 的原始 CSV（全部是字串），檢查後寫入資料庫。

缺值在來源裡有多種寫法（空字串、-、nan、x），一律存成 NULL，絕不變成 0。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import asyncpg
import numpy as np
import pandas as pd

from .config import TZ

VALUE_COLS: dict[str, str] = {
    "pm2.5": "pm25", "pm10": "pm10", "so2": "so2", "no2": "no2", "nox": "nox",
    "co": "co", "o3": "o3", "windspeed": "ws", "winddirec": "wd",
}
REQUIRED = ["siteid", "sitename", "county", "longitude", "latitude", "datacreationdate", *VALUE_COLS]
MISSING = {"", "-", "nan", "none", "null", "na", "n/a"}
MAX_WS = 75.0   # m/s，超過就當儀器異常


class IngestError(ValueError):
    """來源格式不符，整個檔不匯入。"""


@dataclass
class Report:
    file: str
    raw_rows: int = 0
    bad_key: int = 0          # 測站或時間無法辨識
    duplicates: int = 0
    unique_rows: int = 0
    qc: dict[str, dict[str, int]] = field(default_factory=dict)


def to_number(raw: pd.Series, col: str) -> tuple[pd.Series, dict[str, int]]:
    """字串轉數值。回傳數值與計數：有值、缺值、無效（非數值或超出物理範圍）。"""
    text = raw.astype("string").str.strip().fillna("")
    missing = text.str.lower().isin(MISSING)
    num = pd.to_numeric(text.where(~missing), errors="coerce").astype("float64")
    bad = ~np.isfinite(num) | (num < 0)
    if col == "wd":
        bad |= num > 360
    if col == "ws":
        bad |= num > MAX_WS
    out = num.mask(bad)
    return out, {
        "ok": int(out.notna().sum()),
        "missing": int(missing.sum()),
        "invalid": int((bad & ~missing).sum()),
        "zero_from_missing": int(((out == 0) & missing).sum()),   # 必須永遠是 0
    }


def parse(path: Path) -> tuple[pd.DataFrame, pd.DataFrame, Report]:
    """回傳（測站, 逐時資料, 報告）。"""
    raw = pd.read_csv(path, dtype=str, keep_default_na=False, na_filter=False)
    raw.columns = [c.strip().lower() for c in raw.columns]
    lacking = [c for c in REQUIRED if c not in raw.columns]
    if lacking:
        raise IngestError(f"{path.name} 缺少欄位：{', '.join(lacking)}")
    rep = Report(file=path.name, raw_rows=len(raw))

    # 早期資料的 siteid 是 nan：用同檔內同縣市同站名的編號補
    site = raw["siteid"].str.strip()
    known = site.str.fullmatch(r"\d+")
    names = raw["county"].str.strip() + "/" + raw["sitename"].str.strip()
    lookup = dict(zip(names[known], site[known]))
    site = site.where(known, names.map(lookup))

    ts = pd.to_datetime(raw["datacreationdate"].str.strip().str.replace("/", "-"), errors="coerce")
    good = site.notna() & ts.notna()
    rep.bad_key = int((~good).sum())

    df = pd.DataFrame({"station_id": "moenv:" + site.astype("string"), "ts": ts})
    for src, dst in VALUE_COLS.items():
        df[dst], rep.qc[dst] = to_number(raw[src], dst)
    df["lon"] = pd.to_numeric(raw["longitude"], errors="coerce")
    df["lat"] = pd.to_numeric(raw["latitude"], errors="coerce")
    df["name"], df["county"] = raw["sitename"].str.strip(), raw["county"].str.strip()
    df = df[good]
    df["ts"] = df["ts"].dt.tz_localize(TZ)

    # 同站同小時重複：留有值欄位最多的那筆，一樣多就留後面的
    vals = list(VALUE_COLS.values())
    df["_filled"] = df[vals].notna().sum(axis=1)
    before = len(df)
    df = (df.sort_values(["station_id", "ts", "_filled"], kind="stable")
            .drop_duplicates(["station_id", "ts"], keep="last"))
    rep.duplicates, rep.unique_rows = before - len(df), len(df)

    located = df[df["lon"].between(117, 123) & df["lat"].between(20, 27)]
    stations = (located.sort_values("ts").drop_duplicates("station_id", keep="last")
                [["station_id", "name", "county", "lon", "lat"]])
    no_geo = set(df["station_id"]) - set(stations["station_id"])
    if no_geo:
        raise IngestError(f"{path.name} 有測站沒有座標：{', '.join(sorted(no_geo))}")
    here = df["lon"].between(117, 123) & df["lat"].between(20, 27)
    df[["lon", "lat"]] = df[["lon", "lat"]].where(here)     # 每小時的座標也留著，用來看測站有沒有搬家
    hourly = df[["station_id", "ts", *vals, "lon", "lat"]].reset_index(drop=True)
    return stations.reset_index(drop=True), hourly, rep


async def load(conn: asyncpg.Connection, stations: pd.DataFrame, hourly: pd.DataFrame, src: str) -> None:
    """整檔在同一個交易內寫入；重跑只會覆蓋相同的主鍵，不會變多。"""
    data = [*VALUE_COLS.values(), "lon", "lat"]
    cols = ["station_id", "ts", *data]
    records = [
        (r[0], r[1].to_pydatetime(), *(None if v != v else float(v) for v in r[2:]), src)
        for r in hourly[cols].itertuples(index=False, name=None)
    ]
    async with conn.transaction():
        await conn.executemany(
            """INSERT INTO station (station_id, source, name, county, geom)
               VALUES ($1, 'moenv', $2, $3, ST_SetSRID(ST_MakePoint($4, $5), 4326))
               ON CONFLICT (station_id) DO UPDATE SET name = EXCLUDED.name, county = EXCLUDED.county, geom = EXCLUDED.geom""",
            [tuple(r) for r in stations.itertuples(index=False, name=None)],
        )
        await conn.execute("CREATE TEMP TABLE stage (LIKE moenv_hourly) ON COMMIT DROP")
        await conn.copy_records_to_table("stage", records=records, columns=[*cols, "src_file"])
        sets = ", ".join(f"{c} = EXCLUDED.{c}" for c in [*data, "src_file"])
        await conn.execute(
            f"INSERT INTO moenv_hourly SELECT * FROM stage ON CONFLICT (station_id, ts) DO UPDATE SET {sets}"
        )


async def ingest_file(conn: asyncpg.Connection, path: Path) -> Report:
    stations, hourly, rep = parse(path)
    await load(conn, stations, hourly, path.name)
    return rep
