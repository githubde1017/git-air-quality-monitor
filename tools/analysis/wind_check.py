"""用歷史資料檢查「加入鄰近測站的風」有沒有幫助，結果寫到 02_data/wind_check.csv。

需要 pandas、numpy。資料太大不放進 repo：
  --moenv  環境部 aqx_p_488 的月檔 (*.csv.gz；欄位 siteid、longitude、latitude、datacreationdate、windspeed、winddirec)
  --cwa    氣象署 C-B0024-002 整理成 {times, out: {站號: {t?, w: [[風速, 16 方位], ...]}}}
  --cwa-now 氣象署 O-A0001-001 任一份回應 (取座標與海拔)
  --alt    國家測站海拔 {站號: [站名, 公尺]}
規則與 upwind.js 相同：10 公里內、海拔差 100 公尺內、風速 1 m/s 以上、相差 45 度內算相近。
"""
import argparse, csv, glob, json, warnings
import numpy as np
import pandas as pd

warnings.simplefilter("ignore")
DIRS = "N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW".split()
NEAR_KM, NEAR_ALT, MIN_WS, SIMILAR, SHARE, AGREE = 10, 100, 1, 45, 1 / 3, 0.7


def diff(a, b):
    return np.abs((a - b + 540) % 360 - 180)


def summary(group: str, item: str, err: np.ndarray, total: int | None = None) -> dict:
    e = err[~np.isnan(err)]
    return {"分組": group, "項目": item, "筆數": len(e), "佔比": round(len(e) / total, 3) if total else "",
            "誤差中位數(度)": round(float(np.median(e)), 1), "30度內": round(float((e <= 30).mean()), 3),
            "45度內": round(float((e <= 45).mean()), 3), "超過90度": round(float((e > 90).mean()), 3)}


def load(a: argparse.Namespace):
    m = pd.concat([pd.read_csv(f, dtype=str) for f in glob.glob(a.moenv) if f[-14:-7] >= "2025-12"])
    for k in ("siteid", "windspeed", "winddirec", "longitude", "latitude"):
        m[k] = pd.to_numeric(m[k], errors="coerce")
    m = m[m.siteid.notna()].assign(siteid=lambda d: d.siteid.astype(int), t=lambda d: pd.to_datetime(d.datacreationdate)).drop_duplicates(["siteid", "t"])
    bad = (m.windspeed < 0) | (m.winddirec < 0) | (m.winddirec > 360)
    m.loc[bad, ["windspeed", "winddirec"]] = np.nan
    idx = pd.date_range("2025-12-27 02:00", "2026-11-30 22:00", freq="h")
    W, D = (m.pivot(index="t", columns="siteid", values=k).reindex(idx) for k in ("windspeed", "winddirec"))
    alt = {int(k): v[1] for k, v in json.load(open(a.alt)).items()}
    pos = m.groupby("siteid")[["latitude", "longitude"]].last()
    P = {("環", s): (pos.latitude[s], pos.longitude[s], alt[s], W[s].values, D[s].values) for s in W.columns if s in alt and D[s].notna().sum() > 1000}
    now = json.load(open(a.cwa_now))["cwaopendata"]["dataset"]["Station"]
    geo = {s["StationId"]: s["GeoInfo"] for s in now}
    y = json.load(open(a.cwa))
    for i, o in y["out"].items():
        if i not in geo:
            continue
        t = pd.to_datetime([x.replace("T", " ") + ":00" for x in o.get("t", y["times"])])
        ws = pd.Series([pd.to_numeric(w, errors="coerce") for w, _ in o["w"]], t, dtype=float)
        wd = pd.Series([DIRS.index(d) * 22.5 if d in DIRS else np.nan for _, d in o["w"]], t, dtype=float)
        c = next(x for x in geo[i]["Coordinates"] if x["CoordinateName"] == "WGS84")
        P[("氣", i)] = (float(c["StationLatitude"]), float(c["StationLongitude"]), float(geo[i]["StationAltitude"]), ws.reindex(idx).values, wd.reindex(idx).values)
    return P


