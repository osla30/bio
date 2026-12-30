/**
 * WBCraft Journal-Grade Densitometry & Image Processing Engine
 *
 * 符合嚴格學術期刊規範（Nature / Cell / JBC）與 ImageJ / Bio-Rad Image Lab 標準：
 * 1. 「視覺顯示」與「灰階定量」完全分離：亮度、對比與顯示反相僅影響預覽與排版，
 *    灰階定量永遠鎖定未調色原圖像素（僅套用幾何旋轉/翻轉）。
 * 2. 支援未壓縮與壓縮（PackBits / LZW / Deflate，含 Horizontal Differencing Predictor = 2）8-bit / 16-bit TIFF 與 16-bit PNG 原圖（保留 16-bit 線性精度定量，不經 8-bit 壓縮失真）。
 * 3. 內建四種標準背景扣除法：
 *    - profile_baseline：ROI 上下緣線性基線扣除（ROI-Edge Linear Baseline，預設）
 *    - rolling_ball：1D 泳道剖面滾球背景扣除（Bio-Rad Image Lab Rolling Disk 1D 原理，依各泳道 ROI 內訊號與延伸底值歸一化）
 *    - local_border：Bio-Rad 局部邊界中位數背景扣除（Local Border Median，無正偏差總量扣除）
 *    - none：原始積分灰階（Raw IntDen）
 * 4. 自動偵測條帶過曝/飽和像素（Saturation Detection），提醒非線性定量風險。
 */
