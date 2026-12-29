"""分析前先篩資料：只留測站現在位置的資料，再排除風向計方向轉掉的期間。

同一個測站編號可能搬家（移動測站常這樣），座標一改就當成另一個地方，不能合在一張圖裡。
排除清單是 data/wind_exclusions.csv：一列一段，改完重跑 `python -m app.cli analyze` 和 `export` 就會生效。
"""
from __future__ import annotations

import csv
import re
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pandas as pd

from .config import MIN_MOVE_KM, TZ

COLUMNS = ["station_id", "name", "start", "end", "confidence", "reason"]
CONFIDENCE = ("高", "中")


class ExclusionError(ValueError):
    """排除清單有錯就整個停下，不要用猜的。"""


@dataclass(frozen=True)
class Period:
    start: pd.Timestamp
    end: pd.Timestamp | None     # None：還沒恢復，一直排除到最新的資料
    confidence: str
    reason: str


@dataclass(frozen=True)
class Screened:
    df: pd.DataFrame             # 現在位置的資料，多一欄 excluded
    site_since: pd.Timestamp | None   # 搬到現在位置後的第一筆；沒搬過是 None
    periods: tuple[Period, ...]  # 落在現在位置期間內的排除期間


def _hour(text: str, where: str) -> pd.Timestamp:
    try:
        t = pd.Timestamp(pd.to_datetime(text.strip(), format="%Y-%m-%d %H:%M"))
    except ValueError as e:
        raise ExclusionError(f"{where}：時間要寫成 2025-06-27 12:00，現在是「{text}」") from e
    return t.tz_localize(TZ)


def load_periods(path: Path) -> dict[str, tuple[Period, ...]]:
    """測站編號 → 排除期間（起訖那兩個小時都排除）。"""
    if not path.exists():
        raise ExclusionError(f"找不到排除清單 {path}；不想排除請加 --no-screen")
    found: dict[str, list[Period]] = {}
    with path.open(encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        if reader.fieldnames != COLUMNS:
            raise ExclusionError(f"{path.name} 的欄位要是 {', '.join(COLUMNS)}")
        for i, r in enumerate(reader, start=2):
            where = f"{path.name} 第 {i} 列"
            if None in r or None in r.values():
                raise ExclusionError(f"{where}：欄位數不對（理由裡的逗號請用全形）")
            sid = r["station_id"].strip()
            if not re.fullmatch(r"moenv:\d+", sid):
                raise ExclusionError(f"{where}：測站編號不對「{sid}」")
            if r["confidence"].strip() not in CONFIDENCE or not r["reason"].strip():
                raise ExclusionError(f"{where}：要寫理由，把握要是 {'、'.join(CONFIDENCE)}")
            start = _hour(r["start"], where)
            end = _hour(r["end"], where) if r["end"].strip() else None
            if end is not None and end <= start:
                raise ExclusionError(f"{where}：結束時間要晚於開始時間")
            found.setdefault(sid, []).append(Period(start, end, r["confidence"].strip(), r["reason"].strip()))
    out: dict[str, tuple[Period, ...]] = {}
    for sid, ps in found.items():
        ps.sort(key=lambda p: p.start)
        for a, b in zip(ps, ps[1:]):
            if a.end is None or b.start <= a.end:
                raise ExclusionError(f"{path.name}：{sid} 有兩段期間重疊")
        out[sid] = tuple(ps)
    return out


def site_since(ts: pd.Series, lon: pd.Series, lat: pd.Series, min_km: float = MIN_MOVE_KM) -> pd.Timestamp | None:
    """最後一次搬動後的第一筆時間。ts 要由舊到新；沒有座標的小時沿用前一筆。"""
    ok = (lon.notna() & lat.notna()).to_numpy()
    x, y, t = lon.to_numpy(dtype="float64")[ok], lat.to_numpy(dtype="float64")[ok], pd.DatetimeIndex(ts)[ok]
    if len(x) < 2:
        return None
    dx = np.diff(x) * 111.32 * np.cos(np.radians(y[1:]))
    moved = np.flatnonzero(np.hypot(dx, np.diff(y) * 110.57) > min_km)
    return None if len(moved) == 0 else t[moved[-1] + 1]


def screen(df: pd.DataFrame, periods: tuple[Period, ...] = ()) -> Screened:
    """df 需有 ts、lon、lat，由舊到新。"""
    if df["lon"].isna().all():
        raise RuntimeError("資料庫裡的逐時資料沒有座標（舊版匯入的），請重跑 python -m app.cli all")
    since = site_since(df["ts"], df["lon"], df["lat"])
    if since is not None:
        df = df[df["ts"] >= since]
    kept = tuple(p for p in periods if since is None or p.end is None or p.end >= since)
    bad = np.zeros(len(df), dtype=bool)
    for p in kept:
        bad |= (df["ts"] >= p.start).to_numpy() & (True if p.end is None else (df["ts"] <= p.end).to_numpy())
    return Screened(df.assign(excluded=bad), since, kept)
