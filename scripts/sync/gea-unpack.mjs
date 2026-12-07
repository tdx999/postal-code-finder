/**
 * Gentee GEA v2 封裝檔解包模組（純 Node.js 實作）
 *
 * 負責從中華郵政「3+3 郵遞區號」Windows 安裝程式（CreateInstall / Gentee GEA v2 格式）
 * 中定位 GEA 標頭、解析檔案表，並以 LZGE + Huffman 演算法解壓取出指定檔案（如 rall1.dbf）。
 * 採用純 Node.js Buffer 實作，無需 C 編譯器即可於 Windows 與 Linux 跨平台執行。
 *
 * 主要功能：
 *   - 定位並解析 GEA v2 標頭與檔案目錄表
 *   - 實作 Gentee Huffman 樹解碼與 LZGE 固實壓縮（Solid）解壓縮
 *   - 依檔名篩選並提取安裝檔內的目標資料檔
 *
 * 函數：
 *   - extractFilesFromGeaExe: 從安裝程式提取指定檔名列表至目標目錄
 *
 * 注意事項：
 *   - 實作依據 Gentee 官方公開的 GEA / LZGE 格式規格
 */

import fs from 'fs';
import path from 'path';

const GEA_MAGIC = Buffer.from([0x47, 0x45, 0x41, 0x00]); // "GEA\0"
const GEAH_PASSWORD = 0x0001;
const GEAH_COMPRESS = 0x0002;

const GEAF_ATTRIB = 0x0001;
const GEAF_FOLDER = 0x0010;
const GEAF_VERSION = 0x0020;
const GEAF_GROUP = 0x0040;
const GEAF_PROTECT = 0x0080;
const GEAF_SOLID = 0x0100;

const GEA_STORE = 0;
const GEA_LZGE = 1;

// Huffman 常數
const PRET_MAXCODE = 15;
const PRET_ALPHABET = 20;
const PRET_OFF1 = 4;
const PRET_OFF2 = 8;
const PRET_OFF3 = 24;
const PRET_ZERO2 = 16;
const PRET_ZERO4 = 17;
const PRET_ZERO6 = 18;
const PRET_BIG = 19;

// LZGE 常數與查表
const HUF_BLOCK = 10000;
const LZGE_ALPHABET = 256;
const MATCH_LEN = 2;
const MIN_OFFSET = 2;
const ALL_LEN = 19;
const SLOT_LEN = 18;

const RNG_BITS = [
  0, 0, 0, 1, 1, 2, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7,
  7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15, 16, 16,
  17, 17, 17, 17, 17, 17, 17, 17, 17, 17, 17, 17, 17, 17, 0xff,
];
const BASE_LEN_BITS = [
  0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 21, 0xff,
];

class BitReader {
  constructor(buffer, offset = 0) {
    this.buf = buffer;
    this.pos = offset;
    this.bit = 7;
  }

  readBits(count) {
    let result = 0;
    for (let i = 0; i < count; i += 1) {
      const bitVal = (this.buf[this.pos] >> this.bit) & 1;
      result |= bitVal << i;
      if (this.bit === 0) {
        this.bit = 7;
        this.pos += 1;
      } else {
        this.bit -= 1;
      }
    }
    return result >>> 0;
  }

  readSymbol(root, numCode) {
    let node = root;
    while (node.left !== -1) {
      const bitVal = (this.buf[this.pos] >> this.bit) & 1;
      node = bitVal ? node.rightNode : node.leftNode;
      if (this.bit === 0) {
        this.bit = 7;
        this.pos += 1;
      } else {
        this.bit -= 1;
      }
    }
    return node.index;
  }
}

function createHuffmanState(numCode, fixed = false) {
  const allCode = (numCode + (numCode & 1)) << 1;
  const nodes = new Array(allCode);
  for (let i = 0; i < allCode; i += 1) {
    nodes[i] = { index: i, freq: 0, left: -1, right: -1, leftNode: null, rightNode: null };
  }
  return {
    numCode,
    fixed,
    nodes,
    root: null,
    prevLen: new Uint8Array(2048),
    freq: new Uint32Array(2048),
  };
}

