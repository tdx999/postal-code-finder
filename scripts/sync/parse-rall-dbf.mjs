/**
 * 中華郵政 rall1.dbf 解析與驗證模組
 *
 * 使用純 Node.js Buffer 與內建 TextDecoder('big5') 解析 Visual FoxPro / dBase DBF 檔案，
 * 將欄位標準化並對應至 Supabase public.roads 資料表結構，同時執行資料品質驗證閘門。
 *
 * 主要功能：
 *   - 解析 DBF 標頭、欄位定義與 Big5 編碼資料列（自動略過已標記刪除的紀錄）
 *   - 映射並正規化為 public.roads 所需的 37+1 個欄位
 *   - 執行資料品質驗證（總筆數 >= 75,000、縣市數 >= 20、郵遞區號格式檢查）
 *
 * 函數：
 *   - parseRallDbf: 讀取並解析 rall1.dbf 檔案
 *   - validatePostalRecords: 驗證解析後的資料是否符合安全同步門檻
 *
 * 注意事項：
 *   - 若資料庫欄位與 DBF 欄位名稱差異時，可於 mapDbfRowToRoadRecord 調整對應
 */

import fs from 'fs';

const big5Decoder = new TextDecoder('big5');

/**
 * 讀取任意 DBF 檔案並回傳小寫欄位名稱的原始紀錄陣列（Big5 解碼）
 *
 * @param {string} dbfPath - DBF 檔案路徑
 * @returns {{ fields: Array<{name: string, type: string, len: number}>, rawRecords: Array<Record<string, string>> }}
 */
export function readRawDbf(dbfPath) {
  const buf = fs.readFileSync(dbfPath);
  if (buf.length < 32) {
    throw new Error(`DBF 檔案過小或格式異常: ${dbfPath}`);
  }

  const numRecords = buf.readUInt32LE(4);
  const headerLen = buf.readUInt16LE(8);
  const recordLen = buf.readUInt16LE(10);

  const fields = [];
  for (let off = 32; off + 32 <= headerLen; off += 32) {
    if (buf[off] === 0x0d) break;
    const name = buf
      .subarray(off, off + 11)
      .toString('ascii')
      .replace(/\0.*$/, '')
      .toLowerCase();
    const type = String.fromCharCode(buf[off + 11]);
    const len = buf[off + 16];
    fields.push({ name, type, len });
  }

  const rawRecords = [];
  for (let i = 0; i < numRecords; i += 1) {
    let pos = headerLen + i * recordLen;
    if (pos + recordLen > buf.length) break;

    const deleteFlag = buf[pos];
    pos += 1;
    if (deleteFlag === 0x2a) {
      continue; // 略過已標記刪除的紀錄 ('*')
    }

    const raw = {};
    for (const f of fields) {
      const slice = buf.subarray(pos, pos + f.len);
      if (f.type === 'L') {
        raw[f.name] = slice[0] === 0x54 || slice[0] === 0x59 ? 'true' : 'false';
      } else {
        raw[f.name] = big5Decoder.decode(slice).replace(/\0/g, '').trim();
      }
      pos += f.len;
    }

    rawRecords.push(raw);
  }

  return { fields, rawRecords };
}

/**
 * 解析 rall1.dbf 檔案標頭與所有有效資料列
 *
 * @param {string} dbfPath - rall1.dbf 檔案路徑
 * @returns {{ fields: Array<{name: string, type: string, len: number}>, records: Array<Record<string, string>> }}
 */
export function parseRallDbf(dbfPath) {
  const { fields, rawRecords } = readRawDbf(dbfPath);
  const records = rawRecords.map((raw, idx) => mapDbfRowToRoadRecord(raw, idx + 1));
  return { fields, records };
}

function mapDbfRowToRoadRecord(raw, fallbackId) {
  return {
    id: raw.id || String(fallbackId),
    office: raw.office || '',
    zip3a: raw.zip3a || '',
    zipcode: raw.zipcode || '',
    city: raw.city || '',
    area: raw.area || '',
    area1: raw.area1 || '',
    road: raw.road || '',
    scoop: raw.scoop || '',
    even: raw.even || '0',
    cmp_lable: raw.cmp_lable || '',
    lane: raw.lane || '0',
    lane1: raw.lane1 || '0',
    alley: raw.alley || '0',
    alley1: raw.alley1 || '0',
    no_bgn: raw.no_bgn || '0',
    no_bgn1: raw.no_bgn1 || '0',
    no_end: raw.no_end || '0',
    no_end1: raw.no_end1 || '0',
    floor: raw.floor || '0',
    floor1: raw.floor1 || '0',
    lane11: raw.lane11 || '0',
    lane22: raw.lane22 || '0',
    alley11: raw.alley11 || '0',
    alley22: raw.alley22 || '0',
    road_no: raw.road_no || '',
    road1: raw.road1 || '',
    eroad: raw.eroad || '',
    rmk: raw.rmk || '',
    rmk1: raw.rmk1 || '',
    zip3rmk: raw.zip3rmk || '',
    ecity: raw.ecity || '',
    earea: raw.earea || '',
    uword: raw.uword || '',
    isn: raw.isn || '',
    iss: raw.iss || 'false',
    department: raw.department || '',
    bn1: raw.bn1 || '',
  };
}

/**
 * 執行資料品質驗證閘門，確保不會將殘缺或異常資料寫入資料庫
 *
 * @param {Array<Record<string, string>>} records
 * @returns {{ totalRows: number, cityCount: number, areaCount: number }}
 */
export function validatePostalRecords(records) {
  if (!Array.isArray(records) || records.length < 75000) {
    throw new Error(
      `資料筆數過少（僅 ${records?.length || 0} 筆，預期至少 75,000 筆），中止同步`
    );
  }

  const cities = new Set();
  const areas = new Set();
  let invalidZipCount = 0;

  for (const row of records) {
    if (!row.city || !row.area || !row.road || !/^\d{3,6}$/.test(row.zipcode)) {
      invalidZipCount += 1;
      continue;
    }
    cities.add(row.city);
    areas.add(`${row.city}|${row.area}`);
  }

  if (cities.size < 20) {
    throw new Error(`涵蓋縣市數不足（僅 ${cities.size} 個，預期至少 20 個），中止同步`);
  }

  if (invalidZipCount > records.length * 0.01) {
    throw new Error(
      `異常格式筆數過多（${invalidZipCount} / ${records.length}），中止同步`
    );
  }

  return {
    totalRows: records.length,
    cityCount: cities.size,
    areaCount: areas.size,
    invalidRows: invalidZipCount,
  };
}
