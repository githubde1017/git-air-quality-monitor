"""條件機率函數 CPF：某風向的高濃度小時數 ÷ 該風向的總小時數。

只回答「高濃度時，風常從哪個方向來」，不含距離、排放量或因果。
"""
from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import date

import numpy as np
import pandas as pd

from .config import CpfParams

POLLUTANTS: tuple[str, ...] = ("pm25", "so2", "no2")
SEASONS: dict[str, tuple[int, ...]] = {
    "all": tuple(range(1, 13)), "spring": (3, 4, 5), "summer": (6, 7, 8),
    "autumn": (9, 10, 11), "winter": (12, 1, 2),
}


def sector_of(wd: np.ndarray) -> np.ndarray:
    """風的來向（度）→ 0–15，0 = 北。與網頁的 Math.round(wd / 22.5) % 16 相同。"""
    return (np.floor(np.asarray(wd, dtype="float64") / 22.5 + 0.5).astype(int)) % 16


@dataclass(frozen=True)
class CpfResult:
    threshold: float
    base: float                  # 全部風向合計的高濃度比例；CPF 要和它比
    n: np.ndarray
    n_high: np.ndarray
    cpf: np.ndarray              # 樣本不足為 nan
    ci_low: np.ndarray
    ci_high: np.ndarray
    first: date                  # 實際用到的第一天與最後一天
    last: date
    n_excluded: int = 0          # 風向異常、沒有採用的小時（原本會列入計算的）

    @property
    def flagged(self) -> np.ndarray:
        """信賴區間下限高於整體比例的風向。16 個風向合計的誤判率控制在 5% 內。"""
        return np.nan_to_num(self.ci_low, nan=-1.0) > self.base


def compute(ts: pd.Series, conc: np.ndarray, ws: np.ndarray, wd: np.ndarray, p: CpfParams) -> CpfResult | None:
    """單一測站、污染物、季節。可用小時太少時回 None。"""
    conc, ws, wd = (np.asarray(a, dtype="float64") for a in (conc, ws, wd))
    use = np.isfinite(conc) & np.isfinite(ws) & np.isfinite(wd) & (ws >= p.min_ws)
    if use.sum() < p.min_n:
        return None
    c, sec = conc[use], sector_of(wd[use])
    threshold = float(np.percentile(c, p.percentile))
    high = c >= threshold
    n = np.bincount(sec, minlength=16)
    k = np.bincount(sec[high], minlength=16)
    base = float(high.mean())
    with np.errstate(divide="ignore", invalid="ignore"):
        cpf = np.where(n >= p.min_n, k / n, np.nan)

    # 連續幾天為一個區塊重抽：同一波天氣的小時彼此相關，逐小時重抽會讓區間過窄
    day = ((pd.DatetimeIndex(ts)[use] - pd.Timestamp("2000-01-01", tz=pd.DatetimeIndex(ts).tz)).days).to_numpy()
    _, block = np.unique(day // p.block_days, return_inverse=True)
    nb = int(block.max()) + 1
    n_b = np.zeros((nb, 16)); k_b = np.zeros((nb, 16))
    np.add.at(n_b, (block, sec), 1)
    np.add.at(k_b, (block, sec), high)
    rng = np.random.default_rng(p.seed)
    w = rng.multinomial(nb, np.full(nb, 1 / nb), size=p.n_boot).astype("float64")
    ns, ks = w @ n_b, w @ k_b
    with np.errstate(divide="ignore", invalid="ignore"):
        boot = np.where(ns > 0, ks / ns, np.nan)
    se = np.full(16, np.nan)
    ok = np.isfinite(cpf)
    se[ok] = np.nanstd(boot[:, ok], axis=0, ddof=1)
    # 重抽標準差不可小於逐時獨立時的標準差（高濃度小時為 0 或全滿時重抽值會是 0）
    adj = (k + 2) / (n + 4)
    se = np.maximum(se, np.sqrt(adj * (1 - adj) / np.maximum(n, 1)))
    low = np.where(ok, np.clip(cpf - p.z * se, 0, 1), np.nan)
    high_ci = np.where(ok, np.clip(cpf + p.z * se, 0, 1), np.nan)
    used = pd.DatetimeIndex(ts)[use]
    return CpfResult(threshold, base, n, k, cpf, low, high_ci, used.min().date(), used.max().date())


def analyze_station(df: pd.DataFrame, p: CpfParams) -> dict[tuple[str, str], CpfResult]:
    """df 需有 ts（台灣時區）、ws、wd 與各污染物欄位；有 excluded 欄時，標記的小時不採用，只計數。"""
    out: dict[tuple[str, str], CpfResult] = {}
    month = pd.DatetimeIndex(df["ts"]).month
    for season, months in SEASONS.items():
        part = df[np.isin(month, months)]
        bad = part["excluded"].to_numpy(dtype=bool) if "excluded" in part else np.zeros(len(part), dtype=bool)
        skipped, part = part[bad], part[~bad]
        for pol in POLLUTANTS:
            lost = skipped[pol].notna() & skipped["wd"].notna() & (skipped["ws"] >= p.min_ws)
            r = compute(part["ts"], part[pol].to_numpy(), part["ws"].to_numpy(), part["wd"].to_numpy(), p)
            if r is not None:
                out[(pol, season)] = replace(r, n_excluded=int(lost.sum()))
    return out
