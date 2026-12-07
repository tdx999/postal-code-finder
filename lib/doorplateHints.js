/**
 * 門牌提示計算與行政區門牌 JSON 載入輔助模組
 *
 * 提供前端表單共用的行政區門牌按需載入（含記憶體快取）與門牌膠囊提示計算邏輯，
 * 同時支援「分段地址查詢」與「完整地址查詢」兩種輸入模式。
 *
 * 主要功能：
 *   - loadDistrictDoorplates: 依縣市與行政區非同步載入 public/doorplates/<縣市><區>.json 並快取
 *   - computeDoorplateHints: 依路名與門牌明細計算建議的巷弄、門牌號及存在狀態
 *
 * 注意事項：
 *   - 無門牌資料之縣市（如宜蘭縣、連江縣）會回傳 null 並優雅降級
 */

const clientDoorplatesCache = {};

/**
 * 按需載入指定行政區的靜態門牌 JSON（含跨元件記憶體快取）
 *
 * @param {string} city - 縣市名稱
 * @param {string} district - 鄉鎮市區名稱
 * @returns {Promise<Record<string, Record<string, string>> | null>}
 */
export async function loadDistrictDoorplates(city, district) {
  if (!city || !district) return null;
  const normCity = city.replace(/^台/g, '臺').trim();
  const key = `${normCity}${district.trim()}`;

  if (Object.prototype.hasOwnProperty.call(clientDoorplatesCache, key)) {
    return clientDoorplatesCache[key];
  }

  try {
    const res = await fetch(`/doorplates/${encodeURIComponent(key)}.json`);
    const data = res.ok ? await res.json() : null;
    clientDoorplatesCache[key] = data;
    return data;
  } catch {
    clientDoorplatesCache[key] = null;
    return null;
  }
}

/**
 * 依據行政區門牌資料、路名與已輸入明細，計算巷弄與門牌提示
 *
 * @param {Record<string, Record<string, string>> | null} districtDoorplates
 * @param {string} road
 * @param {string} detail
 * @returns {{ exactExists: boolean, laneChips: Array<{label: string, detailValue: string}>, numberChips: Array<{label: string, detailValue: string}> } | null}
 */
export function computeDoorplateHints(districtDoorplates, road, detail) {
  if (!districtDoorplates || !road) return null;
  const roadKey = road.replace(/\s+/g, '');
  const roadData =
    districtDoorplates[roadKey] ||
    districtDoorplates[roadKey.replace(/^台/g, '臺')];
  if (!roadData) return null;

  const detailTrimmed = (detail || '')
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .trim();

  const laMatch = detailTrimmed.match(/^(\d+巷(?:\d+弄)?)(.*)$/);
  const activeLaneAlley = laMatch ? laMatch[1] : '';
  const numPart = (laMatch ? laMatch[2] : detailTrimmed)
    .replace(/之/g, '-')
    .replace(/號.*$/, '')
    .trim();

  const laneKeys = Object.keys(roadData).filter((k) => k !== '');
  const activeNumbersStr = roadData[activeLaneAlley] || '';
  const activeNumbers = activeNumbersStr ? activeNumbersStr.split(',') : [];

  const exactExists =
    numPart.length > 0 && activeNumbers.includes(numPart);

  const numberChips = activeNumbers
    .filter((n) => !numPart || n.startsWith(numPart))
    .slice(0, 8)
    .map((n) => {
      const displayNum = `${n.replace('-', '之')}號`;
      return {
        label: `${activeLaneAlley}${displayNum}`,
        detailValue: `${activeLaneAlley}${displayNum}`,
      };
    });

  const laneChips =
    !activeLaneAlley && !numPart
      ? laneKeys.slice(0, 6).map((lk) => ({
          label: lk,
          detailValue: lk,
        }))
      : [];

  return {
    exactExists,
    laneChips,
    numberChips,
  };
}
