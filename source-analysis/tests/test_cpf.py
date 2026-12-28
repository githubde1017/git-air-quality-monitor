from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from app.config import CpfParams
from app.cpf import analyze_station, compute, sector_of
from app.ingest import parse

from .independent_cpf import cpf as independent_cpf
from .independent_cpf import read_station

P = CpfParams()


def ar1(rng: np.random.Generator, n: int, rho: float) -> np.ndarray:
    """前後小時相關的亂數，比獨立亂數更像真實天氣。"""
    e = rng.normal(size=n) * np.sqrt(1 - rho**2)
    out = np.empty(n)
    out[0] = rng.normal()
    for i in range(1, n):
        out[i] = rho * out[i - 1] + e[i]
    return out


def weather(rng: np.random.Generator, n: int) -> tuple[pd.Series, np.ndarray, np.ndarray]:
    ts = pd.Series(pd.date_range("2025-01-01", periods=n, freq="h", tz="Asia/Taipei"))
    wd = (rng.uniform(0, 360) + np.cumsum(rng.normal(0, 20, n))) % 360
    ws = np.exp(0.6 + 0.5 * ar1(rng, n, 0.9))
    return ts, ws, wd


def test_sector_boundaries() -> None:
    wd = [0, 360, 11.24, 11.25, 45, 90, 180, 225, 270, 348.74, 348.75, 359.9]
    assert sector_of(np.array(wd)).tolist() == [0, 0, 0, 1, 2, 4, 8, 10, 12, 15, 0, 0]


def test_finds_known_source(results) -> None:
    """已知方位的模擬來源：最高的風向格誤差不超過 1 格，而且會被標成明顯偏多。"""
    rows = []
    for bearing, strength in [(b, k) for k in (25, 5) for b in (225, 0, 90, 135, 350)]:   # 背景約 12；5 是弱來源
        rng = np.random.default_rng(bearing)
        ts, ws, wd = weather(rng, 8760)
        off = np.abs((wd - bearing + 180) % 360 - 180)
        conc = np.exp(2.5 + 0.4 * ar1(rng, 8760, 0.9)) + strength * np.exp(-0.5 * (off / 15) ** 2)
        r = compute(ts, conc, ws, wd, P)
        assert r is not None
        want, got = int(sector_of(np.array([bearing]))[0]), int(np.nanargmax(r.cpf))
        err = min((got - want) % 16, (want - got) % 16)
        rows.append([bearing, strength, want, got, err, round(float(r.cpf[got]), 3), round(r.base, 3), bool(r.flagged[got])])
        assert err <= 1 and r.flagged[got]
    results.csv("cpf_synthetic.csv", ["模擬來源方位", "來源強度", "應在風向格", "算出風向格", "誤差格數", "該格CPF", "整體比例", "標為明顯"], rows)


def test_no_false_direction(results) -> None:
    """濃度與風向無關時，200 組模擬最多 5% 會誤判成有明顯方向。"""
    rows, wrong = [], 0
    for seed in range(200):
        rng = np.random.default_rng(10_000 + seed)
        ts, ws, wd = weather(rng, 8760)
        r = compute(ts, np.exp(2.5 + 0.5 * ar1(rng, 8760, 0.95)), ws, wd, P)
        assert r is not None
        hit = int(r.flagged.sum())
        wrong += hit > 0
        rows.append([seed, hit, round(float(np.nanmax(r.cpf)), 3), round(r.base, 3)])
    results.csv("cpf_null.csv", ["模擬編號", "誤判風向數", "最高CPF", "整體比例"], [*rows, ["誤判比例", wrong / 200, "", ""]])
    assert wrong / 200 <= 0.05


def test_matches_independent_program(sample, results) -> None:
    """另一份只用標準函式庫寫的程式，從原始檔重算 3 站。"""
    _, hourly, _ = parse(sample)
    rows, worst = [], 0.0
    for site in ("58", "52", "49"):
        mine = analyze_station(hourly[hourly["station_id"] == f"moenv:{site}"], P)
        raw = read_station(sample, site)
        for (pol, season), r in mine.items():
            other = independent_cpf(raw, pol, season)
            for s in range(16):
                n, k = other[s]
                assert (int(r.n[s]), int(r.n_high[s])) == (n, k), (site, pol, season, s)
                if np.isfinite(r.cpf[s]):
                    diff = abs(float(r.cpf[s]) - k / n)
                    worst = max(worst, diff)
                    rows.append([site, pol, season, s, n, k, f"{r.cpf[s]:.6f}", f"{k / n:.6f}", f"{diff:.1e}"])
    results.csv("cpf_crosscheck.csv", ["測站", "污染物", "季節", "風向格", "小時數", "高濃度小時", "主程式", "獨立程式", "差異"], rows)
    assert len(rows) > 500 and worst <= 1e-6


def test_small_sample_and_weak_wind_are_left_out() -> None:
    ts, ws, wd = weather(np.random.default_rng(1), 500)
    conc = np.arange(500.0)
    assert compute(ts, conc, np.full(500, 0.9), wd, P) is None          # 全部是弱風
    r = compute(ts, conc, np.full(500, 2.0), np.where(np.arange(500) < 29, 90.0, 270.0), P)
    assert r is not None and r.n[4] == 29 and np.isnan(r.cpf[4]) and not r.flagged[4]


@pytest.mark.parametrize("bad", [np.nan, np.inf])
def test_missing_values_do_not_count(bad: float) -> None:
    ts, ws, wd = weather(np.random.default_rng(2), 1000)
    conc = np.linspace(1, 50, 1000)
    conc[:100] = bad
    r = compute(ts, conc, ws, wd, P)
    assert r is not None and r.n.sum() == ((ws >= P.min_ws) & np.isfinite(conc)).sum()