function normalizeHuffmanTree(huf) {
  const prev = new Array(2048).fill(null);
  let codes = huf.numCode;
  let lastNode = null;

  while (true) {
    let count = 0;
    for (let i = 0; i < codes; i += 1) {
      const cur = huf.nodes[i];
      if (cur.freq !== 0) {
        count += 1;
        const f = cur.freq;
        if (prev[f]) {
          const node = huf.nodes[codes];
          codes += 1;
          node.freq = f - 1;
          node.left = prev[f].index;
          node.right = cur.index;
          node.leftNode = prev[f];
          node.rightNode = cur;
          prev[f] = null;
          lastNode = node;
          if (node.freq === 0) break;
        } else {
          prev[f] = cur;
        }
        cur.freq = 0;
      }
    }
    if (count === 1) {
      const node = huf.nodes[codes];
      node.freq = 0;
      node.left = prev[1].index;
      node.right = -1;
      node.leftNode = prev[1];
      node.rightNode = null;
      lastNode = node;
    }
    if (lastNode && lastNode.freq === 0) break;
  }

  huf.root = lastNode;
}

function decodeHuffmanTree(huf, reader) {
  const bits = reader.readBits(huf.numCode < 32 ? 2 : 3) + 1;
  const min = reader.readBits(bits);
  reader.readBits(bits); // max - min

  const freq = huf.freq;
  if (huf.fixed) {
    for (let i = 0; i < huf.numCode; i += 1) {
      freq[i] = reader.readBits(bits);
    }
  } else {
    const preTree = createHuffmanState(PRET_ALPHABET, true);
    decodeHuffmanTree(preTree, reader);

    let i = 0;
    while (i < huf.numCode) {
      const sym = reader.readSymbol(preTree.root, PRET_ALPHABET);
      freq[i] = sym;
      if (sym > PRET_MAXCODE) {
        let count = 0;
        if (sym === PRET_ZERO2) count = reader.readBits(2) + PRET_OFF1;
        else if (sym === PRET_ZERO4) count = reader.readBits(4) + PRET_OFF2;
        else if (sym === PRET_ZERO6) count = reader.readBits(6) + PRET_OFF3;
        else if (sym === PRET_BIG) count = reader.readBits(bits);

        if (sym === PRET_BIG) {
          freq[i] = count;
        } else {
          freq[i] = 0;
          while (--count > 0) {
            i += 1;
            freq[i] = 0;
          }
        }
      }
      i += 1;
    }
  }

  for (let i = 0; i < huf.numCode; i += 1) {
    const prev = huf.prevLen[i];
    huf.prevLen[i] = 0;
    if (freq[i] <= PRET_MAXCODE) {
      freq[i] = (freq[i] + prev) % (PRET_MAXCODE + 1);
      huf.prevLen[i] = freq[i];
    }
    if (freq[i] !== 0) {
      freq[i] += min - 1;
    }
    huf.nodes[i].freq = freq[i];
  }

  normalizeHuffmanTree(huf);
}

function lzgeBitLength(val) {
  for (let i = 1; i < 32; i += 1) {
    if (val >>> 0 < (1 << i) >>> 0) return i;
  }
  return 32;
}

