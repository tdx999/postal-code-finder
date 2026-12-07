/**
 * 門牌原始資料清洗與行政區 JSON 建置腳本
 *
 * 讀取 data/doorplates-raw/<縣市>/ 下載的原始門牌資料，結合 Supabase public.roads
 * 路名索引進行行政區代碼對齊與路名過濾，最終輸出為按行政區拆分的精簡靜態 JSON
 * 至 public/doorplates/<縣市><行政區>.json，供前端按需載入提示門牌。
 *
 * 主要功能：
 *   - 串流解析大型門牌 CSV / JSON（支援全形轉半形、樓層剝離與「之」號正規化）
 *   - 透過路名集合交集自動將 8 碼行政區代碼對齊至正式行政區名稱
 *   - 產出精簡的「道路 -> 巷弄 -> 門牌號字串」結構與 index.json 清單
 *
 * 依賴服務：
 *   - PostgreSQL / Supabase: 讀取 public.roads 路名清單（無連線時 fallback 至本地 CSV）
 *
 * 使用範例：
 *   node scripts/doorplates/build-doorplates.mjs --counties=臺北市,新北市
 *
 * 注意事項：
 *   - 輸出檔案存放於 public/doorplates/，供 Next.js 靜態資源服務直接讀取
 */

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';
import { Client } from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: '.env.local' });
dotenv.config({ path: '.env' });

const RAW_BASE_DIR = path.resolve(process.cwd(), 'data/doorplates-raw');
const OUT_BASE_DIR = path.resolve(process.cwd(), 'public/doorplates');

function toHalfWidth(str) {
  if (!str) return '';
  return str
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .trim();
}

function normalizeCityName(name) {
  return toHalfWidth(name).replace(/^台/g, '臺');
}

function normalizeRoadName(name) {
  return toHalfWidth(name).replace(/\s+/g, '');
}

/**
 * 解析門牌號碼字串，剝離樓層與無效前綴，回傳標準化號碼（如 "91"、"51-1"）
 */
function parseDoorplateNumber(rawNum) {
  const s = toHalfWidth(rawNum);
  if (!s || /^[臨特建]/.test(s)) return null;

  // 去除樓層、地下室、室、棟等後綴（含新竹縣特有的 I- 尾碼）
  const cleaned = s
    .replace(/I-.*$/i, '')
    .replace(/(地下.*|B\d+.*|\d+樓.*|\d+F.*|樓之.*|室.*|棟.*)$/i, '')
    .replace(/號.*$/, '')
    .replace(/之/g, '-')
    .replace(/\s+/g, '');

  const match = cleaned.match(/^(\d+(?:-\d+)?)$/);
  return match ? match[1] : null;
}

function normalizeLaneAlley(lane, alley) {
  const l = toHalfWidth(lane).replace(/\s+/g, '');
  const a = toHalfWidth(alley).replace(/\s+/g, '');
  let key = '';
  if (l && l !== '0') {
    key += l.endsWith('巷') ? l : `${l}巷`;
  }
  if (a && a !== '0') {
    key += a.endsWith('弄') ? a : `${a}弄`;
  }
  return key;
}

/**
 * 簡易 RFC4180 CSV 單行解析（支援雙引號包裹與逗號）
 */
function parseCsvLine(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur);
  return cols;
}

/**
 * 從 Supabase public.roads 載入 { city -> { area -> Set<road> } }
 */
async function loadOfficialRoadsIndex() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error('未設定 DATABASE_URL，無法載入官方路名索引');
  }

  const isLocal = dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');
  const client = new Client({
    connectionString: dbUrl,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  });

  await client.connect();
  try {
    const res = await client.query('SELECT DISTINCT city, area, road FROM public.roads');
    const index = new Map();
    for (const row of res.rows) {
      const city = normalizeCityName(row.city);
      const area = toHalfWidth(row.area);
      const road = normalizeRoadName(row.road);
      if (!city || !area || !road) continue;

      if (!index.has(city)) index.set(city, new Map());
      const areaMap = index.get(city);
      if (!areaMap.has(area)) areaMap.set(area, new Set());
      areaMap.get(area).add(road);
    }
    return index;
  } finally {
    await client.end();
  }
}

/**
 * 偵測 CSV 欄位位置（依標頭名稱或 MOI 11 欄固定順序）
 */
