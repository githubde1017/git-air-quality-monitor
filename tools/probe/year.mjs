// 署屬 31 站一年逐時風：每站一串 "風速,風向字" ，依時間排
import { H, dump, get } from './lib.mjs';
const D = (await get(`${H}/fileapi/v1/opendataapi/C-B0024-002?format=JSON`)).cwaopendata.resources.resource;
console.log(JSON.stringify(D.metadata.weatherElements));
const loc = D.data.surfaceObs.location, out = {};
for (const l of loc) out[l.station.StationID] = { name: l.station.StationName, t0: l.stationObsTimes.stationObsTime[0].DataTime, t: l.stationObsTimes.stationObsTime.map(o => o.DataTime.slice(0, 13)), w: l.stationObsTimes.stationObsTime.map(o => [o.weatherElements.WindSpeed, (o.weatherElements.WindDirection ?? '').split(',')[1] ?? null]) };
const times = out[loc[0].station.StationID].t;
for (const o of Object.values(out)) { if (JSON.stringify(o.t) !== JSON.stringify(times)) console.log('時間軸不同', o.name, o.t.length); else delete o.t; }
dump('year.json', { times, out });
