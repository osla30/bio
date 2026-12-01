/**
 * WBCraft Journal-Grade Densitometry & Image Processing Engine
 *
 * 符合嚴格學術期刊規範（Nature / Cell / JBC）與 ImageJ / Bio-Rad Image Lab 標準：
 * 1. 「視覺顯示」與「灰階定量」完全分離：亮度、對比與顯示反相僅影響預覽與排版，
 *    灰階定量永遠鎖定未調色原圖像素（僅套用幾何旋轉/翻轉）。
 * 2. 支援未壓縮 16-bit TIFF 原圖（保留 16-bit 線性精度定量，不經 8-bit 壓縮失真）。
 * 3. 內建四種標準背景扣除法：
 *    - profile_baseline：ImageJ Gel Analyzer 峰谷連線基線扣除（Peak-to-Valley Linear Baseline，預設）
 *    - rolling_ball：1D 泳道剖面滾球背景扣除（Bio-Rad Image Lab Rolling Disk 1D 原理，已跨位元深度尺度歸一化）
 *    - local_border：Bio-Rad 局部邊界中位數背景扣除（Local Border Median，無正偏差總量扣除）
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
    if (magic === 43) throw new Error("不支援 BigTIFF，請先轉存為標準 TIFF 或 PNG。");
    if (magic !== 42) throw new Error("不支援的 TIFF 格式");

    const ifdOffset = view.getUint32(4, littleEndian);
    const numEntries = view.getUint16(ifdOffset, littleEndian);

    let width = 0;
    let height = 0;
    let bitsPerSample = [8];
    let compression = 1;
    let photometric = 1;
    let stripOffsets = [];
    let tileOffsets = [];
    let rowsPerStrip = 0;
    let samplesPerPixel = 1;
    let sampleFormat = [1]; // 1 = unsigned integer, 2 = signed int, 3 = IEEE float
    let planar = 1;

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
      else if (tag === 284) planar = readValues(type, count, valPos)[0];
      else if (tag === 278) rowsPerStrip = readValues(type, count, valPos)[0];
      else if (tag === 324) tileOffsets = readValues(type, count, valPos);
      else if (tag === 339) sampleFormat = readValues(type, count, valPos);
    }

    if (compression !== 1) {
      throw new Error("此 TIFF 使用壓縮編碼，請先另存為 PNG / JPG 或未壓縮 TIFF 後上傳。");
    }
    if (tileOffsets.length && !stripOffsets.length) {
      throw new Error("不支援分塊儲存（Tiled）TIFF，請先轉存為標準條帶式未壓縮 TIFF 或 PNG。");
    }
    if (!width || !height || !stripOffsets.length) {
      throw new Error("TIFF 影像資訊不完整");
    }
    if (planar === 2 && samplesPerPixel > 1) {
      throw new Error("不支援分平面 (Planar) 儲存的多通道 TIFF，請先轉存為灰階或標準 TIFF / PNG。");
    }
    if (photometric === 3) {
      throw new Error("不支援調色盤索引色 (Palette) TIFF，請先轉存為灰階或 RGB TIFF / PNG。");
    }
    if (photometric !== 0 && photometric !== 1 && photometric !== 2) {
      throw new Error(`不支援此 TIFF 色彩空間（PhotometricInterpretation=${photometric}，如 CMYK / YCbCr），請先轉存為灰階或 RGB TIFF / PNG。`);
    }
    if (!rowsPerStrip) rowsPerStrip = height;

    const bps = bitsPerSample[0] || 8;
    const fmt = sampleFormat[0] || 1;
    if (fmt !== 1) {
      throw new Error(`不支援此 TIFF 像素資料格式（SampleFormat=${fmt}，例如浮點或有號整數）；請先轉存為 8-bit 或 16-bit 無號整數 TIFF / PNG。`);
    }
    if (bps !== 8 && bps !== 16) {
      throw new Error(`不支援 ${bps}-bit TIFF 格式；內建解碼器僅支援未壓縮 8-bit 或 16-bit 整數 TIFF，請先轉存後再上傳。`);
    }
    // 支援 16-bit 灰階、16-bit 灰階+Alpha 與 16-bit RGB 皆保留未拉伸、未反轉之原始 16-bit 陣列
    const hasRaw16 = bps === 16;
    const whiteIsZero = samplesPerPixel < 3 && photometric === 0;
    const raw16 = hasRaw16 ? new Uint16Array(width * height) : null;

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
        const colorChannels = samplesPerPixel >= 3 ? 3 : 1;
        for (let r = 0; r < rows; r++) {
          for (let x = 0; x < width; x++) {
            for (let ch = 0; ch < colorChannels; ch++) {
              const v = view.getUint16(ptr + ch * 2, littleEndian);
              if (v > maxVal) maxVal = v;
            }
            ptr += samplesPerPixel * 2;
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
              const r16 = view.getUint16(ptr, littleEndian);
              const g16 = view.getUint16(ptr + 2, littleEndian);
              const b16 = view.getUint16(ptr + 4, littleEndian);
              if (raw16) raw16[y * width + x] = clamp(Math.round(0.299 * r16 + 0.587 * g16 + 0.114 * b16), 0, 65535);
              rVal = clamp(Math.round((r16 / maxVal) * 255), 0, 255);
              gVal = clamp(Math.round((g16 / maxVal) * 255), 0, 255);
              bVal = clamp(Math.round((b16 / maxVal) * 255), 0, 255);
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
              const v16 = view.getUint16(ptr, littleEndian);
              ptr += samplesPerPixel * 2;
              if (raw16) raw16[y * width + x] = v16;
              // WhiteIsZero (photometric=0) 時 0 為白、maxVal 為黑，保留原始 raw16 以便 12/14/16-bit 皆正確定量與預覽
              gray8 = whiteIsZero
                ? clamp(Math.round(((maxVal - v16) / maxVal) * 255), 0, 255)
                : clamp(Math.round((v16 / maxVal) * 255), 0, 255);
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
      bitDepth: hasRaw16 ? 16 : 8,
      raw16,
      whiteIsZero: hasRaw16 ? whiteIsZero : false,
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
    let safeDataUrl = dataUrl;
    if (!/^data:image\/(png|jpeg|jpg|webp|gif|bmp|avif);base64,/i.test(String(dataUrl))) {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth || 1;
      c.height = img.naturalHeight || 1;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0);
      safeDataUrl = c.toDataURL("image/png");
    }
    return {
      dataUrl: safeDataUrl,
      width: img.naturalWidth,
      height: img.naturalHeight,
      bitDepth: 8,
      raw16: null,
      whiteIsZero: false,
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
  function transformRaw16(raw16, srcW, srcH, adj, polarity = "dark", fillMax = 65535, whiteIsZero = false) {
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
        // 使用像素中心座標 (+0.5 / -0.5) 與 HTML5 Canvas drawImage 完全對齊，
        // 避免 flipH 或 180° 旋轉時最左/最上緣像素越界變成填補底色
        let dx = x + 0.5 - cxDst;
        const dy = y + 0.5 - cyDst;
        if (flipH) dx = -dx;
        const sx = dx * cos - dy * sin + cxSrc - 0.5;
        const sy = dx * sin + dy * cos + cySrc - 0.5;
        if (sx >= -1e-6 && sx <= srcW - 1 + 1e-6 && sy >= -1e-6 && sy <= srcH - 1 + 1e-6) {
          const csx = clamp(sx, 0, srcW - 1);
          const csy = clamp(sy, 0, srcH - 1);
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
  function rollingBall1D(profile, radius, intensityScale = 1) {
    const n = profile.length;
    if (!n) return new Float64Array(0);
    const R = Math.max(4, Number(radius) || 50);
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
   * 期刊級嚴謹定量引擎（永遠讀取未調色原圖像素）
   * @param {HTMLCanvasElement} rawGeoCanvas - 僅做幾何旋轉/翻轉的未調色原圖 Canvas
   * @param {Array} rois - 標準化 0..1 泳道框選區域
   * @param {Object} options - { polarity, bgMode, rollingRadius, raw16Info, bitDepthMode }
   */
  function quantifyBlot(rawGeoCanvas, rois, options = {}) {
    const polarity = options.polarity || "dark";
    const bgMode = options.bgMode || "profile_baseline";
    const rollingRadius = Math.max(10, Math.min(250, Number(options.rollingRadius) || 50));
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

    function pixelGray(px, py) {
      const x = clamp(px, 0, w - 1);
      const y = clamp(py, 0, h - 1);
      if (hasNative16) {
        const v16 = raw16Info.data[y * w + x];
        const isWiz = Boolean(raw16Info.whiteIsZero);
        // 高位元模式依所選滿量程（12/14/16-bit）截齊；若為 WhiteIsZero TIFF 則以對應滿量程正確反轉為標準亮度
        if (useNative16) {
          const clamped = Math.min(v16, ceiling16.maxLevel);
          return isWiz ? ceiling16.maxLevel - clamped : clamped;
        }
        const scaled = (v16 / 65535) * 255;
        return isWiz ? 255 - scaled : scaled;
      }
      const idx = (y * w + x) * 4;
      return 0.299 * rgbaData[idx] + 0.587 * rgbaData[idx + 1] + 0.114 * rgbaData[idx + 2];
    }

    function pixelSignal(px, py) {
      const g = pixelGray(px, py);
      return polarity === "light" ? g : maxLevel - g;
    }

    const satThreshold = useNative16 ? ceiling16.satThreshold : 254; // 接近有效滿量程視為飽和過曝
    const rollingScale = maxLevel / 255;

    return rois.map((roi) => {
      const x0 = clamp(Math.round(roi.x * w), 0, w - 1);
      const y0 = clamp(Math.round(roi.y * h), 0, h - 1);
      const x1 = clamp(Math.round((roi.x + roi.w) * w), x0 + 1, w);
      const y1 = clamp(Math.round((roi.y + roi.h) * h), y0 + 1, h);
      const roiW = x1 - x0;
      const roiH = y1 - y0;
      const area = roiW * roiH;

      // 計算原始積分、飽和像素統計與每列平均訊號（同時供定量與輪廓曲線使用，避免重複掃描）
      let rawSum = 0;
      let saturatedPixels = 0;
      const roiRowMeans = new Float64Array(roiH);
      for (let y = y0; y < y1; y++) {
        let rowSum = 0;
        for (let x = x0; x < x1; x++) {
          const sig = pixelSignal(x, y);
          rawSum += sig;
          rowSum += sig;
          if (sig >= satThreshold) saturatedPixels += 1;
        }
        roiRowMeans[y - y0] = rowSum / roiW;
      }
      const saturatedPct = area > 0 ? (saturatedPixels / area) * 100 : 0;

      // 建立含 ROI 上下外緣脈絡的 1D 垂直剖面供輪廓預覽使用
      const ctxPad =
        bgMode === "rolling_ball"
          ? Math.min(rollingRadius, Math.max(12, Math.round(roiH * 0.55)))
          : Math.max(8, Math.round(roiH * 0.35));
      const viewTop = Math.max(0, y0 - ctxPad);
      const viewBot = Math.min(h, y1 + ctxPad);
      const viewLen = viewBot - viewTop;
      const roiOffset = y0 - viewTop;

      let netSum = rawSum;
      let bgMean = 0;
      const viewSignal = new Array(viewLen);
      const roiBaseline = new Array(roiH);
      let viewBaseline = null;

      if (bgMode === "rolling_ball") {
        // 沿泳道垂直方向延伸上下各 rollingRadius 像素建立 1D 泳道剖面
        const extTop = Math.max(0, y0 - rollingRadius);
        const extBot = Math.min(h, y1 + rollingRadius);
        const extLen = extBot - extTop;
        const profile = new Float64Array(extLen);
        for (let y = extTop; y < extBot; y++) {
          if (y >= y0 && y < y1) {
            profile[y - extTop] = roiRowMeans[y - y0];
          } else {
            let rowSum = 0;
            for (let x = x0; x < x1; x++) rowSum += pixelSignal(x, y);
            profile[y - extTop] = rowSum / roiW;
          }
        }
        const bgCurve = rollingBall1D(profile, rollingRadius, rollingScale);
        let bgAcc = 0;
        let netAcc = 0;
        for (let y = y0; y < y1; y++) {
          const idx = y - extTop;
          bgAcc += bgCurve[idx];
          roiBaseline[y - y0] = bgCurve[idx];
          netAcc += Math.max(0, profile[idx] - bgCurve[idx]) * roiW;
        }
        viewBaseline = new Array(viewLen);
        for (let y = viewTop; y < viewBot; y++) {
          const idx = y - extTop;
          viewSignal[y - viewTop] = profile[idx];
          viewBaseline[y - viewTop] = bgCurve[idx];
        }
        bgMean = bgAcc / roiH;
        netSum = netAcc;
      } else {
        // 非滾球模式：填入外緣上下文剖面
        for (let y = viewTop; y < viewBot; y++) {
          if (y >= y0 && y < y1) {
            viewSignal[y - viewTop] = roiRowMeans[y - y0];
          } else {
            let rowSum = 0;
            for (let x = x0; x < x1; x++) rowSum += pixelSignal(x, y);
            viewSignal[y - viewTop] = rowSum / roiW;
          }
        }

        if (bgMode === "profile_baseline") {
          // ImageJ Gel Analyzer 峰谷直線基線扣除：取 ROI 上下外緣（dy=1..edgeBand）中位數連線
          const topEdge = [];
          const botEdge = [];
          const edgeBand = 2;
          for (let x = x0; x < x1; x++) {
            for (let dy = 1; dy <= edgeBand; dy++) {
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
            roiBaseline[y - y0] = base;
            // 先累加有號差值再於總和截斷為 0，避免空白/弱訊號泳道因逐列截斷產生系統性正底噪偏差
            netAcc += (roiRowMeans[y - y0] - base) * roiW;
          }
          bgMean = bgAcc / roiH;
          netSum = Math.max(0, netAcc);
        } else if (bgMode === "local_border" || bgMode === "border") {
          // Bio-Rad 局部邊緣背景中位數扣除：先以總面積扣除背景再截斷為 0，避免逐像素截斷造成雜訊正偏差
          const bgSamples = [];
          const pad = 3;
          for (let x = x0; x < x1; x++) {
            for (let dy = 1; dy <= pad; dy++) {
              if (y0 - dy >= 0) bgSamples.push(pixelSignal(x, y0 - dy));
              if (y1 - 1 + dy < h) bgSamples.push(pixelSignal(x, y1 - 1 + dy));
            }
          }
          if (!bgSamples.length) {
            // ROI 貼近影像邊緣、外圍無像素可取樣時，改用 ROI 內最低 10% 訊號的中位數作為背景，避免靜默不扣背景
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

      let peakSignal = 0;
      for (let i = 0; i < roiH; i++) {
        if (roiRowMeans[i] > peakSignal) peakSignal = roiRowMeans[i];
      }

      return {
        area,
        bitDepth: useNative16 ? ceiling16.effectiveBits : 8,
        native16Bit: useNative16,
        bgMean,
        rawIntDen: Math.round(rawSum),
        netIntDen: Math.round(netSum),
        meanSignal: area ? netSum / area : 0,
        saturatedPixels,
        saturatedPct,
        profile: {
          signal: viewSignal,
          baseline: roiBaseline,
          extBaseline: viewBaseline,
          roiOffset,
          roiLen: roiH,
          viewTop,
          y0,
          y1,
          peakSignal,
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
   * 繪製泳道垂直輪廓與基線扣除 SVG（支援單道放大檢視與全泳道縮圖模式）
   */
  function renderLaneProfileSvg(quantItem, options = {}) {
    const prof = quantItem && quantItem.profile;
    const compact = Boolean(options.compact);
    const W = compact ? 196 : 680;
    const H = compact ? 96 : 216;
    if (!prof || !Array.isArray(prof.signal) || !prof.signal.length) {
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#ffffff"/><text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-size="11" fill="#94a3b8">無輪廓資料</text></svg>`;
    }

    const sig = prof.signal;
    const base = prof.baseline || [];
    const extBase = prof.extBaseline || null;
    const n = sig.length;
    const roiStart = clamp(prof.roiOffset || 0, 0, Math.max(0, n - 1));
    const roiLen = Math.max(1, Math.min(prof.roiLen || base.length || 1, n - roiStart));
    const roiEnd = roiStart + roiLen - 1;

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

    const padL = compact ? 8 : 56;
    const padR = compact ? 8 : 18;
    const padT = compact ? 8 : 26;
    const padB = compact ? 14 : 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const xOf = (idx) => padL + (n > 1 ? (idx / (n - 1)) * plotW : plotW / 2);
    const yOf = (val) => padT + plotH - clamp(val / Math.max(1e-9, yMax), 0, 1.04) * plotH;

    const parts = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" class="${compact ? "profile-mini-svg" : "profile-detail-svg"}">`);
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

    // ROI 範圍淡底與邊界虛線
    const rx0 = xOf(roiStart);
    const rx1 = xOf(roiEnd);
    parts.push(`<rect x="${rx0.toFixed(1)}" y="${padT}" width="${Math.max(1, rx1 - rx0).toFixed(1)}" height="${plotH}" fill="rgba(15, 118, 110, 0.05)"/>`);
    parts.push(`<line x1="${rx0.toFixed(1)}" y1="${padT}" x2="${rx0.toFixed(1)}" y2="${padT + plotH}" stroke="#0d9488" stroke-width="1" stroke-dasharray="3 3" opacity="0.7"/>`);
    parts.push(`<line x1="${rx1.toFixed(1)}" y1="${padT}" x2="${rx1.toFixed(1)}" y2="${padT + plotH}" stroke="#0d9488" stroke-width="1" stroke-dasharray="3 3" opacity="0.7"/>`);

    // 淨積分填充區域（正訊號青綠色；線性基線/邊界中位數模式下低於基線的負差值以淡珊瑚紅標示，與有號淨積分一致）
    if (roiLen >= 2) {
      const topPts = [];
      const botPts = [];
      const showNegFill = prof.bgMode === "profile_baseline" || prof.bgMode === "local_border" || prof.bgMode === "border";
      const negTopPts = [];
      const negBotPts = [];
      let hasNegDip = false;
      for (let i = 0; i < roiLen; i++) {
        const sIdx = roiStart + i;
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
      parts.push(`<polygon points="${topPts.join(" ")} ${botPts.reverse().join(" ")}" fill="rgba(13, 148, 136, 0.24)"/>`);
      if (showNegFill && hasNegDip) {
        parts.push(`<polygon points="${negTopPts.join(" ")} ${negBotPts.reverse().join(" ")}" fill="rgba(239, 68, 68, 0.18)"/>`);
      }
    }

    // 飽和門檻警示線（當峰值接近飽和或有過曝像素時顯示）
    if (showSatLine && prof.satThreshold <= yMax * 1.02) {
      const sy = yOf(prof.satThreshold);
      parts.push(`<line x1="${padL}" y1="${sy.toFixed(1)}" x2="${padL + plotW}" y2="${sy.toFixed(1)}" stroke="#dc2626" stroke-width="1.1" stroke-dasharray="4 3"/>`);
      if (!compact) {
        parts.push(`<text x="${padL + plotW - 4}" y="${Math.max(padT + 10, sy - 4).toFixed(1)}" text-anchor="end" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10" font-weight="600" fill="#dc2626">飽和門檻 (${Math.round(prof.satThreshold)})</text>`);
      }
    }

    // 完整脈絡灰階曲線（ROI 外緣以淺灰、ROI 內以深色粗線突顯）
    const fullPts = sig.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");
    parts.push(`<polyline points="${fullPts}" fill="none" stroke="#94a3b8" stroke-width="${compact ? 1.1 : 1.5}" stroke-linejoin="round"/>`);

    const roiSigPts = [];
    for (let i = 0; i < roiLen; i++) {
      const sIdx = roiStart + i;
      roiSigPts.push(`${xOf(sIdx).toFixed(1)},${yOf(sig[sIdx]).toFixed(1)}`);
    }
    parts.push(`<polyline points="${roiSigPts.join(" ")}" fill="none" stroke="#0f172a" stroke-width="${compact ? 1.6 : 2.1}" stroke-linejoin="round"/>`);

    // 背景基線（滾球模式額外以淡橘線呈現外緣滾球軌跡）
    if (extBase && extBase.length === n) {
      const extPts = extBase.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");
      parts.push(`<polyline points="${extPts}" fill="none" stroke="#ea580c" stroke-width="1" stroke-dasharray="2 3" opacity="0.45"/>`);
    }
    if (base.length) {
      const basePts = [];
      for (let i = 0; i < roiLen; i++) {
        basePts.push(`${xOf(roiStart + i).toFixed(1)},${yOf(base[i] ?? 0).toFixed(1)}`);
      }
      parts.push(`<polyline points="${basePts.join(" ")}" fill="none" stroke="#ea580c" stroke-width="${compact ? 1.3 : 1.9}" stroke-dasharray="${compact ? "3 2" : "5 3"}"/>`);
    }

    // 座標軸線與標註
    parts.push(`<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="#334155" stroke-width="1.2"/>`);
    if (!compact) {
      parts.push(`<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#334155" stroke-width="1.2"/>`);
      const roiSpanPx = rx1 - rx0;
      if (roiSpanPx >= 120) {
        parts.push(`<text x="${(rx0 + 4).toFixed(1)}" y="${padT + 12}" text-anchor="start" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10" fill="#0f766e" font-weight="600">ROI 上界 (y=${prof.y0})</text>`);
        parts.push(`<text x="${(rx1 - 4).toFixed(1)}" y="${padT + 12}" text-anchor="end" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10" fill="#0f766e" font-weight="600">ROI 下界 (y=${prof.y1})</text>`);
      } else {
        parts.push(`<text x="${((rx0 + rx1) / 2).toFixed(1)}" y="${padT + 12}" text-anchor="middle" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10" fill="#0f766e" font-weight="600">ROI y=${prof.y0}–${prof.y1}</text>`);
      }
      parts.push(`<text x="${padL + plotW / 2}" y="${H - 9}" text-anchor="middle" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10.5" fill="#64748b">泳道垂直方向（上緣 → ROI → 下緣，共 ${n} px）</text>`);
      // 圖例
      const lx = padL + 6;
      const ly = 14;
      parts.push(`<line x1="${lx}" y1="${ly}" x2="${lx + 14}" y2="${ly}" stroke="#0f172a" stroke-width="2"/><text x="${lx + 18}" y="${ly + 3.5}" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10.5" fill="#334155">泳道灰階剖面</text>`);
      parts.push(`<line x1="${lx + 104}" y1="${ly}" x2="${lx + 118}" y2="${ly}" stroke="#ea580c" stroke-width="1.8" stroke-dasharray="4 2"/><text x="${lx + 122}" y="${ly + 3.5}" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10.5" fill="#c2410c">扣除基線</text>`);
      parts.push(`<rect x="${lx + 186}" y="${ly - 5}" width="12" height="10" fill="rgba(13, 148, 136, 0.28)" stroke="#0d9488" stroke-width="0.8"/><text x="${lx + 202}" y="${ly + 3.5}" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="10.5" fill="#0f766e">淨積分面積 (Adj. Vol.)</text>`);
      if (options.laneTitle) {
        parts.push(`<text x="${padL + plotW}" y="${ly + 3.5}" text-anchor="end" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="11" font-weight="700" fill="#0f172a">${escapeSvgText(options.laneTitle)}</text>`);
      }
    } else {
      parts.push(`<text x="${padL + plotW / 2}" y="${H - 3}" text-anchor="middle" font-family="Arial, sans-serif" font-size="9" fill="#64748b">ROI ${prof.roiLen}px</text>`);
    }

    parts.push(`</svg>`);
    return parts.join("");
  }

  /**
   * 估算原圖膜背景相對亮度（0 = 純黑底，1 = 純白底）與 12/14-bit 未移位原圖偵測，
   * 避免將 12/14-bit 白底黑帶相機 TIFF 在 16-bit 滿量程下誤判為黑底白帶。
   */
  function detectImagePolarityMeta(rawGeoCanvas, raw16Info = null, bitDepthMode = "8bit") {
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
    const w = hasNative16 ? raw16Info.width : rawGeoCanvas.width;
    const h = hasNative16 ? raw16Info.height : rawGeoCanvas.height;
    if (!w || !h) {
      return { bgBrightness: 0.5, relativeBgBrightness: 0.5, raw16Max: 0, suspectedBitMode: "" };
    }

    let rgba = null;
    if (!hasNative16) {
      rgba = rawGeoCanvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    }

    let raw16Max = 0;
    if (hasNative16) {
      const data = raw16Info.data;
      for (let i = 0; i < data.length; i++) {
        if (data[i] > raw16Max) raw16Max = data[i];
      }
    }

    const samples = [];
    const relSamples = [];
    const stepX = Math.max(1, Math.floor(w / 40));
    const stepY = Math.max(1, Math.floor(h / 24));
    const isWiz = Boolean(hasNative16 && raw16Info.whiteIsZero);
    for (let y = 0; y < h; y += stepY) {
      for (let x = 0; x < w; x += stepX) {
        let g;
        if (hasNative16) {
          const v16 = raw16Info.data[y * w + x];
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
        } else {
          const idx = (y * w + x) * 4;
          g = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
          relSamples.push(g / 255);
        }
        samples.push(g / maxLevel);
      }
    }

    const bgBrightness = clamp(median(samples), 0, 1);
    const relativeBgBrightness = clamp(median(relSamples), 0, 1);

    // 偵測 12/14-bit 未移位相機白底黑帶原圖：
    // 在自身動態範圍 (raw16Max) 下呈現亮背景 (> 0.65)，但在目前較高滿量程 (16-bit 或 8-bit 固定縮放) 下看起來偏暗 (< 0.35)
    let suspectedBitMode = "";
    if (hasNative16 && !isWiz && raw16Max > 0 && relativeBgBrightness > 0.65 && bgBrightness < 0.35) {
      if (raw16Max <= 4095 && bitDepthMode !== "12bit") {
        suspectedBitMode = "12bit";
      } else if (raw16Max > 4095 && raw16Max <= 16383 && bitDepthMode !== "14bit" && bitDepthMode !== "12bit") {
        suspectedBitMode = "14bit";
      }
    }

    return { bgBrightness, relativeBgBrightness, raw16Max, suspectedBitMode };
  }

  function estimateBackgroundBrightness(rawGeoCanvas, raw16Info = null, bitDepthMode = "8bit") {
    return detectImagePolarityMeta(rawGeoCanvas, raw16Info, bitDepthMode).bgBrightness;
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
    getBitDepthCeiling,
    renderLaneProfileSvg,
    estimateBackgroundBrightness,
    detectImagePolarityMeta,
  };
})(window);
