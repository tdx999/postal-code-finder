/**
 * 中華郵政地址錯字、漏字與別名對照表建置模組
 *
 * 從中華郵政官方安裝檔提取的 uroad.dbf、uroad1.dbf、errword.dbf、cityarea.dbf
 * 與 Inds.DBF 中整理出錯字與簡稱修正規則，並比對 rall1.dbf 真實路名避免誤改，
 * 最終輸出精簡的 public/corrections.json 供前端自動修正使用。
 *
 * 主要功能：
 *   - 整理不分區錯字替換表 (words)
 *   - 整理縣市與行政區簡稱／舊名對照表 (places) 與工業區對照 (parks)
 *   - 整理各行政區錯字／漏字路名對照表 (roads)，排除真實路名衝突
 *
 * 函數：
 *   - buildCorrectionsJson: 讀取 DBF 檔案群並產出 public/corrections.json
 *
 * 注意事項：
 *   - 路名對照會過濾掉「錯誤寫法本身就是當地真實道路」的項目，避免誤傷正確地址
 */

import fs from 'fs';
import path from 'path';
import { readRawDbf } from './parse-rall-dbf.mjs';

function cleanText(val) {
  return (val || '').replace(/\u3000/g, '').replace(/\s+/g, '').trim();
}

/**
 * 建置 public/corrections.json
 *
 * @param {{
 *   rallRecords: Array<{city: string, area: string, road: string}>,
 *   dbfPaths: Record<string, string>,
 *   outPath?: string
 * }} options
 * @returns {{ wordsCount: number, placesCount: number, parksCount: number, roadsCount: number }}
 */
export function buildCorrectionsJson({
  rallRecords,
  dbfPaths,
  outPath = path.resolve(process.cwd(), 'public/corrections.json'),
}) {
  // 建立各行政區真實路名集合，避免把真實路名當成錯字改掉
  const realRoadsByDistrict = new Map();
  for (const r of rallRecords) {
    const key = `${r.city}|${r.area}`;
    if (!realRoadsByDistrict.has(key)) realRoadsByDistrict.set(key, new Set());
    realRoadsByDistrict.get(key).add(cleanText(r.road));
  }

  // 1. errword.dbf: 常見錯字
  const words = {};
  if (dbfPaths['errword.dbf']) {
    const { rawRecords } = readRawDbf(dbfPaths['errword.dbf']);
    for (const row of rawRecords) {
      const errW = cleanText(row.errw);
      const rigW = cleanText(row.rigw);
      if (errW && rigW && errW !== rigW && !errW.startsWith('（')) {
        words[errW] = rigW;
      }
    }
  }

  // 2. cityarea.dbf: 縣市鄉鎮簡稱與舊名
  const places = {};
  if (dbfPaths['cityarea.dbf']) {
    const { rawRecords } = readRawDbf(dbfPaths['cityarea.dbf']);
    for (const row of rawRecords) {
      const alias = cleanText(row.cityarea);
      const city = cleanText(row.city);
      const area = cleanText(row.area);
      if (alias && city && area && alias !== `${city}${area}`) {
        places[alias] = `${city}|${area}`;
      }
    }
  }

  // 3. Inds.DBF: 工業區與園區名稱
  const parks = {};
  if (dbfPaths['inds.dbf']) {
    const { rawRecords } = readRawDbf(dbfPaths['inds.dbf']);
    for (const row of rawRecords) {
      const city = cleanText(row.city);
      const area = cleanText(row.area);
      if (!city || !area) continue;
      for (const field of [cleanText(row.name), cleanText(row.sname)]) {
        if (field) parks[field] = `${city}|${area}`;
      }
    }
  }

  // 4. uroad.dbf + uroad1.dbf: 各區錯字與漏字路名
  const roads = {};
  const ambiguous = new Set();
  for (const dbfKey of ['uroad.dbf', 'uroad1.dbf']) {
    if (!dbfPaths[dbfKey]) continue;
    const { rawRecords } = readRawDbf(dbfPaths[dbfKey]);
    for (const row of rawRecords) {
      const city = cleanText(row.city);
      const area = cleanText(row.area);
      const wrongRoad = cleanText(row.road);
      const correctRoad = cleanText(row.road1);
      if (!city || !area || !wrongRoad || !correctRoad || wrongRoad === correctRoad) continue;

      const distKey = `${city}|${area}`;
      const realSet = realRoadsByDistrict.get(distKey);
      if (!realSet || !realSet.has(correctRoad) || realSet.has(wrongRoad)) continue;

      if (!roads[distKey]) roads[distKey] = {};
      const existing = roads[distKey][wrongRoad];
      if (existing && existing !== correctRoad) {
        ambiguous.add(`${distKey}|${wrongRoad}`);
      } else {
        roads[distKey][wrongRoad] = correctRoad;
      }
    }
  }

  for (const amb of ambiguous) {
    const [city, area, wrongRoad] = amb.split('|');
    const distKey = `${city}|${area}`;
    if (roads[distKey]) delete roads[distKey][wrongRoad];
  }

  let roadsCount = 0;
  for (const distKey of Object.keys(roads)) {
    const entries = Object.keys(roads[distKey]);
    if (entries.length === 0) {
      delete roads[distKey];
    } else {
      roadsCount += entries.length;
    }
  }

  const output = {
    generatedAt: new Date().toISOString(),
    words,
    places,
    parks,
    roads,
  };

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(output), 'utf8');

  return {
    wordsCount: Object.keys(words).length,
    placesCount: Object.keys(places).length,
    parksCount: Object.keys(parks).length,
    roadsCount,
  };
}
