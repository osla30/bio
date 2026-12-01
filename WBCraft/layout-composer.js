/**
 * WBCraft Publication-Grade Figure Layout Composer
 * 依各蛋白條帶的 ROI 區域自動裁切對齊，生成可直接於 Illustrator / PowerPoint 編輯的 SVG
 * 以及 300 DPI 高解析度 PNG。
 */
(function (global) {
  "use strict";

  function escapeXml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  let _measureCtx = null;
  function measureTextWidth(text, fontSize, fontFamily, fontWeight = "600") {
    const str = String(text || "");
    if (!str) return 0;
    try {
      if (!_measureCtx && typeof document !== "undefined") {
        const c = document.createElement("canvas");
        _measureCtx = c.getContext("2d");
      }
      if (_measureCtx) {
        _measureCtx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
        return _measureCtx.measureText(str).width;
      }
    } catch {}
    // 後備估算：中文字約 1.0em，英文約 0.62em
    let w = 0;
    for (const ch of str) {
      w += /[^\x00-\x7f]/.test(ch) ? fontSize * 1.02 : fontSize * 0.64;
    }
    return w;
  }

  function medianNum(arr) {
    if (!arr.length) return 255;
    const s = arr.slice().sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
  }

  /**
   * 估算膜背景色（取 ROI 上下外緣附近像素的中位數，避免僅取 (0,0) 單一角落像素造成黑邊/色塊）
   */
  function sampleLocalMembraneBg(adjustedCanvas, minX, maxX, minY, maxY) {
    const w = adjustedCanvas.width;
    const h = adjustedCanvas.height;
    const ctx = adjustedCanvas.getContext("2d", { willReadFrequently: true });
    const x0 = Math.max(0, Math.floor(minX * w));
    const x1 = Math.min(w, Math.ceil(maxX * w));
    const yTop = Math.max(0, Math.floor(minY * h) - 2);
    const yBot = Math.min(h - 1, Math.ceil(maxY * h) + 1);
    const rs = [];
    const gs = [];
    const bs = [];
    const sampleRow = (ry) => {
      if (ry < 0 || ry >= h || x1 <= x0) return;
      const rowW = x1 - x0;
      const data = ctx.getImageData(x0, ry, rowW, 1).data;
      const step = Math.max(1, Math.floor(rowW / 48));
      for (let i = 0; i < rowW; i += step) {
        const idx = i * 4;
        rs.push(data[idx]);
        gs.push(data[idx + 1]);
        bs.push(data[idx + 2]);
      }
    };
    sampleRow(yTop);
    sampleRow(yBot);
    if (!rs.length) {
      const p = ctx.getImageData(0, 0, 1, 1).data;
      return `rgb(${p[0]},${p[1]},${p[2]})`;
    }
    return `rgb(${medianNum(rs)},${medianNum(gs)},${medianNum(bs)})`;
  }

  function getRoiBounds(rois) {
    if (rois && rois.length) {
      return {
        minX: Math.min(...rois.map((r) => r.x)),
        maxX: Math.max(...rois.map((r) => r.x + r.w)),
        minY: Math.min(...rois.map((r) => r.y)),
        maxY: Math.max(...rois.map((r) => r.y + r.h)),
      };
    }
    return { minX: 0.05, maxX: 0.95, minY: 0.25, maxY: 0.75 };
  }

  /**
   * 依各蛋白 ROI 的實際長寬比與上下留白，計算不帶入框外雜帶且零變形的建議條帶顯示高度 (px)
   */
  function computeRecommendedStripHeight(items, padYPct, stripWidth) {
    const parsedPadY = padYPct === "" || padYPct == null ? 5 : Number(padYPct);
    const padYFrac = Math.max(0, Number.isFinite(parsedPadY) ? parsedPadY : 5) / 100;
    const sw = Math.max(180, Number(stripWidth) || 440);
    const baseSpanX = 1.08;
    let rawIdealH = 0;
    for (const it of items || []) {
      const { minX, maxX, minY, maxY } = getRoiBounds(it.rois);
      const roiWpx = Math.max(1, Math.max(0.05, maxX - minX) * it.width);
      const roiHpx = Math.max(1, Math.max(0.05, maxY - minY) * it.height);
      const reqHpx = roiHpx * (1 + 2 * padYFrac);
      const hForItem = (sw * reqHpx) / (roiWpx * baseSpanX);
      if (hForItem > rawIdealH) rawIdealH = hForItem;
    }
    if (rawIdealH <= 0) return { height: 54, rawHeight: 54, hitMinClamp: false };
    const clamped = Math.max(16, Math.min(200, Math.round(rawIdealH)));
    return { height: clamped, rawHeight: rawIdealH, hitMinClamp: rawIdealH < 15.5 };
  }

  /**
   * 計算多張條帶共用的水平裁切跨度比例 spanX，確保：
   * 1. 所有蛋白列的泳道左右邊界 (fL, fR) 完全一致、上下嚴格對齊；
   * 2. 每張裁切圖長寬比精準等於排版格子 (stripW / stripH)，零非等比拉伸；
   * 3. spanX 上限鎖在 1.40，避免極端長寬比造成左右過度補邊；
   * 4. 同時偵測是否因輸出框過高而被迫向上下延伸裁切（可能帶入框外雜帶）。
   */
  function computeSharedHorizontalSpan(items, padYPct, aspect, stripWidth = 440) {
    const parsedPadY = padYPct === "" || padYPct == null ? 5 : Number(padYPct);
    const padYFrac = Math.max(0, Number.isFinite(parsedPadY) ? parsedPadY : 5) / 100;
    const ar = Number.isFinite(aspect) && aspect > 0 ? aspect : 440 / 54;
    let idealSpan = 1.08;
    for (const it of items || []) {
      const { minX, maxX, minY, maxY } = getRoiBounds(it.rois);
      const roiWpx = Math.max(1, Math.max(0.05, maxX - minX) * it.width);
      const roiHpx = Math.max(1, Math.max(0.05, maxY - minY) * it.height);
      const reqHpx = roiHpx * (1 + 2 * padYFrac);
      const needSpan = (reqHpx * ar) / roiWpx;
      if (needSpan > idealSpan) idealSpan = needSpan;
    }
    const spanX = Math.min(1.4, idealSpan);
    let maxVerticalOvercrop = 1;
    for (const it of items || []) {
      const { minX, maxX, minY, maxY } = getRoiBounds(it.rois);
      const roiWpx = Math.max(1, Math.max(0.05, maxX - minX) * it.width);
      const roiHpx = Math.max(1, Math.max(0.05, maxY - minY) * it.height);
      const reqHpx = Math.max(1, roiHpx * (1 + 2 * padYFrac));
      const actualWinH = (roiWpx * spanX) / ar;
      const ratio = actualWinH / reqHpx;
      if (ratio > maxVerticalOvercrop) maxVerticalOvercrop = ratio;
    }
    const rec = computeRecommendedStripHeight(items, padYPct, stripWidth);
    return {
      spanX,
      idealSpan,
      fL: 0.5 - spanX / 2,
      fR: 0.5 + spanX / 2,
      clippedVertically: idealSpan > 1.401,
      expandedVertically: maxVerticalOvercrop > 1.25,
      maxVerticalOvercrop,
      recommendedHeight: rec.height,
      hitMinHeightClamp: rec.hitMinClamp,
    };
  }

  /**
   * 依 ROI 邊界、共用跨度比例與目標長寬比裁切單張條帶，回傳高解析 PNG DataURL
   */
  function cropBlotStripDataUrl(adjustedCanvas, rois, padYPct, aspect, sharedSpanX) {
    const w = adjustedCanvas.width;
    const h = adjustedCanvas.height;
    const { minX, maxX, minY, maxY } = getRoiBounds(rois);

    const roiW = Math.max(0.05, maxX - minX);
    const roiH = Math.max(0.05, maxY - minY);
    const parsedPadY = padYPct === "" || padYPct == null ? 5 : Number(padYPct);
    const padYFrac = Math.max(0, Number.isFinite(parsedPadY) ? parsedPadY : 5) / 100;
    const ar = Number.isFinite(aspect) && aspect > 0 ? aspect : 440 / 54;

    const roiWpx = roiW * w;
    const roiHpx = roiH * h;
    const reqHpx = roiHpx * (1 + 2 * padYFrac);
    const spanX =
      Number.isFinite(sharedSpanX) && sharedSpanX >= 1.0
        ? sharedSpanX
        : Math.min(1.4, Math.max(1.08, (reqHpx * ar) / Math.max(1, roiWpx)));

    const winW = Math.max(1, Math.round(roiWpx * spanX));
    const winH = Math.max(1, Math.round(winW / ar));
    const cx = ((minX + maxX) / 2) * w;
    const cy = ((minY + maxY) / 2) * h;
    const winX = Math.round(cx - winW / 2);
    const winY = Math.round(cy - winH / 2);

    const cropCanvas = document.createElement("canvas");
    cropCanvas.width = winW;
    cropCanvas.height = winH;
    const ctx = cropCanvas.getContext("2d");
    const needsBgFill = winX < 0 || winY < 0 || winX + winW > w || winY + winH > h;
    if (needsBgFill) {
      ctx.fillStyle = sampleLocalMembraneBg(adjustedCanvas, minX, maxX, minY, maxY);
      ctx.fillRect(0, 0, winW, winH);
    }
    const ix0 = Math.max(0, winX);
    const iy0 = Math.max(0, winY);
    const ix1 = Math.min(w, winX + winW);
    const iy1 = Math.min(h, winY + winH);
    if (ix1 > ix0 && iy1 > iy0) {
      ctx.drawImage(adjustedCanvas, ix0, iy0, ix1 - ix0, iy1 - iy0, ix0 - winX, iy0 - winY, ix1 - ix0, iy1 - iy0);
    }

    return {
      dataUrl: cropCanvas.toDataURL("image/png"),
      fL: 0.5 - spanX / 2,
      fR: 0.5 + spanX / 2,
    };
  }
  /**
   * 建立完整論文排版 SVG 字串
   */
  function buildLayoutSvg(strips, lanes, cfg) {
    const stripW = Number(cfg.stripWidth) || 440;
    const stripH = Number(cfg.stripHeight) || 54;
    const parsedGap = cfg.rowGap === "" || cfg.rowGap == null ? 10 : Number(cfg.rowGap);
    const rowGap = Math.max(0, Number.isFinite(parsedGap) ? parsedGap : 10);
    const fontSize = Number(cfg.fontSize) || 14;
    const fontFamily = cfg.fontFamily || "Arial, Helvetica, sans-serif";
    const showBorder = Boolean(cfg.showBorder);
    const borderWidth = Math.max(0.5, Math.min(6, Number(cfg.borderWidth) || 1.2));
    const showMw = Boolean(cfg.showMw);
    const swapLabels = Boolean(cfg.swapLabels);
    const showLaneLabels = Boolean(cfg.showLaneLabels);
    const groupBrackets = Boolean(cfg.groupBrackets);

    const mwFontSize = Math.max(11, fontSize - 1);
    const maxNameW = strips.reduce(
      (m, s) => Math.max(m, measureTextWidth(s.name, fontSize, fontFamily, "600")),
      0
    );
    const maxMwW = showMw
      ? strips.reduce((m, s) => {
          const mwLabel = s.mw ? (/kda/i.test(s.mw) ? s.mw : `${s.mw} kDa`) : "";
          return Math.max(m, measureTextWidth(mwLabel, mwFontSize, fontFamily, "400"));
        }, 0)
      : 0;

    const namePad = Math.max(100, Math.ceil(maxNameW) + 26);
    const mwPad = showMw && maxMwW > 0 ? Math.max(76, Math.ceil(maxMwW) + 22) : 28;
    const leftPad = swapLabels ? mwPad : namePad;
    const rightPad = swapLabels ? namePad : mwPad;

    const hasAnyGroupName = Boolean(
      showLaneLabels && groupBrackets && lanes && lanes.some((l) => (l.group || "").trim())
    );
    const laneFontSize = Math.max(10, fontSize - 2);
    const groupTitleY = Math.round(fontSize * 1.45);
    const bracketLineY = groupTitleY + 7;
    const labelY = hasAnyGroupName
      ? bracketLineY + Math.round(laneFontSize * 1.55)
      : Math.round(laneFontSize * 1.85);
    const topPad = showLaneLabels ? labelY + 12 : 20;
    const bottomPad = 20;

    const totalW = leftPad + stripW + rightPad;
    const contentH = strips.length
      ? strips.length * stripH + (strips.length - 1) * rowGap
      : 80;
    const totalH = topPad + contentH + bottomPad;

    const parts = [];
    parts.push(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">`
    );
    parts.push(`<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="#ffffff"/>`);

    // 頂部泳道與分組標籤（支援依實際 ↔ 分隔線比例對齊泳道中心）
    if (showLaneLabels && lanes && lanes.length) {
      const n = lanes.length;
      const customDivs = Array.isArray(cfg.dividers) && cfg.dividers.length === n - 1 ? cfg.dividers : null;
      // 裁切時左右各有 padX = 0.04 * roiW，因此框內比例 f 對應條帶寬度 (0.04 + f) / 1.08
      const win = cfg.window && Number.isFinite(cfg.window.fL) && cfg.window.fR > cfg.window.fL ? cfg.window : { fL: -0.04, fR: 1.04 };
      const fracToX = (f) => leftPad + ((f - win.fL) / (win.fR - win.fL)) * stripW;
      const equalDivs = Array.from({ length: n - 1 }, (_, i) => (i + 1) / n);
      const laneEdges = [0, ...(customDivs || equalDivs), 1].map(fracToX);

      if (hasAnyGroupName) {
        // 合併連續相同分組名稱繪製橫線與置中分組標題（防窄泳道橫線反轉與長標籤重疊）
        let start = 0;
        while (start < n) {
          const gName = (lanes[start].group || "").trim();
          let end = start;
          while (end + 1 < n && (lanes[end + 1].group || "").trim() === gName) {
            end++;
          }
          const spanW = Math.max(0, laneEdges[end + 1] - laneEdges[start]);
          const inset = Math.min(4, spanW * 0.18);
          const gx1 = laneEdges[start] + inset;
          const gx2 = Math.max(gx1 + 1, laneEdges[end + 1] - inset);
          const gMid = (gx1 + gx2) / 2;
          if (gName) {
            const rawGW = measureTextWidth(gName, fontSize, fontFamily, "700");
            const maxAllowedGW = Math.max(18, spanW - 4);
            const gFontSize =
              rawGW > maxAllowedGW
                ? Math.max(8, Number(((fontSize * maxAllowedGW) / rawGW).toFixed(1)))
                : fontSize;
            parts.push(
              `<text x="${gMid.toFixed(1)}" y="${groupTitleY}" text-anchor="middle" font-family="${escapeXml(fontFamily)}" font-size="${gFontSize}" font-weight="700" fill="#111827">${escapeXml(gName)}</text>`
            );
            parts.push(
              `<line x1="${gx1.toFixed(1)}" y1="${bracketLineY}" x2="${gx2.toFixed(1)}" y2="${bracketLineY}" stroke="#111827" stroke-width="1.3"/>`
            );
          }
          start = end + 1;
        }
      }

      for (let i = 0; i < n; i++) {
        const cellW = Math.max(1, laneEdges[i + 1] - laneEdges[i]);
        const cx = (laneEdges[i] + laneEdges[i + 1]) / 2;
        const label = lanes[i].name || `L${i + 1}`;
        const rawLW = measureTextWidth(label, laneFontSize, fontFamily, "400");
        const maxAllowedLW = Math.max(12, cellW - 3);
        const effLaneFont =
          rawLW > maxAllowedLW
            ? Math.max(7.5, Number(((laneFontSize * maxAllowedLW) / rawLW).toFixed(1)))
            : laneFontSize;
        parts.push(
          `<text x="${cx.toFixed(1)}" y="${labelY}" text-anchor="middle" font-family="${escapeXml(fontFamily)}" font-size="${effLaneFont}" fill="#374151">${escapeXml(label)}</text>`
        );
      }
    }

    // 各蛋白條帶列
    strips.forEach((strip, idx) => {
      const y = topPad + idx * (stripH + rowGap);
      const midY = y + stripH / 2 + fontSize * 0.35;

      const mwLabel = strip.mw ? (/kda/i.test(strip.mw) ? strip.mw : `${strip.mw} kDa`) : "";

      if (swapLabels) {
        // 左側分子量、右側蛋白名稱
        if (showMw && mwLabel) {
          parts.push(
            `<text x="${leftPad - 10}" y="${midY.toFixed(1)}" text-anchor="end" font-family="${escapeXml(fontFamily)}" font-size="${Math.max(11, fontSize - 1)}" fill="#374151">${escapeXml(mwLabel)}</text>`
          );
        }
      } else {
        // 左側蛋白名稱
        parts.push(
          `<text x="${leftPad - 12}" y="${midY.toFixed(1)}" text-anchor="end" font-family="${escapeXml(fontFamily)}" font-size="${fontSize}" font-weight="600" fill="#111827">${escapeXml(strip.name)}</text>`
        );
      }

      // 裁切後的條帶圖片（保持原始長寬比裁切，禁止非等比拉伸失真，同時相容新版 href 與舊版 Illustrator xlink:href）
      const clipId = `stripClip_${idx}`;
      parts.push(`<defs><clipPath id="${clipId}"><rect x="${leftPad}" y="${y}" width="${stripW}" height="${stripH}"/></clipPath></defs>`);
      parts.push(
        `<image x="${leftPad}" y="${y}" width="${stripW}" height="${stripH}" preserveAspectRatio="none" clip-path="url(#${clipId})" href="${strip.dataUrl}" xlink:href="${strip.dataUrl}"/>`
      );

      if (showBorder) {
        parts.push(
          `<rect x="${leftPad}" y="${y}" width="${stripW}" height="${stripH}" fill="none" stroke="#111827" stroke-width="${borderWidth.toFixed(1)}"/>`
        );
      }

      if (swapLabels) {
        // 右側蛋白名稱
        parts.push(
          `<text x="${leftPad + stripW + 12}" y="${midY.toFixed(1)}" text-anchor="start" font-family="${escapeXml(fontFamily)}" font-size="${fontSize}" font-weight="600" fill="#111827">${escapeXml(strip.name)}</text>`
        );
      } else if (showMw && mwLabel) {
        // 右側分子量
        parts.push(
          `<text x="${leftPad + stripW + 10}" y="${midY.toFixed(1)}" text-anchor="start" font-family="${escapeXml(fontFamily)}" font-size="${Math.max(11, fontSize - 1)}" fill="#374151">${escapeXml(mwLabel)}</text>`
        );
      }
    });

    parts.push(`</svg>`);
    return { svg: parts.join("\n"), width: totalW, height: totalH };
  }

  /**
   * 計算 PNG chunk CRC32 並於 IHDR 後注入標準 pHYs（實體 DPI 解析度）區塊
   */
  const _crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = _crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  async function injectPngDpi(pngBlob, dpi = 300) {
    try {
      const buf = new Uint8Array(await pngBlob.arrayBuffer());
      // PNG signature (8 bytes) + IHDR chunk (4 len + 4 type + 13 data + 4 crc = 25 bytes) => offset 33
      if (buf.length < 33 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
        return pngBlob;
      }
      const ppu = Math.round(dpi / 0.0254); // pixels per meter (300 DPI ≈ 11811)
      const phys = new Uint8Array(21);
      const dv = new DataView(phys.buffer);
      dv.setUint32(0, 9, false); // chunk data length
      phys[4] = 0x70; // 'p'
      phys[5] = 0x48; // 'H'
      phys[6] = 0x59; // 'Y'
      phys[7] = 0x73; // 's'
      dv.setUint32(8, ppu, false); // X pixels per unit
      dv.setUint32(12, ppu, false); // Y pixels per unit
      phys[16] = 1; // unit = meter
      const crc = crc32(phys.subarray(4, 17));
      dv.setUint32(17, crc, false);

      // 先過濾掉原 PNG 中可能已存在的 pHYs 區塊，避免寫入重複 chunk 違反 PNG 規範
      const chunks = [buf.subarray(0, 8)];
      const inView = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      let pos = 8;
      let inserted = false;
      while (pos + 12 <= buf.length) {
        const len = inView.getUint32(pos, false);
        const end = pos + 12 + len;
        if (end > buf.length) break;
        const typeStr = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
        if (typeStr !== "pHYs") {
          chunks.push(buf.subarray(pos, end));
        }
        if (typeStr === "IHDR" && !inserted) {
          chunks.push(phys);
          inserted = true;
        }
        pos = end;
      }
      if (!inserted) return pngBlob;
      const totalLen = chunks.reduce((s, c) => s + c.length, 0);
      const out = new Uint8Array(totalLen);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
      }
      return new Blob([out], { type: "image/png" });
    } catch {
      return pngBlob;
    }
  }

  /**
   * 將 SVG 字串轉存為高解析度 PNG Blob（預設 4x 並寫入真實 300 DPI pHYs 中繼資料）
   */
  function svgToPngBlob(svgString, width, height, scale = 4, dpi = 300) {
    return new Promise((resolve, reject) => {
      const svgBlob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(svgBlob);
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, width, height);
        URL.revokeObjectURL(url);
        canvas.toBlob(async (blob) => {
          if (blob) {
            const withDpi = await injectPngDpi(blob, dpi);
            resolve(withDpi);
          } else {
            reject(new Error("PNG 產生失敗"));
          }
        }, "image/png");
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("SVG 轉換 PNG 失敗"));
      };
      img.src = url;
    });
  }

  global.BlotLayout = {
    computeRecommendedStripHeight,
    computeSharedHorizontalSpan,
    cropBlotStripDataUrl,
    buildLayoutSvg,
    svgToPngBlob,
  };
})(window);
