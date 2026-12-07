/**
 * 中華郵政 3+3 郵遞區號官方資料下載與解壓模組
 *
 * 自動連線中華郵政官方下載頁面，偵測最新版本的 3+3 郵遞區號分割壓縮檔（RAR），
 * 驗證來源網域與檔案完整性後下載並解壓取得 rall1.dbf 主資料檔。
 *
 * 主要功能：
 *   - 爬取中華郵政下載頁面並篩選 *.post.gov.tw 官方最新版本的分片 RAR
 *   - 下載並驗證 RAR 檔頭魔數與最小檔案大小
 *   - 跨平台呼叫 unar / UnRAR / 7z 解壓取得安裝程式 (.exe)
 *   - 透過 gea-unpack.mjs 提取 rall1.dbf
 *
 * 函數：
 *   - fetchLatestRallDbf: 執行完整下載與解壓流程並回傳版本號與 DBF 路徑
 *
 * 注意事項：
 *   - Linux / GitHub Actions 環境需預先安裝 unar 或 unrar；Windows 需有 WinRAR (UnRAR.exe) 或 7z
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { extractFilesFromGeaExe } from './gea-unpack.mjs';

const DOWNLOAD_PAGE_URL =
  'https://www.post.gov.tw/post/internet/Download/index.jsp?ID=220306';
const RAR_MAGIC = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]);
const MIN_PART_BYTES = 1024 * 1024;
const MIN_EXE_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 180_000;
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function isOfficialPostUrl(url) {
  return (
    url.protocol === 'https:' &&
    (url.hostname === 'post.gov.tw' || url.hostname.endsWith('.post.gov.tw')) &&
    url.pathname.startsWith('/post/download/')
  );
}

async function fetchWithRetry(url, asBuffer = false, maxAttempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          'user-agent': USER_AGENT,
          accept: '*/*',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return asBuffer
        ? Buffer.from(await response.arrayBuffer())
        : await response.text();
    } catch (error) {
      lastError = error;
      const causeMsg = error.cause ? ` (${error.cause.code || error.cause.message})` : '';
      console.warn(`  ⚠️ 第 ${attempt}/${maxAttempts} 次嘗試失敗: ${error.message}${causeMsg}`);
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, attempt * 2500));
      }
    }
  }
  const causeMsg = lastError.cause ? ` (${lastError.cause.code || lastError.cause.message})` : '';
  throw new Error(`下載失敗 (${url}): ${lastError.message}${causeMsg}`);
}

function downloadFileWithCurl(url, destPath) {
  execFileSync(
    'curl',
    [
      '-fSL',
      '--retry',
      '4',
      '--retry-delay',
      '3',
      '--connect-timeout',
      '30',
      '--max-time',
      '180',
      '-A',
      USER_AGENT,
      '-o',
      destPath,
      url,
    ],
    { stdio: 'pipe' }
  );
  return fs.readFileSync(destPath);
}

/**
 * 解析中華郵政頁面上的最新 Zip33Setup 分片 RAR 連結
 *
 * @returns {Promise<{ version: string, partUrls: string[] }>}
 */
export async function discoverLatestInstaller() {
  const html = await fetchWithRetry(DOWNLOAD_PAGE_URL, false);
  const hrefRegex = /href=["']([^"']+)["']/gi;
  const groups = new Map();

  let match;
  while ((match = hrefRegex.exec(html)) !== null) {
    let url;
    try {
      url = new URL(match[1], DOWNLOAD_PAGE_URL);
    } catch {
      continue;
    }
    if (!isOfficialPostUrl(url)) continue;

    const fileName = decodeURIComponent(path.posix.basename(url.pathname));
    const partMatch = fileName.match(
      /^(Zip33U?setup_(V?\d+)(?:_\d+)?\.part)(\d+)(\.rar)$/i
    );
    if (!partMatch) continue;

    const [, prefix, version, partNumText, ext] = partMatch;
    const key = `${prefix.toLowerCase()}${ext.toLowerCase()}`;
    if (!groups.has(key)) {
      groups.set(key, {
        version: version.toUpperCase(),
        parts: new Map(),
      });
    }
    groups.get(key).parts.set(Number(partNumText), url.toString());
  }

  const validSets = [...groups.values()]
    .map((g) => ({
      version: g.version,
      sortedParts: [...g.parts.entries()].sort(([a], [b]) => a - b),
    }))
    .filter(
      ({ sortedParts }) =>
        sortedParts.length > 0 &&
        sortedParts.every(([num], idx) => num === idx + 1)
    )
    .sort(
      (a, b) =>
        Number(b.version.replace(/^V/i, '')) -
        Number(a.version.replace(/^V/i, ''))
    );

  if (validSets.length === 0) {
    throw new Error('中華郵政頁面找不到完整的 Zip33 3+3 郵遞區號安裝檔');
  }

  return {
    version: validSets[0].version,
    partUrls: validSets[0].sortedParts.map(([, u]) => u),
  };
}