(function (global) {
  "use strict";

  function _t(key, fallback, params) {
    if (global.WBCraftI18n && typeof global.WBCraftI18n.t === "function") {
      return global.WBCraftI18n.t(key, params, fallback);
    }
    if (!params) return fallback;
    return String(fallback).replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined ? String(params[k]) : m));
  }

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  /**
   * TIFF 6.0 Section 9: PackBits 解壓縮（Compression = 32773）
   * 參照 TIFF 6.0 規範與 ImageJ ImageReader.unPackBits 邏輯
   */
  function decompressPackBits(src, expectedBytes) {
    const out = new Uint8Array(expectedBytes);
    let srcPos = 0;
    let outPos = 0;
    const srcLen = src.length;
    while (outPos < expectedBytes && srcPos < srcLen) {
      const b = src[srcPos++];
      const n = b > 127 ? b - 256 : b;
      if (n >= 0) {
        // 0..127：原樣複製接下來的 n + 1 個位元組
        const count = n + 1;
        const copyLen = Math.min(count, srcLen - srcPos, expectedBytes - outPos);
        for (let i = 0; i < copyLen; i++) {
          out[outPos++] = src[srcPos++];
        }
      } else if (n !== -128) {
        // -127..-1：重複下一個位元組 1 - n 次
        if (srcPos >= srcLen) break;
        const val = src[srcPos++];
        const rep = Math.min(1 - n, expectedBytes - outPos);
        for (let i = 0; i < rep; i++) {
          out[outPos++] = val;
        }
      }
      // n === -128 (0x80)：No-op，略過
    }
    if (outPos < expectedBytes) {
      throw new Error(_t("qerr.packbitsTrunc", "TIFF PackBits 壓縮資料區段不完整（檔案可能已截斷或損毀）"));
    }
    return out;
  }

  /**
   * TIFF 6.0 Section 13: LZW 解壓縮（Compression = 5）
   * 嚴格遵循 MSB-first 位元流與 511 / 1023 / 2047 Early Change 切碼規則（對齊 ImageJ ImageReader.lzwUncompress）
   */
  function decompressLzw(src, expectedBytes) {
    if (!src || !src.length) {
      throw new Error(_t("qerr.lzwEmpty", "TIFF LZW 壓縮資料為空或已損毀"));
    }
    // 偵測極罕見的舊版 LSB-first LZW（TIFF 5.0 遺留格式）
    if (src.length >= 2 && src[0] === 0x00 && (src[1] & 0x01) === 0x01) {
      throw new Error(_t("qerr.lzwLsb", "不支援舊版 LSB-first LZW 壓縮 TIFF，請先轉存為標準 TIFF 6.0 或 PNG 後上傳。"));
    }

    const CLEAR_CODE = 256;
    const EOI_CODE = 257;
    const prefix = new Int32Array(4096);
    const suffix = new Uint8Array(4096);
    const firstByte = new Uint8Array(4096);
    const stack = new Uint8Array(4096);
    for (let i = 0; i < 256; i++) {
      prefix[i] = -1;
      suffix[i] = i;
      firstByte[i] = i;
    }

    const out = new Uint8Array(expectedBytes);
    let outPos = 0;
    let nextCode = 258;
    let codeLen = 9;
    let oldCode = -1;

    let bytePos = 0;
    let bitBuf = 0;
    let bitsInBuf = 0;
    const srcLen = src.length;

    function readCode() {
      while (bitsInBuf < codeLen) {
        if (bytePos >= srcLen) return -1;
        bitBuf = (bitBuf << 8) | src[bytePos++];
        bitsInBuf += 8;
      }
      bitsInBuf -= codeLen;
      const code = (bitBuf >>> bitsInBuf) & ((1 << codeLen) - 1);
      bitBuf &= (1 << bitsInBuf) - 1;
      return code;
    }

    while (outPos < expectedBytes) {
      const code = readCode();
      if (code === -1 || code === EOI_CODE) break;

      if (code === CLEAR_CODE) {
        nextCode = 258;
        codeLen = 9;
        oldCode = -1;
        let first = readCode();
        while (first === CLEAR_CODE) first = readCode();
        if (first === -1 || first === EOI_CODE) break;
        if (first >= 256) {
          throw new Error(_t("qerr.lzwBadClear", "TIFF LZW 壓縮資料格式異常（ClearCode 後出現無效字元碼）"));
        }
        out[outPos++] = first;
        oldCode = first;
        continue;
      }

      if (oldCode === -1) {
        if (code >= 256) {
          throw new Error(_t("qerr.lzwBadStart", "TIFF LZW 壓縮資料格式異常（起始碼超出位元組範圍）"));
        }
        out[outPos++] = code;
        oldCode = code;
        continue;
      }

      let firstChar;
      let sp = 0;
      if (code < nextCode) {
        firstChar = firstByte[code];
        let cur = code;
        while (cur >= 0) {
          if (sp >= 4096) throw new Error(_t("qerr.lzwLoop", "TIFF LZW 壓縮資料異常（字典鏈結過長或迴圈）"));
          stack[sp++] = suffix[cur];
          cur = prefix[cur];
        }
      } else if (code === nextCode) {
        firstChar = firstByte[oldCode];
        stack[sp++] = firstChar;
        let cur = oldCode;
        while (cur >= 0) {
          if (sp >= 4096) throw new Error(_t("qerr.lzwLoop", "TIFF LZW 壓縮資料異常（字典鏈結過長或迴圈）"));
          stack[sp++] = suffix[cur];
          cur = prefix[cur];
        }
      } else {
        throw new Error(_t("qerr.lzwInvalidCode", "TIFF LZW 壓縮資料損毀（無效編碼 {code}，字典上限 {nextCode}）", { code, nextCode }));
      }

      while (sp > 0 && outPos < expectedBytes) {
        out[outPos++] = stack[--sp];
      }

      if (nextCode < 4096) {
        prefix[nextCode] = oldCode;
        suffix[nextCode] = firstChar;
        firstByte[nextCode] = firstByte[oldCode];
        nextCode++;
        // TIFF 6.0 Section 13 Early Change 切碼規則（與 ImageJ ImageReader.java 一致）
        if (nextCode === 511) codeLen = 10;
        else if (nextCode === 1023) codeLen = 11;
        else if (nextCode === 2047) codeLen = 12;
      }
      oldCode = code;
    }

    if (outPos < expectedBytes) {
      throw new Error(_t("qerr.lzwTrunc", "TIFF LZW 壓縮資料區段不完整（檔案可能已截斷或損毀）"));
    }
    return out;
  }

  /**
   * TIFF Deflate / Adobe Deflate 解壓縮（Compression = 8 / 32946）
   */
  async function decompressTiffDeflate(src, expectedBytes) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error(_t("qerr.noDeflate", "目前瀏覽器不支援 Deflate 解壓縮，請將此 TIFF 轉存為 LZW / PackBits / 未壓縮 TIFF 或 PNG。"));
    }
    const stream = new Blob([src]).stream().pipeThrough(new DecompressionStream("deflate"));
    const buf = new Uint8Array(await new Response(stream).arrayBuffer());
    if (buf.length < expectedBytes) {
      throw new Error(_t("qerr.deflateTrunc", "TIFF Deflate 壓縮資料區段不完整（檔案可能已截斷或損毀）"));
    }
    return buf.length === expectedBytes ? buf : buf.subarray(0, expectedBytes);
  }

  /**
   * TIFF 6.0 Section 14: 水平差分預測還原（Predictor = 2，支援 8-bit 與 16-bit 灰階/多通道）
   * 參照 TIFF 6.0 規範與 ImageJ ImageReader.java：16-bit 以樣本（16-bit 整數、依 TIFF 位元組序）為單位累加還原
   */
  function undoHorizontalDifferencing(buf, width, rows, samplesPerPixel, bps, littleEndian) {
    if (bps === 8) {
      const rowStride = width * samplesPerPixel;
      for (let r = 0; r < rows; r++) {
        const rowStart = r * rowStride;
        for (let i = samplesPerPixel; i < rowStride; i++) {
          const idx = rowStart + i;
          buf[idx] = (buf[idx] + buf[idx - samplesPerPixel]) & 0xff;
        }
      }
    } else if (bps === 16) {
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const rowStride = width * samplesPerPixel * 2;
      const pxStride = samplesPerPixel * 2;
      for (let r = 0; r < rows; r++) {
        const rowStart = r * rowStride;
        for (let x = 1; x < width; x++) {
          const off = rowStart + x * pxStride;
          const prevOff = off - pxStride;
          for (let ch = 0; ch < samplesPerPixel; ch++) {
            const cOff = off + ch * 2;
            const prev = dv.getUint16(prevOff + ch * 2, littleEndian);
            const diff = dv.getUint16(cOff, littleEndian);
            dv.setUint16(cOff, (prev + diff) & 0xffff, littleEndian);
          }
        }
      }
    }
    return buf;
  }

  /**
   * 將 TIFF Orientation (Tag 274: 1–8) 精確映射為本工具之 (rotate90, flipH) 幾何參數
   * （對應 renderRawGeometryCanvas / transformRaw16 的「先水平翻轉，再順時針旋轉 rotate90」順序）
   */
  function tiffOrientationToAdj(orientation) {
    switch (Number(orientation)) {
      case 2:
        return { rotate90: 0, flipH: true };
      case 3:
        return { rotate90: 180, flipH: false };
      case 4:
        return { rotate90: 180, flipH: true };
      case 5:
        return { rotate90: 270, flipH: true };
      case 6:
        return { rotate90: 90, flipH: false };
      case 7:
        return { rotate90: 90, flipH: true };
      case 8:
        return { rotate90: 270, flipH: false };
      default:
        return { rotate90: 0, flipH: false };
    }
  }

  function parseTiffHeaderAndIfds(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 8) {
      throw new Error(_t("qerr.tiffTrunc", "TIFF 檔案內容不完整"));
    }
    const view = new DataView(arrayBuffer);
    const byteOrder = view.getUint16(0, false);
    const littleEndian = byteOrder === 0x4949;
    if (!littleEndian && byteOrder !== 0x4d4d) {
      throw new Error(_t("qerr.tiffBadHeader", "非標準 TIFF 檔案標頭"));
    }
    const magic = view.getUint16(2, littleEndian);
    if (magic === 43) throw new Error(_t("qerr.bigTiff", "不支援 BigTIFF，請先轉存為標準 TIFF 或 PNG。"));
    if (magic !== 42) throw new Error(_t("qerr.tiffUnsupported", "不支援的 TIFF 格式"));

    const ifdOffsets = [];
    const visited = new Set();
    let offset = view.getUint32(4, littleEndian);
    const MAX_TIFF_PAGES = 64;
    while (offset >= 8 && offset + 2 <= view.byteLength && !visited.has(offset) && ifdOffsets.length < MAX_TIFF_PAGES) {
      visited.add(offset);
      const numEntries = view.getUint16(offset, littleEndian);
      const nextIfdPos = offset + 2 + numEntries * 12;
      if (nextIfdPos > view.byteLength) {
        if (!ifdOffsets.length) {
          throw new Error(_t("qerr.ifdBad", "TIFF 影像目錄（IFD）資料不完整或檔案已損毀"));
        }
        break;
      }
      ifdOffsets.push(offset);
      offset = nextIfdPos + 4 <= view.byteLength ? view.getUint32(nextIfdPos, littleEndian) : 0;
    }
    if (!ifdOffsets.length) {
      throw new Error(_t("qerr.ifdOffset", "TIFF 影像目錄（IFD）位移異常或檔案已損毀"));
    }
    return { view, littleEndian, ifdOffsets };
  }

  function readTiffIfdMetadata(view, littleEndian, ifdOffset) {
    const numEntries = view.getUint16(ifdOffset, littleEndian);
    if (ifdOffset + 2 + numEntries * 12 > view.byteLength) {
      throw new Error(_t("qerr.ifdBad", "TIFF 影像目錄（IFD）資料不完整或檔案已損毀"));
    }

    let width = 0;
    let height = 0;
    let bitsPerSample = [8];
    let compression = 1;
    let photometric = 1;
    let stripOffsets = [];
    let stripByteCounts = [];
    let tileOffsets = [];
    let rowsPerStrip = 0;
    let samplesPerPixel = 1;
    let sampleFormat = [1];
    let planar = 1;
    let orientation = 1;
    let predictor = 1;

    function readValues(type, count, valOffset) {
      const typeSizes = { 1: 1, 3: 2, 4: 4 };
      const size = typeSizes[type] || 1;
      const totalBytes = size * count;
      const offset = totalBytes <= 4 ? valOffset : view.getUint32(valOffset, littleEndian);
      if (offset + totalBytes > view.byteLength) {
        throw new Error(_t("qerr.tagOob", "TIFF 標籤資料區段超出檔案長度（檔案可能已截斷或損毀）"));
      }
      const out = [];
      for (let i = 0; i < count; i++) {
        const pos = offset + i * size;
        if (type === 1) out.push(view.getUint8(pos));
        else if (type === 3) out.push(view.getUint16(pos, littleEndian));
        else if (type === 4) out.push(view.getUint32(pos, littleEndian));
      }
      return out;
    }

    for (let i = 0; i < numEntries; i++) {
      const entryPos = ifdOffset + 2 + i * 12;
      const tag = view.getUint16(entryPos, littleEndian);
      const type = view.getUint16(entryPos + 2, littleEndian);
      const count = view.getUint32(entryPos + 4, littleEndian);
      const valPos = entryPos + 8;

      if (tag === 256) width = readValues(type, count, valPos)[0];
      else if (tag === 257) height = readValues(type, count, valPos)[0];
      else if (tag === 258) bitsPerSample = readValues(type, count, valPos);
      else if (tag === 259) compression = readValues(type, count, valPos)[0];
      else if (tag === 262) photometric = readValues(type, count, valPos)[0];
      else if (tag === 273) stripOffsets = readValues(type, count, valPos);
      else if (tag === 274) orientation = readValues(type, count, valPos)[0] || 1;
      else if (tag === 277) samplesPerPixel = readValues(type, count, valPos)[0];
      else if (tag === 278) rowsPerStrip = readValues(type, count, valPos)[0];
      else if (tag === 279) stripByteCounts = readValues(type, count, valPos);
      else if (tag === 284) planar = readValues(type, count, valPos)[0];
      else if (tag === 317) predictor = readValues(type, count, valPos)[0] || 1;
      else if (tag === 324) tileOffsets = readValues(type, count, valPos);
      else if (tag === 339) sampleFormat = readValues(type, count, valPos);
    }

    const supportedCompressions = [1, 5, 8, 32773, 32946];
    const bps = bitsPerSample[0] || 8;
    const fmt = sampleFormat[0] || 1;
    let unsupportedReason = "";
    if (!supportedCompressions.includes(compression)) {
      unsupportedReason = _t(
        "qerr.compUnsupported",
        "不支援此 TIFF 壓縮編碼（Compression={comp}）；目前支援未壓縮、LZW、PackBits 與 Deflate，請先轉存為支援格式或 PNG 後上傳。",
        { comp: compression }
      );
    } else if (predictor !== 1 && predictor !== 2) {
      unsupportedReason = _t(
        "qerr.predUnsupported",
        "不支援此 TIFF 預測器（Predictor={pred}）；目前僅支援無預測（1）與水平差分（2）。",
        { pred: predictor }
      );
    } else if (tileOffsets.length && !stripOffsets.length) {
      unsupportedReason = _t("qerr.tiled", "不支援分塊儲存（Tiled）TIFF，請先轉存為標準條帶式 TIFF 或 PNG。");
    } else if (!width || !height || !stripOffsets.length) {
      unsupportedReason = _t("qerr.infoIncomplete", "TIFF 影像資訊不完整");
    } else if (planar === 2 && samplesPerPixel > 1) {
      unsupportedReason = _t("qerr.planar", "不支援分平面 (Planar) 儲存的多通道 TIFF，請先轉存為灰階或標準 TIFF / PNG。");
    } else if (photometric === 3) {
      unsupportedReason = _t("qerr.palette", "不支援調色盤索引色 (Palette) TIFF，請先轉存為灰階或 RGB TIFF / PNG。");
    } else if (photometric !== 0 && photometric !== 1 && photometric !== 2) {
      unsupportedReason = _t(
        "qerr.photometric",
        "不支援此 TIFF 色彩空間（PhotometricInterpretation={photo}，如 CMYK / YCbCr），請先轉存為灰階或 RGB TIFF / PNG。",
        { photo: photometric }
      );
    } else if (fmt !== 1) {
      unsupportedReason = _t(
        "qerr.sampleFormat",
        "不支援此 TIFF 像素資料格式（SampleFormat={fmt}，例如浮點或有號整數）；請先轉存為 8-bit 或 16-bit 無號整數 TIFF / PNG。",
        { fmt }
      );
    } else if ((bps !== 8 && bps !== 16) || bitsPerSample.some((b) => b !== bps)) {
      unsupportedReason = _t(
        "qerr.bitDepth",
        "不支援 {bits}-bit TIFF 格式；內建解碼器僅支援 8-bit 或 16-bit 均一位元深度整數 TIFF，請先轉存後再上傳。",
        { bits: bitsPerSample.join("/") }
      );
    }

    return {
      width,
      height,
      bitsPerSample,
      bps,
      compression,
      photometric,
      stripOffsets,
      stripByteCounts,
      tileOffsets,
      rowsPerStrip: rowsPerStrip || height,
      samplesPerPixel,
      sampleFormat,
      planar,
      orientation,
      predictor,
      supported: !unsupportedReason,
      unsupportedReason,
    };
  }

  /**
   * 檢視 TIFF 檔案包含的頁數與各頁中繼資料（供多頁 TIFF 選頁匯入使用）
   */
  function inspectTiffPages(arrayBuffer) {
    const { view, littleEndian, ifdOffsets } = parseTiffHeaderAndIfds(arrayBuffer);
    const pages = ifdOffsets.map((ifdOffset, pageIndex) => {
      try {
        const meta = readTiffIfdMetadata(view, littleEndian, ifdOffset);
        return {
          pageIndex,
          width: meta.width,
          height: meta.height,
          bitDepth: meta.bps,
          samplesPerPixel: meta.samplesPerPixel,
          photometric: meta.photometric,
          orientation: meta.orientation,
          supported: meta.supported,
          unsupportedReason: meta.unsupportedReason,
        };
      } catch (err) {
        return {
          pageIndex,
          width: 0,
          height: 0,
          bitDepth: 0,
          samplesPerPixel: 0,
          photometric: 0,
          orientation: 1,
          supported: false,
          unsupportedReason: err?.message || _t("qerr.pageHeaderFail", "無法讀取此頁標頭"),
        };
      }
    });
    return { pageCount: pages.length, pages };
  }

  /**
   * 8-bit / 16-bit 灰階或 RGB TIFF 解析器（支援未壓縮、PackBits、LZW、Deflate、Predictor=2 與多頁指定頁碼）
   * 若為 16-bit 灰階或彩色原圖，保留無損 raw16（灰階 1 通道或彩色 3 通道交錯 Uint16Array）供線性定量使用
   */
  async function decodeBasicTiffToDataUrl(arrayBuffer, targetPageIndex = 0, options = {}) {
    const thumbnailOnly = Boolean(options && options.thumbnailOnly);
    const { view, littleEndian, ifdOffsets } = parseTiffHeaderAndIfds(arrayBuffer);
    const pageCount = ifdOffsets.length;
    const pageIndex = clamp(Math.floor(Number(targetPageIndex) || 0), 0, pageCount - 1);
    const ifdOffset = ifdOffsets[pageIndex];
    const isMultiPage = pageCount > 1;
    const meta = readTiffIfdMetadata(view, littleEndian, ifdOffset);
    if (!meta.supported) {
      throw new Error(meta.unsupportedReason);
    }

    const {
      width,
      height,
      bps,
      compression,
      photometric,
      stripOffsets,
      stripByteCounts,
      rowsPerStrip,
      samplesPerPixel,
      orientation,
      predictor,
    } = meta;

    // 支援 16-bit 灰階、16-bit 灰階+Alpha 與 16-bit RGB 皆保留未拉伸、未反轉之原始 16-bit 陣列
    const hasRaw16 = bps === 16;
    const isRgbInput = samplesPerPixel >= 3;
    const whiteIsZero = !isRgbInput && photometric === 0;
    let raw16 = !thumbnailOnly && hasRaw16 ? new Uint16Array(width * height * (isRgbInput ? 3 : 1)) : null;
    let hasChroma = false;

    const bytesPerPixel = samplesPerPixel * (bps === 16 ? 2 : 1);
    const rawFileBytes = new Uint8Array(arrayBuffer);
    let coveredRows = 0;
    const decodedStrips = [];

    for (let s = 0; s < stripOffsets.length; s++) {
      const startRow = s * rowsPerStrip;
      if (startRow >= height) break;
      const rows = Math.min(rowsPerStrip, height - startRow);
      coveredRows = Math.max(coveredRows, startRow + rows);
      const needBytes = rows * width * bytesPerPixel;
      const stripOff = stripOffsets[s];
      if (stripOff >= view.byteLength) {
        throw new Error(_t("qerr.stripOffsetOob", "TIFF 像素條帶位移超出檔案長度（檔案可能已截斷或損毀）"));
      }

      let stripBytes;
      if (compression === 1) {
        if (stripOff + needBytes > view.byteLength) {
          throw new Error(_t("qerr.stripTrunc", "TIFF 像素資料區段不完整（檔案可能已截斷或損毀）"));
        }
        // 若需套用水平差分預測，先複製避免修改原 ArrayBuffer
        stripBytes =
          predictor === 2
            ? rawFileBytes.slice(stripOff, stripOff + needBytes)
            : rawFileBytes.subarray(stripOff, stripOff + needBytes);
      } else {
        const nextOff = s + 1 < stripOffsets.length && stripOffsets[s + 1] > stripOff ? stripOffsets[s + 1] : view.byteLength;
        const compLen =
          s < stripByteCounts.length && stripByteCounts[s] > 0
            ? stripByteCounts[s]
            : Math.max(0, nextOff - stripOff);
        if (stripOff + compLen > view.byteLength) {
          throw new Error(_t("qerr.compStripTrunc", "TIFF 壓縮像素資料區段不完整（檔案可能已截斷或損毀）"));
        }
        const compSlice = rawFileBytes.subarray(stripOff, stripOff + compLen);
        if (compression === 32773) {
          stripBytes = decompressPackBits(compSlice, needBytes);
        } else if (compression === 5) {
          stripBytes = decompressLzw(compSlice, needBytes);
        } else {
          stripBytes = await decompressTiffDeflate(compSlice, needBytes);
        }
      }

      if (predictor === 2) {
        undoHorizontalDifferencing(stripBytes, width, rows, samplesPerPixel, bps, littleEndian);
      }

      decodedStrips.push({ startRow, rows, bytes: stripBytes });
    }
    if (coveredRows < height) {
      throw new Error(_t("qerr.stripShort", "TIFF 像素條帶（Strip）數量不足，檔案可能已截斷或損毀"));
    }

    // 16-bit 視覺預覽／排版統一固定對齊 65535 滿量程（後續預覽與排版再依使用者所選 bitDepthMode 同步映射），
    // 徹底消除同機台跨圖因最大像素值跨越 4095 / 16383 門檻而產生 4 倍視覺亮度跳變
    const previewCeiling = bps === 16 ? 65535 : 255;

    // 輕量預覽模式（專供多頁 TIFF 選頁縮圖）：直接降採樣繪製小畫布，跳過 raw16 配置與全尺寸 PNG 編碼
    if (thumbnailOnly) {
      const scale = Math.min(1, 200 / width, 150 / height);
      const tw = Math.max(1, Math.round(width * scale));
      const th = Math.max(1, Math.round(height * scale));
      const tCanvas = document.createElement("canvas");
      tCanvas.width = tw;
      tCanvas.height = th;
      const tCtx = tCanvas.getContext("2d");
      const tImgData = tCtx.createImageData(tw, th);
      const tDst = tImgData.data;
      const stripViews = decodedStrips.map((st) => ({
        startRow: st.startRow,
        endRow: st.startRow + st.rows,
        bytes: st.bytes,
        view: new DataView(st.bytes.buffer, st.bytes.byteOffset, st.bytes.byteLength),
      }));
      let sCursor = 0;
      for (let ty = 0; ty < th; ty++) {
        const srcY = Math.min(height - 1, Math.floor((ty + 0.5) / scale));
        while (sCursor < stripViews.length - 1 && srcY >= stripViews[sCursor].endRow) sCursor++;
        const st = stripViews[sCursor];
        if (!st || srcY < st.startRow || srcY >= st.endRow) continue;
        const rowOff = (srcY - st.startRow) * width * bytesPerPixel;
        for (let tx = 0; tx < tw; tx++) {
          const srcX = Math.min(width - 1, Math.floor((tx + 0.5) / scale));
          const ptr = rowOff + srcX * bytesPerPixel;
          const outIdx = (ty * tw + tx) * 4;
          let rVal, gVal, bVal;
          if (isRgbInput) {
            if (bps === 16) {
              const r16 = st.view.getUint16(ptr, littleEndian);
              const g16 = st.view.getUint16(ptr + 2, littleEndian);
              const b16 = st.view.getUint16(ptr + 4, littleEndian);
              rVal = clamp(Math.round((r16 / previewCeiling) * 255), 0, 255);
              gVal = clamp(Math.round((g16 / previewCeiling) * 255), 0, 255);
              bVal = clamp(Math.round((b16 / previewCeiling) * 255), 0, 255);
            } else {
              rVal = st.bytes[ptr];
              gVal = st.bytes[ptr + 1];
              bVal = st.bytes[ptr + 2];
            }
          } else {
            let gray8;
            if (bps === 16) {
              const v16 = st.view.getUint16(ptr, littleEndian);
              gray8 = whiteIsZero
                ? clamp(Math.round(((previewCeiling - Math.min(v16, previewCeiling)) / previewCeiling) * 255), 0, 255)
                : clamp(Math.round((Math.min(v16, previewCeiling) / previewCeiling) * 255), 0, 255);
            } else {
              gray8 = st.bytes[ptr];
              if (photometric === 0) gray8 = 255 - gray8;
            }
            rVal = gVal = bVal = gray8;
          }
          tDst[outIdx] = rVal;
          tDst[outIdx + 1] = gVal;
          tDst[outIdx + 2] = bVal;
          tDst[outIdx + 3] = 255;
        }
      }
      decodedStrips.length = 0;
      tCtx.putImageData(tImgData, 0, 0);
      let thumbDataUrl = "";
      if (orientation && orientation !== 1) {
        const oriCanvas = renderRawGeometryCanvas(tCanvas, tiffOrientationToAdj(orientation), "dark");
        try {
          thumbDataUrl = createThumbnailDataUrl(oriCanvas, 160, 120);
        } finally {
          oriCanvas.width = 0;
          oriCanvas.height = 0;
        }
      } else {
        thumbDataUrl = createThumbnailDataUrl(tCanvas, 160, 120);
      }
      tCanvas.width = 0;
      tCanvas.height = 0;
      return {
        imgBlob: null,
        thumbDataUrl,
        width,
        height,
        bitDepth: hasRaw16 ? 16 : 8,
        raw16: null,
        raw16Channels: 0,
        whiteIsZero: hasRaw16 ? whiteIsZero : false,
        isColor: Boolean(isRgbInput),
        isColor16: Boolean(hasRaw16 && isRgbInput),
        isMultiPage,
        pageIndex,
        pageCount,
        orientation,
        thumbnailOnly: true,
      };
    }

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    const imgData = ctx.createImageData(width, height);
    const dst = imgData.data;

    const hasAlphaChannel = isRgbInput ? samplesPerPixel >= 4 : samplesPerPixel >= 2;
    let alphaBuf = null;
    const opaqueBgSamples = hasAlphaChannel ? [] : null;
    const sampleStride = Math.max(1, Math.floor((width * height) / 512));

    for (let s = 0; s < decodedStrips.length; s++) {
      const { startRow, rows, bytes: stripBytes } = decodedStrips[s];
      const stripView = new DataView(stripBytes.buffer, stripBytes.byteOffset, stripBytes.byteLength);
      let ptr = 0;
      for (let r = 0; r < rows; r++) {
        const y = startRow + r;
        for (let x = 0; x < width; x++) {
          const pixIdx = y * width + x;
          const outIdx = pixIdx * 4;
          let rVal, gVal, bVal;
          if (isRgbInput) {
            if (bps === 16) {
              const r16 = stripView.getUint16(ptr, littleEndian);
              const g16 = stripView.getUint16(ptr + 2, littleEndian);
              const b16 = stripView.getUint16(ptr + 4, littleEndian);
              const a16 = hasAlphaChannel ? stripView.getUint16(ptr + 6, littleEndian) : 65535;
              if (raw16) {
                const off3 = pixIdx * 3;
                raw16[off3] = r16;
                raw16[off3 + 1] = g16;
                raw16[off3 + 2] = b16;
              }
              if (hasAlphaChannel) {
                if (a16 < 65535) {
                  if (!alphaBuf) {
                    alphaBuf = new Uint16Array(width * height);
                    alphaBuf.fill(65535);
                  }
                  alphaBuf[pixIdx] = a16;
                } else if (pixIdx % sampleStride === 0) {
                  opaqueBgSamples.push(Math.round(0.299 * r16 + 0.587 * g16 + 0.114 * b16));
                }
              }
              if (!hasChroma && (r16 !== g16 || g16 !== b16)) hasChroma = true;
              rVal = clamp(Math.round((r16 / previewCeiling) * 255), 0, 255);
              gVal = clamp(Math.round((g16 / previewCeiling) * 255), 0, 255);
              bVal = clamp(Math.round((b16 / previewCeiling) * 255), 0, 255);
              ptr += samplesPerPixel * 2;
            } else {
              rVal = stripBytes[ptr];
              gVal = stripBytes[ptr + 1];
              bVal = stripBytes[ptr + 2];
              const a8 = hasAlphaChannel ? stripBytes[ptr + 3] : 255;
              if (hasAlphaChannel) {
                if (a8 < 255) {
                  if (!alphaBuf) {
                    alphaBuf = new Uint8Array(width * height);
                    alphaBuf.fill(255);
                  }
                  alphaBuf[pixIdx] = a8;
                } else if (pixIdx % sampleStride === 0) {
                  opaqueBgSamples.push(Math.round(0.299 * rVal + 0.587 * gVal + 0.114 * bVal));
                }
              }
              if (!hasChroma && (Math.abs(rVal - gVal) > 4 || Math.abs(gVal - bVal) > 4)) hasChroma = true;
              ptr += samplesPerPixel;
            }
          } else {
            let gray8;
            if (bps === 16) {
              const v16 = stripView.getUint16(ptr, littleEndian);
              const a16 = hasAlphaChannel ? stripView.getUint16(ptr + 2, littleEndian) : 65535;
              ptr += samplesPerPixel * 2;
              if (raw16) raw16[pixIdx] = v16;
              if (hasAlphaChannel) {
                if (a16 < 65535) {
                  if (!alphaBuf) {
                    alphaBuf = new Uint16Array(width * height);
                    alphaBuf.fill(65535);
                  }
                  alphaBuf[pixIdx] = a16;
                } else if (pixIdx % sampleStride === 0) {
                  opaqueBgSamples.push(v16);
                }
              }
              // WhiteIsZero (photometric=0) 時 0 為白、previewCeiling 為黑，保留原始 raw16 以便 12/14/16-bit 皆正確定量與預覽
              gray8 = whiteIsZero
                ? clamp(Math.round(((previewCeiling - Math.min(v16, previewCeiling)) / previewCeiling) * 255), 0, 255)
                : clamp(Math.round((Math.min(v16, previewCeiling) / previewCeiling) * 255), 0, 255);
            } else {
              gray8 = stripBytes[ptr];
              const a8 = hasAlphaChannel ? stripBytes[ptr + 1] : 255;
              ptr += samplesPerPixel;
              if (photometric === 0) gray8 = 255 - gray8;
              if (hasAlphaChannel) {
                if (a8 < 255) {
                  if (!alphaBuf) {
                    alphaBuf = new Uint8Array(width * height);
                    alphaBuf.fill(255);
                  }
                  alphaBuf[pixIdx] = a8;
                } else if (pixIdx % sampleStride === 0) {
                  opaqueBgSamples.push(gray8);
                }
              }
            }
            rVal = gVal = bVal = gray8;
          }
          dst[outIdx] = rVal;
          dst[outIdx + 1] = gVal;
          dst[outIdx + 2] = bVal;
          dst[outIdx + 3] = 255;
        }
      }
    }

    // 若帶有 Alpha 透明通道且確有半透明／透明像素，依不透明區域背景中位數正確合成，避免透明處 (RGB=0) 被誤判為極暗條帶
    if (alphaBuf) {
      const totalPx = width * height;
      if (bps === 16) {
        const bg16 = opaqueBgSamples.length ? Math.round(median(opaqueBgSamples)) : whiteIsZero ? 0 : previewCeiling;
        for (let pixIdx = 0; pixIdx < totalPx; pixIdx++) {
          const a16 = alphaBuf[pixIdx];
          if (a16 >= 65535) continue;
          const outIdx = pixIdx * 4;
          const a = a16 / 65535;
          if (isRgbInput) {
            const off3 = pixIdx * 3;
            const cr = clamp(Math.round((raw16 ? raw16[off3] : 0) * a + bg16 * (1 - a)), 0, 65535);
            const cg = clamp(Math.round((raw16 ? raw16[off3 + 1] : 0) * a + bg16 * (1 - a)), 0, 65535);
            const cb = clamp(Math.round((raw16 ? raw16[off3 + 2] : 0) * a + bg16 * (1 - a)), 0, 65535);
            if (raw16) {
              raw16[off3] = cr;
              raw16[off3 + 1] = cg;
              raw16[off3 + 2] = cb;
            }
            dst[outIdx] = clamp(Math.round((cr / previewCeiling) * 255), 0, 255);
            dst[outIdx + 1] = clamp(Math.round((cg / previewCeiling) * 255), 0, 255);
            dst[outIdx + 2] = clamp(Math.round((cb / previewCeiling) * 255), 0, 255);
          } else {
            const cv = clamp(Math.round((raw16 ? raw16[pixIdx] : 0) * a + bg16 * (1 - a)), 0, 65535);
            if (raw16) raw16[pixIdx] = cv;
            const g8 = whiteIsZero
              ? clamp(Math.round(((previewCeiling - Math.min(cv, previewCeiling)) / previewCeiling) * 255), 0, 255)
              : clamp(Math.round((Math.min(cv, previewCeiling) / previewCeiling) * 255), 0, 255);
            dst[outIdx] = dst[outIdx + 1] = dst[outIdx + 2] = g8;
          }
        }
      } else {
        const bg8 = opaqueBgSamples.length ? Math.round(median(opaqueBgSamples)) : 255;
        for (let pixIdx = 0; pixIdx < totalPx; pixIdx++) {
          const a8 = alphaBuf[pixIdx];
          if (a8 >= 255) continue;
          const outIdx = pixIdx * 4;
          const a = a8 / 255;
          if (isRgbInput) {
            dst[outIdx] = clamp(Math.round(dst[outIdx] * a + bg8 * (1 - a)), 0, 255);
            dst[outIdx + 1] = clamp(Math.round(dst[outIdx + 1] * a + bg8 * (1 - a)), 0, 255);
            dst[outIdx + 2] = clamp(Math.round(dst[outIdx + 2] * a + bg8 * (1 - a)), 0, 255);
          } else {
            const g8 = clamp(Math.round(dst[outIdx] * a + bg8 * (1 - a)), 0, 255);
            dst[outIdx] = dst[outIdx + 1] = dst[outIdx + 2] = g8;
          }
        }
      }
      alphaBuf = null;
    }

    // 若 16-bit RGB 檔實際為純灰階（全圖 R===G===B），自動壓縮為單通道 Uint16Array 節省 3 倍記憶體與儲存空間
    let raw16Channels = hasRaw16 ? (isRgbInput ? 3 : 1) : 0;
    if (hasRaw16 && isRgbInput && !hasChroma && raw16) {
      const compact = new Uint16Array(width * height);
      for (let i = 0; i < compact.length; i++) compact[i] = raw16[i * 3];
      raw16 = compact;
      raw16Channels = 1;
    }

    decodedStrips.length = 0;
    ctx.putImageData(imgData, 0, 0);
    const thumbDataUrl = createThumbnailDataUrl(canvas, 160, 120);
    const imgBlob = await canvasToBlob(canvas, "image/png");
    canvas.width = 0;
    canvas.height = 0;
    return {
      imgBlob,
      thumbDataUrl,
      width,
      height,
      bitDepth: hasRaw16 ? 16 : 8,
      raw16,
      raw16Channels,
      whiteIsZero: hasRaw16 ? whiteIsZero : false,
      isColor: Boolean(isRgbInput && hasChroma),
      isColor16: Boolean(hasRaw16 && isRgbInput && hasChroma),
      isMultiPage,
      pageIndex,
      pageCount,
      orientation,
    };
  }

  /**
   * 偵測並無損解碼 16-bit PNG（灰階 / 灰階+Alpha / RGB / RGBA，非交錯），
   * 避免瀏覽器 <img> 直接將 16-bit PNG 靜默壓縮成 8-bit 導致弱訊號條帶失真。
   */
  function paethPredictor(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  async function tryDecode16BitPng(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 33) return null;
    const bytes = new Uint8Array(arrayBuffer);
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47 ||
      bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a
    ) {
      return null;
    }
    const view = new DataView(arrayBuffer);
    const ihdrLen = view.getUint32(8, false);
    const ihdrType = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (ihdrType !== "IHDR" || ihdrLen < 13) return null;

    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    const bitDepth = bytes[24];
    const colorType = bytes[25];
    const compressionMethod = bytes[26];
    const filterMethod = bytes[27];
    const interlaceMethod = bytes[28];

    if (bitDepth !== 16) return null;

    // 確定為 16-bit PNG：若無法原生無損解碼，回傳 downgraded16BitPng 旗標提醒使用者
    const channelsMap = { 0: 1, 2: 3, 4: 2, 6: 4 };
    const channels = channelsMap[colorType];
    if (
      !width ||
      !height ||
      !channels ||
      compressionMethod !== 0 ||
      filterMethod !== 0 ||
      interlaceMethod !== 0 ||
      typeof DecompressionStream === "undefined"
    ) {
      return { is16BitPng: true, decoded: null };
    }

    const idatChunks = [];
    let totalIdatLen = 0;
    let pos = 8;
    while (pos + 12 <= bytes.length) {
      const len = view.getUint32(pos, false);
      const end = pos + 12 + len;
      if (end > bytes.length) break;
      const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
      if (type === "IDAT") {
        idatChunks.push(bytes.subarray(pos + 8, pos + 8 + len));
        totalIdatLen += len;
      } else if (type === "IEND") {
        break;
      }
      pos = end;
    }
    if (!totalIdatLen) return { is16BitPng: true, decoded: null };

    const zlibData = new Uint8Array(totalIdatLen);
    let offset = 0;
    for (const chunk of idatChunks) {
      zlibData.set(chunk, offset);
      offset += chunk.length;
    }

    let rawBytes;
    try {
      const stream = new Blob([zlibData]).stream().pipeThrough(new DecompressionStream("deflate"));
      rawBytes = new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      return { is16BitPng: true, decoded: null };
    }

    const bpp = channels * 2; // bytes per pixel (16-bit = 2 bytes/channel)
    const stride = width * bpp;
    if (rawBytes.length < height * (stride + 1)) {
      return { is16BitPng: true, decoded: null };
    }

    const recon = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
      const filterType = rawBytes[y * (stride + 1)];
      const srcOff = y * (stride + 1) + 1;
      const dstOff = y * stride;
      const prevOff = (y - 1) * stride;
      for (let i = 0; i < stride; i++) {
        const xVal = rawBytes[srcOff + i];
        const a = i >= bpp ? recon[dstOff + i - bpp] : 0;
        const b = y > 0 ? recon[prevOff + i] : 0;
        const c = y > 0 && i >= bpp ? recon[prevOff + i - bpp] : 0;
        let outByte;
        if (filterType === 0) outByte = xVal;
        else if (filterType === 1) outByte = (xVal + a) & 0xff;
        else if (filterType === 2) outByte = (xVal + b) & 0xff;
        else if (filterType === 3) outByte = (xVal + ((a + b) >> 1)) & 0xff;
        else if (filterType === 4) outByte = (xVal + paethPredictor(a, b, c)) & 0xff;
        else return { is16BitPng: true, decoded: null };
        recon[dstOff + i] = outByte;
      }
    }

    const isRgb = channels >= 3;
    const hasAlpha = channels === 2 || channels === 4;
    let alphaBuf = null;
    const opaqueBgSamples = hasAlpha ? [] : null;
    const sampleStride = Math.max(1, Math.floor((width * height) / 512));
    let raw16 = new Uint16Array(width * height * (isRgb ? 3 : 1));
    let hasChroma = false;
    const previewCeiling = 65535;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    const imgData = ctx.createImageData(width, height);
    const dst = imgData.data;

    for (let y = 0; y < height; y++) {
      const rowOff = y * stride;
      for (let x = 0; x < width; x++) {
        const p = rowOff + x * bpp;
        const pixIdx = y * width + x;
        const outIdx = pixIdx * 4;
        if (isRgb) {
          const r16 = (recon[p] << 8) | recon[p + 1];
          const g16 = (recon[p + 2] << 8) | recon[p + 3];
          const b16 = (recon[p + 4] << 8) | recon[p + 5];
          const a16 = hasAlpha ? (recon[p + 6] << 8) | recon[p + 7] : 65535;
          const off3 = pixIdx * 3;
          raw16[off3] = r16;
          raw16[off3 + 1] = g16;
          raw16[off3 + 2] = b16;
          if (hasAlpha) {
            if (a16 < 65535) {
              if (!alphaBuf) {
                alphaBuf = new Uint16Array(width * height);
                alphaBuf.fill(65535);
              }
              alphaBuf[pixIdx] = a16;
            } else if (pixIdx % sampleStride === 0) {
              opaqueBgSamples.push(Math.round(0.299 * r16 + 0.587 * g16 + 0.114 * b16));
            }
          }
          if (!hasChroma && (r16 !== g16 || g16 !== b16)) hasChroma = true;
          dst[outIdx] = clamp(Math.round((Math.min(r16, previewCeiling) / previewCeiling) * 255), 0, 255);
          dst[outIdx + 1] = clamp(Math.round((Math.min(g16, previewCeiling) / previewCeiling) * 255), 0, 255);
          dst[outIdx + 2] = clamp(Math.round((Math.min(b16, previewCeiling) / previewCeiling) * 255), 0, 255);
          dst[outIdx + 3] = 255;
        } else {
          const v16 = (recon[p] << 8) | recon[p + 1];
          const a16 = hasAlpha ? (recon[p + 2] << 8) | recon[p + 3] : 65535;
          raw16[pixIdx] = v16;
          if (hasAlpha) {
            if (a16 < 65535) {
              if (!alphaBuf) {
                alphaBuf = new Uint16Array(width * height);
                alphaBuf.fill(65535);
              }
              alphaBuf[pixIdx] = a16;
            } else if (pixIdx % sampleStride === 0) {
              opaqueBgSamples.push(v16);
            }
          }
          const gray8 = clamp(Math.round((Math.min(v16, previewCeiling) / previewCeiling) * 255), 0, 255);
          dst[outIdx] = gray8;
          dst[outIdx + 1] = gray8;
          dst[outIdx + 2] = gray8;
          dst[outIdx + 3] = 255;
        }
      }
    }
    if (alphaBuf) {
      const totalPx = width * height;
      const bg16 = opaqueBgSamples.length ? Math.round(median(opaqueBgSamples)) : 65535;
      for (let pixIdx = 0; pixIdx < totalPx; pixIdx++) {
        const a16 = alphaBuf[pixIdx];
        if (a16 >= 65535) continue;
        const outIdx = pixIdx * 4;
        const a = a16 / 65535;
        if (isRgb) {
          const off3 = pixIdx * 3;
          const cr = clamp(Math.round(raw16[off3] * a + bg16 * (1 - a)), 0, 65535);
          const cg = clamp(Math.round(raw16[off3 + 1] * a + bg16 * (1 - a)), 0, 65535);
          const cb = clamp(Math.round(raw16[off3 + 2] * a + bg16 * (1 - a)), 0, 65535);
          raw16[off3] = cr;
          raw16[off3 + 1] = cg;
          raw16[off3 + 2] = cb;
          dst[outIdx] = clamp(Math.round((cr / previewCeiling) * 255), 0, 255);
          dst[outIdx + 1] = clamp(Math.round((cg / previewCeiling) * 255), 0, 255);
          dst[outIdx + 2] = clamp(Math.round((cb / previewCeiling) * 255), 0, 255);
        } else {
          const cv = clamp(Math.round(raw16[pixIdx] * a + bg16 * (1 - a)), 0, 65535);
          raw16[pixIdx] = cv;
          const g8 = clamp(Math.round((cv / previewCeiling) * 255), 0, 255);
          dst[outIdx] = dst[outIdx + 1] = dst[outIdx + 2] = g8;
        }
      }
      alphaBuf = null;
    }
    let raw16Channels = isRgb ? 3 : 1;
    if (isRgb && !hasChroma) {
      const compact = new Uint16Array(width * height);
      for (let i = 0; i < compact.length; i++) compact[i] = raw16[i * 3];
      raw16 = compact;
      raw16Channels = 1;
    }
    ctx.putImageData(imgData, 0, 0);
    const thumbDataUrl = createThumbnailDataUrl(canvas, 160, 120);
    const imgBlob = await canvasToBlob(canvas, "image/png");
    canvas.width = 0;
    canvas.height = 0;

    return {
      is16BitPng: true,
      decoded: {
        imgBlob,
        thumbDataUrl,
        width,
        height,
        bitDepth: 16,
        raw16,
        raw16Channels,
        whiteIsZero: false,
        isColor: Boolean(isRgb && hasChroma),
        isColor16: Boolean(isRgb && hasChroma),
        native16BitPng: true,
      },
    };
  }

  function canvasToBlob(canvas, mime = "image/png", quality) {
    return new Promise((resolve, reject) => {
      if (typeof canvas.toBlob === "function") {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error(_t("qerr.encodeFail", "影像編碼失敗")));
        }, mime, quality);
        return;
      }
      try {
        const dataUrl = canvas.toDataURL(mime, quality);
        const commaIdx = dataUrl.indexOf(",");
        const b64 = dataUrl.slice(commaIdx + 1);
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        resolve(new Blob([bytes], { type: mime }));
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * 產生輕量小縮圖（最大 160×120 px，約 2–6 KB）供左側清單顯示，避免 DOM 塞入數十 MB 原圖 Base64
   */
  function createThumbnailDataUrl(source, maxW = 160, maxH = 120) {
    try {
      const srcW = source?.naturalWidth || source?.width || 0;
      const srcH = source?.naturalHeight || source?.height || 0;
      if (!srcW || !srcH) return "";
      const scale = Math.min(1, maxW / srcW, maxH / srcH);
      const tw = Math.max(1, Math.round(srcW * scale));
      const th = Math.max(1, Math.round(srcH * scale));
      const c = document.createElement("canvas");
      c.width = tw;
      c.height = th;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, tw, th);
      ctx.drawImage(source, 0, 0, tw, th);
      const url = c.toDataURL("image/jpeg", 0.82);
      c.width = 0;
      c.height = 0;
      return url;
    } catch {
      return "";
    }
  }

  /**
   * 讀取使用者上傳的圖片檔案（支援標準圖片、無損 16-bit PNG 與 8/16-bit 未壓縮／PackBits／LZW／Deflate TIFF）
   * 全程回傳二進位 Blob 與迷你縮圖，避免將數十 MB 原圖編碼為 Base64 字串常駐記憶體
   */
  async function readImageFile(file, options = {}) {
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if (ext === "tif" || ext === "tiff" || file.type === "image/tiff") {
      const buf = await file.arrayBuffer();
      return await decodeBasicTiffToDataUrl(buf, options.tiffPageIndex || 0);
    }

    let downgraded16BitPng = false;
    let fileBuf = null;
    if (ext === "png" || file.type === "image/png") {
      try {
        fileBuf = await file.arrayBuffer();
        const png16Res = await tryDecode16BitPng(fileBuf);
        if (png16Res && png16Res.is16BitPng) {
          if (png16Res.decoded) return png16Res.decoded;
          downgraded16BitPng = true;
        }
      } catch {
        // 交由瀏覽器預設解碼器後備處理
      }
    }

    if (!fileBuf) fileBuf = await file.arrayBuffer();
    const mimeByExt = {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      webp: "image/webp",
      gif: "image/gif",
      bmp: "image/bmp",
      avif: "image/avif",
    };
    const rawMime =
      /^image\/(png|jpeg|jpg|webp|gif|bmp|avif)$/i.test(file.type || "")
        ? file.type.toLowerCase() === "image/jpg"
          ? "image/jpeg"
          : file.type.toLowerCase()
        : mimeByExt[ext] || "image/png";
    const rawBlob = new Blob([fileBuf], { type: rawMime });
    const tempUrl = URL.createObjectURL(rawBlob);
    let img;
    try {
      img = await loadImageElement(tempUrl);
      const width = img.naturalWidth || 1;
      const height = img.naturalHeight || 1;
      const thumbDataUrl = createThumbnailDataUrl(img, 160, 120);
      let finalBlob = rawBlob;
      if (!/^image\/(png|jpeg|webp|gif|avif)$/i.test(rawMime)) {
        const c = document.createElement("canvas");
        c.width = width;
        c.height = height;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0);
        finalBlob = await canvasToBlob(c, "image/png");
        c.width = 0;
        c.height = 0;
      }
      const grid = sample8BitSourceGrid(img, 64, 48);
      let isColor = false;
      if (grid) {
        const rgba = grid.data;
        for (let i = 0; i < rgba.length; i += 4) {
          if (Math.abs(rgba[i] - rgba[i + 1]) > 6 || Math.abs(rgba[i + 1] - rgba[i + 2]) > 6) {
            isColor = true;
            break;
          }
        }
      }
      return {
        imgBlob: finalBlob,
        thumbDataUrl,
        width,
        height,
        bitDepth: 8,
        raw16: null,
        raw16Channels: 0,
        whiteIsZero: false,
        isColor,
        isColor16: false,
        downgraded16BitPng,
      };
    } finally {
      URL.revokeObjectURL(tempUrl);
    }
  }

  function loadImageElement(srcUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(_t("qerr.decodeFail", "圖片解碼失敗")));
      img.src = srcUrl;
    });
  }

  async function loadImageFromBlob(blob) {
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await loadImageElement(objectUrl);
      return { img, objectUrl };
    } catch (err) {
      URL.revokeObjectURL(objectUrl);
      throw err;
    }
  }

  function computeRotatedDims(srcW, srcH, rotDeg) {
    const rad = (rotDeg * Math.PI) / 180;
    const absCos = Math.abs(Math.cos(rad));
    const absSin = Math.abs(Math.sin(rad));
    return {
      width: Math.max(1, Math.round(srcW * absCos + srcH * absSin)),
      height: Math.max(1, Math.round(srcW * absSin + srcH * absCos)),
    };
  }

  /**
   * 幾何變換離屏 Canvas（僅旋轉 / 翻轉，完全不套用亮度/對比/反相，專供嚴謹原圖定量使用）
   */
  function renderRawGeometryCanvas(img, adj, polarity = "dark") {
    const srcW = img.naturalWidth || img.width || 1;
    const srcH = img.naturalHeight || img.height || 1;
    const rotDeg = Number(adj?.rotate || 0) + Number(adj?.rotate90 || 0);
    const { width: w, height: h } = computeRotatedDims(srcW, srcH, rotDeg);

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    ctx.fillStyle = polarity === "light" ? "#000000" : "#ffffff";
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(w / 2, h / 2);
    // 先旋轉再水平翻轉（等效於先對原圖水平翻轉，再對畫面順時針旋轉 rotDeg），
    // 確保啟用 flipH 後，旋轉滑桿與「↻ 90°」按鈕仍維持順時針視覺方向。
    if (rotDeg) ctx.rotate((rotDeg * Math.PI) / 180);
    if (adj?.flipH) ctx.scale(-1, 1);
    ctx.drawImage(img, -srcW / 2, -srcH / 2);
    ctx.restore();

    return canvas;
  }

  /**
   * 將 16-bit 原始像素矩陣（單通道灰階或 3 通道交錯 RGB）依指定位元滿量程（12/14/16-bit）線性渲染為 8-bit 預覽 Canvas，
   * 確保預覽畫面與論文排版與使用者選擇的 bitDepthMode 嚴格一致，不產生跨圖分檔跳變
   */
  function renderRaw16PreviewCanvas(raw16, width, height, bitDepthMode = "16bit", whiteIsZero = false, raw16Channels = 1) {
    const ceiling = getBitDepthCeiling(bitDepthMode).maxLevel;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const imgData = ctx.createImageData(width, height);
    const dst = imgData.data;
    const pxCount = width * height;
    const isRgb3 = raw16Channels === 3 && raw16.length >= pxCount * 3;
    const invCeil = 255 / Math.max(1, ceiling);
    if (isRgb3) {
      for (let i = 0; i < pxCount; i++) {
        const srcIdx = i * 3;
        const r = raw16[srcIdx];
        const g = raw16[srcIdx + 1];
        const b = raw16[srcIdx + 2];
        const outIdx = i * 4;
        dst[outIdx] = clamp(Math.round((r > ceiling ? ceiling : r) * invCeil), 0, 255);
        dst[outIdx + 1] = clamp(Math.round((g > ceiling ? ceiling : g) * invCeil), 0, 255);
        dst[outIdx + 2] = clamp(Math.round((b > ceiling ? ceiling : b) * invCeil), 0, 255);
        dst[outIdx + 3] = 255;
      }
    } else {
      const len = Math.min(raw16.length, pxCount);
      for (let i = 0; i < len; i++) {
        const v16 = raw16[i];
        const clampedV = v16 > ceiling ? ceiling : v16;
        const gray8 = whiteIsZero
          ? clamp(Math.round((ceiling - clampedV) * invCeil), 0, 255)
          : clamp(Math.round(clampedV * invCeil), 0, 255);
        const outIdx = i * 4;
        dst[outIdx] = gray8;
        dst[outIdx + 1] = gray8;
        dst[outIdx + 2] = gray8;
        dst[outIdx + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return canvas;
  }

  /**
   * 視覺顯示與排版用離屏 Canvas（包含亮度 / 對比 / 反相）
   */
  function renderAdjustedCanvas(img, adj, polarity = "dark") {
    const canvas = renderRawGeometryCanvas(img, adj, polarity);
    const w = canvas.width;
    const h = canvas.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    const brightness = Number(adj?.brightness || 0);
    const contrast = Number(adj?.contrast || 0);
    const invert = Boolean(adj?.invert);

    if (brightness !== 0 || contrast !== 0 || invert) {
      const imageData = ctx.getImageData(0, 0, w, h);
      const data = imageData.data;
      const cFactor = (259 * (contrast * 2.55 + 255)) / (255 * (259 - contrast * 2.55));
      const bOffset = brightness * 2.55;

      for (let i = 0; i < data.length; i += 4) {
        for (let ch = 0; ch < 3; ch++) {
          let v = data[i + ch];
          if (invert) v = 255 - v;
          v = cFactor * (v - 128) + 128 + bOffset;
          data[i + ch] = clamp(Math.round(v), 0, 255);
        }
      }
      ctx.putImageData(imageData, 0, 0);
    }

    return canvas;
  }

  /**
   * 將 16-bit 原始灰階矩陣做同樣的幾何旋轉/翻轉（雙線性內插），保留完整 16-bit 精度
   */
  function transformRaw16(raw16, srcW, srcH, adj, polarity = "dark", fillMax = 65535, whiteIsZero = false, nearest = false) {
    const rotDeg = Number(adj?.rotate || 0) + Number(adj?.rotate90 || 0);
    const flipH = Boolean(adj?.flipH);

    if (rotDeg === 0 && !flipH) {
      return { data: raw16, width: srcW, height: srcH, whiteIsZero: Boolean(whiteIsZero) };
    }

    const { width: dstW, height: dstH } = computeRotatedDims(srcW, srcH, rotDeg);
    const out = new Float32Array(dstW * dstH);
    const fillVal = whiteIsZero
      ? polarity === "light"
        ? fillMax
        : 0
      : polarity === "light"
        ? 0
        : fillMax;
    const rad = (-rotDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const cxDst = dstW / 2;
    const cyDst = dstH / 2;
    const cxSrc = srcW / 2;
    const cySrc = srcH / 2;

    for (let y = 0; y < dstH; y++) {
      for (let x = 0; x < dstW; x++) {
        // 使用像素中心座標 (+0.5 / -0.5) 與 HTML5 Canvas drawImage 完全對齊；
        // 正向為「先水平翻轉原圖，再順時針旋轉 rotDeg」，故反變換為「先逆轉 -rotDeg，再還原水平翻轉」。
        const dx = x + 0.5 - cxDst;
        const dy = y + 0.5 - cyDst;
        let rx = dx * cos - dy * sin;
        const ry = dx * sin + dy * cos;
        if (flipH) rx = -rx;
        const sx = rx + cxSrc - 0.5;
        const sy = ry + cySrc - 0.5;
        if (sx >= -1e-6 && sx <= srcW - 1 + 1e-6 && sy >= -1e-6 && sy <= srcH - 1 + 1e-6) {
          const csx = clamp(sx, 0, srcW - 1);
          const csy = clamp(sy, 0, srcH - 1);
          if (nearest) {
            // 過曝檢測專用最近鄰取樣，避免雙線性平滑將 65535 飽和像素壓低而漏報過曝
            out[y * dstW + x] = raw16[Math.round(csy) * srcW + Math.round(csx)];
          } else {
            const x0 = Math.floor(csx);
            const y0 = Math.floor(csy);
            const x1 = Math.min(srcW - 1, x0 + 1);
            const y1 = Math.min(srcH - 1, y0 + 1);
            const fx = csx - x0;
            const fy = csy - y0;
            const v00 = raw16[y0 * srcW + x0];
            const v10 = raw16[y0 * srcW + x1];
            const v01 = raw16[y1 * srcW + x0];
            const v11 = raw16[y1 * srcW + x1];
            out[y * dstW + x] =
              (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
          }
        } else {
          out[y * dstW + x] = fillVal;
        }
      }
    }
    return { data: out, width: dstW, height: dstH, whiteIsZero: Boolean(whiteIsZero) };
  }

  function median(arr) {
    if (!arr.length) return 0;
    const sorted = arr.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  /**
   * 1D 拋物面下包絡線（Felzenszwalb-Huttenlocher O(n) 精確演算法）：
   * out[i] = min_j (f[j] + c * (i - j)^2)，無截斷視窗造成的邊界跳變懸崖
   */
  function parabolaLowerEnvelope1D(f, c) {
    const n = f.length;
    const out = new Float64Array(n);
    if (!n) return out;
    const v = new Int32Array(n);
    const z = new Float64Array(n + 1);
    let k = 0;
    v[0] = 0;
    z[0] = -Infinity;
    z[1] = Infinity;
    for (let q = 1; q < n; q++) {
      let s;
      while (true) {
        const r = v[k];
        s = (f[q] + c * q * q - (f[r] + c * r * r)) / (2 * c * (q - r));
        if (s <= z[k] && k > 0) {
          k--;
        } else {
          break;
        }
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = Infinity;
    }
    k = 0;
    for (let i = 0; i < n; i++) {
      while (z[k + 1] < i) k++;
      const d = i - v[k];
      out[i] = f[v[k]] + c * d * d;
    }
    return out;
  }

  /**
   * 1D Sliding Paraboloid / Rolling Disk 背景估算（O(n) 完整拋物面形態學開運算）
   * 對訊號剖面 P[0..len-1] 進行下包絡線（Morphological Opening with Parabola）
   * @param {Float64Array|Array<number>} profile - 1D 訊號剖面
   * @param {number} radius - 滾球半徑（像素）
   * @param {number} intensityScale - 灰階量程縮放倍率（8-bit=1, 16-bit=65535/255），確保跨位元深度背景形狀一致
   */
  /**
   * 滾球斜坡檢查：以 ROI 上下緣（外側）背景中位數建立線性基線，與滾球淨積分比較。
   * 滾球對斜坡／不均勻背景（尤其大半徑）會低估背景而高估淨訊號；兩法差異 > 5% 時提示。
   */
  function rollingSlopeCheck(ext, start, len, roiW, rollNet) {
    if (!ext || len < 2) return null;
    const band = clamp(Math.round(len * 0.05), 2, 5);
    const top = [];
    const bot = [];
    for (let i = 1; i <= band; i++) {
      if (start - i >= 0) top.push(ext[start - i]);
      if (start + len - 1 + i < ext.length) bot.push(ext[start + len - 1 + i]);
    }
    if (!top.length || !bot.length) return null;
    const topBg = median(top);
    const botBg = median(bot);
    const topC = start - (top.length + 1) / 2;
    const botC = start + len - 1 + (bot.length + 1) / 2;
    let linNet = 0;
    for (let v = 0; v < len; v++) {
      const base = topBg + ((botBg - topBg) * (start + v - topC)) / (botC - topC);
      linNet += (ext[start + v] - base) * roiW;
    }
    linNet = Math.max(0, linNet);
    if (!(linNet > 0)) return null;
    const pct = ((rollNet - linNet) / linNet) * 100;
    return { pct, drift: Math.abs(botBg - topBg), warn: Math.abs(pct) > 5 };
  }

  function rollingBall1D(profile, radius, intensityScale = 1) {
    const n = profile.length;
    if (!n) return new Float64Array(0);
    const R = Math.max(4, Number(radius) || 100);
    const scale = Number.isFinite(intensityScale) && intensityScale > 0 ? intensityScale : 1;
    const inv2R = scale / (2 * R);
    // Step 1: Erosion（向下滾動完整拋物面取得球心軌跡）
    const eroded = parabolaLowerEnvelope1D(profile, inv2R);
    // Step 2: Dilation（對 -eroded 取下包絡線再反號，重建平滑背景曲線）
    const negEroded = new Float64Array(n);
    for (let i = 0; i < n; i++) negEroded[i] = -eroded[i];
    const negBg = parabolaLowerEnvelope1D(negEroded, inv2R);
    const bg = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      bg[i] = Math.min(profile[i], -negBg[i]);
    }
    return bg;
  }

  /**
   * 依使用者指定的定量位元模式回傳確定性滿量程與飽和門檻（絕不以單張圖最大值動態猜測，
   * 避免同台 16-bit 儀器較暗的目標蛋白與較亮的內參被套用不同滿量程而產生 4×/16× 倍率跳動）
   */
  function getBitDepthCeiling(bitDepthMode) {
    if (bitDepthMode === "12bit") return { maxLevel: 4095, satThreshold: 4090, effectiveBits: 12 };
    if (bitDepthMode === "14bit") return { maxLevel: 16383, satThreshold: 16370, effectiveBits: 14 };
    return { maxLevel: 65535, satThreshold: 65500, effectiveBits: 16 };
  }

  /**
   * 從 16-bit 原始陣列（單通道或 3 通道交錯 RGB）抽取定量用單通道訊號陣列與 RGB 過曝極值陣列
   */
  function extractRaw16Channel(raw16, width, height, channel = "luma", raw16Channels = 1, polarity = "dark") {
    const n = width * height;
    const isRgb3 = raw16Channels === 3 && raw16 && raw16.length === n * 3;
    if (!isRgb3) {
      return { data: raw16, satData: null };
    }
    const ch = channel === "r" || channel === "g" || channel === "b" ? channel : "luma";
    if (ch !== "luma") {
      const off = ch === "r" ? 0 : ch === "g" ? 1 : 2;
      const out = new Uint16Array(n);
      for (let i = 0; i < n; i++) out[i] = raw16[i * 3 + off];
      return { data: out, satData: null };
    }
    const luma = new Uint16Array(n);
    const sat = new Uint16Array(n);
    const isLight = polarity === "light";
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const r = raw16[o];
      const g = raw16[o + 1];
      const b = raw16[o + 2];
      luma[i] = clamp(Math.round(0.299 * r + 0.587 * g + 0.114 * b), 0, 65535);
      sat[i] = isLight ? Math.max(r, g, b) : Math.min(r, g, b);
    }
    return { data: luma, satData: sat };
  }

  /**
   * 期刊級嚴謹定量引擎（永遠讀取未調色原圖像素）
   * @param {HTMLCanvasElement} rawGeoCanvas - 僅做幾何旋轉/翻轉的未調色原圖 Canvas
   * @param {Array} rois - 標準化 0..1 泳道框選區域
   * @param {Object} options - { polarity, bgMode, rollingRadius, raw16Info, bitDepthMode, channel }
   */
  function quantifyBlot(rawGeoCanvas, rois, options = {}) {
    const polarity = options.polarity || "dark";
    const bgMode = options.bgMode || "profile_baseline";
    const rollingRadius = Math.max(10, Math.min(500, Number(options.rollingRadius) || 100));
    const channel = options.channel === "r" || options.channel === "g" || options.channel === "b" ? options.channel : "luma";
    const raw16Info = options.raw16Info || null;
    const modeStr = options.bitDepthMode || "8bit";
    const wantsHighBit = modeStr === "16bit" || modeStr === "14bit" || modeStr === "12bit";
    const hasNative16 = Boolean(
      raw16Info &&
        raw16Info.data &&
        raw16Info.width &&
        raw16Info.height &&
        raw16Info.data.length === raw16Info.width * raw16Info.height
    );
    const hasSatData16 = Boolean(
      hasNative16 &&
        raw16Info.satData &&
        raw16Info.satData.length === raw16Info.width * raw16Info.height
    );
    const useNative16 = wantsHighBit && hasNative16;

    const ceiling16 = hasNative16 ? getBitDepthCeiling(wantsHighBit ? modeStr : "16bit") : null;
    const w = hasNative16 ? raw16Info.width : rawGeoCanvas.width;
    const h = hasNative16 ? raw16Info.height : rawGeoCanvas.height;
    const maxLevel = useNative16 ? ceiling16.maxLevel : 255;

    let rgbaData = null;
    if (!hasNative16) {
      const ctx = rawGeoCanvas.getContext("2d", { willReadFrequently: true });
      rgbaData = ctx.getImageData(0, 0, w, h).data;
    }

    function mapRaw16Val(v16) {
      const isWiz = Boolean(raw16Info.whiteIsZero);
      // 高位元模式依所選滿量程（12/14/16-bit）截齊；若為 WhiteIsZero TIFF 則以對應滿量程正確反轉為標準亮度
      if (useNative16) {
        const clamped = Math.min(v16, ceiling16.maxLevel);
        return isWiz ? ceiling16.maxLevel - clamped : clamped;
      }
      const scaled = (v16 / 65535) * 255;
      return isWiz ? 255 - scaled : scaled;
    }

    function pixelGray(px, py) {
      const x = clamp(px, 0, w - 1);
      const y = clamp(py, 0, h - 1);
      if (hasNative16) {
        return mapRaw16Val(raw16Info.data[y * w + x]);
      }
      const idx = (y * w + x) * 4;
      if (channel === "r") return rgbaData[idx];
      if (channel === "g") return rgbaData[idx + 1];
      if (channel === "b") return rgbaData[idx + 2];
      return 0.299 * rgbaData[idx] + 0.587 * rgbaData[idx + 1] + 0.114 * rgbaData[idx + 2];
    }

    function pixelSignal(px, py) {
      const g = pixelGray(px, py);
      return polarity === "light" ? g : maxLevel - g;
    }

    // 過曝檢測用訊號：RGB 綜合灰階模式下同步檢查單通道極值，避免單色螢光飽和被 Rec.601 加權縮水而繞過過曝警示
    function pixelSatSignal(px, py) {
      const x = clamp(px, 0, w - 1);
      const y = clamp(py, 0, h - 1);
      if (hasNative16) {
        const src = hasSatData16 ? raw16Info.satData : raw16Info.data;
        const g = mapRaw16Val(src[y * w + x]);
        return polarity === "light" ? g : maxLevel - g;
      }
      if (channel === "luma") {
        const idx = (y * w + x) * 4;
        const r = rgbaData[idx];
        const g = rgbaData[idx + 1];
        const b = rgbaData[idx + 2];
        return polarity === "light" ? Math.max(r, g, b) : 255 - Math.min(r, g, b);
      }
      return pixelSignal(x, y);
    }

    function sampleSignalBilinear(sx, sy) {
      if (sx < -1e-6 || sx > w - 1 + 1e-6 || sy < -1e-6 || sy > h - 1 + 1e-6) return null;
      const csx = clamp(sx, 0, w - 1);
      const csy = clamp(sy, 0, h - 1);
      const x0 = Math.floor(csx);
      const y0 = Math.floor(csy);
      const x1 = Math.min(w - 1, x0 + 1);
      const y1 = Math.min(h - 1, y0 + 1);
      const fx = csx - x0;
      const fy = csy - y0;
      const g00 = pixelGray(x0, y0);
      const g10 = pixelGray(x1, y0);
      const g01 = pixelGray(x0, y1);
      const g11 = pixelGray(x1, y1);
      const g = (g00 * (1 - fx) + g10 * fx) * (1 - fy) + (g01 * (1 - fx) + g11 * fx) * fy;
      return polarity === "light" ? g : maxLevel - g;
    }

    // 過曝檢測採最近鄰像素取樣，避免旋轉雙線性平滑將 255 / 65535 飽和像素壓低而漏報過曝
    function sampleSatSignalNearest(sx, sy) {
      if (sx < -1e-6 || sx > w - 1 + 1e-6 || sy < -1e-6 || sy > h - 1 + 1e-6) return null;
      const csx = clamp(sx, 0, w - 1);
      const csy = clamp(sy, 0, h - 1);
      return pixelSatSignal(Math.round(csx), Math.round(csy));
    }

    const satThreshold = useNative16 ? ceiling16.satThreshold : 254; // 接近有效滿量程視為飽和過曝
    const lockedCtxPad =
      Number.isFinite(options.lockedCtxPad) && options.lockedCtxPad >= 0 ? Math.round(options.lockedCtxPad) : null;
    const computeLaneCtxPad = (roiH, peakWin) => {
      if (lockedCtxPad !== null) return lockedCtxPad;
      const basePad =
        bgMode === "rolling_ball"
          ? Math.min(rollingRadius, Math.max(16, Math.round(roiH * 0.6)))
          : Math.max(14, Math.round(roiH * 0.5));
      const extraPad = peakWin
        ? Math.min(Math.max(roiH * 2, 120), Math.ceil(Math.max(-peakWin.startFrac, peakWin.endFrac - 1, 0) * roiH) + 8)
        : 0;
      return Math.max(basePad, extraPad);
    };

    // 先收集各有效泳道的原始積分與剖面（滾球曲率改以全圖固定網格動態範圍計算，與 ROI 位置完全解耦）
    const preparedLanes = rois.map((roi) => {
      if (
        !roi ||
        !Number.isFinite(roi.x) ||
        !Number.isFinite(roi.y) ||
        !Number.isFinite(roi.w) ||
        !Number.isFinite(roi.h)
      ) {
        return null;
      }

      const angle = Number.isFinite(roi.angle) ? roi.angle : 0;
      const peakWindow =
        roi.peakWindow && typeof roi.peakWindow === "object" && Number.isFinite(roi.peakWindow.startFrac) && Number.isFinite(roi.peakWindow.endFrac)
          ? roi.peakWindow
          : null;
      const isRotated = Math.abs(angle) > 1e-4;

      if (isRotated) {
        const hasBoxMeta =
          Number.isFinite(roi.boxCx) &&
          Number.isFinite(roi.boxCy) &&
          Number.isFinite(roi.boxW) &&
          roi.boxW > 0 &&
          Number.isFinite(roi.boxH) &&
          roi.boxH > 0;
        const bxC = (hasBoxMeta ? roi.boxCx : roi.x + roi.w / 2) * w;
        const byC = (hasBoxMeta ? roi.boxCy : roi.y + roi.h / 2) * h;
        const bwPx = (hasBoxMeta ? roi.boxW : roi.w) * w;
        const bhPx = (hasBoxMeta ? roi.boxH : roi.h) * h;
        const f0 = hasBoxMeta && Number.isFinite(roi.laneF0) ? roi.laneF0 : 0;
        const f1 = hasBoxMeta && Number.isFinite(roi.laneF1) ? roi.laneF1 : 1;
        const roiW = Math.max(1, Math.round((f1 - f0) * bwPx));
        const roiH = Math.max(1, Math.round(bhPx));
        const uStart = ((f0 + f1) / 2 - 0.5) * bwPx - roiW / 2;
        const vStart = -roiH / 2;
        const totalGridPixels = roiW * roiH;
        const rad = (angle * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);

        // 嚴格僅採樣落在影像範圍 [0, w-1] × [0, h-1] 內的像素，越界回傳 null，絕不複製邊緣像素進入積分
        const sampleAt = (uIdx, vIdx) => {
          const lx = uStart + uIdx + 0.5;
          const ly = vStart + vIdx + 0.5;
          const sx = bxC + lx * cos - ly * sin - 0.5;
          const sy = byC + lx * sin + ly * cos - 0.5;
          return sampleSignalBilinear(sx, sy);
        };

        const sampleSatAt = (uIdx, vIdx) => {
          const lx = uStart + uIdx + 0.5;
          const ly = vStart + vIdx + 0.5;
          const sx = bxC + lx * cos - ly * sin - 0.5;
          const sy = byC + lx * sin + ly * cos - 0.5;
          return sampleSatSignalNearest(sx, sy);
        };

        const rowStatsAt = (vIdx) => {
          let sum = 0;
          let cnt = 0;
          let sat = 0;
          for (let u = 0; u < roiW; u++) {
            const sig = sampleAt(u, vIdx);
            if (sig !== null) {
              sum += sig;
              cnt++;
              // 旋轉框一律以最近鄰取樣檢查過曝，避免雙線性平均稀釋飽和像素
              const satSig = sampleSatAt(u, vIdx);
              if (satSig !== null && satSig >= satThreshold) sat += 1;
            }
          }
          return { mean: cnt > 0 ? sum / cnt : null, validCnt: cnt, satCnt: sat };
        };

        const rowMeanAt = (vIdx) => {
          let sum = 0;
          let cnt = 0;
          for (let u = 0; u < roiW; u++) {
            const v = sampleAt(u, vIdx);
            if (v !== null) {
              sum += v;
              cnt++;
            }
          }
          return cnt > 0 ? sum / cnt : null;
        };

        let rawSum = 0;
        let saturatedPixels = 0;
        let area = 0;
        const rowValidCounts = new Int32Array(roiH);
        const rowSatCounts = new Int32Array(roiH);
        const roiRowMeans = new Float64Array(roiH);
        for (let v = 0; v < roiH; v++) {
          let rowSum = 0;
          let validCnt = 0;
          let satCnt = 0;
          for (let u = 0; u < roiW; u++) {
            const sig = sampleAt(u, v);
            if (sig !== null) {
              rawSum += sig;
              rowSum += sig;
              validCnt += 1;
              const satSig = sampleSatAt(u, v);
              if (satSig !== null && satSig >= satThreshold) {
                saturatedPixels += 1;
                satCnt += 1;
              }
            }
          }
          rowValidCounts[v] = validCnt;
          rowSatCounts[v] = satCnt;
          area += validCnt;
          if (validCnt > 0) {
            const rowMean = rowSum / validCnt;
            roiRowMeans[v] = rowMean;
          }
        }

        // 若旋轉框端點有整列完全越界，以鄰近有效列填補 1D 剖面曲線避免 0 值懸崖拉偏滾球，
        // 實際積分與面積仍嚴格以 rowValidCounts[v] 加權（越界列權重為 0）
        if (area > 0 && area < totalGridPixels) {
          let firstValid = -1;
          for (let v = 0; v < roiH; v++) {
            if (rowValidCounts[v] > 0) {
              firstValid = v;
              break;
            }
          }
          if (firstValid > 0) {
            for (let v = 0; v < firstValid; v++) roiRowMeans[v] = roiRowMeans[firstValid];
          }
          for (let v = Math.max(1, firstValid + 1); v < roiH; v++) {
            if (rowValidCounts[v] === 0) roiRowMeans[v] = roiRowMeans[v - 1];
          }
        }

        const clippedPixels = Math.max(0, totalGridPixels - area);
        const clippedPct = totalGridPixels > 0 ? (clippedPixels / totalGridPixels) * 100 : 0;

        const ctxPad = computeLaneCtxPad(roiH, peakWindow);
        let extMinRel = 0;
        let extMaxRel = roiH;
        let extProfile = null;
        if (bgMode === "rolling_ball") {
          // 延伸取樣涵蓋 max(rollingRadius, ctxPad)，確保波峰視窗拖出小滾球半徑時基線仍由滾球連續運算而非水平截斷
          const rollExtPad = Math.max(rollingRadius, ctxPad);
          const topRows = [];
          for (let dy = 1; dy <= rollExtPad; dy++) {
            const m = rowMeanAt(-dy);
            if (m === null) break;
            topRows.push(m);
          }
          topRows.reverse();
          const botRows = [];
          for (let dy = 0; dy < rollExtPad; dy++) {
            const m = rowMeanAt(roiH + dy);
            if (m === null) break;
            botRows.push(m);
          }
          extMinRel = -topRows.length;
          extMaxRel = roiH + botRows.length;
          const extLen = extMaxRel - extMinRel;
          extProfile = new Float64Array(extLen);
          for (let i = 0; i < topRows.length; i++) {
            extProfile[i] = topRows[i];
          }
          for (let v = 0; v < roiH; v++) {
            extProfile[topRows.length + v] = roiRowMeans[v];
          }
          for (let i = 0; i < botRows.length; i++) {
            extProfile[topRows.length + roiH + i] = botRows[i];
          }
        }

        const laneMidLx = ((f0 + f1) / 2 - 0.5) * bwPx;
        const laneCy = byC + laneMidLx * sin;
        const maxY0 = Math.max(0, h - roiH);
        const y0Approx = clamp(Math.round(laneCy - bhPx / 2), 0, maxY0);
        const y1Approx = Math.min(h, y0Approx + roiH);
        return {
          isRotated: true,
          angle,
          peakWindow,
          ctxPad,
          y0: y0Approx,
          y1: y1Approx,
          roiW,
          roiH,
          area,
          clippedPixels,
          clippedPct,
          rowValidCounts,
          rowSatCounts,
          rawSum,
          saturatedPixels,
          roiRowMeans,
          extMinRel,
          extMaxRel,
          extProfile,
          sampleAt,
          rowMeanAt,
          rowStatsAt,
        };
      }

      let rawX0 = Math.round(roi.x * w);
      let rawX1 = Math.round((roi.x + roi.w) * w);
      let rawY0 = Math.round(roi.y * h);
      let rawY1 = Math.round((roi.y + roi.h) * h);
      if (rawX1 === rawX0 && rawX0 >= 0 && rawX0 < w) rawX1 = rawX0 + 1;
      if (rawY1 === rawY0 && rawY0 >= 0 && rawY0 < h) rawY1 = rawY0 + 1;
      const expectedW = Math.max(1, rawX1 - rawX0);
      const expectedH = Math.max(1, rawY1 - rawY0);
      const expectedArea = expectedW * expectedH;
      const x0 = clamp(rawX0, 0, w);
      const y0 = clamp(rawY0, 0, h);
      const x1 = clamp(rawX1, 0, w);
      const y1 = clamp(rawY1, 0, h);
      const roiW = Math.max(0, x1 - x0);
      const roiH = Math.max(0, y1 - y0);
      const area = roiW * roiH;
      const clippedPixels = Math.max(0, expectedArea - area);
      const clippedPct = expectedArea > 0 ? (clippedPixels / expectedArea) * 100 : 0;
      const outOfBoundsWarning = clippedPct >= 5;
      if (area === 0) {
        return {
          isTotalOob: true,
          x0,
          y0,
          x1,
          y1,
          roiW: 0,
          roiH: 0,
          area: 0,
          clippedPixels: expectedArea,
          clippedPct: 100,
          outOfBoundsWarning: true,
        };
      }

      let rawSum = 0;
      let saturatedPixels = 0;
      const roiRowMeans = new Float64Array(roiH);
      const roiRowSatCounts = new Int32Array(roiH);
      for (let y = y0; y < y1; y++) {
        let rowSum = 0;
        let satCnt = 0;
        for (let x = x0; x < x1; x++) {
          const sig = pixelSignal(x, y);
          rawSum += sig;
          rowSum += sig;
          if (pixelSatSignal(x, y) >= satThreshold) {
            saturatedPixels += 1;
            satCnt += 1;
          }
        }
        const rowMean = rowSum / roiW;
        roiRowMeans[y - y0] = rowMean;
        roiRowSatCounts[y - y0] = satCnt;
      }

      const ctxPad = computeLaneCtxPad(roiH, peakWindow);
      let extTop = y0;
      let extBot = y1;
      let extProfile = null;
      if (bgMode === "rolling_ball") {
        // 延伸取樣涵蓋 max(rollingRadius, ctxPad)，確保波峰視窗拖出小滾球半徑時基線仍由滾球連續運算而非水平截斷
        const rollExtPad = Math.max(rollingRadius, ctxPad);
        extTop = Math.max(0, y0 - rollExtPad);
        extBot = Math.min(h, y1 + rollExtPad);
        const extLen = extBot - extTop;
        extProfile = new Float64Array(extLen);
        for (let y = extTop; y < extBot; y++) {
          let val;
          if (y >= y0 && y < y1) {
            val = roiRowMeans[y - y0];
          } else {
            let rowSum = 0;
            for (let x = x0; x < x1; x++) rowSum += pixelSignal(x, y);
            val = rowSum / roiW;
          }
          extProfile[y - extTop] = val;
        }
      }

      return { isRotated: false, peakWindow, ctxPad, x0, y0, x1, y1, roiW, roiH, area, clippedPixels, clippedPct, outOfBoundsWarning, rawSum, saturatedPixels, roiRowMeans, roiRowSatCounts, extTop, extBot, extProfile };
    });

    let rollingScale =
      Number.isFinite(options.rollingScale) && options.rollingScale > 0
        ? options.rollingScale
        : maxLevel / 255;
    if (bgMode === "rolling_ball" && !(Number.isFinite(options.rollingScale) && options.rollingScale > 0) && w > 0 && h > 0) {
      // 後備：若未由呼叫端提供未旋轉原圖的 rollingScale，則排除最外圈 5% 膜邊界漏光並以穩健動態範圍 (P99.0 − P05) 計算
      const imgSamples = [];
      const xStart = w >= 20 ? Math.floor(w * 0.05) : 0;
      const xEnd = w >= 20 ? Math.ceil(w * 0.95) : w;
      const yStart = h >= 20 ? Math.floor(h * 0.05) : 0;
      const yEnd = h >= 20 ? Math.ceil(h * 0.95) : h;
      const sxStep = Math.max(1, Math.floor((xEnd - xStart) / 80));
      const syStep = Math.max(1, Math.floor((yEnd - yStart) / 48));
      for (let sy = yStart; sy < yEnd; sy += syStep) {
        for (let sx = xStart; sx < xEnd; sx += sxStep) {
          imgSamples.push(pixelSignal(sx, sy));
        }
      }
      if (imgSamples.length) {
        imgSamples.sort((a, b) => a - b);
        const p05 = imgSamples[Math.floor((imgSamples.length - 1) * 0.05)];
        const p99 = imgSamples[Math.floor((imgSamples.length - 1) * 0.99)];
        rollingScale = Math.max(1, maxLevel * 0.05, p99 - p05) / 255;
      }
    }

    function applyBandPeakWindow(params) {
      const {
        peakWindow,
        viewSignal,
        viewRowValidCounts,
        viewRowSatCounts,
        roiOffset,
        roiH,
        roiBaseline,
        viewBaseline,
        defaultArea,
        defaultRawSum,
        defaultNetSum,
        defaultBgMean,
        defaultSatPixels,
        defaultPeakSignal,
      } = params;
      if (!peakWindow) {
        return {
          area: defaultArea,
          rawSum: defaultRawSum,
          netSum: defaultNetSum,
          bgMean: defaultBgMean,
          saturatedPixels: defaultSatPixels,
          peakSignal: defaultPeakSignal,
          segStart: roiOffset,
          segLen: roiH,
          segBaseline: roiBaseline,
          hasPeakWindow: false,
          hasCustomBaseStart: false,
          hasCustomBaseEnd: false,
          useBlotBg: true,
        };
      }
      const viewLen = viewSignal.length;
      const span = Math.max(1, roiH - 1);
      const rawS = roiOffset + Math.round(peakWindow.startFrac * span);
      const rawE = roiOffset + Math.round(peakWindow.endFrac * span);
      const segStart = clamp(Math.min(rawS, rawE), 0, Math.max(0, viewLen - 2));
      const segEnd = clamp(Math.max(rawS, rawE), Math.min(viewLen - 1, segStart + 1), Math.max(0, viewLen - 1));
      const segLen = Math.max(1, segEnd - segStart + 1);
      const segBaseline = new Array(segLen);

      let segArea = 0;
      let segRawSum = 0;
      let segSatPixels = 0;
      let segPeakSignal = 0;
      for (let k = segStart; k <= segEnd; k++) {
        const cnt = viewRowValidCounts[k] || 0;
        segArea += cnt;
        if (cnt > 0) {
          segRawSum += viewSignal[k] * cnt;
          segSatPixels += viewRowSatCounts[k] || 0;
          if (viewSignal[k] > segPeakSignal) segPeakSignal = viewSignal[k];
        }
      }

      const useBlotBg = Boolean(peakWindow.useBlotBg);
      let hasCustomBaseStart = false;
      let hasCustomBaseEnd = false;
      let bgAcc = 0;
      let netAcc = 0;

      if (!useBlotBg) {
        hasCustomBaseStart = Number.isFinite(peakWindow.baseStartFrac);
        hasCustomBaseEnd = Number.isFinite(peakWindow.baseEndFrac);
        const yStart = hasCustomBaseStart ? clamp(peakWindow.baseStartFrac, 0, 1.05) * maxLevel : viewSignal[segStart];
        const yEnd = hasCustomBaseEnd ? clamp(peakWindow.baseEndFrac, 0, 1.05) * maxLevel : viewSignal[segEnd];
        for (let i = 0; i < segLen; i++) {
          const frac = segLen > 1 ? i / (segLen - 1) : 0.5;
          const bVal = yStart + (yEnd - yStart) * frac;
          segBaseline[i] = bVal;
          const cnt = viewRowValidCounts[segStart + i] || 0;
          if (cnt > 0) {
            bgAcc += bVal * cnt;
            netAcc += (viewSignal[segStart + i] - bVal) * cnt;
          }
        }
      } else {
        const b0 = roiBaseline.length ? roiBaseline[0] : 0;
        const b1 = roiBaseline.length ? roiBaseline[roiBaseline.length - 1] : 0;
        for (let i = 0; i < segLen; i++) {
          const k = segStart + i;
          let bVal;
          if (bgMode === "rolling_ball" && viewBaseline) {
            bVal = viewBaseline[k] ?? 0;
          } else if (bgMode === "none") {
            bVal = 0;
          } else if (roiH > 1) {
            bVal = clamp(b0 + (b1 - b0) * ((k - roiOffset) / (roiH - 1)), 0, maxLevel);
          } else {
            bVal = b0;
          }
          segBaseline[i] = bVal;
          const cnt = viewRowValidCounts[k] || 0;
          if (cnt > 0) {
            bgAcc += bVal * cnt;
            if (bgMode === "rolling_ball") {
              netAcc += Math.max(0, viewSignal[k] - bVal) * cnt;
            } else {
              netAcc += (viewSignal[k] - bVal) * cnt;
            }
          }
        }
      }

      return {
        area: segArea,
        rawSum: segRawSum,
        netSum: Math.max(0, netAcc),
        bgMean: segArea > 0 ? bgAcc / segArea : 0,
        saturatedPixels: segSatPixels,
        peakSignal: segPeakSignal,
        segStart,
        segLen,
        segBaseline,
        hasPeakWindow: true,
        hasCustomBaseStart,
        hasCustomBaseEnd,
        useBlotBg,
      };
    }

    return preparedLanes.map((lane) => {
      if (!lane) return null;

      if (lane.isRotated) {
        const {
          peakWindow,
          ctxPad,
          y0,
          y1,
          roiW,
          roiH,
          area,
          clippedPixels,
          clippedPct,
          rowValidCounts,
          rowSatCounts,
          rawSum,
          saturatedPixels,
          roiRowMeans,
          extMinRel,
          extMaxRel,
          extProfile,
          sampleAt,
          rowStatsAt,
        } = lane;
        if (area === 0) {
          return {
            area: 0,
            roiW: 0,
            clippedPixels,
            clippedPct: 100,
            outOfBoundsWarning: true,
            bitDepth: useNative16 ? ceiling16.effectiveBits : 8,
            native16Bit: useNative16,
            bgMean: 0,
            rawIntDen: 0,
            netIntDen: 0,
            meanSignal: 0,
            saturatedPixels: 0,
            saturatedPct: 0,
            zeroNetWarning: false,
            hasPeakWindow: false,
            hasCustomBaseline: false,
            profile: null,
          };
        }
        const outOfBoundsWarning = clippedPct >= 5;

        let viewMinRel = 0;
        let viewMaxRel = roiH;
        let viewSignal;
        let viewRowValidCounts;
        let viewRowSatCounts;
        const roiBaseline = new Array(roiH);
        let viewBaseline = null;
        let netSum = rawSum;
        let bgMean = 0;

        let rollSlope = null;
        if (bgMode === "rolling_ball") {
          // extProfile 已涵蓋 max(rollingRadius, ctxPad)，故 bgCurve 全程皆為連續滾球包絡線
          const bgCurve = rollingBall1D(extProfile, rollingRadius, rollingScale);
          let bgAcc = 0;
          let netAcc = 0;
          for (let v = 0; v < roiH; v++) {
            const idx = v - extMinRel;
            const cnt = rowValidCounts[v];
            roiBaseline[v] = bgCurve[idx];
            if (cnt > 0) {
              bgAcc += bgCurve[idx] * cnt;
              netAcc += Math.max(0, extProfile[idx] - bgCurve[idx]) * cnt;
            }
          }
          viewMinRel = Math.max(extMinRel, -ctxPad);
          viewMaxRel = Math.min(extMaxRel, roiH + ctxPad);
          const viewLen = viewMaxRel - viewMinRel;
          viewSignal = new Array(viewLen);
          viewBaseline = new Array(viewLen);
          viewRowValidCounts = new Int32Array(viewLen);
          viewRowSatCounts = new Int32Array(viewLen);
          for (let v = viewMinRel; v < viewMaxRel; v++) {
            const idx = v - extMinRel;
            const k = v - viewMinRel;
            viewSignal[k] = extProfile[idx];
            viewBaseline[k] = bgCurve[idx];
            if (v >= 0 && v < roiH) {
              viewRowValidCounts[k] = rowValidCounts[v];
              viewRowSatCounts[k] = rowSatCounts[v];
            } else if (peakWindow) {
              const st = rowStatsAt(v);
              viewRowValidCounts[k] = st.validCnt;
              viewRowSatCounts[k] = st.satCnt;
            } else {
              viewRowValidCounts[k] = roiW;
              viewRowSatCounts[k] = 0;
            }
          }
          bgMean = area > 0 ? bgAcc / area : 0;
          netSum = netAcc;
          rollSlope = rollingSlopeCheck(extProfile, -extMinRel, roiH, roiW, netAcc);
        } else {
          const topCtx = [];
          const topValid = [];
          const topSat = [];
          for (let dy = 1; dy <= ctxPad; dy++) {
            const st = rowStatsAt(-dy);
            if (st.mean === null) break;
            topCtx.push(st.mean);
            topValid.push(st.validCnt);
            topSat.push(st.satCnt);
          }
          topCtx.reverse();
          topValid.reverse();
          topSat.reverse();
          const botCtx = [];
          const botValid = [];
          const botSat = [];
          for (let dy = 0; dy < ctxPad; dy++) {
            const st = rowStatsAt(roiH + dy);
            if (st.mean === null) break;
            botCtx.push(st.mean);
            botValid.push(st.validCnt);
            botSat.push(st.satCnt);
          }
          viewMinRel = -topCtx.length;
          viewMaxRel = roiH + botCtx.length;
          viewSignal = [...topCtx, ...Array.from(roiRowMeans), ...botCtx];
          viewRowValidCounts = [...topValid, ...Array.from(rowValidCounts), ...botValid];
          viewRowSatCounts = [...topSat, ...Array.from(rowSatCounts), ...botSat];

          if (bgMode === "profile_baseline") {
            const topEdge = [];
            const botEdge = [];
            const edgeBand = clamp(Math.round(roiH * 0.05), 2, 5);
            let topRelSum = 0;
            let topRelCnt = 0;
            let botRelSum = 0;
            let botRelCnt = 0;
            for (let dy = 1; dy <= edgeBand; dy++) {
              let topRowHit = false;
              let botRowHit = false;
              for (let u = 0; u < roiW; u++) {
                const tv = sampleAt(u, -dy);
                if (tv !== null) {
                  topEdge.push(tv);
                  topRowHit = true;
                }
                const bv = sampleAt(u, roiH - 1 + dy);
                if (bv !== null) {
                  botEdge.push(bv);
                  botRowHit = true;
                }
              }
              if (topRowHit) {
                topRelSum += -dy;
                topRelCnt++;
              }
              if (botRowHit) {
                botRelSum += roiH - 1 + dy;
                botRelCnt++;
              }
            }
            let topBg;
            let botBg;
            let useCenterInterp = false;
            let topCenterV = -1.5;
            let botCenterV = roiH + 0.5;
            if (topEdge.length && botEdge.length) {
              topBg = median(topEdge);
              botBg = median(botEdge);
              topCenterV = topRelCnt > 0 ? topRelSum / topRelCnt : -(edgeBand + 1) / 2;
              botCenterV = botRelCnt > 0 ? botRelSum / botRelCnt : roiH - 1 + (edgeBand + 1) / 2;
              useCenterInterp = botCenterV > topCenterV + 1e-6;
            } else if (topEdge.length) {
              topBg = botBg = median(topEdge);
            } else if (botEdge.length) {
              topBg = botBg = median(botEdge);
            } else {
              const inner = [];
              for (let v = 0; v < roiH; v++) {
                for (let u = 0; u < roiW; u++) {
                  const sv = sampleAt(u, v);
                  if (sv !== null) inner.push(sv);
                }
              }
              if (inner.length) {
                inner.sort((a, b) => a - b);
                topBg = botBg = median(inner.slice(0, Math.max(1, Math.floor(inner.length * 0.1))));
              } else {
                topBg = botBg = 0;
              }
            }
            let bgAcc = 0;
            let netAcc = 0;
            for (let v = 0; v < roiH; v++) {
              const frac = useCenterInterp
                ? (v - topCenterV) / (botCenterV - topCenterV)
                : roiH > 1
                  ? v / (roiH - 1)
                  : 0.5;
              const base = topBg + (botBg - topBg) * frac;
              roiBaseline[v] = base;
              const cnt = rowValidCounts[v];
              if (cnt > 0) {
                bgAcc += base * cnt;
                netAcc += (roiRowMeans[v] - base) * cnt;
              }
            }
            bgMean = area > 0 ? bgAcc / area : 0;
            netSum = Math.max(0, netAcc);
          } else if (bgMode === "local_border" || bgMode === "border") {
            const bgSamples = [];
            const pad = 3;
            for (let u = 0; u < roiW; u++) {
              for (let dy = 1; dy <= pad; dy++) {
                const tv = sampleAt(u, -dy);
                if (tv !== null) bgSamples.push(tv);
                const bv = sampleAt(u, roiH - 1 + dy);
                if (bv !== null) bgSamples.push(bv);
              }
            }
            if (!bgSamples.length) {
              const inner = [];
              for (let v = 0; v < roiH; v++) {
                for (let u = 0; u < roiW; u++) {
                  const sv = sampleAt(u, v);
                  if (sv !== null) inner.push(sv);
                }
              }
              if (inner.length) {
                inner.sort((a, b) => a - b);
                bgMean = median(inner.slice(0, Math.max(1, Math.floor(inner.length * 0.1))));
              } else {
                bgMean = 0;
              }
            } else {
              bgMean = median(bgSamples);
            }
            for (let i = 0; i < roiH; i++) roiBaseline[i] = bgMean;
            netSum = Math.max(0, rawSum - bgMean * area);
          } else {
            for (let i = 0; i < roiH; i++) roiBaseline[i] = 0;
          }
        }

        let defaultPeakSignal = 0;
        for (let i = 0; i < roiH; i++) {
          if (rowValidCounts[i] > 0 && roiRowMeans[i] > defaultPeakSignal) defaultPeakSignal = roiRowMeans[i];
        }

        const roiOffset = -viewMinRel;
        const viewTop = Math.max(0, y0 + viewMinRel);
        const seg = applyBandPeakWindow({
          peakWindow,
          viewSignal,
          viewRowValidCounts,
          viewRowSatCounts,
          roiOffset,
          roiH,
          roiBaseline,
          viewBaseline,
          defaultArea: area,
          defaultRawSum: rawSum,
          defaultNetSum: netSum,
          defaultBgMean: bgMean,
          defaultSatPixels: saturatedPixels,
          defaultPeakSignal,
        });

        const finalSatPct = seg.area > 0 ? (seg.saturatedPixels / seg.area) * 100 : 0;
        const roundedRaw = Math.round(seg.rawSum);
        const roundedNet = Math.round(seg.netSum);
        const zeroNetWarning = Boolean((bgMode !== "none" || (seg.hasPeakWindow && !seg.useBlotBg)) && roundedNet === 0 && roundedRaw > 0);

        return {
          area: seg.area,
          roiW,
          clippedPixels,
          clippedPct,
          outOfBoundsWarning,
          bitDepth: useNative16 ? ceiling16.effectiveBits : 8,
          native16Bit: useNative16,
          bgMean: seg.bgMean,
          rawIntDen: roundedRaw,
          netIntDen: roundedNet,
          meanSignal: seg.area ? seg.netSum / seg.area : 0,
          saturatedPixels: seg.saturatedPixels,
          saturatedPct: finalSatPct,
          zeroNetWarning,
          rollingSlopeWarning: Boolean(rollSlope && rollSlope.warn),
          rollVsLinearPct: rollSlope ? rollSlope.pct : null,
          hasPeakWindow: seg.hasPeakWindow,
          hasCustomBaseline: Boolean(seg.hasPeakWindow && !seg.useBlotBg && (seg.hasCustomBaseStart || seg.hasCustomBaseEnd)),
          peakBaselineMode: !seg.hasPeakWindow ? null : seg.useBlotBg ? "blot_bg" : "local_linear",
          profile: {
            signal: viewSignal,
            baseline: seg.segBaseline,
            roiBaseline,
            extBaseline: viewBaseline,
            roiOffset,
            roiLen: roiH,
            segStart: seg.segStart,
            segLen: seg.segLen,
            hasPeakWindow: seg.hasPeakWindow,
            hasCustomBaseStart: seg.hasCustomBaseStart,
            hasCustomBaseEnd: seg.hasCustomBaseEnd,
            useBlotBg: seg.useBlotBg,
            viewTop,
            ctxPad,
            y0,
            y1,
            peakSignal: seg.peakSignal,
            maxLevel,
            satThreshold,
            bgMode,
          },
        };
      }

      if (lane.isTotalOob) {
        return {
          area: 0,
          roiW: 0,
          clippedPixels: lane.clippedPixels,
          clippedPct: 100,
          outOfBoundsWarning: true,
          bitDepth: useNative16 ? ceiling16.effectiveBits : 8,
          native16Bit: useNative16,
          bgMean: 0,
          rawIntDen: 0,
          netIntDen: 0,
          meanSignal: 0,
          saturatedPixels: 0,
          saturatedPct: 0,
          zeroNetWarning: false,
          hasPeakWindow: false,
          hasCustomBaseline: false,
          profile: null,
        };
      }

      const { peakWindow, ctxPad, x0, y0, x1, y1, roiW, roiH, area, rawSum, saturatedPixels, roiRowMeans, roiRowSatCounts, extTop, extProfile } = lane;

      // 建立含 ROI 上下外緣脈絡的 1D 垂直剖面供輪廓預覽與波峰層級（Band-level）精細分割使用
      const viewTop = Math.max(0, y0 - ctxPad);
      const viewBot = Math.min(h, y1 + ctxPad);
      const viewLen = viewBot - viewTop;
      const roiOffset = y0 - viewTop;

      let netSum = rawSum;
      let bgMean = 0;
      const viewSignal = new Array(viewLen);
      const viewRowValidCounts = new Int32Array(viewLen);
      const viewRowSatCounts = new Int32Array(viewLen);
      const roiBaseline = new Array(roiH);
      let viewBaseline = null;

      let rollSlope = null;
      if (bgMode === "rolling_ball") {
        const bgCurve = rollingBall1D(extProfile, rollingRadius, rollingScale);
        let bgAcc = 0;
        let netAcc = 0;
        for (let y = y0; y < y1; y++) {
          const idx = y - extTop;
          bgAcc += bgCurve[idx];
          roiBaseline[y - y0] = bgCurve[idx];
          netAcc += Math.max(0, extProfile[idx] - bgCurve[idx]) * roiW;
        }
        viewBaseline = new Array(viewLen);
        for (let y = viewTop; y < viewBot; y++) {
          const k = y - viewTop;
          viewRowValidCounts[k] = roiW;
          if (y >= extTop && y < extTop + extProfile.length) {
            const idx = y - extTop;
            viewSignal[k] = extProfile[idx];
            viewBaseline[k] = bgCurve[idx];
          } else {
            let rowSum = 0;
            for (let x = x0; x < x1; x++) rowSum += pixelSignal(x, y);
            viewSignal[k] = rowSum / roiW;
            viewBaseline[k] = y < extTop ? bgCurve[0] : bgCurve[bgCurve.length - 1];
          }
          if (y >= y0 && y < y1) {
            viewRowSatCounts[k] = roiRowSatCounts[y - y0];
          } else if (peakWindow) {
            let sCnt = 0;
            for (let x = x0; x < x1; x++) {
              if (pixelSatSignal(x, y) >= satThreshold) sCnt += 1;
            }
            viewRowSatCounts[k] = sCnt;
          }
        }
        bgMean = bgAcc / roiH;
        netSum = netAcc;
        rollSlope = rollingSlopeCheck(extProfile, y0 - extTop, roiH, roiW, netAcc);
      } else {
        // 非滾球模式：填入外緣上下文剖面與每列過曝計數
        for (let y = viewTop; y < viewBot; y++) {
          const k = y - viewTop;
          viewRowValidCounts[k] = roiW;
          if (y >= y0 && y < y1) {
            viewSignal[k] = roiRowMeans[y - y0];
            viewRowSatCounts[k] = roiRowSatCounts[y - y0];
          } else {
            let rowSum = 0;
            let sCnt = 0;
            for (let x = x0; x < x1; x++) {
              rowSum += pixelSignal(x, y);
              if (peakWindow && pixelSatSignal(x, y) >= satThreshold) sCnt += 1;
            }
            viewSignal[k] = rowSum / roiW;
            viewRowSatCounts[k] = sCnt;
          }
        }

        if (bgMode === "profile_baseline") {
          const topEdge = [];
          const botEdge = [];
          const edgeBand = clamp(Math.round(roiH * 0.05), 2, 5);
          let topYSum = 0;
          let topYCnt = 0;
          let botYSum = 0;
          let botYCnt = 0;
          for (let dy = 1; dy <= edgeBand; dy++) {
            if (y0 - dy >= 0) {
              topYSum += y0 - dy;
              topYCnt++;
              for (let x = x0; x < x1; x++) topEdge.push(pixelSignal(x, y0 - dy));
            }
            if (y1 - 1 + dy < h) {
              botYSum += y1 - 1 + dy;
              botYCnt++;
              for (let x = x0; x < x1; x++) botEdge.push(pixelSignal(x, y1 - 1 + dy));
            }
          }
          let topBg;
          let botBg;
          let useCenterInterp = false;
          let topCenterY = y0 - 1.5;
          let botCenterY = y1 + 0.5;
          if (topEdge.length && botEdge.length) {
            topBg = median(topEdge);
            botBg = median(botEdge);
            topCenterY = topYCnt > 0 ? topYSum / topYCnt : y0 - (edgeBand + 1) / 2;
            botCenterY = botYCnt > 0 ? botYSum / botYCnt : y1 - 1 + (edgeBand + 1) / 2;
            useCenterInterp = botCenterY > topCenterY + 1e-6;
          } else if (topEdge.length) {
            topBg = botBg = median(topEdge);
          } else if (botEdge.length) {
            topBg = botBg = median(botEdge);
          } else {
            const inner = [];
            for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) inner.push(pixelSignal(x, y));
            inner.sort((a, b) => a - b);
            topBg = botBg = median(inner.slice(0, Math.max(1, Math.floor(inner.length * 0.1))));
          }
          let bgAcc = 0;
          let netAcc = 0;
          for (let y = y0; y < y1; y++) {
            const frac = useCenterInterp
              ? (y - topCenterY) / (botCenterY - topCenterY)
              : roiH > 1
                ? (y - y0) / (roiH - 1)
                : 0.5;
            const base = topBg + (botBg - topBg) * frac;
            bgAcc += base;
            roiBaseline[y - y0] = base;
            netAcc += (roiRowMeans[y - y0] - base) * roiW;
          }
          bgMean = bgAcc / roiH;
          netSum = Math.max(0, netAcc);
        } else if (bgMode === "local_border" || bgMode === "border") {
          const bgSamples = [];
          const pad = 3;
          for (let x = x0; x < x1; x++) {
            for (let dy = 1; dy <= pad; dy++) {
              if (y0 - dy >= 0) bgSamples.push(pixelSignal(x, y0 - dy));
              if (y1 - 1 + dy < h) bgSamples.push(pixelSignal(x, y1 - 1 + dy));
            }
          }
          if (!bgSamples.length) {
            const inner = [];
            for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) inner.push(pixelSignal(x, y));
            inner.sort((a, b) => a - b);
            bgMean = median(inner.slice(0, Math.max(1, Math.floor(inner.length * 0.1))));
          } else {
            bgMean = median(bgSamples);
          }
          for (let i = 0; i < roiH; i++) roiBaseline[i] = bgMean;
          netSum = Math.max(0, rawSum - bgMean * area);
        } else {
          for (let i = 0; i < roiH; i++) roiBaseline[i] = 0;
        }
      }

      let defaultPeakSignal = 0;
      for (let i = 0; i < roiH; i++) {
        if (roiRowMeans[i] > defaultPeakSignal) defaultPeakSignal = roiRowMeans[i];
      }

      const seg = applyBandPeakWindow({
        peakWindow,
        viewSignal,
        viewRowValidCounts,
        viewRowSatCounts,
        roiOffset,
        roiH,
        roiBaseline,
        viewBaseline,
        defaultArea: area,
        defaultRawSum: rawSum,
        defaultNetSum: netSum,
        defaultBgMean: bgMean,
        defaultSatPixels: saturatedPixels,
        defaultPeakSignal,
      });

      const finalSatPct = seg.area > 0 ? (seg.saturatedPixels / seg.area) * 100 : 0;
      const roundedRaw = Math.round(seg.rawSum);
      const roundedNet = Math.round(seg.netSum);
      const zeroNetWarning = Boolean((bgMode !== "none" || (seg.hasPeakWindow && !seg.useBlotBg)) && roundedNet === 0 && roundedRaw > 0);

      return {
        area: seg.area,
        roiW,
        clippedPixels: lane.clippedPixels || 0,
        clippedPct: lane.clippedPct || 0,
        outOfBoundsWarning: Boolean(lane.outOfBoundsWarning),
        bitDepth: useNative16 ? ceiling16.effectiveBits : 8,
        native16Bit: useNative16,
        bgMean: seg.bgMean,
        rawIntDen: roundedRaw,
        netIntDen: roundedNet,
        meanSignal: seg.area ? seg.netSum / seg.area : 0,
        saturatedPixels: seg.saturatedPixels,
        saturatedPct: finalSatPct,        zeroNetWarning,
        rollingSlopeWarning: Boolean(rollSlope && rollSlope.warn),
        rollVsLinearPct: rollSlope ? rollSlope.pct : null,
        hasPeakWindow: seg.hasPeakWindow,
        hasCustomBaseline: Boolean(seg.hasPeakWindow && !seg.useBlotBg && (seg.hasCustomBaseStart || seg.hasCustomBaseEnd)),
        peakBaselineMode: !seg.hasPeakWindow ? null : seg.useBlotBg ? "blot_bg" : "local_linear",
        profile: {
          signal: viewSignal,
          baseline: seg.segBaseline,
          roiBaseline,
          extBaseline: viewBaseline,
          roiOffset,
          roiLen: roiH,
          segStart: seg.segStart,
          segLen: seg.segLen,
          hasPeakWindow: seg.hasPeakWindow,
          hasCustomBaseStart: seg.hasCustomBaseStart,
          hasCustomBaseEnd: seg.hasCustomBaseEnd,
          useBlotBg: seg.useBlotBg,
          viewTop,
          ctxPad,
          y0,
          y1,
          peakSignal: seg.peakSignal,
          maxLevel,
          satThreshold,
          bgMode,
        },
      };
    });
  }

  function escapeSvgText(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /**
   * 繪製泳道垂直輪廓與基線扣除 SVG（支援單道放大檢視、波峰層級 Band-level 手動拖拉把手與全泳道縮圖模式）
   */
  function renderLaneProfileSvg(quantItem, options = {}) {
    const prof = quantItem && quantItem.profile;
    const compact = Boolean(options.compact);
    const W = compact ? 196 : 700;
    const H = compact ? 96 : 234;
    if (!prof || !Array.isArray(prof.signal) || !prof.signal.length) {
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#ffffff"/><text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-size="11" fill="#94a3b8">${escapeSvgText(_t("profile.svgNoData", "無輪廓資料"))}</text></svg>`;
    }

    const sig = prof.signal;
    const base = prof.baseline || [];
    const extBase = prof.extBaseline || null;
    const n = sig.length;
    const roiStart = clamp(prof.roiOffset || 0, 0, Math.max(0, n - 1));
    const roiLen = Math.max(1, Math.min(prof.roiLen || base.length || 1, n - roiStart));
    const roiEnd = roiStart + roiLen - 1;

    const hasPeakWindow = Boolean(prof.hasPeakWindow);
    const segStart = clamp(Number.isFinite(prof.segStart) ? prof.segStart : roiStart, 0, Math.max(0, n - 1));
    const segLen = Math.max(1, Math.min(Number.isFinite(prof.segLen) ? prof.segLen : roiLen, n - segStart));
    const segEnd = segStart + segLen - 1;

    const showSatLine = (quantItem.saturatedPixels || 0) > 0 || prof.peakSignal >= prof.satThreshold * 0.88;
    let localMax = 1;
    for (let i = 0; i < n; i++) if (sig[i] > localMax) localMax = sig[i];
    for (let i = 0; i < base.length; i++) if (base[i] > localMax) localMax = base[i];
    const sharedMax = Number(options.yMax);
    const minSatMax = showSatLine ? prof.satThreshold * 1.04 : 0;
    const yMax =
      Number.isFinite(sharedMax) && sharedMax > 0
        ? Math.max(sharedMax, minSatMax)
        : Math.min(prof.maxLevel * 1.06, Math.max(localMax * 1.15, prof.maxLevel * 0.12, minSatMax));

    const hasDetailTitle = !compact && Boolean(options.laneTitle);
    const padL = compact ? 8 : 56;
    const padR = compact ? 8 : 20;
    const padT = compact ? 8 : hasDetailTitle ? 48 : 32;
    const padB = compact ? 14 : 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const xOf = (idx) => padL + (n > 1 ? (idx / (n - 1)) * plotW : plotW / 2);
    const yOf = (val) => padT + plotH - clamp(val / Math.max(1e-9, yMax), 0, 1.04) * plotH;

    const interactiveAttrs = !compact
      ? ` data-profile-interactive="1" data-pad-l="${padL}" data-plot-w="${plotW}" data-pad-t="${padT}" data-plot-h="${plotH}" data-n="${n}" data-roi-offset="${roiStart}" data-roi-len="${roiLen}" data-ctx-pad="${Number.isFinite(prof.ctxPad) ? prof.ctxPad : ""}" data-seg-start="${segStart}" data-seg-end="${segEnd}" data-ymax="${yMax.toFixed(6)}" data-max-level="${prof.maxLevel}" data-w="${W}" data-h="${H}"`
      : "";

    const parts = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" class="${compact ? "profile-mini-svg" : "profile-detail-svg"}"${interactiveAttrs}>`);
    parts.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#ffffff" rx="6"/>`);

    // 淡灰背景格線（詳細模式）
    if (!compact) {
      for (let t = 0; t <= 4; t++) {
        const val = (yMax * t) / 4;
        const gy = yOf(val);
        parts.push(`<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${padL + plotW}" y2="${gy.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`);
        const lbl = val >= 10000 ? `${(val / 1000).toFixed(1)}k` : Math.round(val).toString();
        parts.push(`<text x="${padL - 8}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" font-family="ui-monospace, Consolas, monospace" font-size="10.5" fill="#64748b">${lbl}</text>`);
      }
    }

    // 原始 ROI 範圍標記（若有波峰分割則以較淡灰虛線區隔 ROI 框與實際波峰積分區間）
    const rx0 = xOf(roiStart);
    const rx1 = xOf(roiEnd);
    const sx0 = xOf(segStart);
    const sx1 = xOf(segEnd);
    if (hasPeakWindow) {
      parts.push(`<rect x="${rx0.toFixed(1)}" y="${padT}" width="${Math.max(1, rx1 - rx0).toFixed(1)}" height="${plotH}" fill="rgba(148, 163, 184, 0.06)"/>`);
      parts.push(`<line x1="${rx0.toFixed(1)}" y1="${padT}" x2="${rx0.toFixed(1)}" y2="${padT + plotH}" stroke="#94a3b8" stroke-width="1" stroke-dasharray="2 3" opacity="0.75"/>`);
      parts.push(`<line x1="${rx1.toFixed(1)}" y1="${padT}" x2="${rx1.toFixed(1)}" y2="${padT + plotH}" stroke="#94a3b8" stroke-width="1" stroke-dasharray="2 3" opacity="0.75"/>`);
      parts.push(`<rect x="${sx0.toFixed(1)}" y="${padT}" width="${Math.max(1, sx1 - sx0).toFixed(1)}" height="${plotH}" fill="rgba(13, 148, 136, 0.08)"/>`);
    } else {
      parts.push(`<rect x="${rx0.toFixed(1)}" y="${padT}" width="${Math.max(1, rx1 - rx0).toFixed(1)}" height="${plotH}" fill="rgba(15, 118, 110, 0.05)"/>`);
      parts.push(`<line x1="${rx0.toFixed(1)}" y1="${padT}" x2="${rx0.toFixed(1)}" y2="${padT + plotH}" stroke="#0d9488" stroke-width="1" stroke-dasharray="3 3" opacity="0.7"/>`);
      parts.push(`<line x1="${rx1.toFixed(1)}" y1="${padT}" x2="${rx1.toFixed(1)}" y2="${padT + plotH}" stroke="#0d9488" stroke-width="1" stroke-dasharray="3 3" opacity="0.7"/>`);
    }

    // 淨積分填充區域（正訊號青綠色；有號扣除模式下低於基線的負差值以淡珊瑚紅標示）
    if (segLen >= 2) {
      const topPts = [];
      const botPts = [];
      const showNegFill =
        (hasPeakWindow && !prof.useBlotBg) ||
        prof.bgMode === "profile_baseline" ||
        prof.bgMode === "local_border" ||
        prof.bgMode === "border";
      const negTopPts = [];
      const negBotPts = [];
      let hasNegDip = false;
      for (let i = 0; i < segLen; i++) {
        const sIdx = segStart + i;
        const bVal = base[i] ?? 0;
        const rawS = sig[sIdx];
        const sVal = Math.max(bVal, rawS);
        const xStr = xOf(sIdx).toFixed(1);
        const bStr = yOf(bVal).toFixed(1);
        topPts.push(`${xStr},${yOf(sVal).toFixed(1)}`);
        botPts.push(`${xStr},${bStr}`);
        if (showNegFill) {
          if (rawS < bVal - 1e-6) hasNegDip = true;
          negTopPts.push(`${xStr},${bStr}`);
          negBotPts.push(`${xStr},${yOf(Math.min(bVal, rawS)).toFixed(1)}`);
        }
      }
      parts.push(`<polygon points="${topPts.join(" ")} ${botPts.reverse().join(" ")}" fill="rgba(13, 148, 136, 0.26)"/>`);
      if (showNegFill && hasNegDip) {
        parts.push(`<polygon points="${negTopPts.join(" ")} ${negBotPts.reverse().join(" ")}" fill="rgba(239, 68, 68, 0.18)"/>`);
      }
    }

    // 飽和門檻警示線（當峰值接近飽和或有過曝像素時顯示）
    if (showSatLine && prof.satThreshold <= yMax * 1.02) {
      const sy = yOf(prof.satThreshold);
      parts.push(`<line x1="${padL}" y1="${sy.toFixed(1)}" x2="${padL + plotW}" y2="${sy.toFixed(1)}" stroke="#dc2626" stroke-width="1.1" stroke-dasharray="4 3"/>`);
      if (!compact) {
        parts.push(`<text x="${padL + plotW - 4}" y="${Math.max(padT + 10, sy - 4).toFixed(1)}" text-anchor="end" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10" font-weight="600" fill="#dc2626">${escapeSvgText(_t("profile.svgSatThresh", "飽和門檻 ({val})", { val: Math.round(prof.satThreshold) }))}</text>`);
      }
    }

    // 完整脈絡灰階曲線（有效積分區段外以淺灰、積分區段內以深色粗線突顯）
    const fullPts = sig.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");
    parts.push(`<polyline points="${fullPts}" fill="none" stroke="#94a3b8" stroke-width="${compact ? 1.1 : 1.5}" stroke-linejoin="round"/>`);

    const segSigPts = [];
    for (let i = 0; i < segLen; i++) {
      const sIdx = segStart + i;
      segSigPts.push(`${xOf(sIdx).toFixed(1)},${yOf(sig[sIdx]).toFixed(1)}`);
    }
    parts.push(`<polyline points="${segSigPts.join(" ")}" fill="none" stroke="#0f172a" stroke-width="${compact ? 1.6 : 2.2}" stroke-linejoin="round"/>`);

    // 背景基線（滾球模式額外以淡橘線呈現外緣滾球軌跡）
    if (extBase && extBase.length === n && (!hasPeakWindow || prof.useBlotBg)) {
      const extPts = extBase.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");
      parts.push(`<polyline points="${extPts}" fill="none" stroke="#ea580c" stroke-width="1" stroke-dasharray="2 3" opacity="0.45"/>`);
    }
    if (base.length) {
      const basePts = [];
      for (let i = 0; i < segLen; i++) {
        basePts.push(`${xOf(segStart + i).toFixed(1)},${yOf(base[i] ?? 0).toFixed(1)}`);
      }
      const isSolidLocal = hasPeakWindow && !prof.useBlotBg;
      parts.push(
        `<polyline points="${basePts.join(" ")}" fill="none" stroke="#ea580c" stroke-width="${compact ? 1.4 : isSolidLocal ? 2.2 : 1.9}"${isSolidLocal ? "" : ` stroke-dasharray="${compact ? "3 2" : "5 3"}"`}/>`
      );
    }

    // 波峰分割起終點垂直線（緊湊縮圖顯示橘色標記；詳細模式繪製可拖曳把手）
    if (compact && hasPeakWindow) {
      parts.push(`<line x1="${sx0.toFixed(1)}" y1="${padT}" x2="${sx0.toFixed(1)}" y2="${padT + plotH}" stroke="#d97706" stroke-width="1.3"/>`);
      parts.push(`<line x1="${sx1.toFixed(1)}" y1="${padT}" x2="${sx1.toFixed(1)}" y2="${padT + plotH}" stroke="#d97706" stroke-width="1.3"/>`);
    }

    // 座標軸線與標註
    parts.push(`<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="#334155" stroke-width="1.2"/>`);
    if (!compact) {
      parts.push(`<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#334155" stroke-width="1.2"/>`);

      // 波峰起點／終點互動拖曳把手（左右拖曳即可進行 valley-to-valley 精細分割）
      const bndColor = hasPeakWindow ? "#d97706" : "#0d9488";
      const drawBoundHandle = (handleType, xPx, labelTxt) => {
        const tx = xPx.toFixed(1);
        parts.push(`<g class="profile-drag-handle profile-bound-handle" data-peak-handle="${handleType}" style="cursor:ew-resize;">`);
        parts.push(`<line x1="${tx}" y1="${padT}" x2="${tx}" y2="${padT + plotH}" stroke="transparent" stroke-width="14"/>`);
        parts.push(`<line x1="${tx}" y1="${padT}" x2="${tx}" y2="${padT + plotH}" stroke="${bndColor}" stroke-width="${hasPeakWindow ? 2 : 1.5}" ${hasPeakWindow ? "" : 'stroke-dasharray="4 3"'}/>`);
        parts.push(`<polygon points="${(xPx - 6).toFixed(1)},${padT - 1} ${(xPx + 6).toFixed(1)},${padT - 1} ${tx},${padT + 8}" fill="${bndColor}" stroke="#ffffff" stroke-width="1"/>`);
        parts.push(`<rect x="${(xPx - 5).toFixed(1)}" y="${(padT + plotH - 7).toFixed(1)}" width="10" height="7" rx="2" fill="${bndColor}" stroke="#ffffff" stroke-width="1"/>`);
        parts.push(`<title>${escapeSvgText(_t("profile.svgBoundTitle", "{label}（左右拖曳調整波峰分割範圍）", { label: labelTxt }))}</title>`);
        parts.push(`</g>`);
      };
      drawBoundHandle("start", sx0, _t("profile.svgPeakStart", "波峰起點"));
      drawBoundHandle("end", sx1, _t("profile.svgPeakEnd", "波峰終點"));

      // 局部基線端點拖曳圓點（當採用波谷連線／手動局部基線，或尚未進入滾球覆寫時顯示，拖曳即可自訂局部基線高度，雙擊吸附回曲線）
      const showBaseAnchors = !hasPeakWindow || !prof.useBlotBg;
      if (showBaseAnchors && base.length >= 2) {
        const yB0 = yOf(base[0] ?? sig[segStart]);
        const yB1 = yOf(base[segLen - 1] ?? sig[segEnd]);
        const drawBaseAnchor = (handleType, xPx, yPx, isCustom, labelTxt) => {
          parts.push(`<g class="profile-drag-handle profile-base-anchor" data-peak-handle="${handleType}" style="cursor:ns-resize;">`);
          parts.push(`<circle cx="${xPx.toFixed(1)}" cy="${yPx.toFixed(1)}" r="11" fill="transparent"/>`);
          parts.push(`<circle cx="${xPx.toFixed(1)}" cy="${yPx.toFixed(1)}" r="5" fill="${isCustom ? "#ea580c" : "#ffffff"}" stroke="#ea580c" stroke-width="2.2"/>`);
          parts.push(`<title>${escapeSvgText(_t("profile.svgBaseTitle", "{label}（上下拖曳調整局部基線高度；雙擊自動貼回波谷曲線）", { label: labelTxt }))}</title>`);
          parts.push(`</g>`);
        };
        drawBaseAnchor("base-start", sx0, yB0, Boolean(prof.hasCustomBaseStart), _t("profile.svgBaseStart", "起點局部基線錨點"));
        drawBaseAnchor("base-end", sx1, yB1, Boolean(prof.hasCustomBaseEnd), _t("profile.svgBaseEnd", "終點局部基線錨點"));
      }

      const segY0 = (prof.viewTop || 0) + segStart;
      const segY1 = segY0 + segLen;
      const spanPx = sx1 - sx0;
      if (spanPx >= 130) {
        const startLbl = hasPeakWindow ? _t("profile.svgPeakStart", "波峰起點") : _t("profile.svgRoiTop", "ROI 上界");
        const endLbl = hasPeakWindow ? _t("profile.svgPeakEnd", "波峰終點") : _t("profile.svgRoiBottom", "ROI 下界");
        parts.push(`<text x="${(sx0 + 6).toFixed(1)}" y="${padT + 14}" text-anchor="start" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10" fill="${hasPeakWindow ? "#b45309" : "#0f766e"}" font-weight="600">${escapeSvgText(startLbl)} (y=${segY0})</text>`);
        parts.push(`<text x="${(sx1 - 6).toFixed(1)}" y="${padT + 14}" text-anchor="end" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10" fill="${hasPeakWindow ? "#b45309" : "#0f766e"}" font-weight="600">${escapeSvgText(endLbl)} (y=${segY1})</text>`);
      } else {
        const shortLbl = hasPeakWindow ? _t("profile.svgPeakShort", "波峰") : "ROI";
        parts.push(`<text x="${((sx0 + sx1) / 2).toFixed(1)}" y="${padT + 14}" text-anchor="middle" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10" fill="${hasPeakWindow ? "#b45309" : "#0f766e"}" font-weight="600">${escapeSvgText(shortLbl)} y=${segY0}–${segY1}</text>`);
      }
      parts.push(`<text x="${padL + plotW / 2}" y="${H - 9}" text-anchor="middle" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10.5" fill="#64748b">${escapeSvgText(_t("profile.svgXAxis", "泳道垂直方向（上緣 → 積分區間 {segLen} px → 下緣，全視窗 {n} px）", { segLen, n }))}</text>`);
      // 標題列與圖例列分層排版
      const lx = padL + 6;
      const ly = hasDetailTitle ? 32 : 14;
      const isEn = Boolean(global.WBCraftI18n && global.WBCraftI18n.isEn());
      const x2 = lx + (isEn ? 72 : 84);
      const x3 = lx + (isEn ? 176 : 166);
      const x4 = lx + (isEn ? 316 : 318);
      if (hasDetailTitle) {
        parts.push(`<text x="${lx}" y="16" text-anchor="start" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="11.5" font-weight="700" fill="#0f172a">${escapeSvgText(options.laneTitle)}</text>`);
      }
      parts.push(`<line x1="${lx}" y1="${ly}" x2="${lx + 14}" y2="${ly}" stroke="#0f172a" stroke-width="2"/><text x="${lx + 18}" y="${ly + 3.5}" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10.5" fill="#334155">${escapeSvgText(_t("profile.svgLegProfile", "灰階剖面"))}</text>`);
      parts.push(`<line x1="${x2}" y1="${ly}" x2="${x2 + 14}" y2="${ly}" stroke="#ea580c" stroke-width="2" ${hasPeakWindow && !prof.useBlotBg ? "" : 'stroke-dasharray="4 2"'}/><text x="${x2 + 18}" y="${ly + 3.5}" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10.5" fill="#c2410c">${escapeSvgText(hasPeakWindow && !prof.useBlotBg ? _t("profile.svgLegLocalBase", "局部基線") : _t("profile.svgLegSubBase", "扣除基線"))}</text>`);
      parts.push(`<rect x="${x3}" y="${ly - 5}" width="12" height="10" fill="rgba(13, 148, 136, 0.28)" stroke="#0d9488" stroke-width="0.8"/><text x="${x3 + 16}" y="${ly + 3.5}" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10.5" fill="#0f766e">${escapeSvgText(_t("profile.svgLegNetArea", "淨積分面積 (Adj. Vol.)"))}</text>`);
      parts.push(`<polygon points="${x4},${ly - 4} ${x4 + 8},${ly - 4} ${x4 + 4},${ly + 4}" fill="${bndColor}"/><text x="${x4 + 12}" y="${ly + 3.5}" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10.5" fill="#475569">${escapeSvgText(_t("profile.svgLegDrag", "拖曳起終點 / 橘點調基線"))}</text>`);
    } else {
      parts.push(`<text x="${padL + plotW / 2}" y="${H - 3}" text-anchor="middle" font-family="Arial, sans-serif" font-size="9" fill="${hasPeakWindow ? "#b45309" : "#64748b"}">${escapeSvgText(hasPeakWindow ? _t("profile.svgMiniPeak", "✂ 波峰 {len}px", { len: segLen }) : `ROI ${prof.roiLen}px`)}</text>`);
    }

    parts.push(`</svg>`);
    return parts.join("");
  }

  /**
   * 估算原圖膜背景相對亮度（0 = 純黑底，1 = 純白底）與 12/14-bit 未移位原圖偵測，
   * 避免將 12/14-bit 白底黑帶相機 TIFF 在 16-bit 滿量程下誤判為黑底白帶。
   */
  /**
   * 將 8-bit 來源（HTMLImageElement 或 HTMLCanvasElement）輕量縮小取樣至約 80×48 像素，
   * 用於未旋轉原圖的背景亮度與滾球動態範圍估算，避免旋轉填補角隅汙染且不配置全尺寸 Canvas。
   */
  function sample8BitSourceGrid(srcEl, targetW = 80, targetH = 48) {
    if (!srcEl) return null;
    const srcW = srcEl.naturalWidth || srcEl.width || 0;
    const srcH = srcEl.naturalHeight || srcEl.height || 0;
    if (!srcW || !srcH) return null;
    const gw = Math.max(1, Math.min(srcW, targetW));
    const gh = Math.max(1, Math.min(srcH, targetH));
    const c = document.createElement("canvas");
    c.width = gw;
    c.height = gh;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(srcEl, 0, 0, gw, gh);
    const data = ctx.getImageData(0, 0, gw, gh).data;
    c.width = 0;
    c.height = 0;
    return { data, width: gw, height: gh };
  }

  /**
   * 由「未旋轉原圖」排除最外圈 5% 膜邊界漏光後，計算 1D 滾球背景扣除之穩健曲率尺度 (P99.0 − P05) / 255，
   * 完全不受 ROI 位置、邊緣漏光、孤立亮點與旋轉角隅填補像素影響。
   */
  function computeImageRollingScale(unrotatedImgOrCanvas, unrotatedRaw16Info = null, options = {}) {
    const polarity = options.polarity || "dark";
    const bitDepthMode = options.bitDepthMode || "8bit";
    const wantsHighBit = bitDepthMode === "16bit" || bitDepthMode === "14bit" || bitDepthMode === "12bit";
    const hasNative16 = Boolean(
      unrotatedRaw16Info &&
        unrotatedRaw16Info.data &&
        unrotatedRaw16Info.width &&
        unrotatedRaw16Info.height &&
        unrotatedRaw16Info.data.length === unrotatedRaw16Info.width * unrotatedRaw16Info.height
    );
    const useNative16 = wantsHighBit && hasNative16;
    const ceiling = hasNative16 ? getBitDepthCeiling(wantsHighBit ? bitDepthMode : "16bit") : null;
    const maxLevel = useNative16 ? ceiling.maxLevel : 255;
    const samples = [];

    if (hasNative16) {
      const w = unrotatedRaw16Info.width;
      const h = unrotatedRaw16Info.height;
      const isWiz = Boolean(unrotatedRaw16Info.whiteIsZero);
      const xStart = w >= 20 ? Math.floor(w * 0.05) : 0;
      const xEnd = w >= 20 ? Math.ceil(w * 0.95) : w;
      const yStart = h >= 20 ? Math.floor(h * 0.05) : 0;
      const yEnd = h >= 20 ? Math.ceil(h * 0.95) : h;
      const sxStep = Math.max(1, Math.floor((xEnd - xStart) / 80));
      const syStep = Math.max(1, Math.floor((yEnd - yStart) / 48));
      for (let y = yStart; y < yEnd; y += syStep) {
        const rowOff = y * w;
        for (let x = xStart; x < xEnd; x += sxStep) {
          const v16 = unrotatedRaw16Info.data[rowOff + x];
          let g;
          if (useNative16) {
            const c = Math.min(v16, ceiling.maxLevel);
            g = isWiz ? ceiling.maxLevel - c : c;
          } else {
            const sc = (v16 / 65535) * 255;
            g = isWiz ? 255 - sc : sc;
          }
          samples.push(polarity === "light" ? g : maxLevel - g);
        }
      }
    } else {
      const grid = sample8BitSourceGrid(unrotatedImgOrCanvas, 80, 48);
      const ch = options.channel === "r" || options.channel === "g" || options.channel === "b" ? options.channel : "luma";
      if (grid) {
        const rgba = grid.data;
        const gw = grid.width;
        const gh = grid.height;
        const xStart = gw >= 20 ? Math.floor(gw * 0.05) : 0;
        const xEnd = gw >= 20 ? Math.ceil(gw * 0.95) : gw;
        const yStart = gh >= 20 ? Math.floor(gh * 0.05) : 0;
        const yEnd = gh >= 20 ? Math.ceil(gh * 0.95) : gh;
        for (let gy = yStart; gy < yEnd; gy++) {
          for (let gx = xStart; gx < xEnd; gx++) {
            const i = (gy * gw + gx) * 4;
            const g =
              ch === "r"
                ? rgba[i]
                : ch === "g"
                  ? rgba[i + 1]
                  : ch === "b"
                    ? rgba[i + 2]
                    : 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
            samples.push(polarity === "light" ? g : 255 - g);
          }
        }
      }
    }

    if (!samples.length) return maxLevel / 255;
    samples.sort((a, b) => a - b);
    const p05 = samples[Math.floor((samples.length - 1) * 0.05)];
    const p99 = samples[Math.floor((samples.length - 1) * 0.99)];
    return Math.max(1, maxLevel * 0.05, p99 - p05) / 255;
  }

  function detectImagePolarityMeta(rawSourceCanvasOrImg, raw16Info = null, bitDepthMode = "8bit", channel = "luma") {
    const ch = channel === "r" || channel === "g" || channel === "b" ? channel : "luma";
    const wantsHighBit = bitDepthMode === "16bit" || bitDepthMode === "14bit" || bitDepthMode === "12bit";
    const hasNative16 = Boolean(
      raw16Info &&
        raw16Info.data &&
        raw16Info.width &&
        raw16Info.height &&
        raw16Info.data.length === raw16Info.width * raw16Info.height
    );
    const useNative16 = wantsHighBit && hasNative16;
    const ceiling = hasNative16 ? getBitDepthCeiling(wantsHighBit ? bitDepthMode : "16bit") : null;
    const maxLevel = useNative16 ? ceiling.maxLevel : 255;

    let grid8 = null;
    if (!hasNative16) {
      grid8 = sample8BitSourceGrid(rawSourceCanvasOrImg, 40, 24);
      if (!grid8) {
        return {
          bgBrightness: 0.5,
          relativeBgBrightness: 0.5,
          raw16Max: 0,
          suspectedBitMode: "",
          suspectedBitClipped: false,
          isDarkBackground: false,
          overflowBitMode: "",
          isColor: false,
        };
      }
    }

    const w = hasNative16 ? raw16Info.width : grid8.width;
    const h = hasNative16 ? raw16Info.height : grid8.height;
    if (!w || !h) {
      return {
        bgBrightness: 0.5,
        relativeBgBrightness: 0.5,
        raw16Max: 0,
        suspectedBitMode: "",
        suspectedBitClipped: false,
        isDarkBackground: false,
        overflowBitMode: "",
        isColor: false,
      };
    }

    let raw16Max = 0;
    let near4095Count = 0;
    let near16383Count = 0;
    if (hasNative16) {
      // RGB 16-bit 綜合灰階模式下改以各像素通道最大值（satData）檢查滿量程與削頂，避免單色螢光被 Rec.601 縮水誤判
      const data = raw16Info.satMaxData && raw16Info.satMaxData.length === w * h ? raw16Info.satMaxData : raw16Info.data;
      for (let i = 0; i < data.length; i++) {
        const v = data[i];
        if (v > raw16Max) raw16Max = v;
        if (v >= 4090 && v <= 4095) near4095Count++;
        else if (v >= 16370 && v <= 16383) near16383Count++;
      }
    }

    const samples = [];
    const relSamples = [];
    let detectedColor8 = false;
    const isWiz = Boolean(hasNative16 && raw16Info.whiteIsZero);
    if (hasNative16) {
      const stepX = Math.max(1, Math.floor(w / 40));
      const stepY = Math.max(1, Math.floor(h / 24));
      for (let y = 0; y < h; y += stepY) {
        for (let x = 0; x < w; x += stepX) {
          const v16 = raw16Info.data[y * w + x];
          let g;
          if (useNative16) {
            const c = Math.min(v16, ceiling.maxLevel);
            g = isWiz ? ceiling.maxLevel - c : c;
          } else {
            const sc = (v16 / 65535) * 255;
            g = isWiz ? 255 - sc : sc;
          }
          if (raw16Max > 0) {
            const rel = isWiz ? (raw16Max - Math.min(v16, raw16Max)) / raw16Max : v16 / raw16Max;
            relSamples.push(rel);
          } else {
            relSamples.push(isWiz ? 1 : 0);
          }
          samples.push(g / maxLevel);
        }
      }
    } else {
      const rgba = grid8.data;
      for (let i = 0; i < rgba.length; i += 4) {
        const r = rgba[i];
        const gCh = rgba[i + 1];
        const b = rgba[i + 2];
        if (!detectedColor8 && (Math.abs(r - gCh) > 6 || Math.abs(gCh - b) > 6)) {
          detectedColor8 = true;
        }
        const g =
          ch === "r"
            ? r
            : ch === "g"
              ? gCh
              : ch === "b"
                ? b
                : 0.299 * r + 0.587 * gCh + 0.114 * b;
        relSamples.push(g / 255);
        samples.push(g / 255);
      }
    }

    const bgBrightness = clamp(median(samples), 0, 1);
    const relativeBgBrightness = clamp(median(relSamples), 0, 1);
    const isDarkBackground = Boolean(bgBrightness < 0.35 && relativeBgBrightness < 0.5);

    // 1. 反向截斷偵測：原圖實際像素超過目前所選 12/14-bit 滿量程，會導致條帶被削頂截毀
    let overflowBitMode = "";
    if (hasNative16 && useNative16 && raw16Max > ceiling.maxLevel) {
      overflowBitMode = raw16Max > 16383 ? "16bit" : "14bit";
    }

    // 2. 偵測 12/14-bit 未移位相機原圖：
    //    - 非 WhiteIsZero 白底（relativeBgBrightness > 0.65）：自身背景亮但套 16-bit 滿量程偏暗 (< 0.35)
    //    - WhiteIsZero 或黑底（relativeBgBrightness <= 0.65）：有效訊號即原始 v16，未削頂時 16/14/12-bit 數值相同，
    //      因此嚴格要求確有頂端削頂像素（≥3 像素達 4090–4095 或 16370–16383）才觸發，避免誤降 16-bit 短曝光弱帶標籤同時 100% 攔截過曝。
    let suspectedBitMode = "";
    let suspectedBitClipped = false;
    if (!overflowBitMode && hasNative16 && raw16Max > 0) {
      if (!isWiz && relativeBgBrightness > 0.65 && bgBrightness < 0.35) {
        if (raw16Max <= 4095 && bitDepthMode !== "12bit") {
          suspectedBitMode = "12bit";
          suspectedBitClipped = near4095Count >= 3;
        } else if (raw16Max > 4095 && raw16Max <= 16383 && bitDepthMode !== "14bit" && bitDepthMode !== "12bit") {
          suspectedBitMode = "14bit";
          suspectedBitClipped = near16383Count >= 3;
        }
      } else if (isWiz || relativeBgBrightness <= 0.65) {
        if (raw16Max <= 4095 && near4095Count >= 3 && bitDepthMode !== "12bit") {
          suspectedBitMode = "12bit";
          suspectedBitClipped = true;
        } else if (raw16Max > 4095 && raw16Max <= 16383 && near16383Count >= 3 && bitDepthMode !== "14bit" && bitDepthMode !== "12bit") {
          suspectedBitMode = "14bit";
          suspectedBitClipped = true;
        }
      }
    }

    return {
      bgBrightness,
      relativeBgBrightness,
      raw16Max,
      suspectedBitMode,
      suspectedBitClipped,
      isDarkBackground,
      overflowBitMode,
      isColor: detectedColor8,
    };
  }

  /**
   * 波峰層級（Band-level）自動谷底偵測（Valley-to-Valley）：
   * 於 1D 泳道剖面中鎖定 ROI 內主條帶波峰，向左右兩側沿平滑曲線下降至最近谷底或平坦基線，
   * 回傳 { startFrac, endFrac, baseStartFrac: null, baseEndFrac: null, useBlotBg: false }
   */
  function autoDetectLanePeakValley(profile) {
    if (!profile || !Array.isArray(profile.signal) || profile.signal.length < 4) return null;
    const sig = profile.signal;
    const n = sig.length;
    const roiStart = clamp(profile.roiOffset || 0, 0, n - 1);
    const roiLen = Math.max(2, Math.min(profile.roiLen || n, n - roiStart));
    const roiEnd = roiStart + roiLen - 1;
    const maxLevel = Math.max(1, Number(profile.maxLevel) || 255);

    // 輕度 5 點高斯平滑避免 1px 雜訊假谷底
    const smooth = new Float64Array(n);
    const weights = [0.1, 0.22, 0.36, 0.22, 0.1];
    for (let i = 0; i < n; i++) {
      let acc = 0;
      for (let d = -2; d <= 2; d++) {
        acc += sig[clamp(i + d, 0, n - 1)] * weights[d + 2];
      }
      smooth[i] = acc;
    }

    // 在 ROI 範圍內找主峰（排除貼邊 1px 雜訊）
    let peakIdx = Math.round((roiStart + roiEnd) / 2);
    let peakVal = -Infinity;
    const searchL = roiLen > 4 ? roiStart + 1 : roiStart;
    const searchR = roiLen > 4 ? roiEnd - 1 : roiEnd;
    for (let i = searchL; i <= searchR; i++) {
      if (smooth[i] > peakVal) {
        peakVal = smooth[i];
        peakIdx = i;
      }
    }

    const sorted = Array.from(smooth).sort((a, b) => a - b);
    const floorVal = sorted[Math.floor((sorted.length - 1) * 0.15)];
    const prom = peakVal - floorVal;
    if (prom < maxLevel * 0.004) return null;

    const extMargin = Math.min(Math.round(roiLen * 0.3), 24);
    const minLeft = Math.max(0, roiStart - extMargin);
    const maxRight = Math.min(n - 1, roiEnd + extMargin);
    const riseTol = prom * 0.025;
    const hardRiseTol = prom * 0.06;
    const flatFloor = floorVal + prom * 0.035;
    const flatSlope = prom * 0.008;

    let bestLeft = Math.max(minLeft, peakIdx - 1);
    let bestLeftVal = smooth[bestLeft];
    let riseStepsL = 0;
    for (let i = peakIdx - 1; i >= minLeft; i--) {
      const v = smooth[i];
      if (v <= bestLeftVal) {
        bestLeftVal = v;
        bestLeft = i;
        riseStepsL = 0;
      } else {
        if (v > bestLeftVal + hardRiseTol) break;
        if (v > bestLeftVal + riseTol) {
          riseStepsL++;
          if (riseStepsL >= 2) break;
        }
      }
      if (i < peakIdx - 2 && v <= flatFloor && Math.abs(v - smooth[Math.max(0, i - 1)]) <= flatSlope) {
        bestLeft = i;
        break;
      }
    }

    let bestRight = Math.min(maxRight, peakIdx + 1);
    let bestRightVal = smooth[bestRight];
    let riseStepsR = 0;
    for (let i = peakIdx + 1; i <= maxRight; i++) {
      const v = smooth[i];
      if (v <= bestRightVal) {
        bestRightVal = v;
        bestRight = i;
        riseStepsR = 0;
      } else {
        if (v > bestRightVal + hardRiseTol) break;
        if (v > bestRightVal + riseTol) {
          riseStepsR++;
          if (riseStepsR >= 2) break;
        }
      }
      if (i > peakIdx + 2 && v <= flatFloor && Math.abs(smooth[Math.min(n - 1, i + 1)] - v) <= flatSlope) {
        bestRight = i;
        break;
      }
    }

    if (bestRight - bestLeft < 2) {
      bestLeft = Math.max(0, peakIdx - 1);
      bestRight = Math.min(n - 1, peakIdx + 1);
    }

    const span = Math.max(1, roiLen - 1);
    return {
      startFrac: Number(((bestLeft - roiStart) / span).toFixed(4)),
      endFrac: Number(((bestRight - roiStart) / span).toFixed(4)),
      baseStartFrac: null,
      baseEndFrac: null,
      useBlotBg: false,
    };
  }

  /**
   * 智慧偵測泳道分隔線：
   * 沿 stripBox 水平方向投影平均訊號，於預期等分位置附近尋找谷底（泳道間隙）
   */
  function autoDetectLaneDividers(rawGeoCanvas, box, laneCount, options = {}) {
    if (!box || laneCount < 2) return [];
    const polarity = options.polarity || "dark";
    const bitDepthMode = options.bitDepthMode || "8bit";
    const channel = options.channel === "r" || options.channel === "g" || options.channel === "b" ? options.channel : "luma";
    const raw16Info = options.raw16Info || null;
    const wantsHighBit = bitDepthMode === "16bit" || bitDepthMode === "14bit" || bitDepthMode === "12bit";
    const hasNative16 = Boolean(
      raw16Info && raw16Info.data && raw16Info.width && raw16Info.height && raw16Info.data.length === raw16Info.width * raw16Info.height
    );
    const useNative16 = wantsHighBit && hasNative16;
    const ceiling16 = hasNative16 ? getBitDepthCeiling(wantsHighBit ? bitDepthMode : "16bit") : null;
    const maxLevel = useNative16 ? ceiling16.maxLevel : 255;
    const w = hasNative16 ? raw16Info.width : rawGeoCanvas.width;
    const h = hasNative16 ? raw16Info.height : rawGeoCanvas.height;
    let rgbaData = null;
    if (!hasNative16) {
      rgbaData = rawGeoCanvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    }

    const angle = Number.isFinite(box.angle) ? box.angle : 0;
    const rad = (angle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const bxC = (box.x + box.w / 2) * w;
    const byC = (box.y + box.h / 2) * h;
    const bwPx = Math.max(laneCount * 2, Math.round(box.w * w));
    const bhPx = Math.max(2, Math.round(box.h * h));
    const proj = new Float64Array(bwPx);
    const yStep = Math.max(1, Math.floor(bhPx / 24));

    for (let u = 0; u < bwPx; u++) {
      const lx = u - bwPx / 2 + 0.5;
      let sum = 0;
      let cnt = 0;
      for (let v = 0; v < bhPx; v += yStep) {
        const ly = v - bhPx / 2 + 0.5;
        const sx = Math.round(bxC + lx * cos - ly * sin);
        const sy = Math.round(byC + lx * sin + ly * cos);
        if (sx < 0 || sx >= w || sy < 0 || sy >= h) continue;
        let g;
        if (hasNative16) {
          const v16 = raw16Info.data[sy * w + sx];
          const isWiz = Boolean(raw16Info.whiteIsZero);
          if (useNative16) {
            const c = Math.min(v16, ceiling16.maxLevel);
            g = isWiz ? ceiling16.maxLevel - c : c;
          } else {
            const c = (v16 / 65535) * 255;
            g = isWiz ? 255 - c : c;
          }
        } else {
          const idx = (sy * w + sx) * 4;
          g = channel === "r" ? rgbaData[idx] : channel === "g" ? rgbaData[idx + 1] : channel === "b" ? rgbaData[idx + 2] : 0.299 * rgbaData[idx] + 0.587 * rgbaData[idx + 1] + 0.114 * rgbaData[idx + 2];
        }
        sum += polarity === "light" ? g : maxLevel - g;
        cnt++;
      }
      proj[u] = cnt > 0 ? sum / cnt : 0;
    }

    const smooth = new Float64Array(bwPx);
    for (let i = 0; i < bwPx; i++) {
      let acc = 0;
      let wAcc = 0;
      const weights = [0.1, 0.22, 0.36, 0.22, 0.1];
      for (let d = -2; d <= 2; d++) {
        const j = clamp(i + d, 0, bwPx - 1);
        acc += proj[j] * weights[d + 2];
        wAcc += weights[d + 2];
      }
      smooth[i] = acc / wAcc;
    }

    let minSmooth = Infinity;
    let maxSmooth = -Infinity;
    for (let i = 0; i < bwPx; i++) {
      if (smooth[i] < minSmooth) minSmooth = smooth[i];
      if (smooth[i] > maxSmooth) maxSmooth = smooth[i];
    }
    const dynRange = Math.max(1e-6, maxSmooth - minSmooth);

    const dividers = [];
    const expectedStep = 1 / laneCount;
    const minGap = Math.min(0.025, 0.72 / laneCount);
    for (let k = 1; k < laneCount; k++) {
      const expF = k / laneCount;
      const minFrac = dividers.length ? dividers[dividers.length - 1] + minGap : minGap;
      const maxFrac = 1 - (laneCount - k) * minGap;
      const searchLo = Math.max(minFrac, expF - expectedStep * 0.34);
      const searchHi = Math.min(maxFrac, expF + expectedStep * 0.34);
      const uLo = Math.max(1, Math.floor(searchLo * bwPx));
      const uHi = Math.min(bwPx - 2, Math.ceil(searchHi * bwPx));
      let bestU = Math.round(clamp(expF, minFrac, maxFrac) * bwPx);
      let bestVal = Infinity;
      for (let u = uLo; u <= uHi; u++) {
        const bias = Math.abs(u / bwPx - expF) * dynRange * 0.08;
        const v = smooth[u] + bias;
        if (v < bestVal) {
          bestVal = v;
          bestU = u;
        }
      }
      const frac = clamp(bestU / bwPx, minFrac, maxFrac);
      dividers.push(Number(frac.toFixed(4)));
    }
    return dividers;
  }

  global.BlotQuant = {
    readImageFile,
    inspectTiffPages,
    tiffOrientationToAdj,
    decodeBasicTiffToDataUrl,
    decompressPackBits,
    decompressLzw,
    undoHorizontalDifferencing,
    canvasToBlob,
    createThumbnailDataUrl,
    loadImageElement,
    loadImageFromBlob,
    computeRotatedDims,
    renderRawGeometryCanvas,
    renderRaw16PreviewCanvas,
    renderAdjustedCanvas,
    extractRaw16Channel,
    transformRaw16,
    rollingBall1D,
    computeImageRollingScale,
    quantifyBlot,
    getBitDepthCeiling,
    renderLaneProfileSvg,
    detectImagePolarityMeta,
    autoDetectLanePeakValley,
    autoDetectLaneDividers,
  };
})(window);