function detectColumnIndices(headers) {
  const lower = headers.map((h) => toHalfWidth(h).toLowerCase());
  const findIdx = (patterns) => lower.findIndex((h) => patterns.some((p) => h.includes(p)));

  const areaCodeIdx = findIdx(['鄉鎮市區代碼', 'areacode', 'towncode']);
  const roadIdx = findIdx(['街路段', '街、路段', '街_路段', '街或路段', 'street', 'road']);
  const laneIdx = findIdx(['巷', 'lane']);
  const alleyIdx = findIdx(['弄', 'alley']);
  const numIdx = findIdx(['號', 'number']);
  const fullAddrIdx = findIdx(['地址', 'address']);

  if (areaCodeIdx !== -1 && roadIdx !== -1 && numIdx !== -1) {
    return { areaCodeIdx, roadIdx, laneIdx, alleyIdx, numIdx, fullAddrIdx: -1 };
  }

  if (areaCodeIdx !== -1 && fullAddrIdx !== -1) {
    return { areaCodeIdx, roadIdx: -1, laneIdx: -1, alleyIdx: -1, numIdx: -1, fullAddrIdx };
  }

  // Fallback: MOI 11 欄標準順序
  if (headers.length >= 9) {
    return { areaCodeIdx: 1, roadIdx: 4, laneIdx: 6, alleyIdx: 7, numIdx: 8, fullAddrIdx: -1 };
  }
  return null;
}

function compareDoorplateNum(a, b) {
  const [aMain, aSub = 0] = a.split('-').map(Number);
  const [bMain, bSub = 0] = b.split('-').map(Number);
  if (aMain !== bMain) return aMain - bMain;
  return aSub - bSub;
}

async function processCountyRawFiles(county, areaMap) {
  const countyDir = path.join(RAW_BASE_DIR, county);
  if (!fs.existsSync(countyDir)) return null;

  const files = fs
    .readdirSync(countyDir)
    .filter((f) => /\.(csv|json|txt)$/i.test(f))
    .map((f) => path.join(countyDir, f));

  if (files.length === 0) return null;

  // byAreaCode: areaCode -> Map<road, Map<laneAlley, Set<num>>>
  const byAreaCode = new Map();
  let totalRows = 0;
  let validRows = 0;

  for (const filePath of files) {
    if (filePath.toLowerCase().endsWith('.csv') || filePath.toLowerCase().endsWith('.txt')) {
      const rl = readline.createInterface({
        input: fs.createReadStream(filePath, { encoding: 'utf8' }),
        crlfDelay: Infinity,
      });

      let colMap = null;
      for await (const line of rl) {
        if (!line.trim()) continue;
        const cols = parseCsvLine(line);
        if (!colMap) {
          colMap = detectColumnIndices(cols);
          continue;
        }

        totalRows += 1;
        const areaCode = toHalfWidth(cols[colMap.areaCodeIdx] || '');
        let road = '';
        let laneAlley = '';
        let num = null;

        if (colMap.fullAddrIdx !== -1) {
          const fullAddr = toHalfWidth(cols[colMap.fullAddrIdx] || '').replace(/\s+/g, '');
          const addrMatch = fullAddr.match(/^(.+?(?:[路街道]|段))(.*)$/);
          if (addrMatch) {
            road = normalizeRoadName(addrMatch[1]);
            const rest = addrMatch[2];
            const laMatch = rest.match(/^(\d+巷)?(\d+弄)?(.*)$/);
            laneAlley = normalizeLaneAlley(laMatch?.[1] || '', laMatch?.[2] || '');
            num = parseDoorplateNumber(laMatch?.[3] || '');
          }
        } else {
          road = normalizeRoadName(cols[colMap.roadIdx] || '');
          num = parseDoorplateNumber(cols[colMap.numIdx] || '');
          laneAlley = normalizeLaneAlley(
            colMap.laneIdx !== -1 ? cols[colMap.laneIdx] : '',
            colMap.alleyIdx !== -1 ? cols[colMap.alleyIdx] : ''
          );
        }

        if (!areaCode || !road || !num) continue;

        validRows += 1;
        if (!byAreaCode.has(areaCode)) byAreaCode.set(areaCode, new Map());
        const roadMap = byAreaCode.get(areaCode);
        if (!roadMap.has(road)) roadMap.set(road, new Map());
        const laMap = roadMap.get(road);
        if (!laMap.has(laneAlley)) laMap.set(laneAlley, new Set());
        laMap.get(laneAlley).add(num);
      }
    } else if (filePath.toLowerCase().endsWith('.json')) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch {
        continue;
      }
      const rows = Array.isArray(parsed)
        ? parsed
        : parsed.records || parsed.data || parsed.RESULT || [];
      if (!Array.isArray(rows)) continue;

      for (const obj of rows) {
        if (!obj || typeof obj !== 'object') continue;
        totalRows += 1;
        const areaCode = toHalfWidth(
          obj['鄉鎮市區代碼'] || obj.areacode || obj.AREACODE || obj.towncode || ''
        );
        const road = normalizeRoadName(
          obj['街路段'] || obj.street || obj.road || obj.ROAD || ''
        );
        const num = parseDoorplateNumber(
          obj['號'] || obj.number || obj.NUMBER || ''
        );
        if (!areaCode || !road || !num) continue;

        const laneAlley = normalizeLaneAlley(
          obj['巷'] || obj.lane || obj.LANE || '',
          obj['弄'] || obj.alley || obj.ALLEY || ''
        );

        validRows += 1;
        if (!byAreaCode.has(areaCode)) byAreaCode.set(areaCode, new Map());
        const roadMap = byAreaCode.get(areaCode);
        if (!roadMap.has(road)) roadMap.set(road, new Map());
        const laMap = roadMap.get(road);
        if (!laMap.has(laneAlley)) laMap.set(laneAlley, new Set());
        laMap.get(laneAlley).add(num);
      }
    }
  }

  // 透過路名交集把每個 areaCode 對應到正式行政區名稱
  const areaOutputs = {};
  for (const [areaCode, roadMap] of byAreaCode.entries()) {
    let bestArea = null;
    let bestOverlap = 0;

    for (const [areaName, officialRoads] of areaMap.entries()) {
      let overlap = 0;
      for (const r of roadMap.keys()) {
        if (officialRoads.has(r)) overlap += 1;
      }
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestArea = areaName;
      }
    }

    if (!bestArea || bestOverlap === 0) continue;

    const officialRoads = areaMap.get(bestArea);
    if (!areaOutputs[bestArea]) areaOutputs[bestArea] = {};
    const targetObj = areaOutputs[bestArea];

    for (const [road, laMap] of roadMap.entries()) {
      if (!officialRoads.has(road)) continue;
      if (!targetObj[road]) targetObj[road] = {};
      for (const [laKey, numSet] of laMap.entries()) {
        const sorted = [...numSet].sort(compareDoorplateNum);
        targetObj[road][laKey] = sorted.join(',');
      }
    }
  }

  return { totalRows, validRows, areaOutputs };
}

