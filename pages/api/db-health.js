/**
 * 資料庫健康檢查與保活 API 端點
 *
 * 用於驗證 PostgreSQL / Supabase 資料庫連線狀態，並作為 Vercel Cron 定時保活的目標端點。
 *
 * 主要功能：
 *   - 連線檢查：執行 SELECT id FROM roads LIMIT 1 確保資料庫連線池與資料表查詢運作正常
 *   - REST API 保活：若設定 SUPABASE_URL 與 SUPABASE_ANON_KEY，同步呼叫 PostgREST 端點
 *   - 自動保活：提供 Vercel Cron 與 GitHub Actions 排程呼叫，防止 Supabase 免費專案因無活動休眠
 *
 * API 端點：
 *   - GET /api/db-health: 執行資料庫連線測試並回傳狀態
 *
 * 依賴服務：
 *   - pool: 資料庫連線池 (lib/db)
 *   - Supabase REST API: 選填，透過 SUPABASE_URL 與 SUPABASE_ANON_KEY 觸發 API Gateway 活動
 *
 * 注意事項：
 *   - 僅支援 GET 請求，其他請求方法回傳 405
 */

import pool from '../../lib/db';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ ok: false, message: 'Method not allowed' });
  }

  try {
    await pool.query('SELECT id FROM roads LIMIT 1');

    let restApi = { configured: false };
    const supabaseUrl = process.env.SUPABASE_URL?.replace(/\/+$/, '');
    const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;

    if (supabaseUrl && supabaseAnonKey) {
      try {
        const restResponse = await fetch(
          `${supabaseUrl}/rest/v1/roads?select=id&limit=1`,
          {
            method: 'GET',
            headers: {
              apikey: supabaseAnonKey,
              Authorization: `Bearer ${supabaseAnonKey}`,
            },
          }
        );
        restApi = {
          configured: true,
          ok: restResponse.ok,
          status: restResponse.status,
        };
      } catch (restError) {
        restApi = {
          configured: true,
          ok: false,
          error:
            process.env.NODE_ENV === 'development'
              ? restError.message
              : 'REST ping failed',
        };
      }
    }

    return res.status(200).json({
      ok: true,
      restApi,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    return res.status(503).json({
      ok: false,
      error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
}
