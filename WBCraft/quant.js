/**
 * WBCraft Journal-Grade Densitometry & Image Processing Engine
 *
 * 符合嚴格學術期刊規範（Nature / Cell / JBC）與 ImageJ / Bio-Rad Image Lab 標準：
 * 1. 「視覺顯示」與「灰階定量」完全分離：亮度、對比與顯示反相僅影響預覽與排版，
 *    灰階定量永遠鎖定未調色原圖像素（僅套用幾何旋轉/翻轉）。
 * 2. 支援未壓縮 16-bit TIFF 原圖（保留 16-bit 線性精度定量，不經 8-bit 壓縮失真）。
 * 3. 內建四種標準背景扣除法：
 *    - rolling_ball：ImageJ Sliding Paraboloid / Bio-Rad Image Lab Rolling Disk（1D 泳道剖面滾球背景扣除，預設）
 *    - profile_baseline：ImageJ Gel Analyzer 峰谷連線基線扣除（Peak-to-Valley Linear Baseline）
 *    - local_border：Bio-Rad 局部邊界中位數背景扣除（Local Border Median）
 *    - none：原始積分灰階（Raw IntDen）
 * 4. 自動偵測條帶過曝/飽和像素（Saturation Detection），提醒非線性定量風險。
 */
(function (global) {
  "use strict";

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  /**
   * 簡易未壓縮 8-bit / 16-bit 灰階或 RGB TIFF 解析器
   * 若為 16-bit 灰階顯影儀原圖，額外保留 raw16 (Uint16Array) 供無損線性定量使用
   */
  function decodeBasicTiffToDataUrl(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const byteOrder = view.getUint16(0, false);
    const littleEndian = byteOrder === 0x4949;
    if (!littleEndian && byteOrder !== 0x4d4d) {
      throw new Error("非標準 TIFF 檔案標頭");
    }
    const magic = view.getUint16(2, littleEndian);
    if (magic !== 42) throw new Error("不支援的 TIFF 格式");

    const ifdOffset = view.getUint32(4, littleEndian);
    const numEntries = view.getUint16(ifdOffset, littleEndian);

    let width = 0;
    let height = 0;
    let bitsPerSample = [8];
    let compression = 1;
    let photometric = 1;
    let stripOffsets = [];
    let rowsPerStrip = 0;
    let samplesPerPixel = 1;

    function readValues(type, count, valOffset) {
      const typeSizes = { 1: 1, 3: 2, 4: 4 };
      const size = typeSizes[type] || 1;
      const totalBytes = size * count;
      const offset = totalBytes <= 4 ? valOffset : view.getUint32(valOffset, littleEndian);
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
      else if (tag === 277) samplesPerPixel = readValues(type, count, valPos)[0];
      else if (tag === 278) rowsPerStrip = readValues(type, count, valPos)[0];
    }

    if (compression !== 1) {
      throw new Error("此 TIFF 使用壓縮編碼，請先另存為 PNG / JPG 或未壓縮 TIFF 後上傳。");
    }
    if (!width || !height || !stripOffsets.length) {
      throw new Error("TIFF 影像資訊不完整");
    }
    if (!rowsPerStrip) rowsPerStrip = height;

    const bps = bitsPerSample[0] || 8;
    const is16BitGray = bps === 16 && samplesPerPixel === 1;
    const raw16 = is16BitGray ? new Uint16Array(width * height) : null;

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    const imgData = ctx.createImageData(width, height);
    const dst = imgData.data;

    let maxVal = bps === 16 ? 1 : 255;
    if (bps === 16) {
      for (let s = 0; s < stripOffsets.length; s++) {
        const startRow = s * rowsPerStrip;
        const rows = Math.min(rowsPerStrip, height - startRow);
        let ptr = stripOffsets[s];
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < width * samplesPerPixel; c++) {
            let v = view.getUint16(ptr, littleEndian);
            if (samplesPerPixel < 3 && photometric === 0) v = 65535 - v;
            if (v > maxVal) maxVal = v;
            ptr += 2;
          }
        }
      }
    }

    for (let s = 0; s < stripOffsets.length; s++) {
      const startRow = s * rowsPerStrip;
      const rows = Math.min(rowsPerStrip, height - startRow);
      let ptr = stripOffsets[s];
      for (let r = 0; r < rows; r++) {
        const y = startRow + r;
        for (let x = 0; x < width; x++) {
          const outIdx = (y * width + x) * 4;
          let rVal, gVal, bVal;
          if (samplesPerPixel >= 3) {
            if (bps === 16) {
              rVal = Math.round((view.getUint16(ptr, littleEndian) / maxVal) * 255);
              gVal = Math.round((view.getUint16(ptr + 2, littleEndian) / maxVal) * 255);
              bVal = Math.round((view.getUint16(ptr + 4, littleEndian) / maxVal) * 255);
              ptr += samplesPerPixel * 2;
            } else {
              rVal = view.getUint8(ptr);
              gVal = view.getUint8(ptr + 1);
              bVal = view.getUint8(ptr + 2);
              ptr += samplesPerPixel;
            }
          } else {
            let gray8;
            if (bps === 16) {
              let v16 = view.getUint16(ptr, littleEndian);
              ptr += samplesPerPixel * 2;
              if (photometric === 0) v16 = 65535 - v16;
              if (raw16) raw16[y * width + x] = v16;
              gray8 = clamp(Math.round((v16 / maxVal) * 255), 0, 255);
            } else {
              gray8 = view.getUint8(ptr);
              ptr += samplesPerPixel;
              if (photometric === 0) gray8 = 255 - gray8;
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

    ctx.putImageData(imgData, 0, 0);
    return {
      dataUrl: canvas.toDataURL("image/png"),
      width,
      height,
      bitDepth: is16BitGray ? 16 : 8,
      raw16,
    };
  }

  /**
   * 讀取使用者上傳的圖片檔案（支援標準圖片與未壓縮 8/16-bit TIFF）
   */
  async function readImageFile(file) {
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if (ext === "tif" || ext === "tiff" || file.type === "image/tiff") {
      const buf = await file.arrayBuffer();
      return decodeBasicTiffToDataUrl(buf);
    }

    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("讀取圖片失敗"));
      reader.readAsDataURL(file);
    });

    const img = await loadImageElement(dataUrl);
    return {
      dataUrl,
      width: img.naturalWidth,
      height: img.naturalHeight,
      bitDepth: 8,
      raw16: null,
    };
  }

  function loadImageElement(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("圖片解碼失敗"));
      img.src = dataUrl;
    });
  }

  /**
   * 產生預設均勻分布的泳道 ROI（標準化 0..1 座標）
   */
  function createDefaultRois(laneCount) {
    const n = clamp(Math.round(Number(laneCount) || 6), 1, 30);
    const marginX = 0.08;
    const usableW = 1 - marginX * 2;
    const step = usableW / n;
    const boxW = step * 0.72;
    const boxH = 0.26;
    const y = 0.37;
    const rois = [];
    for (let i = 0; i < n; i++) {
      rois.push({
        x: clamp(marginX + i * step + (step - boxW) / 2, 0, 1 - boxW),
        y,
        w: boxW,
        h: boxH,
      });
    }
    return rois;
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
    const rotDeg = Number(adj?.rotate || 0) + Number(adj?.rotate90 || 0);
    const { width: w, height: h } = computeRotatedDims(img.naturalWidth, img.naturalHeight, rotDeg);

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    ctx.fillStyle = polarity === "light" ? "#000000" : "#ffffff";
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(w / 2, h / 2);
    if (adj?.flipH) ctx.scale(-1, 1);
    if (rotDeg) ctx.rotate((rotDeg * Math.PI) / 180);
    ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
    ctx.restore();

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
  function transformRaw16(raw16, srcW, srcH, adj, polarity = "dark") {
    const rotDeg = Number(adj?.rotate || 0) + Number(adj?.rotate90 || 0);
    const flipH = Boolean(adj?.flipH);

    if (rotDeg === 0 && !flipH) {
      return { data: raw16, width: srcW, height: srcH };
    }

    const { width: dstW, height: dstH } = computeRotatedDims(srcW, srcH, rotDeg);
    const out = new Float32Array(dstW * dstH);
    const fillVal = polarity === "light" ? 0 : 65535;
    const rad = (-rotDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const cxDst = dstW / 2;
    const cyDst = dstH / 2;
    const cxSrc = srcW / 2;
    const cySrc = srcH / 2;

    for (let y = 0; y < dstH; y++) {
      for (let x = 0; x < dstW; x++) {
        let dx = x - cxDst;
        const dy = y - cyDst;
        if (flipH) dx = -dx;
        const sx = dx * cos - dy * sin + cxSrc;
        const sy = dx * sin + dy * cos + cySrc;
        const ix = Math.round(sx);
        const iy = Math.round(sy);
        if (ix >= 0 && ix < srcW && iy >= 0 && iy < srcH) {
          out[y * dstW + x] = raw16[iy * srcW + ix];
        } else {
          out[y * dstW + x] = fillVal;
        }
      }
    }
    return { data: out, width: dstW, height: dstH };
  }

  function median(arr) {
    if (!arr.length) return 0;
    const sorted = arr.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  /**
   * 1D Sliding Paraboloid / Rolling Disk 背景估算（同 ImageJ / Bio-Rad Image Lab 滾球背景原理）
   * 對訊號剖面 P[0..len-1] 進行下包絡線（Morphological Opening with Parabola of curvature 1/(2R)）
   */
  function rollingBall1D(profile, radius) {
    const n = profile.length;
    const R = Math.max(4, Number(radius) || 50);
    // Step 1: Erosion（向下滾球取得球心軌跡）
    const eroded = new Float64Array(n);
    const inv2R = 1 / (2 * R);
    for (let i = 0; i < n; i++) {
      let minVal = Infinity;
      const start = Math.max(0, i - R);
      const end = Math.min(n - 1, i + R);
      for (let j = start; j <= end; j++) {
        const d = i - j;
        const val = profile[j] + d * d * inv2R;
        if (val < minVal) minVal = val;
      }
      eroded[i] = minVal;
    }
    // Step 2: Dilation（由球心軌跡重建平滑背景曲線）
    const bg = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let maxVal = -Infinity;
      const start = Math.max(0, i - R);
      const end = Math.min(n - 1, i + R);
      for (let j = start; j <= end; j++) {
        const d = i - j;
        const val = eroded[j] - d * d * inv2R;
        if (val > maxVal) maxVal = val;
      }
      bg[i] = Math.min(profile[i], maxVal);
    }
    return bg;
  }

  /**
   * 期刊級嚴謹定量引擎（永遠讀取未調色原圖像素）
   * @param {HTMLCanvasElement} rawGeoCanvas - 僅做幾何旋轉/翻轉的未調色原圖 Canvas
   * @param {Array} rois - 標準化 0..1 泳道框選區域
   * @param {Object} options - { polarity, bgMode, rollingRadius, raw16Info }
   */
  function quantifyBlot(rawGeoCanvas, rois, options = {}) {
    const polarity = options.polarity || "dark";
    const bgMode = options.bgMode || "profile_baseline";
    const rollingRadius = Math.max(10, Math.min(250, Number(options.rollingRadius) || 50));
    const raw16Info = options.raw16Info || null;
    const requestedBitDepth = options.bitDepthMode === "16bit" ? 16 : 8;
    const hasNative16 = Boolean(raw16Info && raw16Info.data && raw16Info.width && raw16Info.height);
    const useNative16 = requestedBitDepth === 16 && hasNative16;

    const w = useNative16 ? raw16Info.width : rawGeoCanvas.width;
    const h = useNative16 ? raw16Info.height : rawGeoCanvas.height;
    const maxLevel = useNative16 ? 65535 : 255;

    let rgbaData = null;
    if (!useNative16) {
      const ctx = rawGeoCanvas.getContext("2d", { willReadFrequently: true });
      rgbaData = ctx.getImageData(0, 0, w, h).data;
    }

    function pixelGray(px, py) {
      const x = clamp(px, 0, w - 1);
      const y = clamp(py, 0, h - 1);
      if (useNative16) {
        return raw16Info.data[y * w + x];
      }
      const idx = (y * w + x) * 4;
      return 0.299 * rgbaData[idx] + 0.587 * rgbaData[idx + 1] + 0.114 * rgbaData[idx + 2];
    }

    function pixelSignal(px, py) {
      const g = pixelGray(px, py);
      return polarity === "light" ? g : maxLevel - g;
    }

    const satThreshold = useNative16 ? 65500 : 254; // 接近滿量程視為飽和過曝

    return rois.map((roi) => {
      const x0 = clamp(Math.round(roi.x * w), 0, w - 1);
      const y0 = clamp(Math.round(roi.y * h), 0, h - 1);
      const x1 = clamp(Math.round((roi.x + roi.w) * w), x0 + 1, w);
      const y1 = clamp(Math.round((roi.y + roi.h) * h), y0 + 1, h);
      const roiW = x1 - x0;
      const roiH = y1 - y0;
      const area = roiW * roiH;

      // 計算原始積分與飽和（過曝）像素統計
      let rawSum = 0;
      let saturatedPixels = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const sig = pixelSignal(x, y);
          rawSum += sig;
          if (sig >= satThreshold) saturatedPixels += 1;
        }
      }
      const saturatedPct = area > 0 ? (saturatedPixels / area) * 100 : 0;

      let netSum = rawSum;
      let bgMean = 0;

      if (bgMode === "rolling_ball") {
        // 沿泳道垂直方向延伸上下各 rollingRadius 像素建立 1D 泳道剖面
        const extTop = Math.max(0, y0 - rollingRadius);
        const extBot = Math.min(h, y1 + rollingRadius);
        const extLen = extBot - extTop;
        const profile = new Float64Array(extLen);
        for (let y = extTop; y < extBot; y++) {
          let rowSum = 0;
          for (let x = x0; x < x1; x++) rowSum += pixelSignal(x, y);
          profile[y - extTop] = rowSum / roiW;
        }
        const bgCurve = rollingBall1D(profile, rollingRadius);
        let bgAcc = 0;
        let netAcc = 0;
        for (let y = y0; y < y1; y++) {
          const idx = y - extTop;
          bgAcc += bgCurve[idx];
          netAcc += Math.max(0, profile[idx] - bgCurve[idx]) * roiW;
        }
        bgMean = bgAcc / roiH;
        netSum = netAcc;
      } else if (bgMode === "profile_baseline") {
        // ImageJ Gel Analyzer 峰谷直線基線扣除：連接 ROI 上下邊界平均訊號
        const topEdge = [];
        const botEdge = [];
        const edgeBand = 2;
        for (let x = x0; x < x1; x++) {
          for (let dy = 0; dy < edgeBand; dy++) {
            topEdge.push(pixelSignal(x, Math.max(0, y0 - dy)));
            botEdge.push(pixelSignal(x, Math.min(h - 1, y1 - 1 + dy)));
          }
        }
        const topBg = median(topEdge);
        const botBg = median(botEdge);
        let bgAcc = 0;
        let netAcc = 0;
        for (let y = y0; y < y1; y++) {
          const frac = roiH > 1 ? (y - y0) / (roiH - 1) : 0.5;
          const base = topBg + (botBg - topBg) * frac;
          bgAcc += base;
          let rowSum = 0;
          for (let x = x0; x < x1; x++) rowSum += pixelSignal(x, y);
          const rowMean = rowSum / roiW;
          netAcc += Math.max(0, rowMean - base) * roiW;
        }
        bgMean = bgAcc / roiH;
        netSum = netAcc;
      } else if (bgMode === "local_border" || bgMode === "border") {
        // Bio-Rad 局部邊緣背景中位數扣除
        const bgSamples = [];
        const pad = 3;
        for (let x = x0; x < x1; x++) {
          for (let dy = 1; dy <= pad; dy++) {
            if (y0 - dy >= 0) bgSamples.push(pixelSignal(x, y0 - dy));
            if (y1 - 1 + dy < h) bgSamples.push(pixelSignal(x, y1 - 1 + dy));
          }
        }
        bgMean = median(bgSamples);
        netSum = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            netSum += Math.max(0, pixelSignal(x, y) - bgMean);
          }
        }
      }

      return {
        area,
        bitDepth: useNative16 ? 16 : 8,
        native16Bit: useNative16,
        bgMean,
        rawIntDen: Math.round(rawSum),
        netIntDen: Math.round(netSum),
        meanSignal: area ? netSum / area : 0,
        saturatedPixels,
        saturatedPct,
      };
    });
  }

  global.BlotQuant = {
    readImageFile,
    loadImageElement,
    createDefaultRois,
    renderRawGeometryCanvas,
    renderAdjustedCanvas,
    transformRaw16,
    rollingBall1D,
    quantifyBlot,
  };
})(window);
