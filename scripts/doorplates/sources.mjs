/**
 * 全台各縣市門牌開放資料來源設定檔
 *
 * 統一定義 20 個有公開門牌位置資料的縣市來源（政府資料開放平臺 data.gov.tw、
 * 地方資料平臺或網頁連結），並標記是否受限於台灣境內 IP 存取。
 *
 * 主要功能：
 *   - 集中管理各縣市門牌資料集 ID、動態搜尋關鍵字與格式類型
 *   - 區分 CI 可自動抓取縣市（12 縣市）與台灣本機限定縣市（8 縣市）
 *
 * 匯出項目：
 *   - DOORPLATE_SOURCES: 各縣市門牌來源設定陣列
 *   - NO_DATA_COUNTIES: 目前無公開門牌資料的縣市列表（宜蘭縣、連江縣）
 *
 * 注意事項：
 *   - 高雄市與苗栗縣因每期/每年更換資料集 ID，採標題搜尋模式取得最新一期
 */

export const NO_DATA_COUNTIES = ['宜蘭縣', '連江縣'];

export const DOORPLATE_SOURCES = [
  // === CI (GitHub Actions 海外 IP) 可直接抓取的 12 縣市 ===
  { county: '臺北市', type: 'opendata-id', datasetId: 155472, format: 'csv', twOnly: false },
  { county: '新北市', type: 'opendata-id', datasetId: 168887, format: 'csv', twOnly: false },
  { county: '桃園市', type: 'opendata-id', datasetId: 157689, format: 'csv', twOnly: false },
  {
    county: '臺中市',
    type: 'taichung-index',
    indexUrl:
      'https://newdatacenter.taichung.gov.tw/api/v1/no-auth/resource.download?rid=7090c8eb-fcc7-4cb8-8d0e-843f0654ad95',
    format: 'csv',
    twOnly: false,
  },
  { county: '臺南市', type: 'opendata-id', datasetId: 120044, format: 'csv', twOnly: false },
  {
    county: '基隆市',
    type: 'html-csv-links',
    pageUrl: 'https://www.klcg.gov.tw/tw/civil/2209-292163.html',
    format: 'no-place-csv',
    twOnly: false,
  },
  {
    county: '苗栗縣',
    type: 'opendata-search',
    query: '苗栗縣門牌點位維護系統門牌座標資料',
    titlePattern: /^苗栗縣迄(\d+)年(\d+)月(\d+)日門牌點位維護系統門牌座標資料$/,
    format: 'csv',
    twOnly: false,
  },
  { county: '彰化縣', type: 'opendata-id', datasetId: 170727, format: 'csv', twOnly: false },
  { county: '南投縣', type: 'opendata-id', datasetId: 179397, format: 'csv', twOnly: false },
  { county: '嘉義市', type: 'opendata-id', datasetId: 179401, format: 'csv', twOnly: false },
  { county: '花蓮縣', type: 'opendata-id', datasetId: 175221, format: 'csv', twOnly: false },
  { county: '金門縣', type: 'opendata-id', datasetId: 171571, format: 'json', twOnly: false },

  // === 伺服器限制台灣境內 IP 或需本機抓取的 8 縣市 ===
  {
    county: '高雄市',
    type: 'opendata-search',
    query: '高雄市門牌坐標資料',
    titlePattern: /^高雄市\d+年門牌坐標資料/,
    format: 'csv',
    twOnly: true,
  },
  { county: '新竹市', type: 'opendata-id', datasetId: 157547, format: 'csv', twOnly: true },
  { county: '新竹縣', type: 'opendata-id', datasetId: 172380, format: 'csv', twOnly: true },
  { county: '雲林縣', type: 'opendata-id', datasetId: 166201, format: 'json-or-csv', twOnly: true },
  { county: '嘉義縣', type: 'opendata-id', datasetId: 172873, format: 'csv', twOnly: true },
  { county: '屏東縣', type: 'opendata-id', datasetId: 170847, format: 'csv', twOnly: true },
  { county: '臺東縣', type: 'opendata-id', datasetId: 165619, format: 'csv', twOnly: true },
  { county: '澎湖縣', type: 'opendata-id', datasetId: 170852, format: 'csv', twOnly: true },
];
