"""匯入 → 分析 → 輸出。"""
from __future__ import annotations

import json
import math
from pathlib import Path

import asyncpg
import pandas as pd

from .config import DISCLAIMER, EXCLUSIONS, MIN_MOVE_KM, OUT, RAW, SAMPLE, SOURCE_TEXT, TZ, CpfParams
from .cpf import POLLUTANTS, SEASONS, analyze_station
from .ingest import Report, ingest_file
from .models import ExcludedPeriod, Rose, RoseIndex, RoseSector, StationRoseFile
from .screen import load_periods, screen


def source_files() -> list[Path]:
    """有自己抓的資料就一起用；樣本先匯入，同一小時以自己抓的為準。"""
    return [*sorted(SAMPLE.glob("*.csv*")), *sorted(RAW.glob("*.csv*"))]


async def ingest_all(conn: asyncpg.Connection, files: list[Path]) -> list[Report]:
    if not files:
        raise FileNotFoundError("data/sample 和 data/raw 都沒有 CSV")
    return [await ingest_file(conn, f) for f in files]


async def analyze(conn: asyncpg.Connection, p: CpfParams = CpfParams(), *, screened: bool = True, exclusions: Path = EXCLUSIONS) -> int:
    """算完所有測站才寫入，並刪掉舊的分析結果。回傳 run_id。

    screened=False：不排除任何期間、也不分搬家前後，只用來和篩過的結果比較，不能發布。
    """
    periods = load_periods(exclusions) if screened else {}
    ids = [r["station_id"] for r in await conn.fetch("SELECT DISTINCT station_id FROM moenv_hourly ORDER BY 1")]
    if not ids:
        raise RuntimeError("資料庫沒有逐時資料，請先匯入")
    unknown = sorted(set(periods) - set(ids))
    if unknown:
        print(f"排除清單裡有 {len(unknown)} 站不在這批資料裡，略過：{'、'.join(unknown)}")
    rows: list[tuple] = []
    used: list[tuple] = []
    for sid in ids:
        recs = await conn.fetch("SELECT ts, pm25, so2, no2, ws, wd, lon, lat FROM moenv_hourly WHERE station_id = $1 ORDER BY ts", sid)
        df = pd.DataFrame([tuple(r) for r in recs], columns=["ts", *POLLUTANTS, "ws", "wd", "lon", "lat"])
        df["ts"] = pd.to_datetime(df["ts"], utc=True).dt.tz_convert(TZ)
        since, spans = None, []
        if screened:
            s = screen(df, periods.get(sid, ()))
            df, since = s.df, None if s.site_since is None else s.site_since.date()
            spans = [{"start": x.start.date().isoformat(), "end": None if x.end is None else x.end.date().isoformat()} for x in s.periods]
        used.append((sid, since, json.dumps(spans)))
        for (pol, season), r in analyze_station(df, p).items():
            for s in range(16):
                rows.append((sid, pol, season, s, r.threshold, r.first, r.last, r.n_excluded, int(r.n[s]), int(r.n_high[s]),
                             *(None if math.isnan(v) else float(v) for v in (r.cpf[s], r.ci_low[s], r.ci_high[s]))))
    async with conn.transaction():
        run_id = await conn.fetchval("INSERT INTO cpf_run (params) VALUES ($1::jsonb) RETURNING run_id", json.dumps({**p.as_dict(), "screened": screened, "min_move_km": MIN_MOVE_KM}))
        await conn.copy_records_to_table(
            "cpf_result", records=[(run_id, *r) for r in rows],
            columns=["run_id", "station_id", "pollutant", "season", "sector", "threshold", "period_start", "period_end", "n_excluded", "n", "n_high", "cpf", "ci_low", "ci_high"])
        await conn.executemany("INSERT INTO cpf_station (run_id, station_id, site_since, excluded) VALUES ($1, $2, $3, $4::jsonb)", [(run_id, *u) for u in used])
        await conn.execute("DELETE FROM cpf_run WHERE run_id <> $1", run_id)
    return run_id


async def station_file(conn: asyncpg.Connection, station_id: str) -> StationRoseFile | None:
    recs = await conn.fetch(
        """SELECT pollutant, season, sector, threshold, period_start, period_end, n_excluded, n, cpf, ci_low, ci_high FROM cpf_result
           WHERE station_id = $1 AND run_id = (SELECT max(run_id) FROM cpf_run) ORDER BY sector""", station_id)
    if not recs:
        return None
    basis = await conn.fetchrow("SELECT site_since, excluded FROM cpf_station WHERE station_id = $1 AND run_id = (SELECT max(run_id) FROM cpf_run)", station_id)
    if basis is None:
        raise RuntimeError("分析結果是舊版的，請重跑 python -m app.cli all")
    groups: dict[tuple[str, str], list[asyncpg.Record]] = {}
    for r in recs:
        groups.setdefault((r["pollutant"], r["season"]), []).append(r)

    def rd(v: float | None) -> float | None:
        return None if v is None else round(v, 3)

    return StationRoseFile(
        schema_version=1, station_id=station_id, period_start=min(r["period_start"] for r in recs), period_end=max(r["period_end"] for r in recs), source=SOURCE_TEXT, disclaimer=DISCLAIMER,
        site_since=basis["site_since"], excluded=[ExcludedPeriod.model_validate(x) for x in json.loads(basis["excluded"])],
        roses=[
            Rose(pollutant=pol, season=season, n_excluded=g[0]["n_excluded"], period_start=g[0]["period_start"], period_end=g[0]["period_end"], threshold=round(g[0]["threshold"], 2),
                 sectors=[RoseSector(sector=r["sector"], n=r["n"], cpf=rd(r["cpf"]), ci_low=rd(r["ci_low"]), ci_high=rd(r["ci_high"])) for r in g])
            for pol in POLLUTANTS for season in SEASONS if (g := groups.get((pol, season)))
        ])


async def export(conn: asyncpg.Connection, out: Path = OUT) -> list[Path]:
    """每站一個 JSON，檔名是測站編號。先全部驗證通過才寫檔。沒篩過的結果放 roses-raw，發布工具不會讀到。"""
    screened = json.loads(await conn.fetchval("SELECT params FROM cpf_run ORDER BY run_id DESC LIMIT 1")).get("screened", False)
    ids = [r["station_id"] for r in await conn.fetch("SELECT DISTINCT station_id FROM cpf_result ORDER BY 1")]
    docs = [d for sid in ids if (d := await station_file(conn, sid))]
    folder = out / ("roses" if screened else "roses-raw")
    folder.mkdir(parents=True, exist_ok=True)
    for old in folder.glob("*.json"):   # 這個資料夾只放本程式的輸出
        old.unlink()
    paths: list[Path] = []
    for d in docs:
        path = folder / f"{d.station_id.removeprefix('moenv:')}.json"
        path.write_text(d.model_dump_json(), encoding="utf-8")
        paths.append(path)
    index = RoseIndex(schema_version=1, station_ids=[p.stem for p in paths])
    (folder / "index.json").write_text(index.model_dump_json(), encoding="utf-8")
    return paths
