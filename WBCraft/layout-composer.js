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

  /**
   * 依 ROI 邊界與上下留白裁切單張條帶，回傳高解析 PNG DataURL
   */
  function cropBlotStripDataUrl(adjustedCanvas, rois, padYPct) {
    const w = adjustedCanvas.width;
    const h = adjustedCanvas.height;
    let minX = 0.05;
    let maxX = 0.95;
    let minY = 0.25;
    let maxY = 0.75;

    if (rois && rois.length) {
      minX = Math.min(...rois.map((r) => r.x));
      maxX = Math.max(...rois.map((r) => r.x + r.w));
      minY = Math.min(...rois.map((r) => r.y));
      maxY = Math.max(...rois.map((r) => r.y + r.h));
    }

    const roiW = Math.max(0.05, maxX - minX);
    const roiH = Math.max(0.05, maxY - minY);
    const padX = roiW * 0.04;
    const parsedPadY = padYPct === "" || padYPct == null ? 25 : Number(padYPct);
    const padY = roiH * (Math.max(0, Number.isFinite(parsedPadY) ? parsedPadY : 25) / 100);

    const sx = Math.max(0, Math.round((minX - padX) * w));
    const sy = Math.max(0, Math.round((minY - padY) * h));
    const ex = Math.min(w, Math.round((maxX + padX) * w));
    const ey = Math.min(h, Math.round((maxY + padY) * h));
    const sw = Math.max(1, ex - sx);
    const sh = Math.max(1, ey - sy);

    const cropCanvas = document.createElement("canvas");
    cropCanvas.width = sw;
    cropCanvas.height = sh;
    const ctx = cropCanvas.getContext("2d");
    ctx.drawImage(adjustedCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    return cropCanvas.toDataURL("image/png");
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

    const laneFontSize = Math.max(10, fontSize - 2);
    const groupTitleY = Math.round(fontSize * 1.45);
    const bracketLineY = groupTitleY + 7;
    const labelY = groupBrackets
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
      const fracToX = (f) => leftPad + ((0.04 + f) / 1.08) * stripW;
      const laneEdges = customDivs
        ? [0, ...customDivs, 1].map(fracToX)
        : Array.from({ length: n + 1 }, (_, i) => leftPad + (i / n) * stripW);

      if (groupBrackets) {
        // 合併連續相同分組名稱繪製橫線與置中分組標題
        let start = 0;
        while (start < n) {
          const gName = (lanes[start].group || "").trim();
          let end = start;
          while (end + 1 < n && (lanes[end + 1].group || "").trim() === gName) {
            end++;
          }
          const gx1 = laneEdges[start] + 4;
          const gx2 = laneEdges[end + 1] - 4;
          const gMid = (gx1 + gx2) / 2;
          if (gName) {
            parts.push(
              `<text x="${gMid.toFixed(1)}" y="${groupTitleY}" text-anchor="middle" font-family="${escapeXml(fontFamily)}" font-size="${fontSize}" font-weight="700" fill="#111827">${escapeXml(gName)}</text>`
            );
            parts.push(
              `<line x1="${gx1.toFixed(1)}" y1="${bracketLineY}" x2="${gx2.toFixed(1)}" y2="${bracketLineY}" stroke="#111827" stroke-width="1.3"/>`
            );
          }
          start = end + 1;
        }
      }

      for (let i = 0; i < n; i++) {
        const cx = (laneEdges[i] + laneEdges[i + 1]) / 2;
        const label = lanes[i].name || `L${i + 1}`;
        parts.push(
          `<text x="${cx.toFixed(1)}" y="${labelY}" text-anchor="middle" font-family="${escapeXml(fontFamily)}" font-size="${laneFontSize}" fill="#374151">${escapeXml(label)}</text>`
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

      // 裁切後的條帶圖片
      parts.push(
        `<image x="${leftPad}" y="${y}" width="${stripW}" height="${stripH}" preserveAspectRatio="none" href="${strip.dataUrl}"/>`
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
   * 將 SVG 字串轉存為高解析度 PNG Blob (預設 4x ≈ 300+ DPI)
   */
  function svgToPngBlob(svgString, width, height, scale = 4) {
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
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error("PNG 產生失敗"));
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
    cropBlotStripDataUrl,
    buildLayoutSvg,
    svgToPngBlob,
  };
})(window);