function extractRarArchive(firstPartPath, destDir) {
  const candidates =
    process.platform === 'win32'
      ? [
          { cmd: 'C:\\Program Files\\WinRAR\\UnRAR.exe', args: ['x', '-y', firstPartPath, `${destDir}\\`] },
          { cmd: 'C:\\Program Files\\7-Zip\\7z.exe', args: ['x', '-y', `-o${destDir}`, firstPartPath] },
          { cmd: 'unar', args: ['-quiet', '-force-overwrite', '-o', destDir, firstPartPath] },
        ]
      : [
          { cmd: 'unar', args: ['-quiet', '-force-overwrite', '-o', destDir, firstPartPath] },
          { cmd: 'unrar', args: ['x', '-y', firstPartPath, `${destDir}/`] },
          { cmd: '7z', args: ['x', '-y', `-o${destDir}`, firstPartPath] },
        ];

  for (const tool of candidates) {
    try {
      execFileSync(tool.cmd, tool.args, { stdio: 'pipe' });
      return;
    } catch {
      // 嘗試下一個解壓縮工具
    }
  }
  throw new Error('找不到可用的 RAR 解壓工具（需安裝 unar、unrar 或 7z）');
}

function findExeFile(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findExeFile(fullPath);
      if (nested) return nested;
    } else if (
      entry.name.toLowerCase().endsWith('.exe') &&
      fs.statSync(fullPath).size >= MIN_EXE_BYTES
    ) {
      return fullPath;
    }
  }
  return null;
}

/**
 * 下載並解壓最新中華郵政 3+3 郵遞區號資料檔 (rall1.dbf)
 *
 * @param {string} workDir - 暫存工作目錄
 * @returns {Promise<{ version: string, dbfPath: string, exePath: string }>}
 */
export async function fetchLatestRallDbf(workDir) {
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  console.log(`🔍 正在檢查中華郵政最新 3+3 郵遞區號版本...`);
  const { version, partUrls } = await discoverLatestInstaller();
  console.log(`📦 偵測到最新版本: ${version}（共 ${partUrls.length} 個分片）`);

  for (let i = 0; i < partUrls.length; i += 1) {
    const url = partUrls[i];
    const dest = path.join(workDir, `part${i + 1}.rar`);
    let bytes;
    try {
      bytes = await fetchWithRetry(url, true);
    } catch (fetchErr) {
      console.warn(`  ↪ fetch 下載失敗，改用 curl 重試: ${fetchErr.message}`);
      bytes = downloadFileWithCurl(url, dest);
    }

    if (bytes.length < MIN_PART_BYTES) {
      throw new Error(`分片檔案過小 (${bytes.length} bytes): ${url}`);
    }
    if (!bytes.subarray(0, RAR_MAGIC.length).equals(RAR_MAGIC)) {
      throw new Error(`分片檔案非合法 RAR 格式: ${url}`);
    }

    fs.writeFileSync(dest, bytes);
    console.log(`  ✔ [${i + 1}/${partUrls.length}] 已下載 ${(bytes.length / 1024 / 1024).toFixed(2)} MB`);
  }

  console.log('📂 正在解壓分片 RAR 檔案...');
  extractRarArchive(path.join(workDir, 'part1.rar'), workDir);

  const exePath = findExeFile(workDir);
  if (!exePath) {
    throw new Error('RAR 解壓後找不到安裝程式 (.exe)');
  }

  console.log(`🔓 正在從 ${path.basename(exePath)} 提取 rall1.dbf 與校正對照表...`);
  const extractedDir = path.join(workDir, 'extracted');
  const extracted = extractFilesFromGeaExe(exePath, extractedDir, [
    'rall1.dbf',
    'uroad.dbf',
    'uroad1.dbf',
    'errword.dbf',
    'cityarea.dbf',
    'Inds.DBF',
  ]);
  const dbfPath = extracted['rall1.dbf'];

  if (!dbfPath || !fs.existsSync(dbfPath) || fs.statSync(dbfPath).size === 0) {
    throw new Error('提取 rall1.dbf 失敗或檔案為空');
  }

  return { version, dbfPath, exePath, dbfPaths: extracted };
}