function decodeLzge(inputBuf, inputOffset, outBuf, totalOutSize, solidOffset = 0) {
  const maxOff = (1 << Math.min(21, lzgeBitLength(totalOutSize))) - 1;
  const rngMin = new Uint32Array(51);
  const rngMax = new Uint32Array(51);

  let i = 3;
  let j = MIN_OFFSET;
  while (RNG_BITS[i] !== 0xff) {
    rngMin[i] = j;
    j += 1 << RNG_BITS[i];
    rngMax[i] = j - 1;
    i += 1;
    if (rngMax[i - 1] >= maxOff) break;
  }
  const numOff = i;
  const maxBit = lzgeBitLength(maxOff);

  const lenBits = [...BASE_LEN_BITS];
  lenBits[ALL_LEN - 1] = maxBit;
  const lenMin = new Uint32Array(20);
  let lj = MATCH_LEN;
  for (let li = 0; lenBits[li] !== 0xff; li += 1) {
    lenMin[li] = lj;
    lj += 1 << lenBits[li];
  }

  const mft = [3, 4, 5];
  const alphabetSize = LZGE_ALPHABET + SLOT_LEN * numOff + 1;
  const huf = createHuffmanState(alphabetSize, false);
  const reader = new BitReader(inputBuf, inputOffset);

  let outPos = solidOffset;
  while (outPos < totalOutSize) {
    let blockCount = 0;
    decodeHuffmanTree(huf, reader);

    while (blockCount !== HUF_BLOCK && outPos < totalOutSize) {
      const value = reader.readSymbol(huf.root, alphabetSize);
      if (value < LZGE_ALPHABET) {
        outBuf[outPos] = value;
        outPos += 1;
      } else {
        const code = value - LZGE_ALPHABET;
        let footer;
        let lenFooter;
        if (code === SLOT_LEN * numOff) {
          footer = 0;
          lenFooter = SLOT_LEN;
        } else {
          lenFooter = code % SLOT_LEN;
          footer = Math.floor(code / SLOT_LEN);
        }

        const len = reader.readBits(lenBits[lenFooter]) + lenMin[lenFooter];
        let offset;
        if (lenFooter === SLOT_LEN) {
          offset = reader.readBits(maxBit);
        } else {
          offset = reader.readBits(RNG_BITS[footer]) + rngMin[footer];
          if (footer === 0) {
            offset = mft[0];
          } else if (footer === 1) {
            offset = mft[1];
            mft[1] = mft[0];
            mft[0] = offset;
          } else {
            if (footer === 2) offset = mft[2];
            mft[2] = mft[1];
            mft[1] = mft[0];
            mft[0] = offset;
          }
        }

        if (offset < len) {
          for (let k = 0; k < len; k += 1) {
            outBuf[outPos] = outBuf[outPos - offset];
            outPos += 1;
          }
        } else {
          outBuf.copyWithin(outPos, outPos - offset, outPos - offset + len);
          outPos += len;
        }
      }
      blockCount += 1;
    }
  }
}

function readCString(buf, offset) {
  const end = buf.indexOf(0, offset);
  if (end === -1) return { value: '', next: buf.length };
  return {
    value: buf.subarray(offset, end).toString('latin1'),
    next: end + 1,
  };
}

function findAllGeaOffsets(exeBuf) {
  const offsets = [];
  let pos = 0;
  while (pos < exeBuf.length - 73) {
    const idx = exeBuf.indexOf(GEA_MAGIC, pos);
    if (idx === -1) break;
    // 驗證 majorver=1 或 2, minorver=0（位於 geavolume 10 bytes 之後）
    if (
      (exeBuf[idx + 10] === 1 || exeBuf[idx + 10] === 2) &&
      exeBuf[idx + 11] === 0
    ) {
      offsets.push(idx);
    }
    pos = idx + 1;
  }
  return offsets;
}

