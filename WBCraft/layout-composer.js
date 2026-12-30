/**
 * WBCraft Publication-Grade Figure Layout Composer
 * 依各蛋白條帶的 ROI 區域自動裁切對齊，生成可直接於 Illustrator / PowerPoint 編輯的 SVG
 * 以及 300 DPI 高解析度 PNG。
 */
(function (global) {
  "use strict";

  function _t(key, fallback, params) {
    if (global.WBCraftI18n && typeof global.WBCraftI18n.t === "function") {
      return global.WBCraftI18n.t(key, params, fallback);
    }
    return fallback;
  }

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
    if (Array.isArray(item?.laneDisplayOrder) && item.laneDisplayOrder.length && Array.isArray(item?.rois) && item.rois.length) {
      let totalW = 0;
      let maxH = 0;
      for (const idx of item.laneDisplayOrder) {
        const r = item.rois[idx];
        if (!r || !Number.isFinite(r.w)) continue;
        const hasBoxMeta = Number.isFinite(r.boxW) && r.boxW > 0 && Number.isFinite(r.laneF0) && Number.isFinite(r.laneF1);
        const segW = hasBoxMeta ? Math.max(1e-4, r.laneF1 - r.laneF0) * r.boxW * item.width : Math.max(1e-4, r.w) * item.width;
        const segH = Math.max(1e-4, hasBoxMeta && Number.isFinite(r.boxH) ? r.boxH : r.h) * item.height;
        totalW += segW;
        if (segH > maxH) maxH = segH;
      }
      if (totalW > 0 && maxH > 0) {
        return { roiWpx: Math.max(1, totalW), roiHpx: Math.max(1, maxH) };
      }
    }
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
    // 嚴格貼齊使用者框選的 ROI 左右邊界（baseSpanX = 1.0），不向外多切 8%，徹底杜絕隔壁 Marker 或鄰道殘留
    const baseSpanX = 1.0;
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
    let idealSpan = 1.0;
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
   * 依 ROI 邊界（或多框自動合併、泳道左右裁切且維持原膜連續順序）裁切單張條帶，回傳高解析 PNG DataURL
   */
  function cropBlotStripDataUrl(adjustedCanvas, rois, padYPct, aspect, sharedSpanX, boxes = null, options = {}) {
    const w = adjustedCanvas.width;
    const h = adjustedCanvas.height;
    const parsedPadY = padYPct === "" || padYPct == null ? 5 : Number(padYPct);
    const padYFrac = Math.max(0, Number.isFinite(parsedPadY) ? parsedPadY : 5) / 100;
    const ar = Number.isFinite(aspect) && aspect > 0 ? aspect : 440 / 54;

    const validBoxes = Array.isArray(boxes)
      ? boxes.filter((b) => b && Number.isFinite(b.x) && b.w > 0 && b.h > 0)
      : [];
    const laneDisplayOrder =
      Array.isArray(options?.laneDisplayOrder) && options.laneDisplayOrder.length
        ? options.laneDisplayOrder
        : null;
    const hasCustomLaneOrder = Boolean(
      laneDisplayOrder &&
        Array.isArray(rois) &&
        (laneDisplayOrder.length !== rois.length || laneDisplayOrder.some((idx, pos) => idx !== pos))
    );

    if (hasCustomLaneOrder && Array.isArray(rois) && rois.length) {
      const order = laneDisplayOrder.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < rois.length && rois[idx]);
      if (order.length) {
        const laneSegs = order.map((origIdx) => {
          const r = rois[origIdx];
          const angle = Number.isFinite(r.angle) ? r.angle : 0;
          const hasBoxMeta = Number.isFinite(r.boxCx) && Number.isFinite(r.boxW) && r.boxW > 0;
          const bwPx = (hasBoxMeta ? r.boxW : r.w) * w;
          const bhPx = (hasBoxMeta ? r.boxH : r.h) * h;
          const f0 = hasBoxMeta && Number.isFinite(r.laneF0) ? r.laneF0 : 0;
          const f1 = hasBoxMeta && Number.isFinite(r.laneF1) ? r.laneF1 : 1;
          const segW = Math.max(1, (f1 - f0) * bwPx);
          const segH = Math.max(1, bhPx);
          const bxC = (hasBoxMeta ? r.boxCx : r.x + r.w / 2) * w;
          const byC = (hasBoxMeta ? r.boxCy : r.y + r.h / 2) * h;
          const rad = (angle * Math.PI) / 180;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          const lxMid = ((f0 + f1) / 2 - 0.5) * bwPx;
          // 嚴格保持原始垂直位置，避免未標示之逐道垂直拉平修圖風險
          const cx = bxC + lxMid * cos;
          const cy = byC + lxMid * sin;
          return { origIdx, r, angle, cx, cy, segW, segH };
        });

        const totalRoiWpx = laneSegs.reduce((s, l) => s + l.segW, 0);
        const maxRoiHpx = laneSegs.reduce((m, l) => Math.max(m, l.segH), 0);
        const reqHpx = maxRoiHpx * (1 + 2 * padYFrac);
        const spanX =
          Number.isFinite(sharedSpanX) && sharedSpanX >= 1.0
            ? sharedSpanX
            : Math.min(1.4, Math.max(1.0, (reqHpx * ar) / Math.max(1, totalRoiWpx)));
        const padSidePx = Math.max(0, ((spanX - 1) / 2) * totalRoiWpx);
        const winW = Math.max(1, Math.round(totalRoiWpx * spanX));
        const winH = Math.max(1, Math.round(winW / ar));
        const totalSrcSpan = totalRoiWpx * spanX;

        const cropCanvas = document.createElement("canvas");
        cropCanvas.width = winW;
        cropCanvas.height = winH;
        const ctx = cropCanvas.getContext("2d");

        let accSrcX = 0;
        let accCoreW = 0;
        const spliceFracs = [];
        const customDividers = [];

        for (let k = 0; k < laneSegs.length; k++) {
          const seg = laneSegs[k];
          const isFirst = k === 0;
          const isLast = k === laneSegs.length - 1;
          const slotExtraL = isFirst ? padSidePx : 0;
          const slotExtraR = isLast ? padSidePx : 0;
          const srcWinW = seg.segW + slotExtraL + slotExtraR;
          const dstX0 = isFirst ? 0 : Math.round((accSrcX / totalSrcSpan) * winW);
          accSrcX += srcWinW;
          const dstX1 = isLast ? winW : Math.round((accSrcX / totalSrcSpan) * winW);
          const dstW = Math.max(1, dstX1 - dstX0);

          // 嚴格裁切於各泳道 ROI 左右邊界內，絕不向外取樣隔壁泳道或 Marker；若因手動寬高比需補邊則僅填膜背景色
          const padLeftDst = slotExtraL > 0 ? Math.min(dstW - 1, Math.round((slotExtraL / srcWinW) * dstW)) : 0;
          const padRightDst = slotExtraR > 0 ? Math.min(dstW - padLeftDst - 1, Math.round((slotExtraR / srcWinW) * dstW)) : 0;
          const segDstX0 = dstX0 + padLeftDst;
          const segDstW = Math.max(1, dstW - padLeftDst - padRightDst);

          if (padLeftDst > 0 || padRightDst > 0) {
            ctx.fillStyle = sampleLocalMembraneBg(
              adjustedCanvas,
              seg.r.x,
              seg.r.x + seg.r.w,
              seg.r.y,
              seg.r.y + seg.r.h,
              seg.angle
            );
            if (padLeftDst > 0) ctx.fillRect(dstX0, 0, padLeftDst, winH);
            if (padRightDst > 0) ctx.fillRect(segDstX0 + segDstW, 0, dstX1 - (segDstX0 + segDstW), winH);
          }

          drawRotatedBoxSegment(
            ctx,
            adjustedCanvas,
            {
              x: seg.cx - seg.segW / 2,
              y: seg.cy - seg.segH / 2,
              w: seg.segW,
              h: seg.segH,
              angle: seg.angle,
              norm: { x: seg.r.x, y: seg.r.y, w: seg.r.w, h: seg.r.h },
            },
            0,
            0,
            winH,
            segDstX0,
            segDstW
          );

          accCoreW += seg.segW;
          if (k < laneSegs.length - 1) {
            const frac = accCoreW / totalRoiWpx;
            customDividers.push(frac);
            const nextSeg = laneSegs[k + 1];
            const isNonContiguous = nextSeg.origIdx !== seg.origIdx + 1;
            const isCrossBox =
              Number.isInteger(seg.r.boxIdx) &&
              Number.isInteger(nextSeg.r.boxIdx) &&
              nextSeg.r.boxIdx !== seg.r.boxIdx;
            if (isNonContiguous || isCrossBox) {
              spliceFracs.push(frac);
            }
          }
        }

        const dataUrl = cropCanvas.toDataURL("image/png");
        cropCanvas.width = 0;
        cropCanvas.height = 0;
        return {
          dataUrl,
          fL: 0.5 - spanX / 2,
          fR: 0.5 + spanX / 2,
          dividers: customDividers,
          spliceFracs,
        };
      }
    }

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
          : Math.min(1.4, Math.max(1.0, (reqHpx * ar) / Math.max(1, totalRoiWpx)));
      const padSidePx = Math.max(0, ((spanX - 1) / 2) * totalRoiWpx);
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
        const slotExtraL = isFirst ? padSidePx : 0;
        const slotExtraR = isLast ? padSidePx : 0;
        const srcWinW = pb.w + slotExtraL + slotExtraR;
        const cy = pb.y + pb.h / 2;
        const srcWinY = cy - winH / 2;

        const dstX0 = isFirst ? 0 : Math.round((accSrcX / totalSrcSpan) * winW);
        accSrcX += srcWinW;
        const dstX1 = isLast ? winW : Math.round((accSrcX / totalSrcSpan) * winW);
        const dstW = Math.max(1, dstX1 - dstX0);

        // 嚴格裁切於各框 ROI 左右邊界內，絕不向外延伸帶入框外 Marker；若因手動寬高比需補邊僅填局部膜背景色
        const padLeftDst = slotExtraL > 0 ? Math.min(dstW - 1, Math.round((slotExtraL / srcWinW) * dstW)) : 0;
        const padRightDst = slotExtraR > 0 ? Math.min(dstW - padLeftDst - 1, Math.round((slotExtraR / srcWinW) * dstW)) : 0;
        const segDstX0 = dstX0 + padLeftDst;
        const segDstW = Math.max(1, dstW - padLeftDst - padRightDst);

        if (padLeftDst > 0 || padRightDst > 0) {
          ctx.fillStyle = sampleLocalMembraneBg(
            adjustedCanvas,
            pb.norm.x,
            pb.norm.x + pb.norm.w,
            pb.norm.y,
            pb.norm.y + pb.norm.h,
            pb.angle
          );
          if (padLeftDst > 0) ctx.fillRect(dstX0, 0, padLeftDst, winH);
          if (padRightDst > 0) ctx.fillRect(segDstX0 + segDstW, 0, dstX1 - (segDstX0 + segDstW), winH);
        }

        if (Math.abs(pb.angle) > 1e-4) {
          drawRotatedBoxSegment(ctx, adjustedCanvas, pb, 0, 0, winH, segDstX0, segDstW);
          continue;
        }

        const needsBgFill =
          pb.x < 0 || srcWinY < 0 || pb.x + pb.w > w || srcWinY + winH > h;
        if (needsBgFill) {
          ctx.fillStyle = sampleLocalMembraneBg(
            adjustedCanvas,
            pb.norm.x,
            pb.norm.x + pb.norm.w,
            pb.norm.y,
            pb.norm.y + pb.norm.h
          );
          ctx.fillRect(segDstX0, 0, segDstW, winH);
        }

        const sx0 = Math.max(0, pb.x);
        const sy0 = Math.max(0, srcWinY);
        const sx1 = Math.min(w, pb.x + pb.w);
        const sy1 = Math.min(h, srcWinY + winH);
        if (sx1 > sx0 && sy1 > sy0) {
          const dx0 = segDstX0 + ((sx0 - pb.x) / pb.w) * segDstW;
          const dw = ((sx1 - sx0) / pb.w) * segDstW;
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
        : Math.min(1.4, Math.max(1.0, (reqHpx * ar) / Math.max(1, roiWpx)));

    const winW = Math.max(1, Math.round(roiWpx * spanX));
    const winH = Math.max(1, Math.round(winW / ar));
    const roiX0 = minX * w;
    const roiX1 = maxX * w;
    const cy = ((minY + maxY) / 2) * h;
    const winY = Math.round(cy - winH / 2);

    const cropCanvas = document.createElement("canvas");
    cropCanvas.width = winW;
    cropCanvas.height = winH;
    const ctx = cropCanvas.getContext("2d");

    // 單框模式亦嚴格限定水平只取樣 ROI 框內像素（絕不向外延伸拉入旁邊的 Loading Marker），
    // 若因手動調整寬高比使 spanX > 1，多出的左右補邊僅以局部膜背景色填補
    const padSidePx = Math.max(0, ((spanX - 1) / 2) * roiWpx);
    const padLeftDst = padSidePx > 0 ? Math.min(Math.floor((winW - 1) / 2), Math.round((padSidePx / (roiWpx * spanX)) * winW)) : 0;
    const padRightDst = padLeftDst;
    const segDstX0 = padLeftDst;
    const segDstW = Math.max(1, winW - padLeftDst - padRightDst);

    if (singleBox && Math.abs(singleAngle) > 1e-4) {
      if (padLeftDst > 0 || padRightDst > 0) {
        ctx.fillStyle = sampleLocalMembraneBg(adjustedCanvas, minX, maxX, minY, maxY, singleAngle);
        ctx.fillRect(0, 0, winW, winH);
      }
      drawRotatedBoxSegment(
        ctx,
        adjustedCanvas,
        {
          x: roiX0,
          y: minY * h,
          w: roiWpx,
          h: roiHpx,
          angle: singleAngle,
          norm: singleBox,
        },
        0,
        0,
        winH,
        segDstX0,
        segDstW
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

    const needsBgFill =
      padLeftDst > 0 || padRightDst > 0 || roiX0 < 0 || winY < 0 || roiX1 > w || winY + winH > h;
    if (needsBgFill) {
      ctx.fillStyle = sampleLocalMembraneBg(adjustedCanvas, minX, maxX, minY, maxY);
      ctx.fillRect(0, 0, winW, winH);
    }
    const ix0 = Math.max(0, roiX0);
    const iy0 = Math.max(0, winY);
    const ix1 = Math.min(w, roiX1);
    const iy1 = Math.min(h, winY + winH);
    if (ix1 > ix0 && iy1 > iy0) {
      const dx0 = segDstX0 + ((ix0 - roiX0) / roiWpx) * segDstW;
      const dw = ((ix1 - ix0) / roiWpx) * segDstW;
      ctx.drawImage(adjustedCanvas, ix0, iy0, ix1 - ix0, iy1 - iy0, dx0, iy0 - winY, dw, iy1 - iy0);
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

    const treatmentRows = Array.isArray(cfg.treatmentRows)
      ? cfg.treatmentRows.filter(
          (tr) =>
            tr &&
            (String(tr.label || "").trim() ||
              (Array.isArray(tr.values) && tr.values.some((v) => String(v || "").trim())))
        )
      : [];
    const maxTreatmentLabelW = treatmentRows.reduce(
      (m, tr) => Math.max(m, measureTextWidth(tr.label || "", Math.max(10, fontSize - 1), fontFamily, "600")),
      0
    );

    const namePad = Math.max(100, Math.ceil(Math.max(maxNameW, maxTreatmentLabelW)) + 26);
    const mwPad = showMw && maxMwW > 0 ? Math.max(76, Math.ceil(maxMwW) + 22) : 28;
    const leftPad = swapLabels
      ? Math.max(mwPad, maxTreatmentLabelW > 0 ? Math.ceil(maxTreatmentLabelW) + 24 : 0)
      : namePad;
    const rightPad = swapLabels ? namePad : mwPad;

    const hasAnyGroupName = Boolean(
      showGroupLabels && lanes && lanes.some((l) => (l.group || "").trim())
    );
    const hasLaneLabels = Boolean(showLaneLabels && lanes && lanes.length);
    const hasTreatmentMatrix = treatmentRows.length > 0 && lanes && lanes.length > 0;
    const hasTopHeader = hasAnyGroupName || hasLaneLabels || hasTreatmentMatrix;
    const baseLaneFontSize = Math.max(10, fontSize - 2);

    // 裁切時左右各有 padX，框內比例 f 對應條帶水平位置
    const win =
      cfg.window && Number.isFinite(cfg.window.fL) && cfg.window.fR > cfg.window.fL
        ? cfg.window
        : { fL: 0, fR: 1 };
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
    const laneCenters = [];
    let uniformGroupFontSize = fontSize;
    let uniformLaneFontSize = baseLaneFontSize;

    if (hasTopHeader && lanes && lanes.length) {
      const n = lanes.length;
      const customDivs = Array.isArray(cfg.dividers) && cfg.dividers.length === n - 1 ? cfg.dividers : null;
      const equalDivs = Array.from({ length: n - 1 }, (_, i) => (i + 1) / n);
      const laneEdges = [0, ...(customDivs || equalDivs), 1].map(fracToX);
      for (let i = 0; i < n; i++) {
        laneCenters.push((laneEdges[i] + laneEdges[i + 1]) / 2);
      }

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
    const treatmentRowH = Math.max(18, Math.round(fontSize * 1.42));
    const treatmentStartY = hasAnyGroupName || hasLaneLabels ? topPad + 6 : 22;
    if (hasTreatmentMatrix) {
      topPad = treatmentStartY + treatmentRows.length * treatmentRowH + 6;
    }
    const bottomPad = 20;

    const totalW = leftPad + stripW + rightPad;
    const stripHeights = strips.map((s) => {
      const h = Number(s?.stripHeight);
      return Number.isFinite(h) && h >= 16 ? Math.round(h) : stripH;
    });
    const stripYs = [];
    let accY = topPad;
    for (let i = 0; i < stripHeights.length; i++) {
      stripYs.push(accY);
      accY += stripHeights[i] + (i < stripHeights.length - 1 ? rowGap : 0);
    }
    const contentH = strips.length ? accY - topPad : 80;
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

    // 多列 + / − 處理條件矩陣表頭（經典 Nature / Cell Western Blot 條件對照列）
    if (hasTreatmentMatrix && laneCenters.length) {
      const trFontSize = Math.max(10, fontSize - 1);
      treatmentRows.forEach((tr, rIdx) => {
        const ty = treatmentStartY + rIdx * treatmentRowH + trFontSize * 0.78;
        const lbl = String(tr.label || "").trim();
        if (lbl) {
          parts.push(
            `<text x="${leftPad - 12}" y="${ty.toFixed(1)}" text-anchor="end" font-family="${escapeXml(fontFamily)}" font-size="${trFontSize}" font-weight="600" fill="#111827">${escapeXml(lbl)}</text>`
          );
        }
        const vals = Array.isArray(tr.values) ? tr.values : [];
        for (let i = 0; i < laneCenters.length; i++) {
          const cellVal = String(vals[i] ?? "−").trim() || "−";
          const isSymbol = cellVal === "+" || cellVal === "-" || cellVal === "−";
          const displayVal = cellVal === "-" ? "−" : cellVal;
          parts.push(
            `<text x="${laneCenters[i].toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="middle" font-family="${escapeXml(fontFamily)}" font-size="${isSymbol ? trFontSize + 1 : Math.max(9.5, trFontSize - 1)}" font-weight="${cellVal === "+" ? "700" : "500"}" fill="#111827">${escapeXml(displayVal)}</text>`
          );
        }
      });
    }

    // 統一將所有裁切遮罩集中於單一 <defs> 區塊，維持乾淨可編輯的 Illustrator / PPT SVG 結構
    if (strips.length) {
      const clipDefs = strips
        .map((_, idx) => {
          const cy = stripYs[idx];
          const ch = stripHeights[idx];
          return `<clipPath id="stripClip_${idx}"><rect x="${leftPad}" y="${cy}" width="${stripW}" height="${ch}"/></clipPath>`;
        })
        .join("");
      parts.push(`<defs>${clipDefs}</defs>`);
    }

    // 各蛋白條帶列
    strips.forEach((strip, idx) => {
      const y = stripYs[idx];
      const rowH = stripHeights[idx];
      const midY = y + rowH / 2 + fontSize * 0.35;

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
        `<image x="${leftPad}" y="${y}" width="${stripW}" height="${rowH}" preserveAspectRatio="none" clip-path="url(#${clipId})" href="${strip.dataUrl}"${xlinkAttr}/>`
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
            `<line x1="${sx.toFixed(1)}" y1="${y}" x2="${sx.toFixed(1)}" y2="${y + rowH}" stroke="${spliceStroke}" stroke-width="${spliceWidth}"${spliceDash} clip-path="url(#${clipId})"/>`
          );
        }
      }

      if (showBorder) {
        parts.push(
          `<rect x="${leftPad}" y="${y}" width="${stripW}" height="${rowH}" fill="none" stroke="#111827" stroke-width="${borderWidth.toFixed(1)}"/>`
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
            reject(new Error(_t("err.pngGenFail", "PNG 產生失敗")));
          }
        }, "image/png");
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(_t("err.svgToPngFail", "SVG 轉換 PNG 失敗")));
      };
      img.src = url;
    });
  }

  /**
   * 期刊投稿用「未裁切原始全膜附圖（Uncropped Source Blots）」SVG 產生器
   * 符合 Nature / Cell / JBC / eLife / PLOS / MDPI 規範：
   * 呈現完整未裁切原膜，以紅虛線框精確標示主圖裁切區（含多框與旋轉框）、泳道編號、分子量與定量中繼資料
   */
  function buildUncroppedBlotsSvg(items, options = {}) {
    const safeItems = Array.isArray(items) ? items.filter((it) => it && it.dataUrl) : [];
    const groupTitle = options.groupTitle || "Uncropped Original Western Blots (Source Data)";
    const cols = Math.max(1, Math.min(2, Number(options.columns) || (safeItems.length > 2 ? 2 : 1)));
    const cardW = cols === 2 ? 480 : 680;
    const padX = 28;
    const padY = 24;
    const colGap = 24;
    const rowGap = 24;
    const headerH = 62;
    const cardHeaderH = 38;
    const cardFooterH = 38;
    const imgMaxH = cols === 2 ? 320 : 420;
    const imgPad = 14;

    const cards = safeItems.map((it) => {
      const iw = Math.max(1, Number(it.width) || 400);
      const ih = Math.max(1, Number(it.height) || 260);
      const innerMaxW = cardW - imgPad * 2;
      const scale = Math.min(innerMaxW / iw, imgMaxH / ih);
      const dispW = Math.max(80, Math.round(iw * scale));
      const dispH = Math.max(60, Math.round(ih * scale));
      const cardH = cardHeaderH + imgPad + dispH + imgPad + cardFooterH;
      return { ...it, dispW, dispH, cardH };
    });

    const rows = [];
    for (let i = 0; i < cards.length; i += cols) {
      const rowCards = cards.slice(i, i + cols);
      const maxH = rowCards.reduce((m, c) => Math.max(m, c.cardH), 160);
      rows.push({ cards: rowCards, height: maxH });
    }

    const totalW = padX * 2 + cols * cardW + (cols - 1) * colGap;
    const totalH = headerH + padY + rows.reduce((s, r) => s + r.height + rowGap, 0) + 28;
    const includeXlinkHref = options.includeXlinkHref !== false;

    const parts = [];
    parts.push(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">`
    );
    parts.push(`<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="#ffffff"/>`);
    parts.push(
      `<text x="${padX}" y="30" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="16" font-weight="700" fill="#0f172a">${escapeXml(groupTitle)}</text>`
    );
    const anyDisplayAdj = Boolean(options.isAdjustedMode && safeItems.some((it) => it.hasDisplayAdjustment));
    const subtitleTxt = anyDisplayAdj
      ? "Red dashed boxes indicate the cropped regions shown in the main figure. Uniform whole-membrane display adjustments are disclosed per panel."
      : "Red dashed boxes indicate the cropped regions shown in the main figure. Unadjusted original uncropped membranes exported by WBCraft.";
    parts.push(
      `<text x="${padX}" y="49" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="11" fill="#475569">${escapeXml(subtitleTxt)}</text>`
    );
    parts.push(`<line x1="${padX}" y1="${headerH - 4}" x2="${totalW - padX}" y2="${headerH - 4}" stroke="#cbd5e1" stroke-width="1"/>`);

    let curY = headerH + padY;
    rows.forEach((row) => {
      row.cards.forEach((card, cIdx) => {
        const cx = padX + cIdx * (cardW + colGap);
        const cy = curY;
        const ch = row.height;
        parts.push(`<rect x="${cx}" y="${cy}" width="${cardW}" height="${ch}" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1" rx="6"/>`);
        const mwLabel = card.mw ? (/kda/i.test(String(card.mw)) ? String(card.mw) : `${card.mw} kDa`) : "";
        const isHiddenInMain = Boolean(card.hiddenInMainFigure);
        const baseRoleLabel =
          card.role === "total_protein"
            ? "[Total Protein / TPN]"
            : card.role === "reference"
              ? "[Loading Control]"
              : "";
        const roleLabel = isHiddenInMain
          ? `${baseRoleLabel ? `${baseRoleLabel} ` : ""}[Not shown in main figure]`
          : baseRoleLabel;
        const roleColor = isHiddenInMain ? "#64748b" : card.role === "total_protein" ? "#6d28d9" : "#0f766e";
        parts.push(
          `<text x="${cx + 12}" y="${cy + 24}" font-family="Arial, 'Microsoft JhengHei', sans-serif" font-size="13" font-weight="700" fill="#0f172a">${escapeXml(card.name || "Untitled")}${mwLabel ? ` (${escapeXml(mwLabel)})` : ""}</text>`
        );
        if (roleLabel) {
          parts.push(
            `<text x="${cx + cardW - 12}" y="${cy + 24}" text-anchor="end" font-family="Arial, sans-serif" font-size="10.5" font-weight="600" fill="${roleColor}">${escapeXml(roleLabel)}</text>`
          );
        }

        const imgX = cx + Math.round((cardW - card.dispW) / 2);
        const imgY = cy + cardHeaderH + imgPad;
        const xlinkAttr = includeXlinkHref ? ` xlink:href="${card.dataUrl}"` : "";
        parts.push(`<rect x="${imgX - 1}" y="${imgY - 1}" width="${card.dispW + 2}" height="${card.dispH + 2}" fill="#ffffff" stroke="#94a3b8" stroke-width="1"/>`);
        parts.push(`<image x="${imgX}" y="${imgY}" width="${card.dispW}" height="${card.dispH}" preserveAspectRatio="none" href="${card.dataUrl}"${xlinkAttr}/>`);

        const boxes = Array.isArray(card.stripBoxes) ? card.stripBoxes : [];
        const laneCounts = Array.isArray(card.boxLaneCounts) ? card.boxLaneCounts : [];
        const totalLanes = Math.max(
          Number(card.totalLaneCount) || 0,
          Array.isArray(card.lanes) ? card.lanes.length : 0,
          laneCounts.reduce((s, c) => s + (Number(c) || 0), 0)
        );
        const hasVisRange = Boolean(
          card.visibleLaneRange &&
            Number.isInteger(card.visibleLaneRange.start) &&
            Number.isInteger(card.visibleLaneRange.end) &&
            card.visibleLaneRange.end >= card.visibleLaneRange.start
        );
        const visStart = hasVisRange ? card.visibleLaneRange.start : 0;
        const visEnd = hasVisRange ? card.visibleLaneRange.end : Math.max(0, totalLanes - 1);
        const isTrimmedLanes = Boolean(hasVisRange && totalLanes > 0 && (visStart > 0 || visEnd < totalLanes - 1));

        let laneCursor = 0;
        boxes.forEach((box, bIdx) => {
          const bLanes = laneCounts[bIdx] || (box?.dividers?.length || 0) + 1;
          if (!box || !Number.isFinite(box.x)) {
            laneCursor += bLanes;
            return;
          }
          const boxStartGlobal = laneCursor;
          const boxEndGlobal = laneCursor + bLanes - 1;
          const clippedStartGlobal = Math.max(boxStartGlobal, visStart);
          const clippedEndGlobal = Math.min(boxEndGlobal, visEnd);
          if (clippedStartGlobal > clippedEndGlobal) {
            laneCursor += bLanes;
            return;
          }

          const bx = imgX + box.x * card.dispW;
          const by = imgY + box.y * card.dispH;
          const bw = box.w * card.dispW;
          const bh = box.h * card.dispH;
          const angle = Number.isFinite(box.angle) ? box.angle : 0;
          const bcx = bx + bw / 2;
          const bcy = by + bh / 2;
          const tf = Math.abs(angle) > 1e-4 ? ` transform="rotate(${angle.toFixed(2)} ${bcx.toFixed(1)} ${bcy.toFixed(1)})"` : "";

          const rawDivs = Array.isArray(box.dividers) && box.dividers.length === bLanes - 1
            ? box.dividers
            : Array.from({ length: Math.max(0, bLanes - 1) }, (_, i) => (i + 1) / bLanes);
          const edges = [0, ...rawDivs, 1];
          const localVisStart = clippedStartGlobal - boxStartGlobal;
          const localVisEnd = clippedEndGlobal - boxStartGlobal;
          const f0 = edges[localVisStart] ?? 0;
          const f1 = edges[localVisEnd + 1] ?? 1;
          const cropBx = bx + f0 * bw;
          const cropBw = Math.max(1, (f1 - f0) * bw);

          const boxStroke = isHiddenInMain ? "#64748b" : "#dc2626";
          const boxFill = isHiddenInMain ? "rgba(100,116,139,0.06)" : "rgba(220,38,38,0.06)";
          parts.push(`<g${tf}>`);
          parts.push(
            `<rect x="${cropBx.toFixed(1)}" y="${by.toFixed(1)}" width="${cropBw.toFixed(1)}" height="${bh.toFixed(1)}" fill="${boxFill}" stroke="${boxStroke}" stroke-width="1.8" stroke-dasharray="5 3"/>`
          );
          for (let li = localVisStart; li <= localVisEnd; li++) {
            const lx = bx + ((edges[li] + edges[li + 1]) / 2) * bw;
            const laneNum = laneCursor + li + 1;
            const lName = card.lanes?.[laneCursor + li]?.name || `${laneNum}`;
            parts.push(
              `<text x="${lx.toFixed(1)}" y="${Math.max(imgY + 9, by - 4).toFixed(1)}" text-anchor="middle" font-family="Arial, sans-serif" font-size="9" font-weight="700" fill="${boxStroke}">${escapeXml(lName)}</text>`
            );
          }
          parts.push(`</g>`);
          laneCursor += bLanes;
        });

        const origW = Number(card.origWidth) || card.width;
        const origH = Number(card.origHeight) || card.height;
        const laneRangeMeta = isTrimmedLanes ? ` · Main Fig Lanes #${visStart + 1}–#${visEnd + 1}/${totalLanes}` : "";
        const metaTxt = `${origW}×${origH} px · ${card.bitDepth || 8}-bit · BG: ${card.bgMode || "profile_baseline"}${laneRangeMeta}`;
        const dispTxt = card.displayDisclosure || "Display: Unadjusted original";
        parts.push(
          `<text x="${cx + 12}" y="${cy + ch - 21}" font-family="ui-monospace, Consolas, monospace" font-size="9.5" fill="#64748b">${escapeXml(metaTxt)}</text>`
        );
        parts.push(
          `<text x="${cx + 12}" y="${cy + ch - 8}" font-family="ui-monospace, Consolas, monospace" font-size="9" fill="${card.hasDisplayAdjustment ? "#b45309" : "#0f766e"}">${escapeXml(dispTxt)}</text>`
        );
      });
      curY += row.height + rowGap;
    });

    parts.push(`</svg>`);
    return { svg: parts.join("\n"), width: totalW, height: totalH };
  }

  /**
   * 產生可一鍵列印 / 另存 PDF 的期刊未裁切原膜附圖 HTML 文件
   */
  function buildUncroppedReportHtml(items, options = {}) {
    const svgObj = buildUncroppedBlotsSvg(items, { ...options, columns: 1, includeXlinkHref: true });
    const title = escapeXml(options.groupTitle || "Uncropped Original Blots");
    const docLang = global.WBCraftI18n ? global.WBCraftI18n.getLang() : "zh-TW";
    const descTxt = escapeXml(_t("uncropped.reportToolbarDesc", "期刊投稿未裁切原膜附圖（紅虛線標示主圖裁切區）"));
    const printBtnTxt = escapeXml(_t("uncropped.reportPrintBtn", "列印 / 另存為 PDF"));
    return `<!doctype html>
<html lang="${docLang}">
<head>
<meta charset="utf-8">
<title>${title} — Source Data</title>
<style>
  body { margin: 0; padding: 24px; background: #f1f5f9; font-family: Arial, 'Microsoft JhengHei', sans-serif; color: #0f172a; }
  .toolbar { max-width: 780px; margin: 0 auto 16px; display: flex; justify-content: space-between; align-items: center; background: #fff; padding: 12px 16px; border-radius: 10px; box-shadow: 0 1px 4px rgba(15,23,42,.08); }
  .btn { background: #0f766e; color: #fff; border: 0; padding: 8px 16px; border-radius: 7px; font-weight: 600; cursor: pointer; font-size: 13px; }
  .sheet { max-width: 780px; margin: 0 auto; background: #fff; padding: 16px; border-radius: 10px; box-shadow: 0 2px 10px rgba(15,23,42,.08); text-align: center; }
  .sheet svg { max-width: 100%; height: auto; }
  @media print {
    body { background: #fff; padding: 0; }
    .toolbar { display: none; }
    .sheet { box-shadow: none; padding: 0; max-width: none; }
  }
</style>
</head>
<body>
  <div class="toolbar">
    <div><b>${title}</b> — ${descTxt}</div>
    <button class="btn" onclick="window.print()">${printBtnTxt}</button>
  </div>
  <div class="sheet">${svgObj.svg}</div>
</body>
</html>`;
  }

  global.BlotLayout = {
    computeMergedDividers,
    computeRecommendedStripHeight,
    computeSharedHorizontalSpan,
    cropBlotStripDataUrl,
    buildLayoutSvg,
    buildUncroppedBlotsSvg,
    buildUncroppedReportHtml,
    svgToPngBlob,
  };
})(window);
