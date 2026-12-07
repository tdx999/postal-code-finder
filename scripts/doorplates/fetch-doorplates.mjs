/**
 * 政府開放資料門牌下載與解碼模組
 *
 * 依據 sources.mjs 定義之來源抓取各縣市最新門牌位置資料，
 * 支援 data.gov.tw API v2、ZIP 自動解壓與 UTF-8 / Big5 編碼自動偵測轉換。
 *
 * 主要功能：
 *   - 支援 --mode=ci（跳過限台灣 IP 縣市）與 --mode=local（台灣本機全抓）
 *   - 支援 --counties=臺北市,新北市 指定特定縣市進行測試或分批抓取
 *   - 自動識別 ZIP 壓縮檔並解壓取出 CSV / JSON
 *   - 自動偵測 UTF-8 / Big5 編碼並統一轉存為 UTF-8
 *
 * 函數：
 *   - fetchCountiesDoorplates: 批次下載並轉碼指定縣市的門牌原始檔
 *
 * 注意事項：
 *   - 下載之原始檔暫存於 data/doorplates-raw/（已由 .gitignore 排除）
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import { DOORPLATE_SOURCES } from './sources.mjs';

const RAW_BASE_DIR = path.resolve(process.cwd(), 'data/doorplates-raw');
const XLSX_CONVERTER = path.resolve(process.cwd(), 'scripts/doorplates/xlsx-to-csv.py');
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function decodeTextAuto(buffer) {
  // 去除 UTF-8 BOM
  const clean =
    buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
      ? buffer.subarray(3)
      : buffer;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(clean);
  } catch {
    return new TextDecoder('big5').decode(clean);
  }
}

async function fetchBuffer(url, timeoutMs = 120_000) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': USER_AGENT, accept: '*/*' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastError = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
  // 若 fetch 失敗，嘗試使用系統 curl 作為備援
  const tmpFile = path.join(RAW_BASE_DIR, `_tmp_${Date.now()}.bin`);
  fs.mkdirSync(RAW_BASE_DIR, { recursive: true });
  try {
    execFileSync(
      'curl',
      ['-fSL', '--retry', '2', '--max-time', '120', '-A', USER_AGENT, '-o', tmpFile, url],
      { stdio: 'pipe' }
    );
    return fs.readFileSync(tmpFile);
  } catch {
    throw new Error(`下載失敗 (${url}): ${lastError.message}`);
  } finally {
    if (fs.existsSync(tmpFile)) fs.rmSync(tmpFile, { force: true });
  }
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const tools =
    process.platform === 'win32'
      ? [
          { cmd: 'tar', args: ['-xf', zipPath, '-C', destDir] },
          {
            cmd: 'powershell',
            args: [
              '-NoProfile',
              '-Command',
              `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${destDir}' -Force`,
            ],
          },
        ]
      : [
          { cmd: 'unzip', args: ['-oq', zipPath, '-d', destDir] },
          { cmd: '7z', args: ['x', '-y', `-o${destDir}`, zipPath] },
        ];

  for (const t of tools) {
    try {
      execFileSync(t.cmd, t.args, { stdio: 'pipe' });
      return;
    } catch {
      // 嘗試下一個工具
    }
  }
  throw new Error(`無法解壓 ZIP 檔案: ${zipPath}`);
}