def main() -> None:
    p = argparse.ArgumentParser()
    for k in ("moenv", "cwa", "cwa-now", "alt", "out"):
        p.add_argument(f"--{k}", required=True)
    P = load(p.parse_args())
    out = p.parse_args().out
    km = lambda a, b: float(np.hypot((a[1] - b[1]) * 111.32 * np.cos(np.radians(a[0])), (a[0] - b[0]) * 110.57))
    keys = ("now", "next", "own_next", "avg20", "avg50", "agree", "agree_l", "est_l", "share", "share_l", "n", "n_l", "nb_next")
    acc = {k: [] for k in keys}
    for s, a in P.items():
        if s[0] != "環":
            continue
        nb = [b for k, b in P.items() if k != s and km(a, b) <= NEAR_KM and abs(b[2] - a[2]) <= NEAR_ALT]
        if len(nb) < 2:
            continue
        w, d = a[3], a[4]
        d1 = np.roll(d, -1); ok1 = (np.roll(w, -1) >= MIN_WS) & ~np.isnan(d1); ok1[-1] = False
        ok = (w >= MIN_WS) & ~np.isnan(d)
        V = np.array([np.where(b[3] >= MIN_WS, b[4], np.nan) for b in nb]); L = np.roll(V, 1, axis=1); L[:, 0] = np.nan

        def cons(X):
            n = (~np.isnan(X)).sum(0); z = np.nansum(np.exp(1j * np.radians(X)), axis=0)
            return n, np.degrees(np.angle(z)) % 360, np.abs(z) / np.maximum(n, 1), np.nansum(diff(X, d) <= SIMILAR, axis=0) / np.maximum(n, 1)
        n, mean, R, share = cons(V); nl, meanl, Rl, sharel = cons(L)
        m1 = np.roll(mean, -1); n1 = np.roll(n, -1)                       # 下一小時的鄰站：模擬「氣象署比較新」

        def mix(al):
            z = (1 - al) * np.exp(1j * np.radians(d)) + al * np.exp(1j * np.radians(m1))
            return np.where(n1 >= 2, diff(np.degrees(np.angle(z)) % 360, d1), np.nan)
        both = ok & ok1
        nxt = np.where(both, diff(d, d1), np.nan)
        acc["now"].append(np.where(ok & (n >= 2), diff(mean, d), np.nan)); acc["est_l"].append(np.where(ok & (nl >= 2), diff(meanl, d), np.nan))
        acc["next"].append(nxt); acc["own_next"].append(np.where(n1 >= 2, nxt, np.nan)); acc["nb_next"].append(np.where(both & (n >= 2), diff(mean, d1), np.nan))
        acc["avg20"].append(np.where(both, mix(.2), np.nan)); acc["avg50"].append(np.where(both, mix(.5), np.nan))
        for k, v in (("agree", R), ("agree_l", Rl), ("share", share), ("share_l", sharel), ("n", n), ("n_l", nl)):
            acc[k].append(v.astype(float))
    A = {k: np.concatenate(v) for k, v in acc.items()}
    pick = lambda e, mask: np.where(mask, e, np.nan)
    rows = [summary("一、自己有風：預測該站下一小時的風向", "只用自己（現在的做法）", A["own_next"]),
            summary("一、自己有風：預測該站下一小時的風向", "混入 20% 鄰站最新的風", A["avg20"]),
            summary("一、自己有風：預測該站下一小時的風向", "混入 50% 鄰站最新的風", A["avg50"])]
    for name, share, n in (("同一小時的鄰站", A["share"], A["n"]), ("晚一小時的鄰站", A["share_l"], A["n_l"])):
        tot = int((~np.isnan(A["next"]) & (n >= 2)).sum())
        g = f"二、方向可不可靠：自己的風向維持到下一小時（{name}）"
        rows += [summary(g, "超過三分之一的鄰站相近", pick(A["next"], (n >= 2) & (share > SHARE)), tot), summary(g, "三分之一以下相近：標「方向不確定」", pick(A["next"], (n >= 2) & (share <= SHARE)), tot)]
    rows.append(summary("二、標為不確定時，改用鄰站會不會更準", "鄰站平均對該站下一小時", pick(A["nb_next"], A["share"] <= SHARE)))
    for name, e, r, n in (("同一小時", A["now"], A["agree"], A["n"]), ("晚一小時", A["est_l"], A["agree_l"], A["n_l"])):
        tot = int((~np.isnan(e)).sum()); g = f"三、假裝自己沒有風，由鄰站推估（{name}）"
        rows += [summary(g, "一致度 0.7 以上：推估", pick(e, r >= AGREE), tot), summary(g, "一致度不到 0.7：不推估", pick(e, r < AGREE), tot)]
    with open(out, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, rows[0].keys()); w.writeheader(); w.writerows(rows)
    print(pd.DataFrame(rows).to_string())


if __name__ == "__main__":
    main()