function parseGeaArchive(exeBuf, geaOff) {
  // geavolume (10 bytes): uint name(4), ushort number(2), uint unique(4)
  // geahead (63 bytes):
  //   majorver(1), minorver(1), filetime(8), uint flags(4), ushort count(2),
  //   uint size(4), long summary(8), uint infosize(4), long geasize(8),
  //   long volsize(8), long lastsize(8), uint movedsize(4),
  //   byte memory(1), byte blocksize(1), byte solidsize(1)
  const headOff = geaOff + 10;
  const majorVer = exeBuf[headOff];
  const flags = exeBuf.readUInt32LE(headOff + 10);
  const dataStartRel = exeBuf.readUInt32LE(headOff + 16);
  const summarySize = Number(exeBuf.readBigUInt64LE(headOff + 20));
  const infoSize = exeBuf.readUInt32LE(headOff + 28);
  const movedSize = exeBuf.readUInt32LE(headOff + 56);
  const blockSize = exeBuf[headOff + 61] * 0x40000;
  const solidSize = exeBuf[headOff + 62] * 0x40000;

  let cur = headOff + 63;
  const pattern = readCString(exeBuf, cur);
  cur = pattern.next;

  if (flags & GEAH_PASSWORD) {
    const passCount = exeBuf.readUInt16LE(cur);
    cur += 2 + passCount * 4;
  }

  let infoBuf = exeBuf;
  let infoStart = cur;
  let infoEnd = cur + infoSize;

  if (flags & GEAH_COMPRESS) {
    infoBuf = Buffer.allocUnsafe(infoSize);
    decodeLzge(exeBuf, cur, infoBuf, infoSize, 0);
    infoStart = 0;
    infoEnd = infoSize;
  }

  const files = [];
  let folder = '';
  let logicalOffset = 0;

  let ptr = infoStart;
  while (ptr < infoEnd) {
    const fFlags = infoBuf.readUInt16LE(ptr);
    let size;
    let compSize;
    if (majorVer >= 2) {
      size = Number(infoBuf.readBigUInt64LE(ptr + 10));
      compSize = Number(infoBuf.readBigUInt64LE(ptr + 18));
      ptr += 30; // GEA v2 geacompfile: ushort(2)+filetime(8)+uint64(8)+uint64(8)+uint32(4)
    } else {
      size = infoBuf.readUInt32LE(ptr + 10);
      compSize = infoBuf.readUInt32LE(ptr + 14);
      ptr += 22; // GEA v1 geacompfile: ushort(2)+filetime(8)+uint32(4)+uint32(4)+uint32(4)
    }

    if (fFlags & GEAF_ATTRIB) ptr += 4;
    if (fFlags & GEAF_VERSION) ptr += 8;
    if (fFlags & GEAF_GROUP) ptr += 4;
    if (fFlags & GEAF_PROTECT) ptr += 2;

    const nameRes = readCString(infoBuf, ptr);
    ptr = nameRes.next;

    if (fFlags & GEAF_FOLDER) {
      const folderRes = readCString(infoBuf, ptr);
      folder = folderRes.value;
      ptr = folderRes.next;
    }

    files.push({
      flags: fFlags,
      size,
      compSize,
      name: nameRes.value,
      folder,
      logicalOffset,
    });
    logicalOffset += compSize;
  }

  const bodyStart = geaOff + dataStartRel + movedSize;
  const movedStart = geaOff + dataStartRel;
  const mainBodyLen = summarySize - movedSize;

  // 依據 GEA movedsize 規則讀取邏輯串流區段
  const readLogicalSlice = (offset, length) => {
    if (offset + length <= mainBodyLen) {
      return exeBuf.subarray(bodyStart + offset, bodyStart + offset + length);
    }
    if (offset >= mainBodyLen) {
      const mOff = offset - mainBodyLen;
      return exeBuf.subarray(movedStart + mOff, movedStart + mOff + length);
    }
    const firstLen = mainBodyLen - offset;
    const secondLen = length - firstLen;
    return Buffer.concat([
      exeBuf.subarray(bodyStart + offset, bodyStart + mainBodyLen),
      exeBuf.subarray(movedStart, movedStart + secondLen),
    ]);
  };

  return { majorVer, blockSize, solidSize, files, readLogicalSlice };
}

/**
 * 從 CreateInstall / Gentee GEA 安裝程式 (.exe) 提取指定檔案
 *
 * @param {string} exePath - 安裝程式路徑
 * @param {string} outputDir - 輸出目錄
 * @param {string[]} targetNames - 欲提取的檔名（不分大小寫）
 * @returns {Record<string, string>} 檔名（小寫）對應輸出路徑的對照表
 */