function pickPreferredDistributions(distributions, preferredFormat) {
  const valid = (distributions || []).filter((d) => d.resourceDownloadUrl || d.url);
  if (valid.length === 0) return [];

  const getFmt = (d) =>
    `${d.formatName || ''} ${d.format || ''} ${d.resourceDescription || ''} ${d.resourceDownloadUrl || d.url || ''}`.toUpperCase();
  const byFormat = (fmt) => valid.filter((d) => getFmt(d).includes(fmt));

  let candidates = valid;
  if (preferredFormat === 'json') {
    const jsonList = byFormat('JSON');
    if (jsonList.length > 0) candidates = jsonList;
  } else {
    const csvList = byFormat('CSV');
    if (csvList.length > 0) candidates = csvList;
    else {
      const zipList = byFormat('ZIP');
      if (zipList.length > 0) candidates = zipList;
      else {
        const xlsxList = byFormat('XLSX');
        if (xlsxList.length > 0) candidates = xlsxList;
      }
    }
  }

  // 若同一資料集包含多個歷史月份或年度（如桃園市 111年1月..115年10月、臺南市 112年..114年），僅取最新一期
  let maxPeriod = -1;
  const withPeriod = candidates.map((d) => {
    const desc = d.resourceDescription || '';
    const ymMatch = desc.match(/(\d{2,3})年\s*0?(\d{1,2})月/);
    if (ymMatch) {
      const p = Number(ymMatch[1]) * 100 + Number(ymMatch[2]);
      if (p > maxPeriod) maxPeriod = p;
      return { d, p };
    }
    const yMatch = desc.match(/(\d{2,3})年/);
    const p = yMatch ? Number(yMatch[1]) * 100 : -1;
    if (p > maxPeriod) maxPeriod = p;
    return { d, p };
  });

  if (maxPeriod > 0) {
    return withPeriod.filter((x) => x.p === maxPeriod).map((x) => x.d);
  }

  return candidates;
}

async function resolveSourceUrls(source) {
  if (source.type === 'opendata-id') {
    const buf = await fetchBuffer(`https://data.gov.tw/api/v2/rest/dataset/${source.datasetId}`, 20_000);
    const json = JSON.parse(buf.toString('utf8'));
    const dists = pickPreferredDistributions(json.result?.distribution, source.format);
    return dists.map((d, idx) => ({
      url: d.resourceDownloadUrl || d.url,
      label: d.resourceDescription || `part-${idx + 1}`,
    }));
  }

  if (source.type === 'taichung-index') {
    const csvText = decodeTextAuto(await fetchBuffer(source.indexUrl, 20_000));
    const rows = csvText.split(/\r?\n/).filter((l) => l.includes('drive.google.com'));
    let bestYm = -1;
    let bestUrl = null;
    for (const line of rows) {
      const idMatch = line.match(/drive\.google\.com\/file\/d\/([^/]+)/);
      if (!idMatch) continue;
      const ymMatch = line.match(/(\d{2,3})年\s*0?(\d{1,2})月/);
      const ym = ymMatch ? Number(ymMatch[1]) * 100 + Number(ymMatch[2]) : 0;
      if (ym >= bestYm) {
        bestYm = ym;
        bestUrl = `https://drive.usercontent.google.com/download?id=${idMatch[1]}&export=download&confirm=t`;
      }
    }
    return bestUrl ? [{ url: bestUrl, label: `taichung-${bestYm}` }] : [];
  }

  if (source.type === 'html-csv-links') {
    const html = (await fetchBuffer(source.pageUrl, 20_000)).toString('utf8');
    const regex = /href=["']([^"']+\.csv)["']/gi;
    const urls = [];
    let m;
    while ((m = regex.exec(html)) !== null) {
      urls.push({ url: new URL(m[1], source.pageUrl).toString(), label: path.basename(m[1]) });
    }
    return urls;
  }

  throw new Error(`尚未實作的來源類型: ${source.type} (${source.county})`);
}

function convertXlsxToCsv(xlsxPath, csvPath) {
  const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
  execFileSync(pyCmd, [XLSX_CONVERTER, xlsxPath, csvPath], { stdio: 'pipe' });
}

function collectDataFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectDataFiles(full));
    } else if (/\.(csv|json|txt)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 下載並轉存指定縣市的門牌原始檔至 data/doorplates-raw/<county>/
 *
 * @param {{ mode?: 'local'|'ci', counties?: string[] }} options
 * @returns {Promise<{ succeeded: string[], failed: Array<{county: string, error: string}> }>}
 */
export async function fetchCountiesDoorplates({ mode = 'local', counties = null } = {}) {
  const targets = DOORPLATE_SOURCES.filter((s) => {
    if (counties && counties.length > 0 && !counties.includes(s.county)) return false;
    if (mode === 'ci' && s.twOnly) return false;
    return true;
  });

  const succeeded = [];
  const failed = [];

  for (const source of targets) {
    const countyDir = path.join(RAW_BASE_DIR, source.county);
    if (fs.existsSync(countyDir)) {
      fs.rmSync(countyDir, { recursive: true, force: true });
    }
    fs.mkdirSync(countyDir, { recursive: true });

    try {
      console.log(`📥 [${source.county}] 正在取得資料來源連結...`);
      const items = await resolveSourceUrls(source);
      if (items.length === 0) {
        throw new Error('找不到任何可下載的資源連結');
      }

      let fileIndex = 0;
      for (const item of items) {
        const rawBuf = await fetchBuffer(item.url);
        fileIndex += 1;

        if (rawBuf.subarray(0, ZIP_MAGIC.length).equals(ZIP_MAGIC)) {
          const isXlsx =
            item.url.toLowerCase().includes('.xlsx') ||
            rawBuf.includes(Buffer.from('xl/workbook.xml'));

          if (isXlsx) {
            const xlsxPath = path.join(countyDir, `sheet_${fileIndex}.xlsx`);
            const csvOutPath = path.join(countyDir, `data_${fileIndex}.csv`);
            fs.writeFileSync(xlsxPath, rawBuf);
            convertXlsxToCsv(xlsxPath, csvOutPath);
            fs.rmSync(xlsxPath, { force: true });
          } else {
            const zipPath = path.join(countyDir, `archive_${fileIndex}.zip`);
            const unzipDir = path.join(countyDir, `unzipped_${fileIndex}`);
            fs.writeFileSync(zipPath, rawBuf);
            extractZip(zipPath, unzipDir);
            fs.rmSync(zipPath, { force: true });

            const extractedFiles = collectDataFiles(unzipDir);
            for (const ef of extractedFiles) {
              const text = decodeTextAuto(fs.readFileSync(ef));
              const outName = `data_${fileIndex}_${path.basename(ef)}`;
              fs.writeFileSync(path.join(countyDir, outName), text, 'utf8');
            }
            if (fs.existsSync(unzipDir)) {
              fs.rmSync(unzipDir, { recursive: true, force: true });
            }
          }
        } else {
          const text = decodeTextAuto(rawBuf);
          const ext = source.format === 'json' ? 'json' : 'csv';
          fs.writeFileSync(path.join(countyDir, `data_${fileIndex}.${ext}`), text, 'utf8');
        }
      }

      const savedFiles = collectDataFiles(countyDir);
      console.log(`  ✔ [${source.county}] 完成（共 ${savedFiles.length} 個 UTF-8 檔案）`);
      succeeded.push(source.county);
    } catch (err) {
      console.warn(`  ⚠️ [${source.county}] 下載失敗: ${err.message}`);
      failed.push({ county: source.county, error: err.message });
    }
  }

  return { succeeded, failed };
}

// 支援直接從 CLI 執行
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const modeArg = args.find((a) => a.startsWith('--mode='));
  const countiesArg = args.find((a) => a.startsWith('--counties='));
  const mode = modeArg ? modeArg.split('=')[1] : 'local';
  const counties = countiesArg
    ? countiesArg.split('=')[1].split(',').map((s) => s.trim()).filter(Boolean)
    : null;

  console.log(`🚀 門牌資料下載啟動 (mode=${mode}${counties ? `, counties=${counties.join(',')}` : ''})`);

  fetchCountiesDoorplates({ mode, counties })
    .then(({ succeeded, failed }) => {
      console.log(`\n📊 下載總結：成功 ${succeeded.length} 縣市，失敗 ${failed.length} 縣市`);
      if (failed.length > 0) {
        console.log('失敗清單:', failed);
      }
    })
    .catch((err) => {
      console.error('❌ 執行失敗:', err);
      process.exit(1);
    });
}