/**
 * 建置指定縣市的靜態門牌 JSON 至 public/doorplates/
 *
 * @param {{ counties?: string[] }} options
 */
export async function buildDoorplates({ counties = null } = {}) {
  if (!fs.existsSync(RAW_BASE_DIR)) {
    throw new Error(`找不到原始門牌資料目錄: ${RAW_BASE_DIR}`);
  }

  fs.mkdirSync(OUT_BASE_DIR, { recursive: true });
  const officialIndex = await loadOfficialRoadsIndex();
  console.log(`📚 已載入官方路名索引（共 ${officialIndex.size} 個縣市）`);

  const indexPath = path.join(OUT_BASE_DIR, 'index.json');
  const existingIndex = fs.existsSync(indexPath)
    ? JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    : { updatedAt: '', districts: {} };

  const rawCounties = fs
    .readdirSync(RAW_BASE_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== 'test')
    .map((d) => d.name)
    .filter((c) => !counties || counties.includes(c));

  for (const county of rawCounties) {
    const normCounty = normalizeCityName(county);
    const areaMap = officialIndex.get(normCounty);
    if (!areaMap) {
      console.warn(`⚠️ 官方路名索引找不到縣市: ${normCounty}`);
      continue;
    }

    console.log(`⚙️ 正在清洗與建置 [${normCounty}] 門牌資料...`);
    const result = await processCountyRawFiles(normCounty, areaMap);
    if (!result) continue;

    let countyBytes = 0;
    const areaNames = Object.keys(result.areaOutputs);
    for (const area of areaNames) {
      const districtKey = `${normCounty}${area}`;
      const outPath = path.join(OUT_BASE_DIR, `${districtKey}.json`);
      const jsonStr = JSON.stringify(result.areaOutputs[area]);
      fs.writeFileSync(outPath, jsonStr, 'utf8');
      countyBytes += Buffer.byteLength(jsonStr, 'utf8');
      existingIndex.districts[districtKey] = {
        roads: Object.keys(result.areaOutputs[area]).length,
        bytes: Buffer.byteLength(jsonStr, 'utf8'),
      };
    }

    console.log(
      `  ✔ [${normCounty}] 輸出 ${areaNames.length} 個行政區，總容量 ${(countyBytes / 1024 / 1024).toFixed(2)} MB（原始 ${result.totalRows} 筆 -> 有效 ${result.validRows} 筆）`
    );
  }

  existingIndex.updatedAt = new Date().toISOString();
  fs.writeFileSync(indexPath, JSON.stringify(existingIndex, null, 2), 'utf8');
  console.log(`✅ 門牌索引已更新: ${indexPath}`);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const args = process.argv.slice(2);
  const countiesArg = args.find((a) => a.startsWith('--counties='));
  const counties = countiesArg
    ? countiesArg
        .split('=')[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;

  buildDoorplates({ counties }).catch((err) => {
    console.error('❌ 建置門牌失敗:', err);
    process.exit(1);
  });
}
