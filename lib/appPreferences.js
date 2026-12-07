/**
 * 全站主題（深淺模式）與語系（繁中 / 英文）偏好設定模組
 *
 * 提供 React Context 與 Hook，管理全站的深淺色切換（寫入 documentElement[data-theme]）
 * 及繁中／英文雙語介面切換，並自動保存使用者偏好至 localStorage。
 *
 * 主要功能：
 *   - AppPreferencesProvider: 全域包裹元件，初始化並同步主題與語系狀態
 *   - useAppPreferences: 回傳 theme、toggleTheme、lang、toggleLang 與字典翻譯函式 t
 *   - MESSAGES: 繁體中文 (zh) 與英文 (en) 介面字典
 *
 * 注意事項：
 *   - 僅於瀏覽器環境存取 localStorage 與 matchMedia，相容 Next.js SSR
 */

import React, { createContext, useContext, useState, useEffect } from 'react';

export const MESSAGES = {
  zh: {
    siteTitle: '小白玩AI - 3+3郵遞區號小助手',
    homeBtn: '返回首頁',
    apiDocsBtn: 'API 文件',
    reloadBtn: '重新載入頁面',
    darkModeBtn: '深色模式',
    lightModeBtn: '淺色模式',
    langSwitchBtn: 'EN',
    quickSearchTitle: '快速查詢',
    quickSearchSubtitle: '輸入地址或郵遞區號，快速查詢相關資訊',
    tabAddress: '地址查詢',
    tabFullAddress: '完整地址查詢',
    fullAddressLabel: '完整地址查詢',
    fullAddressPlaceholder: '請輸入完整地址，例如：臺北市信義區市府路1號',
    fullAddressHelper: '輸入完整地址，系統會自動解析並查詢對應的郵遞區號與門牌提示',
    postalCodeLabel: '郵遞區號查詢',
    postalCodePlaceholder: '請輸入郵遞區號，例如: 100',
    postalCodeHelper: '輸入郵遞區號(3+2或3+3格式)進行查詢',
    searchBtn: '查詢',
    loadingBtn: '載入中...',
    resultsTitle: '查詢結果',
    exactMatch: '完全匹配',
    nearestMatch: '最接近匹配',
    distanceUnit: '號',
    originalMatch: '無法精確匹配',
    zhAddressLabel: '中文地址：',
    enAddressLabel: 'English Address：',
    nearestNotice: '未找到完全符合的門牌號碼，顯示最接近的範圍。',
    nearestDiffPrefix: '與您搜尋的門牌號碼相差',
    originalNotice: '無法找到相近的門牌號碼範圍，顯示所有可能的結果。',
    sameRoadTitle: '相同路名的所有記錄',
    colCity: '縣市',
    colDistrict: '區域',
    colZipcode: '郵遞區號',
    colRoad: '道路',
    colRange: '投遞範圍',
    cityPlaceholder: '選擇縣市',
    districtPlaceholder: '選擇區域',
    roadPlaceholder: '輸入道路門號 (例如: 中山路1號)',
    doorplateHintPrefix: '門牌提示：',
    doorplateExists: '✓ 門牌存在',
    applyFix: '點此套用',
    suggestFixPrefix: '✨ 建議修正為：',
    alertFullAddress: '請輸入完整地址',
  },
  en: {
    siteTitle: 'Taiwan 3+3 Postal Code Finder',
    homeBtn: 'Home',
    apiDocsBtn: 'API Docs',
    reloadBtn: 'Reload',
    darkModeBtn: 'Dark',
    lightModeBtn: 'Light',
    langSwitchBtn: '繁中',
    quickSearchTitle: 'Quick Lookup',
    quickSearchSubtitle: 'Search Taiwan 3+3 postal codes by address or zip code',
    tabAddress: 'By District',
    tabFullAddress: 'Full Address',
    fullAddressLabel: 'Full Address Lookup',
    fullAddressPlaceholder: 'Enter full address, e.g. 臺北市信義區市府路1號',
    fullAddressHelper: 'Auto-parses Chinese address with real doorplate hints & typo correction',
    postalCodeLabel: 'Postal Code Lookup',
    postalCodePlaceholder: 'Enter 3+2 or 3+3 postal code, e.g. 100',
    postalCodeHelper: 'Search districts and roads by 3+2 or 3+3 postal code',
    searchBtn: 'Search',
    loadingBtn: 'Loading...',
    resultsTitle: 'Results',
    exactMatch: 'Exact Match',
    nearestMatch: 'Nearest Match',
    distanceUnit: 'no.',
    originalMatch: 'Approximate',
    zhAddressLabel: 'Chinese Address: ',
    enAddressLabel: 'English Address: ',
    nearestNotice: 'No exact doorplate match found; showing the closest delivery range.',
    nearestDiffPrefix: 'Distance from searched number:',
    originalNotice: 'Could not narrow down the number range; showing all matching records.',
    sameRoadTitle: 'All Records on Same Road',
    colCity: 'City',
    colDistrict: 'District',
    colZipcode: 'Postal Code',
    colRoad: 'Road',
    colRange: 'Delivery Range',
    cityPlaceholder: 'Select City',
    districtPlaceholder: 'Select District',
    roadPlaceholder: 'Road & number (e.g. 中山路1號)',
    doorplateHintPrefix: 'Doorplates:',
    doorplateExists: '✓ Verified doorplate',
    applyFix: 'Apply',
    suggestFixPrefix: '✨ Suggested fix: ',
    alertFullAddress: 'Please enter a full address',
  },
};

const AppPreferencesContext = createContext({
  theme: 'light',
  toggleTheme: () => {},
  lang: 'zh',
  toggleLang: () => {},
  t: MESSAGES.zh,
});

export function AppPreferencesProvider({ children }) {
  const [theme, setTheme] = useState('light');
  const [lang, setLang] = useState('zh');

  useEffect(() => {
    try {
      const savedTheme = localStorage.getItem('postal_theme');
      const prefersDark =
        window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      const initialTheme = savedTheme || (prefersDark ? 'dark' : 'light');
      setTheme(initialTheme);
      document.documentElement.setAttribute('data-theme', initialTheme);

      const savedLang = localStorage.getItem('postal_lang');
      if (savedLang === 'zh' || savedLang === 'en') {
        setLang(savedLang);
      }
    } catch {
      // 忽略瀏覽器隱私模式下的存取限制
    }
  }, []);

  const toggleTheme = () => {
    setTheme((prev) => {
      const next = prev === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      try {
        localStorage.setItem('postal_theme', next);
      } catch {
        // ignore
      }
      return next;
    });
  };

  const toggleLang = () => {
    setLang((prev) => {
      const next = prev === 'zh' ? 'en' : 'zh';
      try {
        localStorage.setItem('postal_lang', next);
      } catch {
        // ignore
      }
      return next;
    });
  };

  return (
    <AppPreferencesContext.Provider
      value={{
        theme,
        toggleTheme,
        lang,
        toggleLang,
        t: MESSAGES[lang] || MESSAGES.zh,
      }}
    >
      {children}
    </AppPreferencesContext.Provider>
  );
}

export function useAppPreferences() {
  return useContext(AppPreferencesContext);
}
