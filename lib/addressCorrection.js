/**
 * 地址錯字、漏字與行政區簡稱自動修正模組
 *
 * 載入 public/corrections.json（源自中華郵政官方 uroad/uroad1/errword/cityarea/Inds），
 * 提供「分段地址查詢」的路名錯字／漏字建議，以及「完整地址查詢」的自動修正功能。
 *
 * 主要功能：
 *   - loadCorrections: 懶載入並快取 /corrections.json
 *   - suggestRoadCorrection: 依縣市、行政區與路名查詢最佳修正路名（官方對照 + 1字容錯/漏字比對）
 *   - correctFullAddress: 修正完整地址中的簡稱、舊名、錯字與錯別路名
 *
 * 注意事項：
 *   - 僅在原輸入無法精確匹配真實路名時才套用修正，避免誤改正確地址
 */

let correctionsCache = null;
let correctionsPromise = null;

/**
 * 懶載入 /corrections.json（含單例快取）
 *
 * @returns {Promise<{words: object, places: object, parks: object, roads: object} | null>}
 */
export async function loadCorrections() {
  if (correctionsCache) return correctionsCache;
  if (!correctionsPromise) {
    correctionsPromise = fetch('/corrections.json')
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((data) => {
        correctionsCache = data;
        return data;
      });
  }
  return correctionsPromise;
}

function normalizeText(str) {
  return (str || '')
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, '')
    .replace(/\s+/g, '')
    .trim();
}

function isOneEditOrMissingChar(query, candidate) {
  if (!query || !candidate || query.length < 2) return false;
  const lenDiff = candidate.length - query.length;
  // 漏字 1~2 字（例如「中正二段」->「中正路二段」）
  if (lenDiff >= 1 && lenDiff <= 2) {
    let qi = 0;
    for (let ci = 0; ci < candidate.length && qi < query.length; ci += 1) {
      if (query[qi] === candidate[ci]) qi += 1;
    }
    return qi === query.length;
  }
  // 同長度錯 1 字（例如「八得路一段」->「八德路一段」）
  if (lenDiff === 0 && query.length >= 3) {
    let diffs = 0;
    for (let i = 0; i < query.length; i += 1) {
      if (query[i] !== candidate[i]) diffs += 1;
      if (diffs > 1) return false;
    }
    return diffs === 1;
  }
  return false;
}

/**
 * 為「地址查詢」的路名輸入提供錯字與漏字修正建議
 *
 * @param {string} city
 * @param {string} district
 * @param {string} roadQuery
 * @param {string[]} officialRoads
 * @param {{words?: object, roads?: object} | null} corrections
 * @returns {{ correctedRoad: string, reason: string } | null}
 */
export function suggestRoadCorrection(
  city,
  district,
  roadQuery,
  officialRoads,
  corrections
) {
  const q = normalizeText(roadQuery).replace(/^台/g, '臺');
  if (!q || !Array.isArray(officialRoads) || officialRoads.length === 0) {
    return null;
  }

  // 若已經能直接前綴匹配真實路名，不需要修正
  if (officialRoads.some((r) => r.startsWith(q))) {
    return null;
  }

  const normCity = normalizeText(city).replace(/^台/g, '臺');
  const normDist = normalizeText(district);
  const distKey = `${normCity}|${normDist}`;

  // 1. 優先查詢中華郵政官方 uroad/uroad1 對照表
  const distRoads = corrections?.roads?.[distKey];
  if (distRoads && distRoads[q]) {
    return { correctedRoad: distRoads[q], reason: '官方路名校正' };
  }

  // 2. 套用 errword 錯字替換後比對
  if (corrections?.words) {
    let replaced = q;
    for (const [errW, rigW] of Object.entries(corrections.words)) {
      if (replaced.includes(errW)) {
        replaced = replaced.replaceAll(errW, rigW);
      }
    }
    if (replaced !== q && officialRoads.includes(replaced)) {
      return { correctedRoad: replaced, reason: '錯字自動修正' };
    }
  }

  // 3. 漏字 / 1 字錯字模糊比對
  const fuzzyMatches = officialRoads.filter((r) => isOneEditOrMissingChar(q, r));
  if (fuzzyMatches.length > 0) {
    fuzzyMatches.sort((a, b) => a.length - b.length);
    return { correctedRoad: fuzzyMatches[0], reason: '漏字／錯字推測' };
  }

  return null;
}

/**
 * 為「完整地址查詢」進行行政區簡稱、舊名、錯字與錯別路名修正
 *
 * @param {string} rawAddress
 * @param {{words?: object, places?: object, roads?: object} | null} corrections
 * @returns {{ corrected: string, changed: boolean, city?: string, district?: string }}
 */
export function correctFullAddress(rawAddress, corrections) {
  let addr = normalizeText(rawAddress);
  if (!addr || !corrections) {
    return { corrected: rawAddress, changed: false };
  }

  const original = addr;
  let detectedCity = '';
  let detectedDistrict = '';

  // 1. 常見「台」轉「臺」開頭
  addr = addr.replace(/^台(北|中|南|東)/, '臺$1');

  // 2. 行政區簡稱／舊名替換（由長到短比對前綴）
  if (corrections.places) {
    const aliases = Object.keys(corrections.places)
      .filter((a) => addr.startsWith(a))
      .sort((a, b) => b.length - a.length);
    if (aliases.length > 0) {
      const alias = aliases[0];
      const [city, area] = corrections.places[alias].split('|');
      detectedCity = city;
      detectedDistrict = area;
      addr = `${city}${area}${addr.slice(alias.length)}`;
    }
  }

  // 3. 常見錯字替換
  if (corrections.words) {
    for (const [errW, rigW] of Object.entries(corrections.words)) {
      if (addr.includes(errW)) {
        addr = addr.replaceAll(errW, rigW);
      }
    }
  }

  // 4. 若能辨識出「縣市+行政區」，再比對該區錯字路名
  const distMatch = addr.match(
    /^([\u4e00-\u9fa5]{2,3}[縣市])([\u4e00-\u9fa5]{1,4}[區鄉鎮市])(.*)$/
  );
  if (distMatch) {
    const [, c, d, rest] = distMatch;
    detectedCity = c;
    detectedDistrict = d;
    const distRoads = corrections.roads?.[`${c}|${d}`];
    if (distRoads && rest) {
      const wrongKeys = Object.keys(distRoads)
        .filter((w) => rest.startsWith(w))
        .sort((a, b) => b.length - a.length);
      if (wrongKeys.length > 0) {
        const w = wrongKeys[0];
        addr = `${c}${d}${distRoads[w]}${rest.slice(w.length)}`;
      }
    }
  }

  return {
    corrected: addr,
    changed: addr !== original,
    city: detectedCity,
    district: detectedDistrict,
  };
}
