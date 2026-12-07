"""XLSX 門牌試算表轉 UTF-8 CSV 轉換腳本

使用 Python 內建標準函式庫（zipfile、xml.etree.ElementTree、csv）
將政府開放資料平台提供的 .xlsx 門牌檔案串流轉換為標準 UTF-8 CSV，
避免額外相依套件並確保 Windows 與 Linux (GitHub Actions) 皆可直接執行。

主要功能：
    - 解析 xl/sharedStrings.xml 共用字串表
    - 以 iterparse 串流讀取第一張工作表 (sheet1.xml) 儲存格資料
    - 依據儲存格欄位座標 (A1, B1...) 對齊並輸出標準 CSV

函數：
    - convert_xlsx_to_csv: 將指定的 .xlsx 檔案轉換為 .csv 檔案

使用範例：
    python scripts/doorplates/xlsx-to-csv.py input.xlsx output.csv

注意事項：
    - 僅依賴 Python 3 標準函式庫，無需 pip install
"""

import csv
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

NS_MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def col_ref_to_index(ref: str) -> int:
    """將 Excel 欄位座標（如 'A1'、'AA5'）轉為 0-based 欄位索引。"""
    m = re.match(r"([A-Za-z]+)", ref)
    if not m:
        return 0
    col_str = m.group(1).upper()
    idx = 0
    for ch in col_str:
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return idx - 1


def load_shared_strings(zf: zipfile.ZipFile) -> list[str]:
    """讀取 sharedStrings.xml 建立共用字串索引表。"""
    if "xl/sharedStrings.xml" not in zf.namelist():
        return []
    strings: list[str] = []
    with zf.open("xl/sharedStrings.xml") as f:
        for event, elem in ET.iterparse(f, events=("end",)):
            if elem.tag == f"{NS_MAIN}si":
                parts = [t.text or "" for t in elem.iter(f"{NS_MAIN}t")]
                strings.append("".join(parts))
                elem.clear()
    return strings


def convert_xlsx_to_csv(xlsx_path: str, csv_path: str) -> int:
    """將 .xlsx 第一張工作表串流轉為 UTF-8 CSV，回傳輸出列數。"""
    row_count = 0
    with zipfile.ZipFile(xlsx_path, "r") as zf:
        shared = load_shared_strings(zf)
        sheet_names = sorted(
            n for n in zf.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")
        )
        if not sheet_names:
            raise ValueError(f"XLSX 中找不到工作表: {xlsx_path}")

        with zf.open(sheet_names[0]) as sf, open(
            csv_path, "w", encoding="utf-8", newline=""
        ) as out_f:
            writer = csv.writer(out_f)
            current_row: dict[int, str] = {}
            max_col = -1

            for event, elem in ET.iterparse(sf, events=("end",)):
                if elem.tag == f"{NS_MAIN}c":
                    ref = elem.attrib.get("r", "")
                    col_idx = col_ref_to_index(ref) if ref else (max_col + 1)
                    cell_type = elem.attrib.get("t", "")
                    val = ""

                    if cell_type == "inlineStr":
                        val = "".join(t.text or "" for t in elem.iter(f"{NS_MAIN}t"))
                    else:
                        v_elem = elem.find(f"{NS_MAIN}v")
                        if v_elem is not None and v_elem.text is not None:
                            if cell_type == "s":
                                s_idx = int(v_elem.text)
                                val = shared[s_idx] if 0 <= s_idx < len(shared) else ""
                            else:
                                val = v_elem.text

                    current_row[col_idx] = val
                    if col_idx > max_col:
                        max_col = col_idx
                    elem.clear()

                elif elem.tag == f"{NS_MAIN}row":
                    if max_col >= 0:
                        row_list = [current_row.get(i, "") for i in range(max_col + 1)]
                        writer.writerow(row_list)
                        row_count += 1
                    current_row = {}
                    max_col = -1
                    elem.clear()

    return row_count


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python xlsx-to-csv.py <input.xlsx> <output.csv>", file=sys.stderr)
        sys.exit(1)
    total = convert_xlsx_to_csv(sys.argv[1], sys.argv[2])
    print(f"Converted {total} rows -> {sys.argv[2]}")
