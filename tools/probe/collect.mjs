// 每分鐘看一次兩個資料集，有新的觀測時間就留一份精簡的風資料；記下何時看到
import { H, dump, get } from './lib.mjs';
const mins = 40, end = Date.now() + mins * 60000, seen = {}, snaps = [];
while (Date.now() < end) {
    for (const d of ['O-A0001-001', 'O-A0003-001']) {
        try {
            const j = (await get(`${H}/fileapi/v1/opendataapi/${d}?format=JSON`, 40000)).cwaopendata;
            if (seen[d] === j.sent) continue;
            seen[d] = j.sent;
            const S = j.dataset.Station, t = S.map(s => s.ObsTime.DateTime).sort();
            console.log(d, 'seen', new Date().toISOString(), 'sent', j.sent, 'obs', t[0], t.at(-1), S.length);
            snaps.push({ d, sent: j.sent, w: S.map(s => [s.StationId, s.ObsTime.DateTime.slice(0, 16), +s.WeatherElement.WindSpeed, +s.WeatherElement.WindDirection]) });
        } catch (e) { console.log(d, 'ERR', e.message); }
    }
    await new Promise(r => setTimeout(r, 60000));
}
dump(`snaps-${Date.now()}.json`, snaps);
