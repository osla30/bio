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
   * 估算膜背景色（取 ROI 上下外緣附近像素的中位數，避免僅取 (0,0) 單一角落像素造成黑邊/色塊；支援旋轉框框）
   */
  function sampleLocalMembraneBg(adjustedCanvas, minX, maxX, minY, maxY, angle = 0) {
    const w = adjustedCanvas.width;
    const h = adjustedCanvas.height;
    const ctx = adjustedCanvas.getContext("2d", { willReadFrequently: true });
    const rs = [];
    const gs = [];
    const bs = [];

    if (Math.abs(Number(angle) || 0) > 1e-4) {
      const cx = ((minX + maxX) / 2) * w;
      const cy = ((minY + maxY) / 2) * h;
      const bw = Math.max(1, (maxX - minX) * w);
      const bh = Math.max(1, (maxY - minY) * h);
      const rad = (Number(angle) * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const steps = Math.max(8, Math.min(48, Math.round(bw / 4)));
      const pts = [];
      let bMinX = w;
      let bMaxX = 0;
      let bMinY = h;
      let bMaxY = 0;
      for (const ly of [-bh / 2 - 2, bh / 2 + 2]) {
        for (let i = 0; i <= steps; i++) {
          const lx = -bw / 2 + (bw * i) / steps;
          const px = Math.round(cx + lx * cos - ly * sin);
          const py = Math.round(cy + lx * sin + ly * cos);
          if (px >= 0 && px < w && py >= 0 && py < h) {
            pts.push([px, py]);
            if (px < bMinX) bMinX = px;
            if (px > bMaxX) bMaxX = px;
            if (py < bMinY) bMinY = py;
            if (py > bMaxY) bMaxY = py;
          }
        }
      }
      if (pts.length && bMaxX >= bMinX && bMaxY >= bMinY) {
        const bwBox = bMaxX - bMinX + 1;
        const bhBox = bMaxY - bMinY + 1;
        const data = ctx.getImageData(bMinX, bMinY, bwBox, bhBox).data;
        for (const [px, py] of pts) {
          const idx = ((py - bMinY) * bwBox + (px - bMinX)) * 4;
          rs.push(data[idx]);
          gs.push(data[idx + 1]);
          bs.push(data[idx + 2]);
        }
      }
    } else {
      const x0 = Math.max(0, Math.floor(minX * w));
      const x1 = Math.min(w, Math.ceil(maxX * w));
      const yTop = Math.max(0, Math.floor(minY * h) - 2);
      const yBot = Math.min(h - 1, Math.ceil(maxY * h) + 1);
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
    }

    if (!rs.length) {
      const p = ctx.getImageData(0, 0, 1, 1).data;
      return `rgb(${p[0]},${p[1]},${p[2]})`;
    }
    return `rgb(${medianNum(rs)},${medianNum(gs)},${medianNum(bs)})`;
  }

  /**
   * 將單一旋轉框框（含左右延展留白 extraL/extraR 與垂直視窗 winH）轉正裁切並繪製到目標區段 [dstX0, dstX0+dstW] × [0, winH]
   */
  function drawRotatedBoxSegment(ctx, adjustedCanvas, pb, extraL, extraR, winH, dstX0, dstW) {
    const cx = pb.x + pb.w / 2;
    const cy = pb.y + pb.h / 2;
    const srcWinW = Math.max(1e-4, pb.w + extraL + extraR);
    ctx.save();
    ctx.beginPath();
    ctx.rect(dstX0, 0, dstW, winH);
    ctx.clip();
    ctx.fillStyle = sampleLocalMembraneBg(
      adjustedCanvas,
      pb.norm.x,
      pb.norm.x + pb.norm.w,
      pb.norm.y,
      pb.norm.y + pb.norm.h,
      pb.angle
    );
    ctx.fillRect(dstX0, 0, dstW, winH);
    ctx.translate(dstX0, 0);
    ctx.scale(dstW / srcWinW, 1);
    ctx.translate(pb.w / 2 + extraL, winH / 2);
    ctx.rotate((-pb.angle * Math.PI) / 180);
    ctx.drawImage(adjustedCanvas, -cx, -cy);
    ctx.restore();
  }

  function getRoiBounds(rois) {
    const valid = Array.isArray(rois) ? rois.filter((r) => r && Number.isFinite(r.x) && Number.isFinite(r.w)) : [];
    if (valid.length) {
      return {
        minX: Math.min(...valid.map((r) => r.x)),
        maxX: Math.max(...valid.map((r) => r.x + r.w)),
        minY: Math.min(...valid.map((r) => r.y)),
        maxY: Math.max(...valid.map((r) => r.y + r.h)),
      };
    }
    return { minX: 0.05, maxX: 0.95, minY: 0.25, maxY: 0.75 };
  }

  function getItemBoxesPixelMetrics(item) {
    const boxes = Array.isArray(item?.boxes)
      ? item.boxes.filter((b) => b && Number.isFinite(b.x) && b.w > 0 && b.h > 0)
      : [];
    if (boxes.length) {
      const totalW = boxes.reduce((s, b) => s + Math.max(1e-4, b.w) * item.width, 0);
      const maxH = boxes.reduce((m, b) => Math.max(m, Math.max(1e-4, b.h) * item.height), 0);
      return { roiWpx: Math.max(1, totalW), roiHpx: Math.max(1, maxH) };
    }
    const { minX, maxX, minY, maxY } = getRoiBounds(item?.rois);
    return {
      roiWpx: Math.max(1, Math.max(1e-4, maxX - minX) * item.width),
      roiHpx: Math.max(1, Math.max(1e-4, maxY - minY) * item.height),
    };
  }

  /**
   * 計算多框自動合併後的統一泳道分隔線比例與拼接交界位置（0..1）
   */
  function computeMergedDividers(boxes, boxLaneCounts) {
    const validBoxes = Array.isArray(boxes) ? boxes.filter((b) => b && Number.isFinite(b.w) && b.w > 0) : [];
    if (!validBoxes.length) return { dividers: null, spliceFracs: [] };
    if (validBoxes.length === 1) {
      const d = Array.isArray(validBoxes[0].dividers) ? validBoxes[0].dividers.slice() : null;
      return { dividers: d, spliceFracs: [] };
    }
    const totalW = validBoxes.reduce((s, b) => s + Math.max(1e-4, b.w), 0);
    const dividers = [];
    const spliceFracs = [];
    let accW = 0;
    for (let k = 0; k < validBoxes.length; k++) {
      const b = validBoxes[k];
      const bw = Math.max(1e-4, b.w);
      const startF = accW / totalW;
      const spanF = bw / totalW;
      const expectedN = Array.isArray(boxLaneCounts) && boxLaneCounts[k] ? boxLaneCounts[k] : (b.dividers?.length || 0) + 1;
      const innerDivs =
        Array.isArray(b.dividers) && b.dividers.length === expectedN - 1
          ? b.dividers
          : Array.from({ length: Math.max(0, expectedN - 1) }, (_, i) => (i + 1) / expectedN);
      for (const d of innerDivs) {
        dividers.push(startF + d * spanF);
      }
      accW += bw;
      if (k < validBoxes.length - 1) {
        const spliceF = accW / totalW;
        dividers.push(spliceF);
        spliceFracs.push(spliceF);
      }
    }
    return { dividers, spliceFracs };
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
      const { roiWpx, roiHpx } = getItemBoxesPixelMetrics(it);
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
      const { roiWpx, roiHpx } = getItemBoxesPixelMetrics(it);
      const reqHpx = roiHpx * (1 + 2 * padYFrac);
      const needSpan = (reqHpx * ar) / roiWpx;
      if (needSpan > idealSpan) idealSpan = needSpan;
    }
    const spanX = Math.min(1.4, idealSpan);
    let maxVerticalOvercrop = 1;
    for (const it of items || []) {
      const { roiWpx, roiHpx } = getItemBoxesPixelMetrics(it);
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
   * 依 ROI 邊界（或多框自動合併）、共用跨度比例與目標長寬比裁切單張條帶，回傳高解析 PNG DataURL
   */
  function cropBlotStripDataUrl(adjustedCanvas, rois, padYPct, aspect, sharedSpanX, boxes = null) {
    const w = adjustedCanvas.width;
    const h = adjustedCanvas.height;
    const parsedPadY = padYPct === "" || padYPct == null ? 5 : Number(padYPct);
    const padYFrac = Math.max(0, Number.isFinite(parsedPadY) ? parsedPadY : 5) / 100;
    const ar = Number.isFinite(aspect) && aspect > 0 ? aspect : 440 / 54;

    const validBoxes = Array.isArray(boxes)
      ? boxes.filter((b) => b && Number.isFinite(b.x) && b.w > 0 && b.h > 0)
      : [];

    if (validBoxes.length > 1) {
      const pixBoxes = validBoxes.map((b) => ({
        x: b.x * w,
        y: b.y * h,
        w: Math.max(1e-4, b.w) * w,
        h: Math.max(1e-4, b.h) * h,
        angle: Number.isFinite(b.angle) ? b.angle : 0,
        norm: b,
      }));
      const totalRoiWpx = pixBoxes.reduce((s, p) => s + p.w, 0);
      const maxRoiHpx = pixBoxes.reduce((m, p) => Math.max(m, p.h), 0);
      const reqHpx = maxRoiHpx * (1 + 2 * padYFrac);
      const spanX =
        Number.isFinite(sharedSpanX) && sharedSpanX >= 1.0
          ? sharedSpanX
          : Math.min(1.4, Math.max(1.08, (reqHpx * ar) / Math.max(1, totalRoiWpx)));
      const padSidePx = ((spanX - 1) / 2) * totalRoiWpx;
      const winW = Math.max(1, Math.round(totalRoiWpx * spanX));
      const winH = Math.max(1, Math.round(winW / ar));

      const cropCanvas = document.createElement("canvas");
      cropCanvas.width = winW;
      cropCanvas.height = winH;
      const ctx = cropCanvas.getContext("2d");

      const totalSrcSpan = totalRoiWpx * spanX;
      let accSrcX = 0;
      for (let k = 0; k < pixBoxes.length; k++) {
        const pb = pixBoxes[k];
        const isFirst = k === 0;
        const isLast = k === pixBoxes.length - 1;
        const extraL = isFirst ? padSidePx : 0;
        const extraR = isLast ? padSidePx : 0;
        const srcWinX = pb.x - extraL;
        const srcWinW = pb.w + extraL + extraR;
        const cy = pb.y + pb.h / 2;
        const srcWinY = cy - winH / 2;

        const dstX0 = isFirst ? 0 : Math.round((accSrcX / totalSrcSpan) * winW);
        accSrcX += srcWinW;
        const dstX1 = isLast ? winW : Math.round((accSrcX / totalSrcSpan) * winW);
        const dstW = Math.max(1, dstX1 - dstX0);

        if (Math.abs(pb.angle) > 1e-4) {
          drawRotatedBoxSegment(ctx, adjustedCanvas, pb, extraL, extraR, winH, dstX0, dstW);
          continue;
        }

        const needsBgFill =
          srcWinX < 0 || srcWinY < 0 || srcWinX + srcWinW > w || srcWinY + winH > h;
        if (needsBgFill) {
          ctx.fillStyle = sampleLocalMembraneBg(
            adjustedCanvas,
            pb.norm.x,
            pb.norm.x + pb.norm.w,
            pb.norm.y,
            pb.norm.y + pb.norm.h
          );
          ctx.fillRect(dstX0, 0, dstW, winH);
        }

        const sx0 = Math.max(0, srcWinX);
        const sy0 = Math.max(0, srcWinY);
        const sx1 = Math.min(w, srcWinX + srcWinW);
        const sy1 = Math.min(h, srcWinY + winH);
        if (sx1 > sx0 && sy1 > sy0) {
          const dx0 = dstX0 + ((sx0 - srcWinX) / srcWinW) * dstW;
          const dw = ((sx1 - sx0) / srcWinW) * dstW;
          const dy0 = sy0 - srcWinY;
          const dh = sy1 - sy0;
          ctx.drawImage(adjustedCanvas, sx0, sy0, sx1 - sx0, sy1 - sy0, dx0, dy0, dw, dh);
        }
      }

      const dataUrl = cropCanvas.toDataURL("image/png");
      cropCanvas.width = 0;
      cropCanvas.height = 0;
      return {
        dataUrl,
        fL: 0.5 - spanX / 2,
        fR: 0.5 + spanX / 2,
      };
    }

    const singleBox = validBoxes.length === 1 ? validBoxes[0] : null;
    const singleAngle = singleBox && Number.isFinite(singleBox.angle) ? singleBox.angle : 0;
    const { minX, maxX, minY, maxY } =
      singleBox
        ? {
            minX: singleBox.x,
            maxX: singleBox.x + singleBox.w,
            minY: singleBox.y,
            maxY: singleBox.y + singleBox.h,
          }
        : getRoiBounds(rois);

    const roiW = Math.max(1e-4, maxX - minX);
    const roiH = Math.max(1e-4, maxY - minY);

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

    if (singleBox && Math.abs(singleAngle) > 1e-4) {
      const padSidePx = ((spanX - 1) / 2) * roiWpx;
      drawRotatedBoxSegment(
        ctx,
        adjustedCanvas,
        {
          x: minX * w,
          y: minY * h,
          w: roiWpx,
          h: roiHpx,
          angle: singleAngle,
          norm: singleBox,
        },
        padSidePx,
        padSidePx,
        winH,
        0,
        winW
      );
      const dataUrl = cropCanvas.toDataURL("image/png");
      cropCanvas.width = 0;
      cropCanvas.height = 0;
      return {
        dataUrl,
        fL: 0.5 - spanX / 2,
        fR: 0.5 + spanX / 2,
      };
    }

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

    const dataUrl = cropCanvas.toDataURL("image/png");
    cropCanvas.width = 0;
    cropCanvas.height = 0;
    return {
      dataUrl,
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
    const showGroupLabels =
      cfg.showGroupLabels !== undefined ? Boolean(cfg.showGroupLabels) : showLaneLabels && groupBrackets;

    const mwFontSize = Math.max(11, fontSize - 1);
    const maxNameW = strips.reduce(
      (m, s) => Math.max(m, measureTextWidth(s.name, fontSize, fontFamily, "600")),
      0
    );
    const maxMwW = showMw
      ? strips.reduce((m, s) => {
          const mwText = String(s.mw || "").trim();
          const mwLabel = mwText ? (/kda/i.test(mwText) ? mwText : `${mwText} kDa`) : "";
          return Math.max(m, measureTextWidth(mwLabel, mwFontSize, fontFamily, "400"));
        }, 0)
      : 0;

    const namePad = Math.max(100, Math.ceil(maxNameW) + 26);
    const mwPad = showMw && maxMwW > 0 ? Math.max(76, Math.ceil(maxMwW) + 22) : 28;
    const leftPad = swapLabels ? mwPad : namePad;
    const rightPad = swapLabels ? namePad : mwPad;

    const hasAnyGroupName = Boolean(
      showGroupLabels && lanes && lanes.some((l) => (l.group || "").trim())
    );
    const hasLaneLabels = Boolean(showLaneLabels && lanes && lanes.length);
    const hasTopHeader = hasAnyGroupName || hasLaneLabels;
    const baseLaneFontSize = Math.max(10, fontSize - 2);

    // 裁切時左右各有 padX，框內比例 f 對應條帶水平位置
    const win =
      cfg.window && Number.isFinite(cfg.window.fL) && cfg.window.fR > cfg.window.fL
        ? cfg.window
        : { fL: -0.04, fR: 1.04 };
    const fracToX = (f) => leftPad + ((f - win.fL) / (win.fR - win.fL)) * stripW;
    const showSpliceLine = Boolean(cfg.showSpliceLine);
    const spliceLineStyle =
      cfg.spliceLineStyle === "black_solid" || cfg.spliceLineStyle === "black_dashed"
        ? cfg.spliceLineStyle
        : "white";
    const spliceFracs = Array.isArray(cfg.spliceFracs) ? cfg.spliceFracs : [];

    // 預先計算泳道邊界、分組區段與全列統一字級（避免同列中短組名很大、長組名縮小造成字體大小不一）
    const groupSegments = [];
    const laneLabelItems = [];
    let uniformGroupFontSize = fontSize;
    let uniformLaneFontSize = baseLaneFontSize;

    if (hasTopHeader && lanes && lanes.length) {
      const n = lanes.length;
      const customDivs = Array.isArray(cfg.dividers) && cfg.dividers.length === n - 1 ? cfg.dividers : null;
      const equalDivs = Array.from({ length: n - 1 }, (_, i) => (i + 1) / n);
      const laneEdges = [0, ...(customDivs || equalDivs), 1].map(fracToX);

      if (hasAnyGroupName) {
        if (groupBrackets) {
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
              if (rawGW > maxAllowedGW) {
                const fitSize = Math.max(8, Number(((fontSize * maxAllowedGW) / rawGW).toFixed(1)));
                if (fitSize < uniformGroupFontSize) uniformGroupFontSize = fitSize;
              }
              groupSegments.push({ gName, gx1, gx2, gMid, drawBracket: true });
            }
            start = end + 1;
          }
        } else {
          for (let i = 0; i < n; i++) {
            const gName = (lanes[i].group || "").trim();
            if (!gName) continue;
            const cellW = Math.max(1, laneEdges[i + 1] - laneEdges[i]);
            const gMid = (laneEdges[i] + laneEdges[i + 1]) / 2;
            const rawGW = measureTextWidth(gName, fontSize, fontFamily, "700");
            const maxAllowedGW = Math.max(12, cellW - 3);
            if (rawGW > maxAllowedGW) {
              const fitSize = Math.max(7.5, Number(((fontSize * maxAllowedGW) / rawGW).toFixed(1)));
              if (fitSize < uniformGroupFontSize) uniformGroupFontSize = fitSize;
            }
            groupSegments.push({ gName, gx1: laneEdges[i], gx2: laneEdges[i + 1], gMid, drawBracket: false });
          }
        }
      }

      if (hasLaneLabels) {
        for (let i = 0; i < n; i++) {
          const cellW = Math.max(1, laneEdges[i + 1] - laneEdges[i]);
          const cx = (laneEdges[i] + laneEdges[i + 1]) / 2;
          const label = lanes[i].name || `L${i + 1}`;
          const rawLW = measureTextWidth(label, baseLaneFontSize, fontFamily, "400");
          const maxAllowedLW = Math.max(12, cellW - 3);
          if (rawLW > maxAllowedLW) {
            const fitSize = Math.max(7.5, Number(((baseLaneFontSize * maxAllowedLW) / rawLW).toFixed(1)));
            if (fitSize < uniformLaneFontSize) uniformLaneFontSize = fitSize;
          }
          laneLabelItems.push({ cx, label });
        }
      }
    }

    const groupTitleY = Math.round(Math.max(14, uniformGroupFontSize * 1.45));
    const bracketLineY = groupTitleY + Math.max(5, Math.round(uniformGroupFontSize * 0.5));
    const labelY = hasAnyGroupName
      ? groupBrackets
        ? bracketLineY + Math.round(uniformLaneFontSize * 1.55)
        : groupTitleY + Math.max(4, Math.round(uniformGroupFontSize * 0.3)) + Math.round(uniformLaneFontSize * 1.4)
      : Math.round(Math.max(14, uniformLaneFontSize * 1.85));
    let topPad = 20;
    if (hasLaneLabels) {
      topPad = labelY + 12;
    } else if (hasAnyGroupName) {
      topPad = groupBrackets ? bracketLineY + 10 : groupTitleY + 12;
    }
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

    // 頂部泳道與分組標籤（全列採用一致字級並對齊泳道中心）
    if (groupSegments.length) {
      for (const seg of groupSegments) {
        parts.push(
          `<text x="${seg.gMid.toFixed(1)}" y="${groupTitleY}" text-anchor="middle" font-family="${escapeXml(fontFamily)}" font-size="${uniformGroupFontSize}" font-weight="700" fill="#111827">${escapeXml(seg.gName)}</text>`
        );
        if (seg.drawBracket) {
          parts.push(
            `<line x1="${seg.gx1.toFixed(1)}" y1="${bracketLineY}" x2="${seg.gx2.toFixed(1)}" y2="${bracketLineY}" stroke="#111827" stroke-width="1.3"/>`
          );
        }
      }
    }

    if (laneLabelItems.length) {
      for (const item of laneLabelItems) {
        parts.push(
          `<text x="${item.cx.toFixed(1)}" y="${labelY}" text-anchor="middle" font-family="${escapeXml(fontFamily)}" font-size="${uniformLaneFontSize}" fill="#374151">${escapeXml(item.label)}</text>`
        );
      }
    }

    // 統一將所有裁切遮罩集中於單一 <defs> 區塊，維持乾淨可編輯的 Illustrator / PPT SVG 結構
    if (strips.length) {
      const clipDefs = strips
        .map((_, idx) => {
          const cy = topPad + idx * (stripH + rowGap);
          return `<clipPath id="stripClip_${idx}"><rect x="${leftPad}" y="${cy}" width="${stripW}" height="${stripH}"/></clipPath>`;
        })
        .join("");
      parts.push(`<defs>${clipDefs}</defs>`);
    }

    // 各蛋白條帶列
    strips.forEach((strip, idx) => {
      const y = topPad + idx * (stripH + rowGap);
      const midY = y + stripH / 2 + fontSize * 0.35;

      const mwText = String(strip.mw || "").trim();
      const mwLabel = mwText ? (/kda/i.test(mwText) ? mwText : `${mwText} kDa`) : "";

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

      // 裁切後的條帶圖片（保持原始長寬比裁切，禁止非等比拉伸失真；匯出 SVG 時保留 xlink:href 相容舊版 Illustrator，預覽時僅輸出 href 以減半記憶體）
      const clipId = `stripClip_${idx}`;
      const includeXlinkHref = cfg.includeXlinkHref !== false;
      const xlinkAttr = includeXlinkHref ? ` xlink:href="${strip.dataUrl}"` : "";
      parts.push(
        `<image x="${leftPad}" y="${y}" width="${stripW}" height="${stripH}" preserveAspectRatio="none" clip-path="url(#${clipId})" href="${strip.dataUrl}"${xlinkAttr}/>`
      );

      // 每條蛋白使用自身的實際多框拼接比例，確保拼接分隔線精準落在該條帶的真實接縫
      const rowSplices = Array.isArray(strip.spliceFracs) ? strip.spliceFracs : spliceFracs;
      if (showSpliceLine && rowSplices.length) {
        const spliceStroke = spliceLineStyle === "white" ? "#ffffff" : "#0f172a";
        const spliceWidth = spliceLineStyle === "white" ? "2.4" : spliceLineStyle === "black_dashed" ? "1.8" : "2";
        const spliceDash = spliceLineStyle === "black_dashed" ? ' stroke-dasharray="4 3"' : "";
        for (const sf of rowSplices) {
          const sx = fracToX(sf);
          parts.push(
            `<line x1="${sx.toFixed(1)}" y1="${y}" x2="${sx.toFixed(1)}" y2="${y + stripH}" stroke="${spliceStroke}" stroke-width="${spliceWidth}"${spliceDash} clip-path="url(#${clipId})"/>`
          );
        }
      }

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
   * 將 SVG 字串轉存為高解析度 PNG Blob（預設 4x 並寫入真實 300 DPI pHYs 中繼資料，
   * 並自動防範超寬/超長版面突破瀏覽器 Canvas 單邊 16384px 或總像素上限）
   */
  function svgToPngBlob(svgString, width, height, scale = 4, dpi = 300) {
    return new Promise((resolve, reject) => {
      const safeW = Math.max(1, Number(width) || 1);
      const safeH = Math.max(1, Number(height) || 1);
      const MAX_DIM = 16000;
      const MAX_AREA = 120000000;
      const maxScaleDim = Math.min(MAX_DIM / safeW, MAX_DIM / safeH);
      const maxScaleArea = Math.sqrt(MAX_AREA / (safeW * safeH));
      // 允許極端超大版面縮放比例低於 1，避免強制拉回 1 導致突破瀏覽器 Canvas 尺寸或記憶體上限
      const effectiveScale = Math.max(0.1, Math.min(scale, maxScaleDim, maxScaleArea));
      const effectiveDpi = Math.max(72, Math.round(dpi * (effectiveScale / scale)));

      const svgBlob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(svgBlob);
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(safeW * effectiveScale));
        canvas.height = Math.max(1, Math.round(safeH * effectiveScale));
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(effectiveScale, effectiveScale);
        ctx.drawImage(img, 0, 0, safeW, safeH);
        URL.revokeObjectURL(url);
        canvas.toBlob(async (blob) => {
          canvas.width = 0;
          canvas.height = 0;
          if (blob) {
            const withDpi = await injectPngDpi(blob, effectiveDpi);
            withDpi.effectiveDpi = effectiveDpi;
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
    computeMergedDividers,
    computeRecommendedStripHeight,
    computeSharedHorizontalSpan,
    cropBlotStripDataUrl,
    buildLayoutSvg,
    svgToPngBlob,
  };
})(window);