export function extractFilesFromGeaExe(exePath, outputDir, targetNames) {
  const exeBuf = fs.readFileSync(exePath);
  const geaOffsets = findAllGeaOffsets(exeBuf);
  if (geaOffsets.length === 0) {
    throw new Error(`找不到 GEA 封裝標頭: ${exePath}`);
  }

  const wanted = new Set(targetNames.map((n) => n.toLowerCase()));
  let selectedArchive = null;
  let maxNeededIdx = -1;

  for (const geaOff of geaOffsets) {
    try {
      const archive = parseGeaArchive(exeBuf, geaOff);
      let candidateMaxIdx = -1;
      for (let i = 0; i < archive.files.length; i += 1) {
        if (wanted.has(archive.files[i].name.toLowerCase())) {
          candidateMaxIdx = i;
        }
      }
      if (candidateMaxIdx !== -1) {
        selectedArchive = archive;
        maxNeededIdx = candidateMaxIdx;
        break;
      }
    } catch (err) {
      console.warn(`[gea-unpack] skip offset ${geaOff}: ${err.message}`);
    }
  }

  if (!selectedArchive || maxNeededIdx === -1) {
    throw new Error(`安裝檔中找不到指定檔案: ${targetNames.join(', ')}`);
  }

  const { majorVer, blockSize, solidSize, files, readLogicalSlice } = selectedArchive;
  const dataHeaderSize = majorVer >= 2 ? 9 : 5;
  const extracted = {};

  fs.mkdirSync(outputDir, { recursive: true });

  // 只解壓目標檔案及其必要的 solid 前置鏈
  const neededIndices = new Set();
  for (let i = 0; i <= maxNeededIdx; i += 1) {
    if (wanted.has(files[i].name.toLowerCase())) {
      let idx = i;
      neededIndices.add(idx);
      while ((files[idx].flags & GEAF_SOLID) && idx > 0) {
        idx -= 1;
        neededIndices.add(idx);
      }
    }
  }

  let solidWindow = Buffer.alloc(0);

  for (let i = 0; i <= maxNeededIdx; i += 1) {
    if (!neededIndices.has(i)) {
      solidWindow = Buffer.alloc(0);
      continue;
    }

    const file = files[i];
    const isTarget = wanted.has(file.name.toLowerCase());
    const outChunks = isTarget ? [] : null;
    const fileStream = readLogicalSlice(file.logicalOffset, file.compSize);

    let remaining = file.size;
    let off = 0;
    let blockRemaining = 0;
    let ctype = GEA_STORE;
    let corder = 1;

    while (remaining > 0) {
      let solidOff = 0;
      if (blockRemaining === 0) {
        const orderByte = fileStream[off] & ~0x80;
        blockRemaining =
          majorVer >= 2
            ? Number(fileStream.readBigUInt64LE(off + 1))
            : fileStream.readUInt32LE(off + 1);
        off += dataHeaderSize;
        ctype = orderByte >> 4;
        corder = (orderByte & 0x0f) + 1;

        if (ctype !== GEA_LZGE || corder > 1) {
          solidWindow = Buffer.alloc(0);
        } else {
          if (solidWindow.length + Math.min(remaining, blockSize) > blockSize + solidSize) {
            solidWindow = solidWindow.subarray(solidWindow.length - solidSize);
          }
          solidOff = solidWindow.length;
        }
      }

      const inSize = Math.min(blockSize, blockRemaining);
      const outSize = ctype === GEA_STORE ? inSize : Math.min(blockSize, remaining);

      if (ctype === GEA_STORE) {
        const chunk = fileStream.subarray(off, off + outSize);
        if (isTarget) outChunks.push(Buffer.from(chunk));
        solidWindow = Buffer.alloc(0);
      } else if (ctype === GEA_LZGE) {
        const workBuf = Buffer.allocUnsafe(solidOff + outSize);
        if (solidOff > 0) {
          solidWindow.copy(workBuf, 0, 0, solidOff);
        }
        decodeLzge(fileStream, off, workBuf, solidOff + outSize, solidOff);
        solidWindow = workBuf;
        if (isTarget) {
          outChunks.push(Buffer.from(workBuf.subarray(solidOff, solidOff + outSize)));
        }
      } else {
        throw new Error(`不支援的 GEA 壓縮演算法代碼: ${ctype} (${file.name})`);
      }

      off += inSize;
      blockRemaining -= inSize;
      remaining -= outSize;
    }

    if (isTarget) {
      const destPath = path.join(outputDir, file.name);
      fs.writeFileSync(destPath, Buffer.concat(outChunks));
      extracted[file.name.toLowerCase()] = destPath;
    }
  }

  return extracted;
}
