/**
 * 中華郵政郵遞區號資料同步至 Supabase 主腳本
 *
 * 串接下載、DBF 解析、資料驗證閘門與 Supabase 零停機原子切換流程。
 * 支援 --dry-run 模式進行本地或 CI 試跑驗證，不寫入資料庫。
 *
 * 主要功能：
 *   - 呼叫 fetchLatestRallDbf 下載並提取官方最新 rall1.dbf
 *   - 呼叫 parseRallDbf 與 validatePostalRecords 進行 Big5 解碼與品質把關
 *   - 透過 postal_sync_meta 比對版本，無異動時自動跳過寫入
 *   - 在單一 Transaction 內以暫存表 (roads_staging) 批次寫入並原子切換 public.roads
 *
 * 依賴服務：
 *   - PostgreSQL / Supabase: 透過環境變數 DATABASE_URL 連線
 *
 * 使用範例：
 *   node scripts/sync/sync-supabase.mjs --dry-run
 *   node scripts/sync/sync-supabase.mjs
 *
 * 注意事項：
 *   - 正式寫入模式需設定 DATABASE_URL 環境變數
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client } from 'pg';
import dotenv from 'dotenv';
import { fetchLatestRallDbf } from './fetch-chunghwa-post.mjs';
import { parseRallDbf, validatePostalRecords } from './parse-rall-dbf.mjs';
import { buildCorrectionsJson } from './build-corrections.mjs';

dotenv.config({ path: '.env.local' });
dotenv.config({ path: '.env' });

const ROAD_COLUMNS = [
  'id', 'office', 'zip3a', 'zipcode', 'city', 'area', 'area1', 'road', 'scoop', 'even',
  'cmp_lable', 'lane', 'lane1', 'alley', 'alley1', 'no_bgn', 'no_bgn1', 'no_end', 'no_end1',
  'floor', 'floor1', 'lane11', 'lane22', 'alley11', 'alley22', 'road_no', 'road1', 'eroad',
  'rmk', 'rmk1', 'zip3rmk', 'ecity', 'earea', 'uword', 'isn', 'iss', 'department', 'bn1',
];

const BATCH_SIZE = 500;

function parseArgs(argv) {
  return {
    dryRun: argv.includes('--dry-run') || process.env.DRY_RUN === 'true',
    force: argv.includes('--force') || process.env.FORCE_SYNC === 'true',
    keepTemp: argv.includes('--keep-temp'),
  };
}

function createPgClient() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('未設定 DATABASE_URL 環境變數，無法連線至 Supabase');
  }
  const isLocal =
    connectionString.includes('localhost') ||
    connectionString.includes('127.0.0.1');

  return new Client({
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  });
}

async function ensureMetaTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.postal_sync_meta (
      id TEXT PRIMARY KEY,
      version TEXT NOT NULL,
      total_rows INTEGER NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

async function getLastSyncedMeta(client) {
  const res = await client.query(
    `SELECT version, total_rows, updated_at FROM public.postal_sync_meta WHERE id = 'chunghwa_post_33'`
  );
  return res.rows[0] || null;
}

async function batchInsertStaging(client, records) {
  const colList = ROAD_COLUMNS.join(', ');
  const colCount = ROAD_COLUMNS.length;

  for (let start = 0; start < records.length; start += BATCH_SIZE) {
    const chunk = records.slice(start, start + BATCH_SIZE);
    const values = [];
    const placeholders = [];

    for (let rIdx = 0; rIdx < chunk.length; rIdx += 1) {
      const row = chunk[rIdx];
      const base = rIdx * colCount;
      const rowPlaceholders = [];
      for (let cIdx = 0; cIdx < colCount; cIdx += 1) {
        rowPlaceholders.push(`$${base + cIdx + 1}`);
        values.push(row[ROAD_COLUMNS[cIdx]] ?? '');
      }
      placeholders.push(`(${rowPlaceholders.join(', ')})`);
    }

    await client.query(
      `INSERT INTO public.roads_staging (${colList}) VALUES ${placeholders.join(', ')}`,
      values
    );

    if ((start / BATCH_SIZE) % 20 === 0 || start + chunk.length === records.length) {
      console.log(`  ↳ 已寫入暫存表: ${start + chunk.length} / ${records.length} 筆`);
    }
  }
}

async function syncToSupabase(version, records, stats, force) {
  const client = createPgClient();
  await client.connect();
  console.log('🔗 已連線至 Supabase PostgreSQL');

  try {
    await ensureMetaTable(client);
    const lastMeta = await getLastSyncedMeta(client);
    if (
      !force &&
      lastMeta &&
      lastMeta.version === version &&
      Number(lastMeta.total_rows) === stats.totalRows
    ) {
      console.log(
        `⏭️ 版本 ${version} (${stats.totalRows} 筆) 已與線上資料庫一致，略過本次寫入`
      );
      return { skipped: true };
    }

    console.log('🔄 開始 Transaction 零停機更新 (Staging Table Swap)...');
    await client.query('BEGIN');

    await client.query('DROP TABLE IF EXISTS public.roads_staging');
    await client.query(`
      CREATE TABLE public.roads_staging (
        id VARCHAR(20),
        office VARCHAR(100),
        zip3a VARCHAR(10),
        zipcode VARCHAR(10) NOT NULL,
        city VARCHAR(50) NOT NULL,
        area VARCHAR(50) NOT NULL,
        area1 VARCHAR(50),
        road VARCHAR(100) NOT NULL,
        scoop VARCHAR(200),
        even VARCHAR(10),
        cmp_lable VARCHAR(20),
        lane VARCHAR(20),
        lane1 VARCHAR(20),
        alley VARCHAR(20),
        alley1 VARCHAR(20),
        no_bgn VARCHAR(20),
        no_bgn1 VARCHAR(20),
        no_end VARCHAR(20),
        no_end1 VARCHAR(20),
        floor VARCHAR(20),
        floor1 VARCHAR(20),
        lane11 VARCHAR(20),
        lane22 VARCHAR(20),
        alley11 VARCHAR(20),
        alley22 VARCHAR(20),
        road_no VARCHAR(20),
        road1 VARCHAR(100),
        eroad VARCHAR(200),
        rmk VARCHAR(50),
        rmk1 VARCHAR(50),
        zip3rmk VARCHAR(20),
        ecity VARCHAR(100),
        earea VARCHAR(100),
        uword VARCHAR(50),
        isn VARCHAR(20),
        iss VARCHAR(20),
        department VARCHAR(100),
        bn1 VARCHAR(100),
        created_at TIMESTAMP DEFAULT NOW()
      );
    `);

    await batchInsertStaging(client, records);

    const countRes = await client.query('SELECT COUNT(*)::int AS cnt FROM public.roads_staging');
    if (countRes.rows[0].cnt !== stats.totalRows) {
      throw new Error(
        `暫存表筆數核對失敗 (預期 ${stats.totalRows}，實際 ${countRes.rows[0].cnt})`
      );
    }

    console.log('⚡ 正在切換資料表並重建索引...');
    await client.query('DROP TABLE IF EXISTS public.roads');
    await client.query('ALTER TABLE public.roads_staging RENAME TO roads');

    await client.query('CREATE INDEX IF NOT EXISTS idx_roads_city ON public.roads(city)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_roads_area ON public.roads(area)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_roads_zipcode ON public.roads(zipcode)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_roads_city_area ON public.roads(city, area)');
    await client.query('CREATE INDEX IF NOT EXISTS idx_roads_road ON public.roads(road)');

    await client.query(
      `
      INSERT INTO public.postal_sync_meta (id, version, total_rows, updated_at)
      VALUES ('chunghwa_post_33', $1, $2, NOW())
      ON CONFLICT (id) DO UPDATE
      SET version = EXCLUDED.version,
          total_rows = EXCLUDED.total_rows,
          updated_at = NOW()
      `,
      [version, stats.totalRows]
    );

    await client.query('COMMIT');
    console.log(`✅ Supabase 更新完成！目前版本: ${version}（共 ${stats.totalRows} 筆）`);
    return { skipped: false };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function main() {
  const { dryRun, force, keepTemp } = parseArgs(process.argv.slice(2));
  const workDir = path.join(os.tmpdir(), `postal-sync-${Date.now()}`);

  try {
    const { version, dbfPath, dbfPaths } = await fetchLatestRallDbf(workDir);
    console.log('📄 正在解析 rall1.dbf...');
    const { records } = parseRallDbf(dbfPath);
    const stats = validatePostalRecords(records);

    console.log(
      `✅ 資料驗證通過：版本 ${version}｜總筆數 ${stats.totalRows}｜縣市 ${stats.cityCount}｜行政區 ${stats.areaCount}`
    );

    if (dryRun) {
      console.log('🧪 DRY-RUN 模式：跳過寫入 Supabase 與產出對照檔，驗證完成。');
      return;
    }

    const corrStats = buildCorrectionsJson({ rallRecords: records, dbfPaths });
    console.log(
      `📝 已更新錯字對照表 (public/corrections.json): 錯字 ${corrStats.wordsCount}｜簡稱 ${corrStats.placesCount}｜路名 ${corrStats.roadsCount}`
    );

    await syncToSupabase(version, records, stats, force);
  } finally {
    if (!keepTemp) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error('❌ 同步作業失敗:', error.message);
  process.exit(1);
});
