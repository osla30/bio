/**
 * WBCraft Main Application Controller
 * 純靜態前端 Western Blot 灰階分析、論文排版與統計工作站
 */
(function () {
  "use strict";

  const VIEW_TITLES = {
    analysis: "條帶分析與定量",
    layout: "條帶排版編輯",
    stats: "條帶統計繪圖",
  };

  function releaseCanvasMemory(canvas) {
    if (!canvas) return;
    try {
      canvas.width = 0;
      canvas.height = 0;
    } catch {}
  }

  function createLruCache(maxSize, onEvict = null) {
    const map = new Map();
    const evictEntry = (val, key) => {
      if (typeof onEvict === "function" && val !== undefined) {
        try {
          onEvict(val, key);
        } catch {}
      }
    };
    return {
      get(key) {
        if (!map.has(key)) return undefined;
        const val = map.get(key);
        map.delete(key);
        map.set(key, val);
        return val;
      },
      set(key, val) {
        if (map.has(key)) {
          const prev = map.get(key);
          map.delete(key);
          if (prev !== val) evictEntry(prev, key);
        }
        map.set(key, val);
        while (map.size > maxSize) {
          const oldestKey = map.keys().next().value;
          const oldestVal = map.get(oldestKey);
          map.delete(oldestKey);
          evictEntry(oldestVal, oldestKey);
        }
      },
      has(key) {
        return map.has(key);
      },
      delete(key) {
        if (!map.has(key)) return false;
        const val = map.get(key);
        map.delete(key);
        evictEntry(val, key);
        return true;
      },
      clear() {
        for (const [k, v] of map.entries()) {
          evictEntry(v, k);
        }
        map.clear();
      },
      get size() {
        return map.size;
      },
    };
  }

  let state = null;
  let activeView = "analysis";
  // 有界 LRU 快取：僅常駐最近使用的數張全尺寸影像與離屏 Canvas，淘汰時主動歸零畫布並釋放 ObjectURL
  let imageCache = createLruCache(6, (entry) => {
    if (entry?.objectUrl) {
      try { URL.revokeObjectURL(entry.objectUrl); } catch {}
    }
    if (entry?.img) {
      try { entry.img.src = ""; } catch {}
    }
  }); // blotId -> { img, objectUrl }
  let adjustedCache = createLruCache(4, (entry) => {
    releaseCanvasMemory(entry?.canvas);
  }); // blotId -> { key, canvas } (視覺預覽/排版用)
  let rawGeoCache = createLruCache(3, (entry) => {
    releaseCanvasMemory(entry?.canvas);
  }); // blotId -> { key, canvas, raw16Info } (期刊級原圖定量用)
  let raw16Cache = createLruCache(3); // raw16AssetKey -> Uint16Array (按需載入 16-bit 原始像素)
  let layoutStripCache = createLruCache(64); // stripCacheKey -> cropped PNG dataUrl (排版裁切快取)
  let lastLayoutSvg = null;
  let lastLayoutSvgArgs = null;
  let lastStatsSvg = null;
  let lastStatsExportData = null;
  let autoSwitchedFromMethod = null;
  let saveTimer = null;
  let rotateQuantTimer = null;
  let pendingRotateQuant = null;
  let rotateFlushPromise = null;
  let visualRafId = 0;
  let quantRafId = 0;
  let layoutRafId = 0;
  let laneMetaRafId = 0;
  let dragRenderRafId = 0;
  let quantParamToken = 0;
  let isApplyingBgAll = false;
  let isUploadingFiles = false;
  let isBusyBackup = false;
  let pendingSaveAfterBusy = false;
  let thumbBackfillToken = 0;
  let statsGroupsInitialized = false;
  const knownStatsGroupIds = new Set();
  const verifiedDataUrls = new Set();
  const roiUndoStack = [];
  const MAX_ROI_UNDO = 30;

  // Canvas drag & zoom state
  let dragState = null;
  let hoverDivider = { boxIndex: -1, index: -1 };
  let hoverDeleteBoxIdx = -1;
  let hoverRotateBoxIdx = -1;
  let lastRotateHandleClick = { boxIndex: -1, time: 0 };
  let boxAngleQuantTimer = null;
  let pendingBoxAngleQuant = null;
  let boxAngleFocusSnap = null;
  let lastMaxBoxToastAt = 0;
  let canvasZoom = 1.0;
  let canvasLayout = { imgX: 0, imgY: 0, imgW: 1, imgH: 1, canvasW: 1, canvasH: 1 };
  let canvasRenderToken = 0;
  let layoutRenderToken = 0;

  const MAX_BOX_COUNT = 10;
  const BOX_PALETTE = [
    { stroke: "#2563eb", fill: "rgba(37, 99, 235, 0.10)" },
    { stroke: "#7c3aed", fill: "rgba(124, 58, 237, 0.10)" },
    { stroke: "#d97706", fill: "rgba(217, 119, 6, 0.10)" },
    { stroke: "#db2777", fill: "rgba(219, 39, 119, 0.10)" },
    { stroke: "#059669", fill: "rgba(5, 150, 105, 0.10)" },
    { stroke: "#0284c7", fill: "rgba(2, 132, 199, 0.10)" },
  ];

  function getBoxLabel(boxIdx) {
    return String.fromCharCode(65 + (boxIdx % 26));
  }

  function getBoxAccent(boxIdx, boxCount, blotRole) {
    if (boxCount <= 1) {
      return blotRole === "reference"
        ? { stroke: "#0d9488", fill: "rgba(13, 148, 136, 0.10)" }
        : { stroke: "#2563eb", fill: "rgba(37, 99, 235, 0.10)" };
    }
    if (boxIdx === 0 && blotRole === "reference") {
      return { stroke: "#0d9488", fill: "rgba(13, 148, 136, 0.10)" };
    }
    return BOX_PALETTE[boxIdx % BOX_PALETTE.length];
  }

  function distributeLanesEvenly(totalLanes, boxCount) {
    const total = Math.max(1, Math.min(30, Math.round(Number(totalLanes) || 6)));
    const k = Math.max(1, Math.min(MAX_BOX_COUNT, total, Math.round(Number(boxCount) || 1)));
    const base = Math.floor(total / k);
    const rem = total % k;
    const out = [];
    for (let i = 0; i < k; i++) {
      out.push(base + (i < rem ? 1 : 0));
    }
    return out;
  }

  function adjustBoxLaneCountsForTotal(prevCounts, newTotal, newBoxCount) {
    const total = Math.max(1, Math.min(30, Math.round(Number(newTotal) || 6)));
    const k = Math.max(1, Math.min(MAX_BOX_COUNT, total, Math.round(Number(newBoxCount) || 1)));
    if (k === 1) return [total];
    if (Array.isArray(prevCounts) && prevCounts.length === k) {
      const counts = prevCounts.map((c) => Math.max(1, Math.round(Number(c) || 1)));
      let diff = counts.reduce((s, n) => s + n, 0) - total;
      if (diff < 0) {
        counts[k - 1] += -diff;
      } else if (diff > 0) {
        for (let i = k - 1; i >= 0 && diff > 0; i--) {
          const take = Math.min(diff, counts[i] - 1);
          counts[i] -= take;
          diff -= take;
        }
      }
      if (counts.reduce((s, n) => s + n, 0) === total) return counts;
    }
    return distributeLanesEvenly(total, k);
  }

  function setSingleBoxLaneCount(grp, boxIdx, rawVal) {
    normalizeGroupBoxConfig(grp);
    const total = grp.laneCount;
    const k = grp.boxCount;
    if (k <= 1) return [total];
    const maxForOne = total - (k - 1);
    const parsed = parseInt(rawVal, 10);
    const val = Number.isFinite(parsed) ? Math.max(1, Math.min(maxForOne, parsed)) : grp.boxLaneCounts[boxIdx];
    const counts = grp.boxLaneCounts.slice();
    counts[boxIdx] = val;
    let diff = counts.reduce((s, n) => s + n, 0) - total;
    if (diff !== 0) {
      const absorbOrder = [];
      for (let i = k - 1; i > boxIdx; i--) absorbOrder.push(i);
      for (let i = boxIdx - 1; i >= 0; i--) absorbOrder.push(i);
      if (diff < 0 && absorbOrder.length) {
        counts[absorbOrder[0]] += -diff;
      } else if (diff > 0) {
        for (const i of absorbOrder) {
          if (diff <= 0) break;
          const take = Math.min(diff, counts[i] - 1);
          counts[i] -= take;
          diff -= take;
        }
      }
    }
    return counts;
  }

  function normalizeGroupBoxConfig(grp) {
    if (!grp) return;
    grp.laneCount = Math.max(1, Math.min(30, Math.round(Number(grp.laneCount) || 6)));
    const maxBoxes = Math.min(MAX_BOX_COUNT, grp.laneCount);
    grp.boxCount = Math.max(1, Math.min(maxBoxes, Math.round(Number(grp.boxCount) || 1)));
    const rawCounts = Array.isArray(grp.boxLaneCounts) ? grp.boxLaneCounts : null;
    if (
      rawCounts &&
      rawCounts.length === grp.boxCount &&
      rawCounts.every((c) => Number.isFinite(Number(c)) && Math.round(Number(c)) >= 1) &&
      rawCounts.reduce((s, c) => s + Math.round(Number(c)), 0) === grp.laneCount
    ) {
      grp.boxLaneCounts = rawCounts.map((c) => Math.round(Number(c)));
    } else {
      grp.boxLaneCounts = adjustBoxLaneCountsForTotal(rawCounts, grp.laneCount, grp.boxCount);
    }
  }

  function getBoxLaneOffset(boxLaneCounts, boxIdx) {
    let off = 0;
    for (let i = 0; i < boxIdx; i++) off += boxLaneCounts[i] || 0;
    return off;
  }

  function getLaneBoxIndex(boxLaneCounts, laneIdx) {
    let acc = 0;
    for (let i = 0; i < boxLaneCounts.length; i++) {
      const cnt = boxLaneCounts[i] || 0;
      if (laneIdx < acc + cnt) return { boxIdx: i, localIdx: laneIdx - acc };
      acc += cnt;
    }
    return { boxIdx: Math.max(0, boxLaneCounts.length - 1), localIdx: 0 };
  }

  // Lane profile visualizer state
  let profileViewMode = "grid"; // "grid" | "detail"
  let selectedProfileLaneIdx = 0;
  let profileCardCollapsed = false;
  let profileRenderToken = 0;

  function uid(prefix = "id") {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanitizeImageUrl(url) {
    const s = String(url ?? "").trim();
    if (!s) return "";
    if (verifiedDataUrls.has(s)) return s;
    const commaIdx = s.indexOf(",");
    if (commaIdx < 0) return "";
    const header = s.slice(0, commaIdx);
    if (!/^data:image\/(png|jpeg|jpg|webp|gif|bmp|avif);base64$/i.test(header)) {
      return "";
    }
    const payload = s.slice(commaIdx + 1);
    if (!/^[A-Za-z0-9+/=\s]+$/.test(payload)) {
      return "";
    }
    verifiedDataUrls.add(s);
    return s;
  }

  function formatMwLabel(mw) {
    const s = String(mw ?? "").trim();
    if (!s) return "";
    return /kda/i.test(s) ? s : `${s} kDa`;
  }

  function sanitizeFilename(name, fallback = "WBCraft") {
    const cleaned = String(name ?? "")
      .replace(/[\\/:*?"<>|\r\n]+/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, "");
    return cleaned || fallback;
  }

  function hasBlotImageSource(blot) {
    return Boolean(blot && (blot._imgBlob instanceof Blob || blot.dataUrl || blot.imgAssetKey));
  }

  function hasInlineRaw16(blot) {
    return Boolean(
      blot &&
        blot.raw16 &&
        blot.raw16.length &&
        blot.width > 0 &&
        blot.height > 0 &&
        blot.raw16.length === blot.width * blot.height
    );
  }

  function hasValidRaw16(blot) {
    if (hasInlineRaw16(blot)) return true;
    return Boolean(
      blot &&
        blot.hasRaw16 &&
        blot.raw16AssetKey &&
        blot.width > 0 &&
        blot.height > 0
    );
  }

  function pruneVerifiedDataUrls(candidateUrls) {
    if (!candidateUrls || !candidateUrls.length) return;
    const stillUsed = new Set();
    for (const g of state?.groups || []) {
      for (const b of g.blots || []) {
        if (b.dataUrl) stillUsed.add(b.dataUrl);
        if (b.thumbDataUrl) stillUsed.add(b.thumbDataUrl);
      }
    }
    for (const url of candidateUrls) {
      if (url && !stillUsed.has(url)) verifiedDataUrls.delete(url);
    }
  }

  function yieldToMain() {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  function showTaskProgress(label, current, total, subText = "") {
    const host = document.getElementById("taskProgressHost");
    const labelEl = document.getElementById("taskProgressLabel");
    const pctEl = document.getElementById("taskProgressPct");
    const fillEl = document.getElementById("taskProgressFill");
    const subEl = document.getElementById("taskProgressSub");
    if (!host) return;
    const safeTotal = Math.max(1, Number(total) || 1);
    const safeCur = Math.max(0, Math.min(safeTotal, Number(current) || 0));
    const pct = Math.round((safeCur / safeTotal) * 100);
    if (labelEl) labelEl.textContent = label || "處理中...";
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (fillEl) fillEl.style.width = `${pct}%`;
    if (subEl) {
      subEl.textContent = subText || "";
      subEl.hidden = !subText;
    }
    host.hidden = false;
  }

  function hideTaskProgress() {
    const host = document.getElementById("taskProgressHost");
    if (host) host.hidden = true;
  }

  function clearBlotCaches(blotId, raw16AssetKey = "") {
    if (blotId) {
      imageCache.delete(blotId);
      adjustedCache.delete(blotId);
      rawGeoCache.delete(blotId);
    }
    if (raw16AssetKey) {
      // 僅在沒有其他圖組共用同一個 raw16AssetKey 時才移出快取
      let stillShared = false;
      for (const g of state?.groups || []) {
        for (const b of g.blots || []) {
          if (b.id !== blotId && b.raw16AssetKey === raw16AssetKey) {
            stillShared = true;
            break;
          }
        }
        if (stillShared) break;
      }
      if (!stillShared) raw16Cache.delete(raw16AssetKey);
    }
  }

  function clearAllImageCaches() {
    imageCache.clear();
    adjustedCache.clear();
    rawGeoCache.clear();
    raw16Cache.clear();
    layoutStripCache.clear();
    verifiedDataUrls.clear();
  }

  /**
   * 圖片與 16-bit 原始陣列確認已安全寫入 IndexedDB 後，主動釋放 state 內的記憶體副本，
   * 讓非作用中圖片改由 IndexedDB 按需載入（Lazy Load），大幅壓低大量 TIFF 時的常駐 RAM。
   */
  function releasePersistedMemory() {
    if (!window.BlotDB?.hasPersistedAsset || !state?.groups) return;
    const activeBlotId = state.activeBlotId;
    for (const g of state.groups) {
      for (const b of g.blots || []) {
        if (b.imgAssetKey && window.BlotDB.hasPersistedAsset(b.imgAssetKey)) {
          b._imgBlob = null;
          delete b.dataUrl;
        }
        if (b.raw16AssetKey && window.BlotDB.hasPersistedAsset(b.raw16AssetKey)) {
          if (b.raw16 instanceof Uint16Array) {
            if (b.id === activeBlotId && !raw16Cache.has(b.raw16AssetKey)) {
              raw16Cache.set(b.raw16AssetKey, b.raw16);
            }
            b.raw16 = null;
          }
          b.hasRaw16 = true;
        }
      }
    }
  }

  function showToast(msg) {
    const host = document.getElementById("toastContainer");
    if (!host) return;
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.25s";
      setTimeout(() => el.remove(), 260);
    }, 2400);
  }

  function createDefaultLanes(count = 6) {
    const lanes = [];
    const half = Math.max(1, Math.floor(count / 2));
    for (let i = 0; i < count; i++) {
      lanes.push({
        name: `S${i + 1}`,
        group: i < half ? "Control" : "Treat",
        pairId: "",
      });
    }
    return lanes;
  }

  function createEmptyGroup(name = "圖組 1") {
    return {
      id: uid("grp"),
      name,
      laneCount: 6,
      boxCount: 1,
      boxLaneCounts: [6],
      lanes: createDefaultLanes(6),
      enablePairId: false,
      refBlotId: "",
      refManualNone: false,
      controlGroup: "Control",
      blots: [],
      layout: {
        stripHeight: 54,
        autoFitHeight: true,
        stripWidth: 440,
        rowGap: 10,
        padY: 5,
        fontSize: 14,
        fontFamily: "Arial, Helvetica, sans-serif",
        showBorder: true,
        borderWidth: 1.2,
        showMw: true,
        swapLabels: false,
        showLaneLabels: true,
        showGroupLabels: true,
        groupBrackets: true,
        showSpliceLine: false,
      },
    };
  }

  function createInitialState() {
    const g = createEmptyGroup("實驗圖組 1");
    return {
      version: 2,
      activeGroupId: g.id,
      activeBlotId: "",
      groups: [g],
    };
  }

  function getActiveGroup() {
    let grp = state.groups.find((g) => g.id === state.activeGroupId);
    if (!grp && state.groups.length) {
      grp = state.groups[0];
      state.activeGroupId = grp.id;
    }
    return grp || null;
  }

  function getActiveBlot() {
    const grp = getActiveGroup();
    if (!grp || !grp.blots.length) return null;
    let blot = grp.blots.find((b) => b.id === state.activeBlotId);
    if (!blot) {
      blot = grp.blots[0];
      state.activeBlotId = blot.id;
    }
    return blot;
  }

  function cloneStripBoxes(boxes) {
    return Array.isArray(boxes) ? JSON.parse(JSON.stringify(boxes)) : [];
  }

  function makeRoiSnapshot(grp, blot) {
    if (!grp || !blot) return null;
    normalizeGroupBoxConfig(grp);
    return {
      groupId: grp.id,
      blotId: blot.id,
      laneCount: grp.laneCount,
      boxCount: grp.boxCount,
      boxLaneCounts: Array.isArray(grp.boxLaneCounts) ? grp.boxLaneCounts.slice() : [grp.laneCount || 6],
      stripBoxes: cloneStripBoxes(blot.stripBoxes),
      roiConfirmed: blot.roiConfirmed,
      roiConfirmedRotate: blot.roiConfirmedRotate,
    };
  }

  function pushRoiUndo(snapshot) {
    if (!snapshot) return;
    roiUndoStack.push(snapshot);
    if (roiUndoStack.length > MAX_ROI_UNDO) roiUndoStack.shift();
  }

  function clearRoiUndoForBlot(blotId) {
    if (!blotId || !roiUndoStack.length) return;
    for (let i = roiUndoStack.length - 1; i >= 0; i--) {
      if (roiUndoStack[i]?.blotId === blotId) roiUndoStack.splice(i, 1);
    }
  }

  function clearPendingBoxAngleState() {
    clearTimeout(boxAngleQuantTimer);
    boxAngleQuantTimer = null;
    pendingBoxAngleQuant = null;
    hoverRotateBoxIdx = -1;
    lastRotateHandleClick = { boxIndex: -1, time: 0 };
    boxAngleFocusSnap = null;
  }

  async function flushPendingRotateQuant() {
    if (rotateFlushPromise) {
      await rotateFlushPromise;
    }
    const hasCanvasRot = Boolean(rotateQuantTimer || pendingRotateQuant);
    const hasBoxAngle = Boolean(boxAngleQuantTimer || pendingBoxAngleQuant);
    if (!hasCanvasRot && !hasBoxAngle) return;

    const tasks = [];
    if (hasCanvasRot) {
      clearTimeout(rotateQuantTimer);
      rotateQuantTimer = null;
      const pending = pendingRotateQuant;
      pendingRotateQuant = null;
      if (pending && pending.blot && pending.grp) tasks.push(pending);
    }
    if (hasBoxAngle) {
      clearTimeout(boxAngleQuantTimer);
      boxAngleQuantTimer = null;
      const pendingBox = pendingBoxAngleQuant;
      pendingBoxAngleQuant = null;
      if (
        pendingBox &&
        pendingBox.blot &&
        pendingBox.grp &&
        !tasks.some((t) => t.blot.id === pendingBox.blot.id && t.grp.id === pendingBox.grp.id)
      ) {
        tasks.push(pendingBox);
      }
    }
    if (!tasks.length) return;

    const run = (async () => {
      for (const pending of tasks) {
        const grp = state?.groups?.find((g) => g.id === pending.grp.id);
        const blot = grp?.blots?.find((b) => b.id === pending.blot.id);
        if (!grp || !blot) continue;
        await recomputeBlotQuant(blot, grp);
        scheduleSave();
        if (grp.id === state?.activeGroupId) {
          renderQuantTable();
          if (blot.id === state?.activeBlotId) {
            await updatePolarityWarning(blot);
            await renderLaneProfilePreview();
          }
        }
      }
    })();
    rotateFlushPromise = run;
    try {
      await run;
    } finally {
      if (rotateFlushPromise === run) rotateFlushPromise = null;
    }
  }

  async function undoLastRoiEdit() {
    await flushPendingRotateQuant();
    const curGroupId = state?.activeGroupId;
    if (!curGroupId) return false;
    for (let i = roiUndoStack.length - 1; i >= 0; i--) {
      const snap = roiUndoStack[i];
      if (snap.groupId !== curGroupId) continue;
      roiUndoStack.splice(i, 1);
      const grp = state?.groups?.find((g) => g.id === snap.groupId);
      const blot = grp?.blots?.find((b) => b.id === snap.blotId);
      if (!grp || !blot) continue;
      normalizeGroupBoxConfig(grp);
      const sameBoxLayout =
        snap.boxCount === grp.boxCount &&
        snap.laneCount === grp.laneCount &&
        Array.isArray(snap.boxLaneCounts) &&
        snap.boxLaneCounts.length === grp.boxLaneCounts.length &&
        snap.boxLaneCounts.every((c, idx) => c === grp.boxLaneCounts[idx]);
      if (!sameBoxLayout) continue;
      blot.stripBoxes = cloneStripBoxes(snap.stripBoxes);
      blot.stripBox = blot.stripBoxes[0] || null;
      const curRot = Number(blot.adj?.rotate || 0);
      const snapRot = Number.isFinite(snap.roiConfirmedRotate) ? snap.roiConfirmedRotate : 0;
      blot.roiConfirmed = Boolean(snap.roiConfirmed) && Math.abs(curRot - snapRot) < 1;
      blot.roiConfirmedRotate = snap.roiConfirmedRotate;
      syncRoisFromStripBoxes(blot, grp);
      state.activeGroupId = grp.id;
      state.activeBlotId = blot.id;
      await recomputeBlotQuant(blot, grp);
      await renderAnalysisView();
      scheduleSave();
      showToast(`已復原「${blot.name || "未命名蛋白"}」的上一步 ROI 框選`);
      return true;
    }
    showToast("目前圖組沒有可復原的 ROI 操作紀錄");
    return false;
  }

  function showWorkspaceAlert(mode, message) {
    const banner = document.getElementById("workspaceAlertBanner");
    if (!banner) return;
    let actionsHtml = "";
    if (mode === "conflict") {
      actionsHtml = `
        <button type="button" class="btn-secondary xs" data-ws-alert="reload">重新載入最新資料</button>
        <button type="button" class="btn-ghost xs danger" data-ws-alert="force-save">以本分頁覆寫並解鎖</button>`;
    } else if (mode === "missing_assets") {
      actionsHtml = `
        <button type="button" class="btn-secondary xs" data-ws-alert="import">匯入備份檔還原</button>
        <button type="button" class="btn-ghost xs danger" data-ws-alert="unlock">我已知悉，解除自動存檔鎖定</button>`;
    } else if (mode === "load_error") {
      actionsHtml = `
        <button type="button" class="btn-secondary xs" data-ws-alert="reload">重新整理重試</button>
        <button type="button" class="btn-ghost xs" data-ws-alert="import">匯入備份檔</button>`;
    }
    banner.innerHTML = `<span>⚠️ ${escapeHtml(message)}</span><span class="workspace-alert-actions">${actionsHtml}</span>`;
    banner.hidden = false;
  }

  function hideWorkspaceAlert() {
    const banner = document.getElementById("workspaceAlertBanner");
    if (!banner) return;
    banner.hidden = true;
    banner.innerHTML = "";
  }

  function getLockedBadgeText() {
    if (window.BlotDB.hasConflict && window.BlotDB.hasConflict()) {
      return "多分頁衝突（已鎖定自動存檔）";
    }
    if (
      (window.BlotDB.getMissingAssetCount && window.BlotDB.getMissingAssetCount() > 0) ||
      (window.BlotDB.getMissingRaw16Count && window.BlotDB.getMissingRaw16Count() > 0)
    ) {
      return "資產遺失（已鎖定自動存檔）";
    }
    if (window.BlotDB.hasLoadError && window.BlotDB.hasLoadError()) {
      return "讀取異常（已鎖定自動存檔）";
    }
    return "";
  }

  function scheduleSave() {
    if (isBusyBackup || isUploadingFiles) {
      pendingSaveAfterBusy = true;
      return;
    }
    const badge = document.getElementById("saveStatusBadge");
    if (window.BlotDB.isAutoSaveLocked ? window.BlotDB.isAutoSaveLocked() : window.BlotDB.hasLoadError?.()) {
      if (badge) badge.textContent = getLockedBadgeText() || "已鎖定自動存檔";
      return;
    }
    if (badge) badge.textContent = "儲存中...";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      const ok = await window.BlotDB.saveWorkspace(state);
      if (ok) {
        releasePersistedMemory();
        if (badge) badge.textContent = "已自動儲存於本機";
      } else if (window.BlotDB.hasConflict && window.BlotDB.hasConflict()) {
        if (badge) badge.textContent = "多分頁衝突（已鎖定自動存檔）";
        showWorkspaceAlert(
          "conflict",
          "偵測到另一個分頁已儲存較新的工作區資料，本分頁已暫停自動存檔以避免覆寫或誤刪圖片。"
        );
      } else {
        if (badge) badge.textContent = getLockedBadgeText() || "本機儲存受限";
      }
    }, 350);
  }

  async function getBlotImageBlob(blot) {
    if (!blot) return null;
    if (blot._imgBlob instanceof Blob) return blot._imgBlob;
    if (blot.dataUrl) {
      const blob = window.BlotDB.dataUrlToBlob ? window.BlotDB.dataUrlToBlob(blot.dataUrl) : null;
      if (blob) {
        blot._imgBlob = blob;
        delete blot.dataUrl;
        return blob;
      }
    }
    if (blot.imgAssetKey && window.BlotDB.getAsset) {
      const blob = await window.BlotDB.getAsset(blot.imgAssetKey, "image");
      if (blob instanceof Blob) return blob;
    }
    return null;
  }

  async function ensureRaw16Loaded(blot, cacheInLru = true) {
    if (!blot) return null;
    if (hasInlineRaw16(blot)) return blot.raw16;
    if (!blot.raw16AssetKey || !blot.width || !blot.height) return null;
    const cached = raw16Cache.get(blot.raw16AssetKey);
    if (cached && cached.length === blot.width * blot.height) return cached;
    if (!window.BlotDB.getAsset) return null;
    const loaded = await window.BlotDB.getAsset(blot.raw16AssetKey, "raw16");
    if (loaded instanceof Uint16Array && loaded.length === blot.width * blot.height) {
      if (cacheInLru) raw16Cache.set(blot.raw16AssetKey, loaded);
      return loaded;
    }
    return null;
  }

  async function ensureImageLoaded(blot) {
    const cached = imageCache.get(blot.id);
    if (cached?.img) return cached.img;
    const blob = await getBlotImageBlob(blot);
    if (blob) {
      const loaded = await window.BlotQuant.loadImageFromBlob(blob);
      imageCache.set(blot.id, loaded);
      return loaded.img;
    }
    if (blot.dataUrl) {
      const img = await window.BlotQuant.loadImageElement(blot.dataUrl);
      imageCache.set(blot.id, { img, objectUrl: "" });
      return img;
    }
    throw new Error("找不到圖片資產（可能尚未載入或本機快取遺失）");
  }

  async function getAdjustedCanvas(blot) {
    const polarity = blot.polarity || "dark";
    const adjKey = JSON.stringify({ adj: blot.adj || {}, polarity });
    const cached = adjustedCache.get(blot.id);
    if (cached && cached.key === adjKey) return cached.canvas;
    const img = await ensureImageLoaded(blot);
    const canvas = window.BlotQuant.renderAdjustedCanvas(img, blot.adj || {}, polarity);
    adjustedCache.set(blot.id, { key: adjKey, canvas });
    return canvas;
  }

  /**
   * 取得僅套用幾何變換（旋轉/翻轉）的原圖資料，嚴格排除亮度/對比/反相，專供定量使用。
   * 若為 16-bit 原圖（TIFF / 16-bit PNG），直接以原始 Uint16Array 計算，無需額外解碼 HTMLImage 與配置全尺寸 Canvas。
   */
  async function getRawGeoForQuant(blot) {
    const polarity = blot.polarity || "dark";
    const wants16Bit = Boolean(blot.bitDepth === 16 && hasValidRaw16(blot));
    const allowedModes = ["16bit", "14bit", "12bit", "8bit"];
    const bitDepthMode = wants16Bit
      ? allowedModes.includes(blot.bitDepthMode)
        ? blot.bitDepthMode
        : "16bit"
      : "8bit";
    const whiteIsZero = Boolean(blot.whiteIsZero);
    const geoKey = JSON.stringify({
      rotate: Number(blot.adj?.rotate || 0),
      rotate90: Number(blot.adj?.rotate90 || 0),
      flipH: Boolean(blot.adj?.flipH),
      polarity,
      bitDepthMode,
      whiteIsZero,
    });
    const cached = rawGeoCache.get(blot.id);
    if (cached && cached.key === geoKey) return cached;

    let raw16Info = null;
    let unrotatedRaw16Info = null;
    if (wants16Bit) {
      const raw16Arr = await ensureRaw16Loaded(blot);
      if (raw16Arr && raw16Arr.length === blot.width * blot.height) {
        unrotatedRaw16Info = {
          data: raw16Arr,
          width: blot.width,
          height: blot.height,
          whiteIsZero,
        };
        const ceiling = window.BlotQuant.getBitDepthCeiling(bitDepthMode);
        raw16Info = window.BlotQuant.transformRaw16(
          raw16Arr,
          blot.width,
          blot.height,
          blot.adj || {},
          polarity,
          ceiling.maxLevel,
          whiteIsZero
        );
      }
    }

    let canvas = null;
    let unrotatedImg = null;
    if (!raw16Info) {
      unrotatedImg = await ensureImageLoaded(blot);
      canvas = window.BlotQuant.renderRawGeometryCanvas(unrotatedImg, blot.adj || {}, polarity);
    }

    const effectiveMode = raw16Info ? bitDepthMode : "8bit";
    // 極性、位元上限與滾球動態範圍皆嚴格以「未旋轉原圖」計算，徹底避免旋轉露出的角隅填補像素汙染判定
    const polarityMeta = window.BlotQuant.detectImagePolarityMeta
      ? window.BlotQuant.detectImagePolarityMeta(
          raw16Info ? null : unrotatedImg || canvas,
          unrotatedRaw16Info,
          effectiveMode
        )
      : {
          bgBrightness: 0.5,
          relativeBgBrightness: 0.5,
          raw16Max: 0,
          suspectedBitMode: "",
          suspectedBitClipped: false,
          isDarkBackground: false,
          overflowBitMode: "",
        };
    const rollingScale = window.BlotQuant.computeImageRollingScale
      ? window.BlotQuant.computeImageRollingScale(
          raw16Info ? null : unrotatedImg || canvas,
          unrotatedRaw16Info,
          { polarity, bitDepthMode: effectiveMode }
        )
      : undefined;
    const entry = {
      key: geoKey,
      canvas,
      raw16Info,
      rollingScale,
      bgBrightness: polarityMeta.bgBrightness,
      polarityMeta,
    };
    blot.detectedMeta = {
      bgBrightness: polarityMeta.bgBrightness,
      relativeBgBrightness: polarityMeta.relativeBgBrightness,
      raw16Max: polarityMeta.raw16Max || 0,
      suspectedBitMode: polarityMeta.suspectedBitMode || "",
      suspectedBitClipped: Boolean(polarityMeta.suspectedBitClipped),
      isDarkBackground: Boolean(polarityMeta.isDarkBackground),
      overflowBitMode: polarityMeta.overflowBitMode || "",
    };
    rawGeoCache.set(blot.id, entry);
    return entry;
  }

  function getBlotAlertState(blot, overrideMeta = null) {
    const meta = overrideMeta || blot?.detectedMeta;
    if (!blot || !meta) {
      return {
        overflowBitMode: "",
        suspectedBitMode: "",
        suspectedBitClipped: false,
        isDarkBackground: false,
        suggestPolarity: "",
        raw16Max: 0,
      };
    }
    const polarity = blot.polarity || "dark";
    const bgBrightness = Number.isFinite(meta.bgBrightness) ? meta.bgBrightness : 0.5;
    const relBg = Number.isFinite(meta.relativeBgBrightness) ? meta.relativeBgBrightness : bgBrightness;
    const isDarkBg =
      meta.isDarkBackground !== undefined
        ? Boolean(meta.isDarkBackground)
        : Boolean(bgBrightness < 0.35 && relBg < 0.5);
    const overflowBitMode = meta.overflowBitMode || "";
    const suspectedBitMode = meta.suspectedBitMode || "";
    const suspectedBitClipped = Boolean(meta.suspectedBitClipped);
    let suggestPolarity = "";
    if (polarity === "dark" && isDarkBg) {
      suggestPolarity = "light";
    } else if (polarity === "light" && (bgBrightness > 0.65 || relBg > 0.65)) {
      suggestPolarity = "dark";
    }
    return {
      overflowBitMode,
      suspectedBitMode,
      suspectedBitClipped,
      isDarkBackground: isDarkBg,
      suggestPolarity,
      raw16Max: Number(meta.raw16Max) || 0,
    };
  }

  async function updatePolarityWarning(blot) {
    const banner = document.getElementById("polarityWarnBanner");
    if (!banner) return;
    if (!blot) {
      banner.hidden = true;
      banner.innerHTML = "";
      return;
    }
    try {
      const { polarityMeta } = await getRawGeoForQuant(blot);
      if (state.activeBlotId !== blot.id) return;
      const grp = getActiveGroup();
      const alert = getBlotAlertState(blot, polarityMeta);
      const polarity = blot.polarity || "dark";
      const isInverted = Boolean(blot.adj?.invert);
      const { overflowBitMode, suspectedBitMode, suspectedBitClipped, isDarkBackground, suggestPolarity } = alert;

      // 統計同圖組內其他有極性／位元警示的圖片數量（解決批次匯入多張黑底圖時僅提示最後一張的盲區）
      const otherAlertBlots = (grp?.blots || []).filter((b) => {
        if (b.id === blot.id) return false;
        const a = getBlotAlertState(b);
        return Boolean(a.overflowBitMode || a.suspectedBitMode || a.suggestPolarity);
      });
      const sameSuspectedBitCount = suspectedBitMode
        ? (grp?.blots || []).filter((b) => getBlotAlertState(b).suspectedBitMode === suspectedBitMode).length
        : 0;

      // 最優先防範反向截斷：原圖像素超過目前所選 12/14-bit 滿量程，會削頂截毀條帶訊號
      if (overflowBitMode) {
        const bitLabel = overflowBitMode === "16bit" ? "16-bit (0–65535)" : "14-bit (0–16383)";
        const curMode = blot.bitDepthMode || "12bit";
        banner.innerHTML = `<span>⚠️ 偵測到此 16-bit 原圖像素最大值達 ${Math.round(alert.raw16Max)}，已超過目前「${escapeHtml(curMode)}」滿量程上限，繼續定量會將超出像素削頂截斷並嚴重失真；請立即切換為「${bitLabel}」。</span><button type="button" class="btn-secondary xs" data-switch-bitdepth="${overflowBitMode}">一鍵切換為 ${bitLabel}</button>`;
        banner.hidden = false;
        return;
      }

      // 處理 12/14-bit 未移位相機原圖（同時支援白底黑帶與黑底白帶冷光／螢光原圖）
      if (suspectedBitMode) {
        const bitLabel = suspectedBitMode === "12bit" ? "12-bit (0–4095)" : "14-bit (0–16383)";
        const curMode = blot.bitDepthMode || "16bit";
        const clipNote = suspectedBitClipped
          ? `且已有像素在 ${suspectedBitMode === "12bit" ? "4095" : "16383"} 附近飽和削頂（目前 16-bit 門檻無法觸發過曝警示！）`
          : "建議切換以正確對齊滿量程與過曝門檻";
        const batchBitBtn =
          sameSuspectedBitCount > 1
            ? `<button type="button" class="btn-ghost xs" data-switch-bitdepth-suspected="${suspectedBitMode}">一鍵修正全部 ${sameSuspectedBitCount} 張疑似 ${suspectedBitMode}</button>`
            : "";

        if (isDarkBackground && polarity === "dark") {
          banner.innerHTML = `<span>⚠️ 偵測到此 16-bit 原圖為「黑底白帶」且像素最大值為 ${Math.round(alert.raw16Max)}（疑為未移位 ${bitLabel} 相機原圖，${clipNote}），同時條帶極性仍為「深色條帶」；建議切換為「${bitLabel}」並改為「淺色條帶（黑底白帶）」。</span><span style="display:inline-flex;gap:6px;flex-wrap:wrap;"><button type="button" class="btn-secondary xs" data-switch-bitdepth="${suspectedBitMode}">切換為 ${bitLabel}</button><button type="button" class="btn-secondary xs" data-switch-polarity="light">切換為淺色條帶</button>${batchBitBtn}</span>`;
        } else if (!isDarkBackground && polarity === "light") {
          banner.innerHTML = `<span>⚠️ 偵測到此 16-bit 原圖像素值位於 ${bitLabel} 範圍且為「白底黑帶」，目前同時誤設為「淺色條帶」與「${escapeHtml(curMode)}」；建議改為「深色條帶」並切換為「${bitLabel} 相機原圖」。</span><span style="display:inline-flex;gap:6px;flex-wrap:wrap;"><button type="button" class="btn-secondary xs" data-switch-bitdepth="${suspectedBitMode}">切換為 ${bitLabel}</button><button type="button" class="btn-secondary xs" data-switch-polarity="dark">切換為深色條帶</button>${batchBitBtn}</span>`;
        } else {
          const bgDesc = isDarkBackground ? "黑底白帶" : "白底黑帶";
          banner.innerHTML = `<span>⚠️ 偵測到此 16-bit 原圖（${bgDesc}）像素最大值為 ${Math.round(alert.raw16Max)}，疑為未移位的 ${bitLabel} 相機原圖，${clipNote}；目前定量位元為「${escapeHtml(curMode)}」。</span><span style="display:inline-flex;gap:6px;flex-wrap:wrap;"><button type="button" class="btn-secondary xs" data-switch-bitdepth="${suspectedBitMode}">一鍵切換為 ${bitLabel}</button>${batchBitBtn}</span>`;
        }
        banner.hidden = false;
        return;
      }

      let msg = "";
      if (suggestPolarity === "light") {
        msg = isInverted
          ? "偵測到原圖為「黑底白帶」，但目前條帶極性仍為「深色條帶（白底黑帶）」。請注意「反相」僅影響預覽視覺，不會改變定量極性，目前可能正在定量黑色背景！"
          : "偵測到原圖背景偏暗（疑為黑底白帶冷光圖），但條帶極性設定為「深色條帶（白底黑帶）」，建議改為「淺色條帶（黑底白帶）」以免定量顛倒。";
      } else if (suggestPolarity === "dark") {
        msg = isInverted
          ? "偵測到原圖為「白底黑帶」，但目前條帶極性仍為「淺色條帶（黑底白帶）」。「反相」僅供預覽顯示，建議切回「深色條帶（白底黑帶）」以正確定量。"
          : "偵測到原圖背景偏亮（疑為白底黑帶），但條帶極性設定為「淺色條帶（黑底白帶）」，建議改為「深色條帶（白底黑帶）」。";
      }
      if (msg && suggestPolarity) {
        const btnLabel = suggestPolarity === "light" ? "一鍵切換為淺色條帶（黑底白帶）" : "一鍵切換為深色條帶（白底黑帶）";
        const samePolSuspected = (grp?.blots || []).filter((b) => getBlotAlertState(b).suggestPolarity === suggestPolarity).length;
        const fixSuspectedBtn =
          samePolSuspected > 1 && samePolSuspected < (grp?.blots?.length || 0)
            ? `<button type="button" class="btn-secondary xs" data-switch-polarity-suspected="${suggestPolarity}">僅修正全部 ${samePolSuspected} 張疑似圖片</button>`
            : "";
        const allBtn =
          grp && grp.blots.length > 1
            ? `<button type="button" class="btn-ghost xs" data-switch-polarity-all="${suggestPolarity}">套用至本圖組全部 (${grp.blots.length} 張)</button>`
            : "";
        banner.innerHTML = `<span>⚠️ ${escapeHtml(msg)}</span><span style="display:inline-flex;gap:6px;flex-wrap:wrap;"><button type="button" class="btn-secondary xs" data-switch-polarity="${suggestPolarity}">${btnLabel}</button>${fixSuspectedBtn}${allBtn}</span>`;
        banner.hidden = false;
      } else if (otherAlertBlots.length > 0) {
        const previewNames = otherAlertBlots
          .slice(0, 3)
          .map((b) => b.name || "未命名")
          .join("、");
        const moreTxt = otherAlertBlots.length > 3 ? ` 等 ${otherAlertBlots.length} 張` : `（共 ${otherAlertBlots.length} 張）`;
        banner.innerHTML = `<span>⚠️ 本圖組另有其他條帶偵測到疑似極性或位元深度異常：<b>${escapeHtml(previewNames)}</b>${moreTxt}，未修正可能影響定量表與統計結果。</span><button type="button" class="btn-secondary xs" data-fix-group-alerts="1">一鍵修正這 ${otherAlertBlots.length} 張疑似圖片</button>`;
        banner.hidden = false;
      } else {
        banner.hidden = true;
        banner.innerHTML = "";
      }
    } catch {
      banner.hidden = true;
    }
  }

  function normalizeBoxAngle(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return 0;
    const clamped = Math.max(-90, Math.min(90, Math.round(n * 10) / 10));
    return Object.is(clamped, -0) ? 0 : clamped;
  }

  function getBoxPixelGeom(box, layout) {
    const bw = box.w * layout.imgW;
    const bh = box.h * layout.imgH;
    const cx = layout.imgX + (box.x + box.w / 2) * layout.imgW;
    const cy = layout.imgY + (box.y + box.h / 2) * layout.imgH;
    const angle = normalizeBoxAngle(box.angle);
    const rad = (angle * Math.PI) / 180;
    return { cx, cy, bw, bh, angle, rad, cos: Math.cos(rad), sin: Math.sin(rad) };
  }

  function canvasPtToBoxLocal(pxX, pxY, geom) {
    const dx = pxX - geom.cx;
    const dy = pxY - geom.cy;
    return {
      lx: dx * geom.cos + dy * geom.sin + geom.bw / 2,
      ly: -dx * geom.sin + dy * geom.cos + geom.bh / 2,
    };
  }

  function boxLocalToCanvasPt(lx, ly, geom) {
    const rx = lx - geom.bw / 2;
    const ry = ly - geom.bh / 2;
    return {
      pxX: geom.cx + rx * geom.cos - ry * geom.sin,
      pxY: geom.cy + rx * geom.sin + ry * geom.cos,
    };
  }

  function getRotatedResizeCursor(handle, angleDeg) {
    const baseDegMap = { e: 0, w: 0, se: 45, nw: 45, s: 90, n: 90, sw: 135, ne: 135 };
    const base = baseDegMap[handle] ?? 0;
    const norm = (((base + angleDeg) % 180) + 180) % 180;
    if (norm < 22.5 || norm >= 157.5) return "ew-resize";
    if (norm < 67.5) return "nwse-resize";
    if (norm < 112.5) return "ns-resize";
    return "nesw-resize";
  }

  function createEqualDividers(laneCount) {
    const n = Math.max(1, Math.min(30, Math.round(Number(laneCount) || 6)));
    const divs = [];
    for (let i = 1; i < n; i++) divs.push(i / n);
    return divs;
  }

  function createDefaultStripBox(laneCount) {
    return {
      x: 0.1,
      y: 0.34,
      w: 0.8,
      h: 0.28,
      angle: 0,
      dividers: createEqualDividers(laneCount),
    };
  }

  function createSideBySideDefaultBoxes(grp) {
    normalizeGroupBoxConfig(grp);
    const k = grp.boxCount;
    if (k <= 1) return [createDefaultStripBox(grp.laneCount)];
    const marginX = 0.06;
    const gap = Math.min(0.05, 0.2 / Math.max(1, k - 1));
    const usableW = Math.max(0.2, 1 - marginX * 2 - gap * (k - 1));
    let curX = marginX;
    return grp.boxLaneCounts.map((cnt) => {
      const bw = Math.max(0.04, usableW * (cnt / grp.laneCount));
      const box = {
        x: curX,
        y: 0.34,
        w: Math.min(bw, 1 - curX - 0.02),
        h: 0.28,
        angle: 0,
        dividers: createEqualDividers(cnt),
      };
      curX += box.w + gap;
      return box;
    });
  }

  function createDefaultStripBoxes(grp) {
    normalizeGroupBoxConfig(grp);
    if (grp.boxCount <= 1) return [createDefaultStripBox(grp.laneCount)];
    return new Array(grp.boxCount).fill(null);
  }

  function isBlotRoiComplete(blot, grp) {
    if (!blot || !grp) return false;
    normalizeGroupBoxConfig(grp);
    return (
      Array.isArray(blot.stripBoxes) &&
      blot.stripBoxes.length === grp.boxCount &&
      blot.stripBoxes.every((b) => b && Number.isFinite(b.x) && b.w > 0 && b.h > 0)
    );
  }

  function getMissingBoxLabels(blot, grp) {
    if (!blot || !grp) return [];
    normalizeGroupBoxConfig(grp);
    const boxes = Array.isArray(blot.stripBoxes) ? blot.stripBoxes : [];
    const missing = [];
    for (let i = 0; i < grp.boxCount; i++) {
      if (!boxes[i]) missing.push(`框框 ${getBoxLabel(i)}`);
    }
    return missing;
  }

  function syncRoisFromStripBoxes(blot, grpOrLaneCount) {
    const grp =
      grpOrLaneCount && typeof grpOrLaneCount === "object"
        ? grpOrLaneCount
        : {
            laneCount: Math.max(1, Math.min(30, Math.round(Number(grpOrLaneCount) || 6))),
            boxCount: 1,
            boxLaneCounts: [Math.max(1, Math.min(30, Math.round(Number(grpOrLaneCount) || 6)))],
          };
    normalizeGroupBoxConfig(grp);
    const n = grp.laneCount;
    const boxCount = grp.boxCount;
    const boxLaneCounts = grp.boxLaneCounts;

    // 向下相容舊資料（單一 blot.stripBox 或舊版 blot.rois）
    if (!Array.isArray(blot.stripBoxes)) {
      if (blot.stripBox === null) {
        blot.stripBoxes = new Array(boxCount).fill(null);
      } else if (blot.stripBox && typeof blot.stripBox === "object") {
        blot.stripBoxes = [blot.stripBox, ...new Array(Math.max(0, boxCount - 1)).fill(null)];
      } else if (
        boxCount === 1 &&
        Array.isArray(blot.rois) &&
        blot.rois.length === n &&
        blot.rois.every((r) => r && Number.isFinite(r.x))
      ) {
        const minX = Math.min(...blot.rois.map((r) => r.x));
        const maxX = Math.max(...blot.rois.map((r) => r.x + r.w));
        const minY = Math.min(...blot.rois.map((r) => r.y));
        const maxY = Math.max(...blot.rois.map((r) => r.y + r.h));
        const bw = Math.max(0.05, maxX - minX);
        const bh = Math.max(0.04, maxY - minY);
        const divs = [];
        for (let i = 0; i < n - 1; i++) {
          const mid = (blot.rois[i].x + blot.rois[i].w + blot.rois[i + 1].x) / 2;
          divs.push(Math.max(0.02, Math.min(0.98, (mid - minX) / bw)));
        }
        blot.stripBoxes = [{ x: minX, y: minY, w: bw, h: bh, dividers: divs }];
      } else {
        blot.stripBoxes = createDefaultStripBoxes(grp);
      }
    }

    if (blot.stripBoxes.length < boxCount) {
      while (blot.stripBoxes.length < boxCount) blot.stripBoxes.push(null);
    } else if (blot.stripBoxes.length > boxCount) {
      blot.stripBoxes = blot.stripBoxes.slice(0, boxCount);
    }

    for (let bIdx = 0; bIdx < boxCount; bIdx++) {
      const box = blot.stripBoxes[bIdx];
      const bLanes = boxLaneCounts[bIdx];
      if (!box) continue;
      box.angle = normalizeBoxAngle(box.angle);
      if (!Array.isArray(box.dividers) || box.dividers.length !== bLanes - 1) {
        box.dividers = createEqualDividers(bLanes);
      }
    }

    blot.stripBox = blot.stripBoxes[0] || null;

    if (blot.stripBoxes.every((b) => !b)) {
      blot.rois = [];
      return;
    }

    const rois = [];
    for (let bIdx = 0; bIdx < boxCount; bIdx++) {
      const box = blot.stripBoxes[bIdx];
      const bLanes = boxLaneCounts[bIdx];
      if (!box) {
        for (let i = 0; i < bLanes; i++) rois.push(null);
        continue;
      }
      const edges = [0, ...(box.dividers || []), 1];
      const angle = normalizeBoxAngle(box.angle);
      const boxCx = box.x + box.w / 2;
      const boxCy = box.y + box.h / 2;
      for (let i = 0; i < bLanes; i++) {
        const f0 = edges[i];
        const f1 = edges[i + 1];
        rois.push({
          x: box.x + f0 * box.w,
          y: box.y,
          w: Math.max(0.005, (f1 - f0) * box.w),
          h: box.h,
          angle,
          boxCx,
          boxCy,
          boxW: box.w,
          boxH: box.h,
          laneF0: f0,
          laneF1: f1,
        });
      }
    }
    blot.rois = rois;
  }

  function ensureBlotRoisMatchLaneCount(blot, grpOrLaneCount) {
    syncRoisFromStripBoxes(blot, grpOrLaneCount);
  }

  async function recomputeBlotQuant(blot, grpOrLaneCount) {
    ensureBlotRoisMatchLaneCount(blot, grpOrLaneCount);
    if (!blot.rois || !blot.rois.length || blot.rois.every((r) => !r)) {
      blot.quant = [];
      // 即使目前無 ROI（如多框模式剛上傳或清除選區後），仍刷新原圖 detectedMeta，確保極性／位元偵測與一鍵修正狀態不落後
      try {
        await getRawGeoForQuant(blot);
      } catch {}
      return;
    }
    try {
      const { canvas, raw16Info, rollingScale } = await getRawGeoForQuant(blot);
      const is16BitSource = Boolean(blot.bitDepth === 16 && raw16Info);
      const allowedModes = ["16bit", "14bit", "12bit", "8bit"];
      const bitDepthMode = is16BitSource
        ? allowedModes.includes(blot.bitDepthMode)
          ? blot.bitDepthMode
          : "16bit"
        : "8bit";
      blot.quant = window.BlotQuant.quantifyBlot(canvas, blot.rois, {
        polarity: blot.polarity || "dark",
        bgMode: blot.bgMode || "profile_baseline",
        rollingRadius: blot.rollingRadius || 100,
        rollingScale,
        bitDepthMode,
        raw16Info: is16BitSource ? raw16Info : null,
      });
    } catch (err) {
      console.warn(`條帶「${blot.name || blot.id}」定量失敗：`, err);
      blot.quant = blot.rois.map(() => null);
    }
  }

  async function recomputeGroupQuant(grp, progressOpts = null) {
    const blots = grp?.blots || [];
    const total = blots.length;
    const showProg = Boolean(progressOpts?.showProgress && total >= 4);
    for (let i = 0; i < total; i++) {
      const blot = blots[i];
      if (showProg) {
        const prefix = progressOpts.label || "正在重算條帶定量";
        const baseDone = Number(progressOpts.offset) || 0;
        const grandTotal = Number(progressOpts.grandTotal) || total;
        showTaskProgress(
          `${prefix}（${baseDone + i + 1} / ${grandTotal}）`,
          baseDone + i + 1,
          grandTotal,
          blot.name || "未命名蛋白"
        );
      }
      await recomputeBlotQuant(blot, grp);
      if (total >= 4 && (i + 1) % 2 === 0) {
        await yieldToMain();
      }
    }
  }

  async function ensureGroupQuantReady(grp) {
    if (!grp) return;
    normalizeGroupBoxConfig(grp);
    for (const blot of grp.blots || []) {
      ensureBlotRoisMatchLaneCount(blot, grp);
      if (!blot.rois || !blot.rois.length || blot.rois.every((r) => !r)) {
        blot.quant = [];
        continue;
      }
      const missingOrStale =
        !Array.isArray(blot.quant) ||
        blot.quant.length !== blot.rois.length ||
        blot.rois.some((roi, idx) =>
          roi ? !blot.quant[idx] || !Number.isFinite(blot.quant[idx].netIntDen) : blot.quant[idx] != null
        );
      if (missingOrStale) {
        await recomputeBlotQuant(blot, grp);
      }
    }
  }

  // ── Sidebar & Group Management ──
  function renderGroupSidebar() {
    const list = document.getElementById("groupList");
    const grp = getActiveGroup();
    list.innerHTML = state.groups
      .map(
        (g) => `
      <button type="button" class="group-item ${g.id === grp?.id ? "is-active" : ""}" data-group-id="${escapeHtml(g.id)}">
        <span>${escapeHtml(g.name)}</span>
        <span class="group-item-count">${g.blots.length} 張</span>
      </button>`
      )
      .join("");

    const nameInput = document.getElementById("activeGroupNameInput");
    if (nameInput && grp && document.activeElement !== nameInput) {
      nameInput.value = grp.name;
    }
  }

  // ── View Switching ──
  async function switchView(viewName) {
    closePairIdMenu();
    await flushPendingRotateQuant();
    activeView = viewName;
    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.view === viewName);
    });
    document.querySelectorAll(".view-pane").forEach((pane) => {
      pane.classList.toggle("is-active", pane.id === `view-${viewName}`);
    });
    const titleEl = document.getElementById("viewTitle");
    if (titleEl) titleEl.textContent = VIEW_TITLES[viewName] || "";

    renderGroupSidebar();
    if (viewName === "layout") await renderLayoutView();
    else if (viewName === "stats") {
      for (const g of state.groups || []) {
        await ensureGroupQuantReady(g);
      }
      if (activeView === "stats") renderStatsView();
    } else await renderAnalysisView();
  }

  // ── Analysis View ──
  function scheduleBackfillThumbnails(grp) {
    if (!grp || !grp.blots.length) return;
    const missing = grp.blots.filter((b) => !b.thumbDataUrl && hasBlotImageSource(b));
    if (!missing.length) return;
    const token = ++thumbBackfillToken;
    const grpId = grp.id;
    (async () => {
      let generatedAny = false;
      for (const b of missing) {
        if (token !== thumbBackfillToken || state?.activeGroupId !== grpId) return;
        if (b.thumbDataUrl) continue;
        try {
          const blob = await getBlotImageBlob(b);
          if (!blob) continue;
          const loaded = await window.BlotQuant.loadImageFromBlob(blob);
          try {
            const thumb = window.BlotQuant.createThumbnailDataUrl(loaded.img, 160, 120);
            if (thumb) {
              b.thumbDataUrl = thumb;
              generatedAny = true;
              const safeThumb = sanitizeImageUrl(thumb);
              if (safeThumb) {
                const ph = document.querySelector(`[data-lazy-thumb="${CSS.escape(b.id)}"]`);
                if (ph && ph.parentNode) {
                  const imgEl = document.createElement("img");
                  imgEl.className = "blot-thumb";
                  imgEl.src = safeThumb;
                  imgEl.alt = b.name || "";
                  ph.replaceWith(imgEl);
                }
              }
            }
          } finally {
            if (loaded.objectUrl) {
              try { URL.revokeObjectURL(loaded.objectUrl); } catch {}
            }
            if (loaded.img) {
              try { loaded.img.src = ""; } catch {}
            }
          }
        } catch {
          // 忽略單張縮圖生成失敗
        }
        await yieldToMain();
      }
      if (generatedAny && token === thumbBackfillToken) {
        scheduleSave();
      }
    })();
  }

  function renderBlotList() {
    const grp = getActiveGroup();
    const activeBlot = getActiveBlot();
    const listEl = document.getElementById("blotList");
    const countBadge = document.getElementById("blotCountBadge");
    if (countBadge) countBadge.textContent = `${grp ? grp.blots.length : 0} 張`;
    if (!grp || !grp.blots.length) {
      listEl.innerHTML = `<div style="text-align:center;color:#94a3b8;font-size:12px;padding:18px 8px;">尚未上傳圖片，支援一次上傳任意張數</div>`;
      return;
    }

    normalizeGroupBoxConfig(grp);
    let needsBackfill = false;
    listEl.innerHTML = grp.blots
      .map((b, idx) => {
        const isRef = b.role === "reference";
        const safeThumb = escapeHtml(sanitizeImageUrl(b.thumbDataUrl || ""));
        if (!safeThumb) needsBackfill = true;
        const thumbHtml = safeThumb
          ? `<img class="blot-thumb" src="${safeThumb}" alt="${escapeHtml(b.name)}" loading="lazy" decoding="async">`
          : `<div class="blot-thumb-placeholder" data-lazy-thumb="${escapeHtml(b.id)}" aria-hidden="true"></div>`;
        ensureBlotRoisMatchLaneCount(b, grp);
        const missingLabels = getMissingBoxLabels(b, grp);
        let roiTag = "";
        if (missingLabels.length === grp.boxCount) {
          roiTag = `<span class="tag-pill tag-sat" title="尚未在畫布上拉出測量框">尚未框選</span>`;
        } else if (missingLabels.length > 0) {
          const shortMissing = missingLabels.map((s) => s.replace("框框 ", "")).join("/");
          roiTag = `<span class="tag-pill tag-sat" title="尚缺 ${escapeHtml(missingLabels.join("、"))}，請於畫布補齊">缺框 ${escapeHtml(shortMissing)}</span>`;
        } else if (b.roiConfirmed === false) {
          roiTag = `<span class="tag-pill tag-sat" title="目前為預設測量框，請在畫布拖曳確認條帶位置">待確認 ROI</span>`;
        }
        const alert = getBlotAlertState(b);
        let warnTag = "";
        if (alert.overflowBitMode) {
          warnTag = `<span class="tag-pill tag-sat" title="原圖像素已超過目前所選位元滿量程上限，將削頂截斷">⚠️ 位元截斷</span>`;
        } else if (alert.suspectedBitMode) {
          const clipHint = alert.suspectedBitClipped ? "（已觸頂過曝）" : "";
          warnTag = `<span class="tag-pill tag-sat" title="疑為未移位 ${escapeHtml(alert.suspectedBitMode)} 相機原圖${clipHint}，建議切換定量位元">⚠️ 疑 ${escapeHtml(alert.suspectedBitMode)}</span>`;
        } else if (alert.suggestPolarity === "light") {
          warnTag = `<span class="tag-pill tag-sat" title="背景偏暗疑為黑底白帶，目前卻設為深色條帶（白底黑帶）">⚠️ 疑黑底白帶</span>`;
        } else if (alert.suggestPolarity === "dark") {
          warnTag = `<span class="tag-pill tag-sat" title="背景偏亮疑為白底黑帶，目前卻設為淺色條帶（黑底白帶）">⚠️ 疑白底黑帶</span>`;
        }
        return `
        <div class="blot-item ${b.id === activeBlot?.id ? "is-active" : ""}" data-blot-id="${escapeHtml(b.id)}">
          ${thumbHtml}
          <div class="blot-item-info">
            <div class="blot-item-name">${escapeHtml(b.name)}</div>
            <div class="blot-item-tags">
              <span class="tag-pill ${isRef ? "tag-ref" : "tag-target"}">${isRef ? "內參" : "目標蛋白"}</span>
              ${formatMwLabel(b.mw) ? `<span class="tag-mw">${escapeHtml(formatMwLabel(b.mw))}</span>` : ""}
              ${roiTag}
              ${warnTag}
            </div>
          </div>
          <div class="blot-item-actions">
            <button type="button" class="btn-ghost xs" data-move-analysis-blot="${idx}" data-dir="-1" title="上移" ${idx === 0 ? "disabled" : ""}>↑</button>
            <button type="button" class="btn-ghost xs" data-move-analysis-blot="${idx}" data-dir="1" title="下移" ${idx === grp.blots.length - 1 ? "disabled" : ""}>↓</button>
            <button type="button" class="btn-ghost xs danger" data-delete-blot="${escapeHtml(b.id)}" title="刪除此圖片">✕</button>
          </div>
        </div>`;
      })
      .join("");

    if (needsBackfill) {
      scheduleBackfillThumbnails(grp);
    }
  }

  function renderBoxConfigBar() {
    const grp = getActiveGroup();
    const blot = getActiveBlot();
    const boxCountInput = document.getElementById("boxCountInput");
    const bar = document.getElementById("boxConfigBar");
    const inputsWrap = document.getElementById("boxLaneInputsWrap");
    const statusEl = document.getElementById("boxConfigStatus");
    if (!grp) {
      if (bar) bar.hidden = true;
      return;
    }
    normalizeGroupBoxConfig(grp);
    const maxBoxes = Math.min(MAX_BOX_COUNT, grp.laneCount);
    if (boxCountInput) {
      boxCountInput.max = String(maxBoxes);
      if (document.activeElement !== boxCountInput) {
        boxCountInput.value = String(grp.boxCount);
      }
    }
    if (!bar || !inputsWrap || !statusEl) return;
    if (blot) ensureBlotRoisMatchLaneCount(blot, grp);
    const boxes = blot && Array.isArray(blot.stripBoxes) ? blot.stripBoxes : [];
    const titleEl = bar.querySelector(".box-config-title");

    if (grp.boxCount <= 1) {
      const b0 = boxes[0];
      const ang0 = b0 ? normalizeBoxAngle(b0.angle) : 0;
      if (!b0 || Math.abs(ang0) < 1e-4) {
        bar.hidden = true;
        return;
      }
      bar.hidden = false;
      if (titleEl) titleEl.textContent = "框選角度：";
      const accent = getBoxAccent(0, 1, blot?.role || "target");
      inputsWrap.innerHTML = `
        <div class="box-lane-pill is-drawn">
          <span class="box-lane-dot" style="background:${accent.stroke}"></span>
          <span>測量框</span>
          <label class="box-angle-wrap" title="框框獨立旋轉角度（-90° 至 90°，可輸入或拖曳畫布上 ↻ 把手微調）">
            <span class="box-angle-icon">↻</span>
            <input type="number" class="box-angle-input" min="-90" max="90" step="0.1" value="${ang0}" data-box-angle-idx="0" aria-label="測量框角度（度）">
            <span>°</span>
          </label>
          <button type="button" class="box-lane-clear-btn" data-reset-box-angle="0" title="將框框角度歸零">歸零</button>
        </div>`;
      statusEl.textContent = "雙擊畫布 ↻ 把手或點「歸零」可恢復水平";
      return;
    }

    bar.hidden = false;
    if (titleEl) titleEl.textContent = "各框設定：";
    const maxForOne = Math.max(1, grp.laneCount - (grp.boxCount - 1));

    inputsWrap.innerHTML = grp.boxLaneCounts
      .map((cnt, i) => {
        const label = getBoxLabel(i);
        const accent = getBoxAccent(i, grp.boxCount, blot?.role || "target");
        const box = boxes[i];
        const isDrawn = Boolean(box);
        const ang = isDrawn ? normalizeBoxAngle(box.angle) : 0;
        const angleCtrl = isDrawn
          ? `<label class="box-angle-wrap ${Math.abs(ang) > 0 ? "is-tilted" : ""}" title="框框 ${label} 獨立旋轉角度（-90° 至 90°，亦可拖曳畫布上 ↻ 把手旋轉，雙擊 ↻ 歸零）">
              <span class="box-angle-icon">↻</span>
              <input type="number" class="box-angle-input" min="-90" max="90" step="0.1" value="${ang}" data-box-angle-idx="${i}" aria-label="框框 ${label} 旋轉角度（度）">
              <span>°</span>
            </label>`
          : "";
        const clearBtn = isDrawn
          ? `<button type="button" class="box-lane-clear-btn" data-clear-single-box="${i}" title="清除框框 ${label} 以便重新拖曳">✕</button>`
          : "";
        return `
        <div class="box-lane-pill ${isDrawn ? "is-drawn" : ""}">
          <span class="box-lane-dot" style="background:${accent.stroke}"></span>
          <span>框框 ${label}</span>
          <input type="number" min="1" max="${maxForOne}" value="${cnt}" data-box-lane-idx="${i}" aria-label="框框 ${label} 泳道數">
          <span>道</span>
          ${angleCtrl}
          ${clearBtn}
        </div>`;
      })
      .join("");

    if (!blot) {
      statusEl.textContent = `合計 ${grp.laneCount} 道（共 ${grp.boxCount} 框）`;
    } else {
      const drawnCount = boxes.filter(Boolean).length;
      const nextEmpty = boxes.findIndex((b) => !b);
      if (nextEmpty === -1) {
        statusEl.textContent = `✓ 已完成全部 ${grp.boxCount} / ${grp.boxCount} 框（共 ${grp.laneCount} 道）`;
      } else {
        statusEl.textContent = `已框選 ${drawnCount} / ${grp.boxCount}（請拖曳拉出 框框 ${getBoxLabel(nextEmpty)} · ${grp.boxLaneCounts[nextEmpty]} 道）`;
      }
    }
  }

  function syncBlotControls() {
    const grp = getActiveGroup();
    const blot = getActiveBlot();
    const disabled = !blot;

    if (grp) normalizeGroupBoxConfig(grp);
    document.getElementById("laneCountInput").value = grp ? grp.laneCount : 6;
    renderBoxConfigBar();
    document.getElementById("blotNameInput").value = blot ? blot.name : "";
    document.getElementById("blotRoleSelect").value = blot ? blot.role : "target";
    document.getElementById("blotMwInput").value = blot ? blot.mw || "" : "";
    document.getElementById("bandPolaritySelect").value = blot ? blot.polarity || "dark" : "dark";
    const is16BitSource = Boolean(blot && blot.bitDepth === 16 && hasValidRaw16(blot));
    const bitDepthWrap = document.getElementById("bitDepthModeWrap");
    const bitDepthSel = document.getElementById("bitDepthModeSelect");
    if (bitDepthWrap) bitDepthWrap.style.display = is16BitSource ? "inline-flex" : "none";
    const allowedBitModes = ["16bit", "14bit", "12bit", "8bit"];
    if (bitDepthSel) {
      bitDepthSel.value = is16BitSource
        ? allowedBitModes.includes(blot.bitDepthMode)
          ? blot.bitDepthMode
          : "16bit"
        : "8bit";
    }
    const bgMode = blot ? (blot.bgMode === "border" ? "local_border" : blot.bgMode || "profile_baseline") : "profile_baseline";
    document.getElementById("bgModeSelect").value = bgMode;
    const radiusInput = document.getElementById("rollingRadiusInput");
    const radiusWrap = document.getElementById("rollingRadiusWrap");
    if (radiusInput) radiusInput.value = blot ? blot.rollingRadius || 100 : 100;
    if (radiusWrap) radiusWrap.style.display = bgMode === "rolling_ball" ? "inline-flex" : "none";
    document.getElementById("brightnessRange").value = blot?.adj?.brightness || 0;
    document.getElementById("contrastRange").value = blot?.adj?.contrast || 0;
    const rotVal = Number(blot?.adj?.rotate || 0);
    document.getElementById("rotateRange").value = rotVal;
    const rotNumEl = document.getElementById("rotateNumberInput");
    if (rotNumEl) rotNumEl.value = rotVal;
    document.getElementById("invertCheck").checked = Boolean(blot?.adj?.invert);

    const rot90 = ((Number(blot?.adj?.rotate90 || 0) % 360) + 360) % 360;
    const rot90Btn = document.getElementById("rotate90Btn");
    if (rot90Btn) {
      rot90Btn.textContent = rot90 ? `↻ 90° (${rot90}°)` : "↻ 90°";
      rot90Btn.classList.toggle("is-toggled", rot90 !== 0);
    }
    const flipH = Boolean(blot?.adj?.flipH);
    const flipHBtn = document.getElementById("flipHBtn");
    if (flipHBtn) {
      flipHBtn.classList.toggle("is-toggled", flipH);
      flipHBtn.title = flipH ? "水平翻轉（已啟用，點擊恢復）" : "水平翻轉";
    }

    [
      "blotNameInput",
      "blotRoleSelect",
      "blotMwInput",
      "bandPolaritySelect",
      "bitDepthModeSelect",
      "bgModeSelect",
      "rollingRadiusInput",
      "brightnessRange",
      "contrastRange",
      "rotateRange",
      "rotateNumberInput",
      "invertCheck",
      "rotate90Btn",
      "flipHBtn",
      "autoAlignRoiBtn",
      "applyRoiAllBtn",
      "applyBgAllBtn",
      "clearRoiBtn",
      "resetImageAdjBtn",
      "zoomRange",
      "fitCanvasBtn",
    ].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = disabled;
    });
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function getDividerPillLocalRect(box, divFrac, layout, geom = null) {
    const g = geom || getBoxPixelGeom(box, layout);
    const dx = divFrac * g.bw;
    const pw = 24;
    const ph = 18;
    const aboveTopPt = boxLocalToCanvasPt(dx, -ph - 6, g);
    const isBelow = aboveTopPt.pxY < 2;
    const py = isBelow ? g.bh + 6 : -ph - 6;
    return { x: dx - pw / 2, y: py, w: pw, h: ph, cx: dx, cy: py + ph / 2, isBelow };
  }

  function getBoxRotateHandleLocal(box, layout, geom = null) {
    const g = geom || getBoxPixelGeom(box, layout);
    const r = 10;
    const offset = 22;
    const rightPt = boxLocalToCanvasPt(g.bw + offset, g.bh / 2, g);
    const leftPt = boxLocalToCanvasPt(-offset, g.bh / 2, g);
    const pad = r + 2;
    const overflowOf = (pt) =>
      Math.max(0, pad - pt.pxX) +
      Math.max(0, pt.pxX - (layout.canvasW - pad)) +
      Math.max(0, pad - pt.pxY) +
      Math.max(0, pt.pxY - (layout.canvasH - pad));
    const rightOver = overflowOf(rightPt);
    const leftOver = overflowOf(leftPt);
    const useLeft = rightOver > 0 && leftOver < rightOver;
    const lx = useLeft ? -offset : g.bw + offset;
    const ly = g.bh / 2;
    const stemX1 = useLeft ? 0 : g.bw;
    const stemX2 = useLeft ? -(offset - r) : g.bw + (offset - r);
    return {
      lx,
      ly,
      r,
      side: useLeft ? "left" : "right",
      stemX1,
      stemX2,
      stemY: ly,
      canvasPt: useLeft ? leftPt : rightPt,
    };
  }

  function getBoxDeleteBtnLocalRect(box, layout, geom = null) {
    const g = geom || getBoxPixelGeom(box, layout);
    const size = 18;
    const divs = box.dividers || [];
    const lastDivX = divs.length ? divs[divs.length - 1] * g.bw : -Infinity;
    const abovePt = boxLocalToCanvasPt(g.bw - size / 2, -size - 6, g);
    const canPlaceAbove = abovePt.pxY >= 2 && g.bw - size - (lastDivX + 14) >= 2;
    let x;
    let y;
    if (canPlaceAbove) {
      x = g.bw - size;
      y = -size - 6;
    } else {
      const belowPt = boxLocalToCanvasPt(g.bw - size / 2, g.bh + 6 + size, g);
      if (belowPt.pxY <= layout.canvasH - 2) {
        x = g.bw - size;
        y = g.bh + 6;
      } else {
        x = g.bw - size;
        y = -size - 4;
      }
    }
    return { x, y, w: size, h: size, cx: x + size / 2, cy: y + size / 2 };
  }

  async function renderCanvas() {
    const grp = getActiveGroup();
    const blot = getActiveBlot();
    const canvas = document.getElementById("blotCanvas");
    const empty = document.getElementById("canvasEmptyState");

    if (!grp || !blot) {
      canvas.hidden = true;
      canvas.width = 0;
      canvas.height = 0;
      canvas.style.width = "";
      canvas.style.height = "";
      empty.hidden = false;
      return;
    }

    empty.hidden = true;
    canvas.hidden = false;

    const token = ++canvasRenderToken;
    normalizeGroupBoxConfig(grp);
    ensureBlotRoisMatchLaneCount(blot, grp);
    let adjCanvas;
    try {
      adjCanvas = await getAdjustedCanvas(blot);
    } catch (err) {
      if (token !== canvasRenderToken || state.activeBlotId !== blot.id) return;
      console.warn(`條帶「${blot.name || blot.id}」預覽載入失敗：`, err);
      canvas.hidden = true;
      empty.hidden = false;
      showToast(`圖片「${blot.name || "未命名"}」解碼失敗，請重新上傳或還原備份`);
      return;
    }
    if (token !== canvasRenderToken || state.activeBlotId !== blot.id) return;

    const maxW = 960;
    const minW = 480;
    const baseScale =
      adjCanvas.width > maxW
        ? maxW / adjCanvas.width
        : adjCanvas.width < minW
          ? Math.min(2.5, minW / Math.max(1, adjCanvas.width))
          : 1;
    const imgW = Math.max(1, Math.round(adjCanvas.width * baseScale));
    const imgH = Math.max(1, Math.round(adjCanvas.height * baseScale));
    // 於圖片四周預留深色安全邊距，確保扁長裁切條帶（如 500×50px）的 ↔ 調整鈕、↻ 旋轉把手、✕ 清除鈕與泳道標籤永不被畫布裁切
    const padX = 36;
    const padTop = 32;
    const padBot = 28;
    const cw = imgW + padX * 2;
    const ch = imgH + padTop + padBot;
    canvasLayout = { imgX: padX, imgY: padTop, imgW, imgH, canvasW: cw, canvasH: ch };

    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const nextStyleW = `${Math.round(cw * canvasZoom)}px`;
    const nextStyleH = `${Math.round(ch * canvasZoom)}px`;
    if (canvas.style.width !== nextStyleW) canvas.style.width = nextStyleW;
    if (canvas.style.height !== nextStyleH) canvas.style.height = nextStyleH;

    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(adjCanvas, padX, padTop, imgW, imgH);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
    ctx.lineWidth = 1;
    ctx.strokeRect(padX - 0.5, padTop - 0.5, imgW + 1, imgH + 1);

    const boxes = Array.isArray(blot.stripBoxes) ? blot.stripBoxes : [];
    const boxCount = grp.boxCount;

    // 繪製每一個已拉出的框框（單框或多框 A、B、C...，支援各自獨立旋轉角度）
    for (let bIdx = 0; bIdx < boxCount; bIdx++) {
      const box = boxes[bIdx];
      if (!box) continue;

      const geom = getBoxPixelGeom(box, canvasLayout);
      const { bw, bh, angle } = geom;
      const { stroke: accent, fill: fillTint } = getBoxAccent(bIdx, boxCount, blot.role);
      const laneOffset = getBoxLaneOffset(grp.boxLaneCounts, bIdx);

      ctx.save();
      ctx.translate(geom.cx, geom.cy);
      ctx.rotate(geom.rad);
      ctx.translate(-bw / 2, -bh / 2);

      // 1. 外框半透明底色
      ctx.fillStyle = fillTint;
      ctx.fillRect(0, 0, bw, bh);

      // 2. 內部泳道垂直分隔線
      const edges = [0, ...(box.dividers || []), 1];
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.4;
      for (let i = 1; i < edges.length - 1; i++) {
        const lx = edges[i] * bw;
        ctx.beginPath();
        ctx.moveTo(lx, 0);
        ctx.lineTo(lx, bh);
        ctx.stroke();
      }

      // 每個泳道的樣本標籤（置於框下，預留底距確保扁長條帶也不重疊或裁切）
      const hasDividers = (box.dividers || []).length > 0;
      const firstPillBelow = hasDividers && getDividerPillLocalRect(box, box.dividers[0], canvasLayout, geom).isBelow;
      ctx.font = "600 11px Arial, 'Microsoft JhengHei', sans-serif";
      ctx.textAlign = "center";
      for (let i = 0; i < edges.length - 1; i++) {
        const globalIdx = laneOffset + i;
        const cellMidX = ((edges[i] + edges[i + 1]) / 2) * bw;
        const label = grp.lanes[globalIdx]?.name || `L${globalIdx + 1}`;
        const labelTop = firstPillBelow ? bh + 28 : bh + 4;
        const belowCheckPt = boxLocalToCanvasPt(cellMidX, labelTop + 15, geom);
        const drawTop = belowCheckPt.pxY <= ch - 2 ? labelTop : Math.max(2, bh - 17);
        const tw = ctx.measureText(label).width + 8;
        ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
        drawRoundedRect(ctx, cellMidX - tw / 2, drawTop, tw, 15, 4);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.fillText(label, cellMidX, drawTop + 11);
      }

      // 3. 外框主線
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2.2;
      ctx.strokeRect(0, 0, bw, bh);

      // 4. 外框四角縮放點
      const corners = [
        [0, 0],
        [bw, 0],
        [0, bh],
        [bw, bh],
      ];
      for (const [cx, cy] of corners) {
        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = accent;
        ctx.lineWidth = 2;
        ctx.fillRect(cx - 4, cy - 4, 8, 8);
        ctx.strokeRect(cx - 4, cy - 4, 8, 8);
      }

      // 5. 各分隔線上方的 ↔ 可拖曳間距調整按鈕
      (box.dividers || []).forEach((divFrac, idx) => {
        const pill = getDividerPillLocalRect(box, divFrac, canvasLayout, geom);
        const isHot =
          (hoverDivider.boxIndex === bIdx && hoverDivider.index === idx) ||
          (dragState?.mode === "divider" && dragState.boxIndex === bIdx && dragState.index === idx);

        ctx.save();
        ctx.strokeStyle = isHot ? accent : "rgba(37, 99, 235, 0.45)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        if (pill.isBelow) {
          ctx.moveTo(pill.cx, bh);
          ctx.lineTo(pill.cx, pill.y);
        } else {
          ctx.moveTo(pill.cx, pill.y + pill.h);
          ctx.lineTo(pill.cx, 0);
        }
        ctx.stroke();

        ctx.shadowColor = "rgba(15, 23, 42, 0.22)";
        ctx.shadowBlur = 4;
        ctx.shadowOffsetY = 1;
        ctx.fillStyle = isHot ? accent : "#ffffff";
        drawRoundedRect(ctx, pill.x, pill.y, pill.w, pill.h, 5);
        ctx.fill();
        ctx.shadowColor = "transparent";

        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.4;
        drawRoundedRect(ctx, pill.x, pill.y, pill.w, pill.h, 5);
        ctx.stroke();

        ctx.fillStyle = isHot ? "#ffffff" : accent;
        ctx.font = "700 12px Arial, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("↔", pill.cx, pill.cy + 0.5);
        ctx.restore();
      });

      // 6. 多框模式：繪製個別框框清除按鈕 ✕（置於框外，不遮擋內部條帶；各框以顏色區分）
      if (boxCount > 1) {
        const delRect = getBoxDeleteBtnLocalRect(box, canvasLayout, geom);
        const delHot = hoverDeleteBoxIdx === bIdx;
        ctx.save();
        ctx.fillStyle = delHot ? "#dc2626" : "rgba(15, 23, 42, 0.78)";
        drawRoundedRect(ctx, delRect.x, delRect.y, delRect.w, delRect.h, 4);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.font = "700 11px Arial, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("✕", delRect.cx, delRect.cy + 0.5);
        ctx.restore();
      }

      // 7. 框框獨立旋轉把手 ↻（置於右側中點，若貼近畫布右緣自動翻至左側；拖曳旋轉、雙擊歸零）
      const rotH = getBoxRotateHandleLocal(box, canvasLayout, geom);
      const isRotDragging = dragState?.mode === "rotate-box" && dragState.boxIndex === bIdx;
      const isRotHot = hoverRotateBoxIdx === bIdx || isRotDragging;
      ctx.save();
      ctx.strokeStyle = isRotHot ? accent : "rgba(37, 99, 235, 0.55)";
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(rotH.stemX1, rotH.stemY);
      ctx.lineTo(rotH.stemX2, rotH.stemY);
      ctx.stroke();

      ctx.shadowColor = "rgba(15, 23, 42, 0.24)";
      ctx.shadowBlur = 4;
      ctx.shadowOffsetY = 1;
      ctx.fillStyle = isRotHot ? accent : Math.abs(angle) > 0 ? "#eff6ff" : "#ffffff";
      ctx.beginPath();
      ctx.arc(rotH.lx, rotH.ly, rotH.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowColor = "transparent";

      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.6;
      ctx.stroke();

      ctx.fillStyle = isRotHot ? "#ffffff" : accent;
      ctx.font = "700 12px Arial, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("↻", rotH.lx, rotH.ly + 0.5);
      ctx.restore();

      ctx.restore();

      // 8. 若正在旋轉或該框已有傾斜角度，於把手上方以水平正向標籤顯示角度值（便於精準對位）
      if (isRotDragging || Math.abs(angle) > 0) {
        const badgePt = rotH.canvasPt;
        const angText = `${angle > 0 ? "+" : ""}${angle.toFixed(1)}°`;
        ctx.save();
        ctx.font = "700 10.5px ui-monospace, Consolas, monospace";
        const tw = ctx.measureText(angText).width + 10;
        const th = 16;
        const bx = Math.max(2, Math.min(cw - tw - 2, badgePt.pxX - tw / 2));
        const by = badgePt.pxY - rotH.r - th - 4 >= 2 ? badgePt.pxY - rotH.r - th - 4 : badgePt.pxY + rotH.r + 4;
        ctx.fillStyle = isRotDragging ? accent : "rgba(15, 23, 42, 0.80)";
        drawRoundedRect(ctx, bx, by, tw, th, 4);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(angText, bx + tw / 2, by + th / 2 + 0.5);
        ctx.restore();
      }
    }

    // 若仍有尚未拉出的框框，在頂部顯示清楚引導提示（扁長條帶置於頂部安全區，避免遮住條帶）
    const nextEmpty = boxes.findIndex((b) => !b);
    if (nextEmpty !== -1) {
      const drawnCount = boxes.filter(Boolean).length;
      const hintText =
        boxCount <= 1
          ? "請在條帶上按住滑鼠拖曳，拉出長形測量框"
          : drawnCount === 0
            ? `請在圖片上拖曳拉出「框框 ${getBoxLabel(nextEmpty)}」（${grp.boxLaneCounts[nextEmpty]} 個泳道）— 共 ${boxCount} 框`
            : `已建立 ${drawnCount}/${boxCount} 框，請於別處拖曳拉出「框框 ${getBoxLabel(nextEmpty)}」（${grp.boxLaneCounts[nextEmpty]} 個泳道）`;
      ctx.save();
      const compactHint = imgH < 90;
      ctx.font = compactHint ? "600 11px 'Microsoft JhengHei', sans-serif" : "600 12px 'Microsoft JhengHei', sans-serif";
      const pillH = compactHint ? 22 : 28;
      const pillY = compactHint ? 4 : padTop + 10;
      const pillW = Math.min(cw - 16, Math.max(240, ctx.measureText(hintText).width + 26));
      ctx.fillStyle = "rgba(15, 23, 42, 0.82)";
      drawRoundedRect(ctx, cw / 2 - pillW / 2, pillY, pillW, pillH, 7);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(hintText, cw / 2, pillY + pillH / 2);
      ctx.restore();
    }
  }

  const PAIR_ID_PRESETS = Array.from({ length: 15 }, (_, i) => `P${i + 1}`);
  let activePairMenuIdx = null;
  let activePairMenuBtn = null;

  function ensurePairIdMenuEl() {
    let menu = document.getElementById("pairIdDropdownMenu");
    if (!menu) {
      menu = document.createElement("div");
      menu.id = "pairIdDropdownMenu";
      menu.className = "pair-id-menu";
      menu.setAttribute("role", "listbox");
      menu.hidden = true;
      document.body.appendChild(menu);
      menu.addEventListener("click", (e) => {
        const opt = e.target.closest("[data-pair-val]");
        if (!opt || activePairMenuIdx == null) return;
        const grp = getActiveGroup();
        if (!grp || !grp.lanes[activePairMenuIdx]) {
          closePairIdMenu();
          return;
        }
        const val = opt.dataset.pairVal;
        grp.lanes[activePairMenuIdx].pairId = val;
        const input = document.querySelector(
          `#laneMetaGrid input[data-lane-idx="${activePairMenuIdx}"][data-lane-field="pairId"]`
        );
        if (input) input.value = val;
        closePairIdMenu();
        renderQuantTable();
        scheduleSave();
      });
    }
    return menu;
  }

  function closePairIdMenu() {
    const menu = document.getElementById("pairIdDropdownMenu");
    if (menu) menu.hidden = true;
    if (activePairMenuBtn) {
      activePairMenuBtn.setAttribute("aria-expanded", "false");
      activePairMenuBtn = null;
    }
    activePairMenuIdx = null;
  }

  function openPairIdMenu(idx, btnEl) {
    const grp = getActiveGroup();
    if (!grp || !grp.lanes[idx]) return;
    if (activePairMenuIdx === idx && activePairMenuBtn === btnEl) {
      closePairIdMenu();
      return;
    }
    closePairIdMenu();
    const menu = ensurePairIdMenuEl();
    const currentVal = String(grp.lanes[idx].pairId || "").trim();
    const optionsHtml = PAIR_ID_PRESETS.map(
      (p) =>
        `<button type="button" class="pair-id-option${currentVal === p ? " is-selected" : ""}" role="option" aria-selected="${currentVal === p ? "true" : "false"}" data-pair-val="${p}">${p}</button>`
    ).join("");
    menu.innerHTML =
      optionsHtml +
      `<button type="button" class="pair-id-option pair-id-option-clear" role="option" data-pair-val="">清除</button>`;

    menu.hidden = false;
    activePairMenuIdx = idx;
    activePairMenuBtn = btnEl;
    btnEl.setAttribute("aria-expanded", "true");

    const combo = btnEl.closest(".pair-id-combo") || btnEl;
    const rect = combo.getBoundingClientRect();
    const menuW = Math.max(132, Math.round(rect.width));
    menu.style.width = `${menuW}px`;
    const menuH = menu.offsetHeight || 200;
    const spaceBelow = window.innerHeight - rect.bottom;
    const top = spaceBelow >= menuH + 8 || spaceBelow >= rect.top ? rect.bottom + 4 : Math.max(8, rect.top - menuH - 4);
    const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - menuW - 8));
    menu.style.top = `${Math.round(top)}px`;
    menu.style.left = `${Math.round(left)}px`;
  }

  function renderLaneMetaEditor() {
    closePairIdMenu();
    const grp = getActiveGroup();
    const grid = document.getElementById("laneMetaGrid");
    if (!grp) return;
    normalizeGroupBoxConfig(grp);

    const pairToggleEl = document.getElementById("enablePairIdCheck");
    if (pairToggleEl) pairToggleEl.checked = Boolean(grp.enablePairId);

    while (grp.lanes.length < grp.laneCount) {
      // 新泳道繼承最後一道的分組，避免憑空產生「Group」假分組
      const lastGroup = grp.lanes.length ? grp.lanes[grp.lanes.length - 1].group : "Control";
      grp.lanes.push({ name: `S${grp.lanes.length + 1}`, group: lastGroup || "Control", pairId: "" });
    }
    if (grp.lanes.length > grp.laneCount) {
      grp.lanes = grp.lanes.slice(0, grp.laneCount);
    }

    const showPairInput = Boolean(grp.enablePairId);
    const activeBlot = getActiveBlot();
    grid.innerHTML = grp.lanes
      .map((lane, idx) => {
        let boxBadge = "";
        if (grp.boxCount > 1) {
          const { boxIdx } = getLaneBoxIndex(grp.boxLaneCounts, idx);
          const accent = getBoxAccent(boxIdx, grp.boxCount, activeBlot?.role || "target");
          boxBadge = `<span class="lane-box-badge" style="background:${accent.stroke}">框${getBoxLabel(boxIdx)}</span>`;
        }
        const pairInputHtml = showPairInput
          ? `
        <div class="pair-id-combo">
          <input type="text" value="${escapeHtml(lane.pairId || "")}" data-lane-idx="${idx}" data-lane-field="pairId" placeholder="配對編號 (如 P1)" autocomplete="off">
          <button type="button" class="pair-id-arrow" data-pair-dropdown-idx="${idx}" title="點選展開 P1–P15 配對編號選單" aria-label="展開泳道 ${idx + 1} 配對編號選單" aria-haspopup="listbox" aria-expanded="false">▾</button>
        </div>`
          : "";
        return `
      <div class="lane-meta-cell">
        <div class="lane-meta-head">
          <span>泳道 ${idx + 1}</span>
          ${boxBadge}
        </div>
        <input type="text" value="${escapeHtml(lane.name)}" data-lane-idx="${idx}" data-lane-field="name" placeholder="樣本名稱">
        <input type="text" value="${escapeHtml(lane.group)}" data-lane-idx="${idx}" data-lane-field="group" placeholder="實驗分組">
        ${pairInputHtml}
      </div>`;
      })
      .join("");
  }

  function renderQuantSelectors() {
    const grp = getActiveGroup();
    if (!grp) return;

    const refSel = document.getElementById("refBlotSelect");
    const refs = grp.blots.filter((b) => b.role === "reference");

    // 若原內參已被刪除則清空；僅在未手動選「不除內參」時自動帶入第一張內參
    if (grp.refBlotId && !grp.blots.some((b) => b.id === grp.refBlotId)) {
      grp.refBlotId = "";
    }
    if (!grp.refBlotId && !grp.refManualNone && refs.length) {
      grp.refBlotId = refs[0].id;
    }

    refSel.innerHTML =
      `<option value="">（不除內參）</option>` +
      grp.blots
        .map(
          (b) =>
            `<option value="${escapeHtml(b.id)}" ${b.id === grp.refBlotId ? "selected" : ""}>${escapeHtml(b.name)}${b.role === "reference" ? " [內參]" : ""}</option>`
        )
        .join("");

    const ctrlSel = document.getElementById("controlGroupSelect");
    const uniqueGroups = [...new Set(grp.lanes.map((l) => (l.group || "").trim() || "未分組"))];
    if (!grp.controlGroup || !uniqueGroups.includes(grp.controlGroup)) {
      grp.controlGroup = uniqueGroups[0] || "";
    }
    ctrlSel.innerHTML = uniqueGroups.length
      ? uniqueGroups
          .map((g) => `<option value="${escapeHtml(g)}" ${g === grp.controlGroup ? "selected" : ""}>${escapeHtml(g)}</option>`)
          .join("")
      : `<option value="">未設定分組</option>`;
  }

  function computeGroupMetrics(grp) {
    const refBlot = grp.blots.find((b) => b.id === grp.refBlotId) || null;
    const rows = [];

    for (const blot of grp.blots) {
      const isSelfRef = Boolean(refBlot && blot.id === refBlot.id);
      const qList = blot.quant || [];
      const refQList = refBlot?.quant || [];
      const ratios = [];

      for (let i = 0; i < grp.laneCount; i++) {
        // 缺少定量結果（例如已清除 ROI）或旋轉泳道 100% 落在影像外（area === 0）時以 null 表示，絕不當作 0 進入統計
        const qRaw = qList[i];
        const isTotalOob = Boolean(qRaw && qRaw.area === 0 && qRaw.outOfBoundsWarning);
        const hasQ = Boolean(qRaw) && (qRaw.area == null || qRaw.area > 0) && Number.isFinite(qRaw.netIntDen);
        const q = qRaw || {};
        const net = hasQ ? q.netIntDen : null;
        const raw = hasQ ? q.rawIntDen ?? null : null;
        const bgMean = q.bgMean ?? 0;
        const satPixels = q.saturatedPixels ?? 0;
        const satPct = q.saturatedPct ?? 0;
        const clippedPct = q.clippedPct ?? 0;
        const outOfBoundsWarning = Boolean((hasQ || isTotalOob) && q.outOfBoundsWarning);
        const zeroNetWarning = Boolean(hasQ && q.zeroNetWarning);
        const refQ = refBlot ? refQList[i] : null;
        const refValid = Boolean(refQ) && (refQ.area == null || refQ.area > 0) && Number.isFinite(refQ.netIntDen);
        const refNet = refValid ? refQ.netIntDen : 0;
        const ratio = !hasQ || isSelfRef ? null : refBlot ? (refNet > 0 ? net / refNet : null) : net;
        ratios.push({ laneIdx: i, net, raw, bgMean, satPixels, satPct, clippedPct, outOfBoundsWarning, isTotalOob, zeroNetWarning, ratio });
      }

      // 對照組均值歸一化（納入所有有限非空值再驗證均值 > 0，確保對照組歸一化均值 = 1.0；空組名統一視同「未分組」）
      const ctrlVals = ratios
        .filter((r) => ((grp.lanes[r.laneIdx]?.group || "").trim() || "未分組") === grp.controlGroup)
        .map((r) => r.ratio)
        .filter((v) => v != null && Number.isFinite(v));
      const rawCtrlMean = ctrlVals.length
        ? ctrlVals.reduce((s, v) => s + v, 0) / ctrlVals.length
        : 0;
      const ctrlMean = rawCtrlMean > 0 ? rawCtrlMean : 0;
      const fallbackNative16 = Boolean(
        blot.bitDepth === 16 && hasValidRaw16(blot) && blot.bitDepthMode !== "8bit"
      );

      ratios.forEach((r) => {
        const laneQuant = blot.quant?.[r.laneIdx];
        rows.push({
          blotId: blot.id,
          protein: (blot.name || "").trim() || "未命名蛋白",
          role: blot.role,
          isSelfRef,
          roiConfirmed: blot.roiConfirmed !== false,
          bitDepth:
            laneQuant?.bitDepth ||
            (fallbackNative16
              ? blot.bitDepthMode === "14bit"
                ? 14
                : blot.bitDepthMode === "12bit"
                  ? 12
                  : 16
              : 8),
          native16Bit: laneQuant != null ? Boolean(laneQuant.native16Bit) : fallbackNative16,
          laneIdx: r.laneIdx,
          laneName: (grp.lanes[r.laneIdx]?.name || `L${r.laneIdx + 1}`).trim(),
          group: (grp.lanes[r.laneIdx]?.group || "未分組").trim() || "未分組",
          pairId: (grp.lanes[r.laneIdx]?.pairId || "").trim(),
          rawIntDen: r.raw,
          bgMean: r.bgMean,
          netIntDen: r.net,
          satPixels: r.satPixels,
          satPct: r.satPct,
          clippedPct: r.clippedPct,
          outOfBoundsWarning: r.outOfBoundsWarning,
          isTotalOob: r.isTotalOob,
          zeroNetWarning: r.zeroNetWarning,
          ratio: refBlot && !isSelfRef ? r.ratio : null,
          normalized: !isSelfRef && ctrlMean > 0 && r.ratio != null ? r.ratio / ctrlMean : null,
        });
      });
    }
    return rows;
  }

  function renderQuantTable() {
    const grp = getActiveGroup();
    const head = document.getElementById("quantTableHead");
    const body = document.getElementById("quantTableBody");
    if (!grp || !grp.blots.length) {
      head.innerHTML = "";
      body.innerHTML = `<tr><td style="text-align:center;color:#94a3b8;padding:24px;">請先上傳條帶圖片，系統將自動計算每個泳道的灰階積分與歸一化數值</td></tr>`;
      return;
    }

    const showPairCol = Boolean(grp.enablePairId);
    head.innerHTML = `
      <tr>
        <th>蛋白名稱</th>
        <th>角色</th>
        <th>泳道</th>
        <th>實驗分組</th>
        ${showPairCol ? "<th>配對編號</th>" : ""}
        <th class="num-cell">原始積分 (Raw Vol.)</th>
        <th class="num-cell">扣除背景體積 (Adj. Vol.)</th>
        <th>訊號狀態</th>
        <th class="num-cell">目標 / 內參比值</th>
        <th class="num-cell">歸一化相對表達量</th>
      </tr>`;

    const rows = computeGroupMetrics(grp);
    body.innerHTML = rows
      .map((r) => {
        const hasData = r.netIntDen != null;
        const isSat = hasData && r.satPixels >= 3 && r.satPct >= 0.5;
        const isZeroNet = hasData && r.zeroNetWarning;
        const isOob = hasData && r.outOfBoundsWarning;
        let satBadge;
        if (!hasData) {
          satBadge = r.isTotalOob
            ? `<span class="tag-pill tag-sat" title="此泳道旋轉測量框完全落在圖片邊界之外（有效像素為 0），已自動排除於統計之外">⚠️ 完全超出邊界</span>`
            : `<span style="color:#94a3b8;">—</span>`;
        } else {
          const badges = [];
          if (isSat) {
            badges.push(`<span class="tag-pill tag-sat" title="偵測到 ${r.satPixels} 個飽和像素 (${r.satPct.toFixed(1)}%)，條帶可能過曝影響線性定量">⚠️ 過曝 ${r.satPct.toFixed(1)}%</span>`);
          }
          if (isZeroNet) {
            badges.push(`<span class="tag-pill tag-sat" title="扣除背景後淨值為 0（基線高於或等於 ROI 平均訊號），請檢查 ROI 上下緣是否切到條帶或確認條帶極性">⚠️ 無淨訊號</span>`);
          }
          if (isOob) {
            badges.push(`<span class="tag-pill tag-sat" title="此泳道旋轉測量框有 ${r.clippedPct.toFixed(1)}% 區域超出圖片邊界（系統已自動排除越界像素，建議微調框框位置）">⚠️ 超出邊界 ${r.clippedPct.toFixed(0)}%</span>`);
          }
          satBadge = badges.length ? badges.join(" ") : `<span class="tag-pill tag-ok">正常</span>`;
        }
        const depthBadge = r.native16Bit
          ? ` <span class="tag-pill tag-ref">${r.bitDepth}-bit 原圖</span>`
          : ' <span class="tag-pill" style="background:#f1f5f9;color:#475569;">8-bit</span>';
        const roiBadge = !r.roiConfirmed
          ? ' <span class="tag-pill tag-sat" title="此圖片仍使用預設測量框，尚未手動確認 ROI">待確認 ROI</span>'
          : "";
        const ratioCell = r.isSelfRef
          ? `<span style="color:#94a3b8;" title="此蛋白已設為內參基準，不與自身計算比值">— (基準)</span>`
          : r.ratio != null
            ? r.ratio.toFixed(4)
            : "—";
        const normCell = r.isSelfRef
          ? `<span style="color:#94a3b8;" title="內參基準本身不顯示 1.000 歸一化值；若需檢驗內參穩定度，請至統計頁切換「扣除背景原始灰階值」">—</span>`
          : `<b>${r.normalized != null ? r.normalized.toFixed(3) : "—"}</b>`;
        return `
      <tr>
        <td><b>${escapeHtml(r.protein)}</b>${depthBadge}${roiBadge}</td>
        <td><span class="tag-pill ${r.role === "reference" ? "tag-ref" : "tag-target"}">${r.role === "reference" ? "內參" : "目標"}</span></td>
        <td>${escapeHtml(r.laneName)}</td>
        <td>${escapeHtml(r.group)}</td>
        ${showPairCol ? `<td>${r.pairId ? escapeHtml(r.pairId) : `<span style="color:#94a3b8;">—</span>`}</td>` : ""}
        <td class="num-cell">${r.rawIntDen != null ? r.rawIntDen.toLocaleString() : "—"}</td>
        <td class="num-cell">${r.netIntDen != null ? r.netIntDen.toLocaleString() : "—"}</td>
        <td>${satBadge}</td>
        <td class="num-cell">${ratioCell}</td>
        <td class="num-cell">${normCell}</td>
      </tr>`;
      })
      .join("");
  }

  const BG_MODE_LABELS = {
    profile_baseline: "ROI 上下緣線性基線（上下外緣 2px）",
    rolling_ball: "1D 滑動拋物面滾球（類似 Bio-Rad 原理）",
    local_border: "局部上下邊界中位數扣除",
    border: "局部上下邊界中位數扣除",
    none: "不扣除背景 (Raw IntDen)",
  };

  async function renderLaneProfilePreview() {
    const bodyEl = document.getElementById("laneProfileBody");
    const stageEl = document.getElementById("laneProfileStage");
    const metricsEl = document.getElementById("laneProfileMetrics");
    const laneSel = document.getElementById("profileLaneSelect");
    const laneSelWrap = document.getElementById("profileLaneSelectWrap");
    const sharedYWrap = document.getElementById("profileSharedYWrap");
    const sharedYCheck = document.getElementById("profileSharedYCheck");
    const gridBtn = document.getElementById("profileModeGridBtn");
    const detailBtn = document.getElementById("profileModeDetailBtn");
    const toggleBtn = document.getElementById("toggleProfileCardBtn");
    if (!bodyEl || !stageEl) return;

    if (gridBtn) gridBtn.classList.toggle("is-active", profileViewMode === "grid");
    if (detailBtn) detailBtn.classList.toggle("is-active", profileViewMode === "detail");
    if (toggleBtn) {
      toggleBtn.textContent = profileCardCollapsed ? "展開" : "收合";
      toggleBtn.setAttribute("aria-expanded", profileCardCollapsed ? "false" : "true");
    }
    bodyEl.hidden = profileCardCollapsed;
    if (profileCardCollapsed) return;

    const grp = getActiveGroup();
    const blot = getActiveBlot();
    if (!grp || !blot) {
      if (laneSelWrap) laneSelWrap.hidden = true;
      if (sharedYWrap) sharedYWrap.hidden = true;
      if (metricsEl) metricsEl.hidden = true;
      stageEl.innerHTML = `<div class="profile-empty">上傳並選取條帶圖片後，此處將顯示各泳道的灰階波峰與背景扣除基線曲線</div>`;
      return;
    }

    ensureBlotRoisMatchLaneCount(blot, grp);
    if (!blot.rois || !blot.rois.length || blot.rois.every((r) => !r)) {
      if (laneSelWrap) laneSelWrap.hidden = true;
      if (sharedYWrap) sharedYWrap.hidden = true;
      if (metricsEl) metricsEl.hidden = true;
      stageEl.innerHTML = `<div class="profile-empty">目前尚未拉出測量框（ROI），請在上方畫布拖曳拉出測量框以預覽泳道輪廓曲線</div>`;
      return;
    }

    // 從 IndexedDB 載入的舊 quant 不含暫存剖面陣列，於檢視時即時重算補回
    const token = ++profileRenderToken;
    const needsRecompute =
      !Array.isArray(blot.quant) ||
      blot.quant.length !== blot.rois.length ||
      blot.rois.some((roi, idx) => (roi ? !blot.quant[idx] || !blot.quant[idx].profile : blot.quant[idx] != null));
    if (needsRecompute) {
      await recomputeBlotQuant(blot, grp);
      if (token !== profileRenderToken || state.activeBlotId !== blot.id) return;
      renderQuantTable();
    }

    const qList = blot.quant || [];
    if (!qList.length || qList.every((q) => !q)) return;
    if (selectedProfileLaneIdx >= qList.length || !qList[selectedProfileLaneIdx]) {
      const firstValid = qList.findIndex((q) => Boolean(q));
      selectedProfileLaneIdx = firstValid >= 0 ? firstValid : 0;
    }

    if (laneSel) {
      laneSel.innerHTML = qList
        .map((q, idx) => {
          const ln = (grp.lanes[idx]?.name || `L${idx + 1}`).trim();
          const lg = (grp.lanes[idx]?.group || "未分組").trim();
          const suffix = q ? "" : "（未框選）";
          return `<option value="${idx}" ${idx === selectedProfileLaneIdx ? "selected" : ""} ${!q ? "disabled" : ""}>泳道 ${idx + 1}：${escapeHtml(ln)} (${escapeHtml(lg)})${suffix}</option>`;
        })
        .join("");
    }

    if (laneSelWrap) laneSelWrap.hidden = profileViewMode !== "detail";
    if (sharedYWrap) sharedYWrap.hidden = profileViewMode !== "grid";

    let maxPeak = 1;
    let maxLvl = qList.find((q) => q?.profile?.maxLevel)?.profile?.maxLevel || 255;
    let sharedSatMax = 0;
    for (const q of qList) {
      const p = q?.profile;
      if (!p) continue;
      if (p.maxLevel > maxLvl) maxLvl = p.maxLevel;
      for (const v of p.signal || []) if (v > maxPeak) maxPeak = v;
      for (const b of p.baseline || []) if (b > maxPeak) maxPeak = b;
      const showSat = (q.saturatedPixels || 0) > 0 || p.peakSignal >= p.satThreshold * 0.88;
      if (showSat && p.satThreshold * 1.04 > sharedSatMax) {
        sharedSatMax = p.satThreshold * 1.04;
      }
    }
    const sharedYMax = Math.max(
      sharedSatMax,
      Math.min(maxLvl * 1.06, Math.max(maxPeak * 1.15, maxLvl * 0.12))
    );

    if (profileViewMode === "grid") {
      if (metricsEl) metricsEl.hidden = true;
      const useSharedY = sharedYCheck ? sharedYCheck.checked : true;
      stageEl.innerHTML = `<div class="profile-grid">${qList
        .map((q, idx) => {
          const ln = (grp.lanes[idx]?.name || `L${idx + 1}`).trim();
          const lg = (grp.lanes[idx]?.group || "").trim();
          if (!q) {
            const { boxIdx } = getLaneBoxIndex(grp.boxLaneCounts, idx);
            return `
            <div class="profile-mini-card" style="opacity:0.65;cursor:default;">
              <div class="profile-mini-head">
                <span class="profile-mini-title">${escapeHtml(ln)}${lg ? ` · ${escapeHtml(lg)}` : ""}</span>
                <span class="profile-mini-vol">未框選</span>
              </div>
              <div style="height:78px;display:grid;place-items:center;font-size:11px;color:#94a3b8;background:#fff;border:1px dashed var(--border);border-radius:6px;">待拉出框框 ${getBoxLabel(boxIdx)}</div>
            </div>`;
          }
          const isTotalOob = Boolean(q.area === 0 && q.outOfBoundsWarning);
          const isSat = !isTotalOob && q.saturatedPixels >= 3 && q.saturatedPct >= 0.5;
          const isZeroNet = !isTotalOob && Boolean(q.zeroNetWarning);
          const isOob = Boolean(q.outOfBoundsWarning);
          const svg = window.BlotQuant.renderLaneProfileSvg(q, {
            compact: true,
            yMax: useSharedY ? sharedYMax : 0,
          });
          const volLabel = isTotalOob
            ? "⚠️ 完全越界"
            : `${isSat || isZeroNet || isOob ? "⚠️ " : ""}${q.netIntDen.toLocaleString()}`;
          return `
            <button type="button" class="profile-mini-card ${idx === selectedProfileLaneIdx ? "is-selected" : ""}" data-profile-lane="${idx}" title="點擊放大檢視泳道 ${idx + 1} 細部基線">
              <div class="profile-mini-head">
                <span class="profile-mini-title">${escapeHtml(ln)}${lg ? ` · ${escapeHtml(lg)}` : ""}</span>
                <span class="profile-mini-vol">${volLabel}</span>
              </div>
              ${svg}
            </button>`;
        })
        .join("")}</div>`;
    } else {
      const q = qList[selectedProfileLaneIdx];
      if (!q) return;
      const ln = (grp.lanes[selectedProfileLaneIdx]?.name || `L${selectedProfileLaneIdx + 1}`).trim();
      const lg = (grp.lanes[selectedProfileLaneIdx]?.group || "未分組").trim();
      const bgLabel = BG_MODE_LABELS[blot.bgMode || "profile_baseline"] || blot.bgMode;
      const isTotalOob = Boolean(q.area === 0 && q.outOfBoundsWarning);
      const isSat = !isTotalOob && q.saturatedPixels >= 3 && q.saturatedPct >= 0.5;
      const isZeroNet = !isTotalOob && Boolean(q.zeroNetWarning);
      const isOob = !isTotalOob && Boolean(q.outOfBoundsWarning);
      const statusParts = [];
      if (isTotalOob) {
        statusParts.push("⚠️ 測量框完全超出圖片邊界（有效像素為 0，已排除統計）");
      } else {
        if (isSat) statusParts.push(`⚠️ 過曝 ${q.saturatedPct.toFixed(1)}% (${q.saturatedPixels}px)`);
        if (isZeroNet) statusParts.push("⚠️ 扣除背景後淨值為 0（請檢查 ROI 上下緣是否切到條帶）");
        if (isOob) statusParts.push(`⚠️ 測量框超出圖片邊界 ${(q.clippedPct || 0).toFixed(1)}%（已排除越界像素）`);
      }
      const statusText = statusParts.length ? statusParts.join("；") : "正常";
      if (metricsEl) {
        metricsEl.hidden = false;
        metricsEl.innerHTML = `
          <span class="profile-metric-pill">蛋白：<b>${escapeHtml(blot.name || "未命名")}</b></span>
          <span class="profile-metric-pill">背景法：<b>${escapeHtml(bgLabel)}${blot.bgMode === "rolling_ball" ? ` (R=${blot.rollingRadius || 100}px)` : ""}</b></span>
          <span class="profile-metric-pill">淨積分 (Adj. Vol.)：<b>${q.netIntDen.toLocaleString()}</b></span>
          <span class="profile-metric-pill">背景均值：<b>${q.bgMean.toFixed(1)}</b></span>
          <span class="profile-metric-pill">峰值強度：<b>${(q.profile?.peakSignal || 0).toFixed(1)} / ${q.profile?.maxLevel || 255}</b></span>
          <span class="profile-metric-pill">訊號狀態：<b>${statusText}</b></span>
        `;
      }
      const svg = window.BlotQuant.renderLaneProfileSvg(q, {
        compact: false,
        laneTitle: `泳道 ${selectedProfileLaneIdx + 1}：${ln} (${lg})`,
      });
      stageEl.innerHTML = `<div class="profile-detail-wrap">${svg}</div>`;
    }
  }

  async function renderAnalysisView() {
    renderGroupSidebar();
    renderBlotList();
    syncBlotControls();
    renderLaneMetaEditor();
    renderQuantSelectors();
    const grp = getActiveGroup();
    const missingMetaIds = new Set(
      (grp?.blots || []).filter((b) => !b.detectedMeta).map((b) => b.id)
    );
    if (grp) await ensureGroupQuantReady(grp);
    await renderCanvas();
    await updatePolarityWarning(getActiveBlot());
    if (missingMetaIds.size && (grp?.blots || []).some((b) => missingMetaIds.has(b.id) && b.detectedMeta)) {
      renderBlotList();
    }
    renderQuantTable();
    await renderLaneProfilePreview();
  }

  // ── Multi-file Unlimited Upload ──
  async function handleFilesUpload(fileList) {
    if (isBusyBackup) {
      showToast("正在執行備份／還原作業，請稍候完成...");
      return;
    }
    if (isUploadingFiles) {
      showToast("正在匯入前一批圖片，請稍候完成...");
      return;
    }
    const grp = getActiveGroup();
    if (!grp || !fileList || !fileList.length) return;
    normalizeGroupBoxConfig(grp);

    const files = Array.from(fileList);
    const totalFiles = files.length;
    const showProgress = totalFiles >= 2 || files.some((f) => /\.tiff?$/i.test(f.name) || f.size > 4 * 1024 * 1024);
    isUploadingFiles = true;
    if (saveTimer) pendingSaveAfterBusy = true;
    clearTimeout(saveTimer);
    saveTimer = null;

    let added = 0;
    const multiPageFiles = [];
    const orientedFiles = [];
    const native16PngFiles = [];
    const downgraded16PngFiles = [];
    const suspectedDarkBgFiles = [];
    const suspectedLowBitFiles = [];
    const badge = document.getElementById("saveStatusBadge");

    try {
      for (let i = 0; i < totalFiles; i++) {
        const file = files[i];
        if (showProgress) {
          showTaskProgress(
            `正在匯入條帶圖片（${i + 1} / ${totalFiles}）`,
            i,
            totalFiles,
            `${file.name} (${formatBytes(file.size)})`
          );
          await yieldToMain();
        }
        try {
          const decoded = await window.BlotQuant.readImageFile(file);
          if (decoded.isMultiPage) multiPageFiles.push(file.name);
          if (decoded.native16BitPng) native16PngFiles.push(file.name);
          if (decoded.downgraded16BitPng) downgraded16PngFiles.push(file.name);
          if (decoded.orientation && decoded.orientation !== 1) {
            orientedFiles.push(`${file.name} (Orientation=${decoded.orientation})`);
          }
          const baseName = file.name.replace(/\.[^.]+$/, "");
          // 排除修飾態/切割態/特殊異構體目標蛋白（如 p-Histone H3、ac-Tubulin、cleaved-Lamin、α-SMA）誤判為內參
          const isModifiedTarget =
            /(?:^|[\s_\-/])(?:p|phospho|ac|acetyl|me\d?|methyl|ub|ubiq|cleaved|cl)[\s_\-]|(?:^|[\s_\-/])(?:a|alpha|α)[\s_\-]?sma\b|smooth[\s_\-]*muscle/i.test(
              baseName
            );
          const guessRef =
            !isModifiedTarget && /actin|gapdh|tubulin|vinculin|lamin|hsp90|histone/i.test(baseName);
          const is16BitRaw = Boolean(decoded.bitDepth === 16 && decoded.raw16 && decoded.raw16.length);
          const initBoxes = createDefaultStripBoxes(grp);
          const blot = {
            id: uid("blot"),
            name: baseName,
            role: guessRef ? "reference" : "target",
            mw: "",
            visibleInLayout: true,
            roiConfirmed: false,
            roiConfirmedRotate: 0,
            _imgBlob: decoded.imgBlob || null,
            thumbDataUrl: decoded.thumbDataUrl || "",
            width: decoded.width,
            height: decoded.height,
            bitDepth: decoded.bitDepth || 8,
            bitDepthMode: is16BitRaw ? "16bit" : "8bit",
            raw16: decoded.raw16 || null,
            hasRaw16: is16BitRaw,
            whiteIsZero: Boolean(decoded.whiteIsZero),
            polarity: "dark",
            bgMode: "profile_baseline",
            rollingRadius: 100,
            adj: { brightness: 0, contrast: 0, rotate: 0, rotate90: 0, flipH: false, invert: false },
            stripBoxes: initBoxes,
            stripBox: initBoxes[0] || null,
            rois: [],
            quant: [],
          };
          grp.blots.push(blot);
          if (guessRef && !grp.refBlotId && !grp.refManualNone) grp.refBlotId = blot.id;
          await recomputeBlotQuant(blot, grp);
          const upAlert = getBlotAlertState(blot);
          if (upAlert.suggestPolarity === "light") suspectedDarkBgFiles.push(blot.name);
          if (upAlert.suspectedBitMode) suspectedLowBitFiles.push(`${blot.name} (${upAlert.suspectedBitMode})`);
          state.activeBlotId = blot.id;
          added++;

          // 大量匯入時每完成一張即增量落盤並釋放該張 RAM 緩衝，避免 30+ 張高解析 TIFF 同時堆積在記憶體中
          const locked = window.BlotDB.isAutoSaveLocked ? window.BlotDB.isAutoSaveLocked() : false;
          if (!locked) {
            if (badge) badge.textContent = "儲存中...";
            const savedOk = await window.BlotDB.saveWorkspace(state);
            if (savedOk) {
              pendingSaveAfterBusy = false;
              releasePersistedMemory();
              if (badge) badge.textContent = "已自動儲存於本機";
            } else if (window.BlotDB.hasConflict && window.BlotDB.hasConflict()) {
              if (badge) badge.textContent = "多分頁衝突（已鎖定自動存檔）";
              showWorkspaceAlert(
                "conflict",
                "偵測到另一個分頁已儲存較新的工作區資料，本分頁已暫停自動存檔以避免覆寫或誤刪圖片。"
              );
            } else if (badge) {
              badge.textContent = getLockedBadgeText() || "本機儲存受限";
            }
          }
          if (showProgress) {
            showTaskProgress(
              `正在匯入條帶圖片（${i + 1} / ${totalFiles}）`,
              i + 1,
              totalFiles,
              `已完成：${file.name}`
            );
            await yieldToMain();
          }
        } catch (err) {
          showToast(`無法讀取 ${file.name}：${err.message}`);
        }
      }
    } finally {
      isUploadingFiles = false;
      if (showProgress) hideTaskProgress();
      if (pendingSaveAfterBusy) {
        pendingSaveAfterBusy = false;
        scheduleSave();
      }
    }

    if (added > 0) {
      await renderAnalysisView();
      showToast(`已成功匯入 ${added} 張條帶圖片（目前共 ${grp.blots.length} 張）`);
      if (native16PngFiles.length) {
        showToast(`已保留 16-bit PNG 無損原圖精度（${native16PngFiles.join("、")}）`);
      }
      if (downgraded16PngFiles.length) {
        showToast(`⚠️ 偵測到 16-bit PNG（${downgraded16PngFiles.join("、")}）無法原生無損解碼（可能為交錯格式），已降級為 8-bit；建議改存 16-bit TIFF（未壓縮 / LZW / PackBits / Deflate）以保留弱帶精度`);
      }
      if (multiPageFiles.length) {
        showToast(`⚠️ 偵測到多頁 TIFF（${multiPageFiles.join("、")}），目前僅載入第 1 頁影像`);
      }
      if (orientedFiles.length) {
        showToast(`⚠️ TIFF 含有方向標籤（${orientedFiles.join("、")}），若顯示方向不符請使用旋轉／翻轉調整`);
      }
      if (suspectedDarkBgFiles.length) {
        const sample = suspectedDarkBgFiles.slice(0, 3).join("、");
        const tail = suspectedDarkBgFiles.length > 3 ? ` 等 ${suspectedDarkBgFiles.length} 張` : "";
        showToast(`⚠️ 偵測到 ${sample}${tail} 疑為「黑底白帶」原圖，請由上方警示條一鍵修正條帶極性`);
      }
      if (suspectedLowBitFiles.length) {
        const sample = suspectedLowBitFiles.slice(0, 3).join("、");
        const tail = suspectedLowBitFiles.length > 3 ? ` 等 ${suspectedLowBitFiles.length} 張` : "";
        showToast(`⚠️ 偵測到 ${sample}${tail} 疑為 12/14-bit 未移位相機原圖，建議於上方警示條切換對應滿量程`);
      }
    }
  }

  // ── Interactive Canvas ROI Pointer Handlers ──
  function getCanvasNormCoords(e) {
    const canvas = document.getElementById("blotCanvas");
    const rect = canvas.getBoundingClientRect();
    const safeW = Math.max(1, rect.width);
    const safeH = Math.max(1, rect.height);
    const pxX = ((e.clientX - rect.left) / safeW) * canvas.width;
    const pxY = ((e.clientY - rect.top) / safeH) * canvas.height;
    return {
      x: (pxX - canvasLayout.imgX) / Math.max(1, canvasLayout.imgW),
      y: (pxY - canvasLayout.imgY) / Math.max(1, canvasLayout.imgH),
      pxX,
      pxY,
      hitScale: canvas.width / safeW,
    };
  }

  function hitTestSingleBox(box, boxIdx, boxCount, pt, layout) {
    if (!box) return null;
    const geom = getBoxPixelGeom(box, layout);
    const { bw, bh, angle } = geom;
    const { lx, ly } = canvasPtToBoxLocal(pt.pxX, pt.pxY, geom);
    const hs = Number.isFinite(pt.hitScale) && pt.hitScale > 0 ? pt.hitScale : 1;

    // 0. 多框模式：優先檢測個別框框右上角 ✕ 清除按鈕
    if (boxCount > 1) {
      const del = getBoxDeleteBtnLocalRect(box, layout, geom);
      const delPad = 3 * hs;
      if (
        lx >= del.x - delPad &&
        lx <= del.x + del.w + delPad &&
        ly >= del.y - delPad &&
        ly <= del.y + del.h + delPad
      ) {
        return { hit: "delete-box", boxIndex: boxIdx, cursor: "pointer" };
      }
    }

    // 0.5 框框獨立旋轉把手 ↻
    const rotH = getBoxRotateHandleLocal(box, layout, geom);
    const rotHitR = (rotH.r + 3) * hs;
    if (Math.hypot(lx - rotH.lx, ly - rotH.ly) <= rotHitR) {
      return { hit: "rotate-box", boxIndex: boxIdx, cursor: "grab" };
    }

    // 1. 優先檢測 ↔ 分隔線按鈕與內部垂直分隔線（碰撞半徑依螢幕 CSS 像素換算，縮放不失準）
    const pillPad = 3 * hs;
    const lineHit = 6 * hs;
    const divs = box.dividers || [];
    for (let i = 0; i < divs.length; i++) {
      const pill = getDividerPillLocalRect(box, divs[i], layout, geom);
      if (
        lx >= pill.x - pillPad &&
        lx <= pill.x + pill.w + pillPad &&
        ly >= pill.y - pillPad &&
        ly <= pill.y + pill.h + pillPad
      ) {
        return { hit: "divider", boxIndex: boxIdx, index: i, cursor: getRotatedResizeCursor("e", angle) };
      }
      const divX = divs[i] * bw;
      if (Math.abs(lx - divX) <= lineHit && ly >= 0 && ly <= bh) {
        return { hit: "divider", boxIndex: boxIdx, index: i, cursor: getRotatedResizeCursor("e", angle) };
      }
    }

    // 2. 四角縮放點
    const cornerHit = 9 * hs;
    if (Math.hypot(lx, ly) <= cornerHit) return { hit: "resize", boxIndex: boxIdx, handle: "nw", cursor: getRotatedResizeCursor("nw", angle) };
    if (Math.hypot(lx - bw, ly) <= cornerHit) return { hit: "resize", boxIndex: boxIdx, handle: "ne", cursor: getRotatedResizeCursor("ne", angle) };
    if (Math.hypot(lx, ly - bh) <= cornerHit) return { hit: "resize", boxIndex: boxIdx, handle: "sw", cursor: getRotatedResizeCursor("sw", angle) };
    if (Math.hypot(lx - bw, ly - bh) <= cornerHit) return { hit: "resize", boxIndex: boxIdx, handle: "se", cursor: getRotatedResizeCursor("se", angle) };

    // 3. 四條外框邊
    const edgeHit = 6 * hs;
    if (ly >= 0 && ly <= bh) {
      if (Math.abs(lx) <= edgeHit) return { hit: "resize", boxIndex: boxIdx, handle: "w", cursor: getRotatedResizeCursor("w", angle) };
      if (Math.abs(lx - bw) <= edgeHit) return { hit: "resize", boxIndex: boxIdx, handle: "e", cursor: getRotatedResizeCursor("e", angle) };
    }
    if (lx >= 0 && lx <= bw) {
      if (Math.abs(ly) <= edgeHit) return { hit: "resize", boxIndex: boxIdx, handle: "n", cursor: getRotatedResizeCursor("n", angle) };
      if (Math.abs(ly - bh) <= edgeHit) return { hit: "resize", boxIndex: boxIdx, handle: "s", cursor: getRotatedResizeCursor("s", angle) };
    }

    // 4. 外框內部（整組移動）
    if (lx >= 0 && lx <= bw && ly >= 0 && ly <= bh) {
      return { hit: "move", boxIndex: boxIdx, cursor: "move" };
    }

    return null;
  }

  function hitTestStripBoxes(boxes, boxCount, pt, layout) {
    const arr = Array.isArray(boxes) ? boxes : [];
    for (let bIdx = arr.length - 1; bIdx >= 0; bIdx--) {
      const res = hitTestSingleBox(arr[bIdx], bIdx, boxCount, pt, layout);
      if (res) return res;
    }
    const canDrawMore = boxCount <= 1 || arr.slice(0, boxCount).some((b) => !b);
    return { hit: "none", cursor: canDrawMore ? "crosshair" : "default" };
  }

  async function clearSingleBoxOnBlot(grp, blot, boxIdx) {
    if (!grp || !blot) return;
    clearPendingBoxAngleState();
    ensureBlotRoisMatchLaneCount(blot, grp);
    if (boxIdx < 0 || boxIdx >= grp.boxCount) return;
    pushRoiUndo(makeRoiSnapshot(grp, blot));
    blot.stripBoxes[boxIdx] = null;
    blot.roiConfirmed = false;
    syncRoisFromStripBoxes(blot, grp);
    await recomputeBlotQuant(blot, grp);
    renderBlotList();
    renderBoxConfigBar();
    await renderCanvas();
    renderQuantTable();
    await renderLaneProfilePreview();
    scheduleSave();
    showToast(`已清除框框 ${getBoxLabel(boxIdx)}，請於畫布空白處拖曳重新框選（Ctrl+Z 可復原）`);
  }

  function setupCanvasInteraction() {
    const canvas = document.getElementById("blotCanvas");

    canvas.addEventListener("pointerdown", async (e) => {
      if (e.button !== 0) return;
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      normalizeGroupBoxConfig(grp);
      ensureBlotRoisMatchLaneCount(blot, grp);
      const pt = getCanvasNormCoords(e);
      const test = hitTestStripBoxes(blot.stripBoxes, grp.boxCount, pt, canvasLayout);

      if (test.hit === "delete-box") {
        hoverDeleteBoxIdx = -1;
        await clearSingleBoxOnBlot(grp, blot, test.boxIndex);
        return;
      }

      const undoSnap = makeRoiSnapshot(grp, blot);
      if (test.hit === "rotate-box") {
        const now = Date.now();
        const box = blot.stripBoxes[test.boxIndex];
        if (
          lastRotateHandleClick.boxIndex === test.boxIndex &&
          now - lastRotateHandleClick.time < 340
        ) {
          lastRotateHandleClick = { boxIndex: -1, time: 0 };
          if (box && Math.abs(normalizeBoxAngle(box.angle)) > 0) {
            pushRoiUndo(undoSnap);
            box.angle = 0;
            syncRoisFromStripBoxes(blot, grp);
            await recomputeBlotQuant(blot, grp);
            renderBoxConfigBar();
            await renderCanvas();
            renderQuantTable();
            await renderLaneProfilePreview();
            scheduleSave();
            const lbl = grp.boxCount > 1 ? `框框 ${getBoxLabel(test.boxIndex)}` : "測量框";
            showToast(`已將${lbl}角度歸零（Ctrl+Z 可復原）`);
          }
          return;
        }
        lastRotateHandleClick = { boxIndex: test.boxIndex, time: now };
        const geom = getBoxPixelGeom(box, canvasLayout);
        const startPtrAngle = (Math.atan2(pt.pxY - geom.cy, pt.pxX - geom.cx) * 180) / Math.PI;
        dragState = {
          mode: "rotate-box",
          boxIndex: test.boxIndex,
          startPtrAngle,
          startPxX: pt.pxX,
          startPxY: pt.pxY,
          origAngle: geom.angle,
          origBox: JSON.parse(JSON.stringify(box)),
          undoSnap,
          moved: false,
        };
        canvas.style.cursor = "grabbing";
      } else if (test.hit === "divider") {
        dragState = {
          mode: "divider",
          boxIndex: test.boxIndex,
          index: test.index,
          origBox: JSON.parse(JSON.stringify(blot.stripBoxes[test.boxIndex])),
          undoSnap,
          moved: false,
        };
      } else if (test.hit === "resize") {
        dragState = {
          mode: "resize",
          boxIndex: test.boxIndex,
          handle: test.handle,
          startX: pt.x,
          startY: pt.y,
          origBox: JSON.parse(JSON.stringify(blot.stripBoxes[test.boxIndex])),
          undoSnap,
          moved: false,
        };
      } else if (test.hit === "move") {
        dragState = {
          mode: "move",
          boxIndex: test.boxIndex,
          startX: pt.x,
          startY: pt.y,
          origBox: JSON.parse(JSON.stringify(blot.stripBoxes[test.boxIndex])),
          undoSnap,
          moved: false,
        };
      } else {
        // 在空白處拖曳：單框模式覆蓋重畫；多框模式依序建立框框 A、B...，達上限則禁止新增第 N+1 個框框
        const sx = Math.max(0, Math.min(1, pt.x));
        const sy = Math.max(0, Math.min(1, pt.y));
        if (grp.boxCount <= 1) {
          const prevBox = blot.stripBoxes[0] ? JSON.parse(JSON.stringify(blot.stripBoxes[0])) : null;
          blot.stripBoxes[0] = {
            x: sx,
            y: sy,
            w: 0.005,
            h: 0.005,
            angle: 0,
            dividers: createEqualDividers(grp.boxLaneCounts[0]),
          };
          blot.stripBox = blot.stripBoxes[0];
          dragState = {
            mode: "draw",
            boxIndex: 0,
            startX: sx,
            startY: sy,
            prevBox,
            undoSnap,
            moved: false,
          };
        } else {
          const nextSlot = blot.stripBoxes.findIndex((b) => !b);
          if (nextSlot === -1) {
            // 已達設定框選數上限，禁止畫出多餘框框
            dragState = {
              mode: "blocked",
              startPxX: pt.pxX,
              startPxY: pt.pxY,
              notified: false,
            };
            canvas.setPointerCapture(e.pointerId);
            return;
          }
          blot.stripBoxes[nextSlot] = {
            x: sx,
            y: sy,
            w: 0.005,
            h: 0.005,
            angle: 0,
            dividers: createEqualDividers(grp.boxLaneCounts[nextSlot]),
          };
          blot.stripBox = blot.stripBoxes[0] || null;
          dragState = {
            mode: "draw",
            boxIndex: nextSlot,
            startX: sx,
            startY: sy,
            prevBox: null,
            undoSnap,
            moved: false,
          };
        }
      }
      canvas.setPointerCapture(e.pointerId);
      renderCanvas();
    });

    canvas.addEventListener("pointermove", (e) => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      normalizeGroupBoxConfig(grp);
      ensureBlotRoisMatchLaneCount(blot, grp);
      const pt = getCanvasNormCoords(e);

      if (!dragState) {
        const test = hitTestStripBoxes(blot.stripBoxes, grp.boxCount, pt, canvasLayout);
        canvas.style.cursor = test.cursor || "default";
        const nextHoverBox = test.hit === "divider" ? test.boxIndex : -1;
        const nextHoverIdx = test.hit === "divider" ? test.index : -1;
        const nextDelIdx = test.hit === "delete-box" ? test.boxIndex : -1;
        const nextRotIdx = test.hit === "rotate-box" ? test.boxIndex : -1;
        if (
          nextHoverBox !== hoverDivider.boxIndex ||
          nextHoverIdx !== hoverDivider.index ||
          nextDelIdx !== hoverDeleteBoxIdx ||
          nextRotIdx !== hoverRotateBoxIdx
        ) {
          hoverDivider = { boxIndex: nextHoverBox, index: nextHoverIdx };
          hoverDeleteBoxIdx = nextDelIdx;
          hoverRotateBoxIdx = nextRotIdx;
          renderCanvas();
        }
        return;
      }

      if (dragState.mode === "blocked") {
        const dist = Math.hypot(pt.pxX - dragState.startPxX, pt.pxY - dragState.startPxY);
        const now = Date.now();
        if (dist > 8 && !dragState.notified && now - lastMaxBoxToastAt > 2000) {
          dragState.notified = true;
          lastMaxBoxToastAt = now;
          showToast(
            `已達設定的 ${grp.boxCount} 個框選上限，無法再新增第 ${grp.boxCount + 1} 個框框（可拖曳調整現有框框，或點 ✕ /「清除選區」重畫）`
          );
        }
        return;
      }

      const box = blot.stripBoxes[dragState.boxIndex];
      if (!box) return;

      const minResizeH = Math.min(0.025, Math.max(0.004, 8 / Math.max(1, canvasLayout.imgH)));
      if (dragState.mode === "rotate-box") {
        const geom = getBoxPixelGeom(dragState.origBox, canvasLayout);
        const curPtrAngle = (Math.atan2(pt.pxY - geom.cy, pt.pxX - geom.cx) * 180) / Math.PI;
        let delta = curPtrAngle - dragState.startPtrAngle;
        while (delta > 180) delta -= 360;
        while (delta <= -180) delta += 360;
        if (!dragState.moved) {
          const moveDist = Math.hypot(pt.pxX - dragState.startPxX, pt.pxY - dragState.startPxY);
          if (moveDist < 3 && Math.abs(delta) < 0.3) return;
        }
        dragState.moved = true;
        lastRotateHandleClick = { boxIndex: -1, time: 0 };
        let nextAngle = dragState.origAngle + delta;
        if (e.shiftKey) nextAngle = Math.round(nextAngle);
        box.angle = normalizeBoxAngle(nextAngle);
        const angInput = document.querySelector(`[data-box-angle-idx="${dragState.boxIndex}"]`);
        if (angInput && document.activeElement !== angInput) {
          angInput.value = String(box.angle);
        }
      } else {
        dragState.moved = true;
        if (dragState.mode === "divider") {
        const idx = dragState.index;
        const divs = box.dividers;
        const geom = getBoxPixelGeom(box, canvasLayout);
        const { lx } = canvasPtToBoxLocal(pt.pxX, pt.pxY, geom);
        const rawFrac = lx / Math.max(1, geom.bw);
        const minGap = Math.min(0.03, 0.35 / Math.max(2, divs.length + 1));
        const prevEdge = idx === 0 ? 0 : divs[idx - 1];
        const nextEdge = idx === divs.length - 1 ? 1 : divs[idx + 1];
        const safeGap = Math.min(minGap, (nextEdge - prevEdge) * 0.4);
        const lo = prevEdge + safeGap;
        const hi = nextEdge - safeGap;
        divs[idx] = Math.max(lo, Math.min(hi, rawFrac));
      } else if (dragState.mode === "move") {
        const dx = pt.x - dragState.startX;
        const dy = pt.y - dragState.startY;
        if (Math.abs(normalizeBoxAngle(box.angle)) > 1e-4) {
          const halfW = dragState.origBox.w / 2;
          const halfH = dragState.origBox.h / 2;
          const nextCx = Math.max(0.01, Math.min(0.99, dragState.origBox.x + halfW + dx));
          const nextCy = Math.max(0.01, Math.min(0.99, dragState.origBox.y + halfH + dy));
          box.x = nextCx - halfW;
          box.y = nextCy - halfH;
        } else {
          box.x = Math.max(0, Math.min(1 - dragState.origBox.w, dragState.origBox.x + dx));
          box.y = Math.max(0, Math.min(1 - dragState.origBox.h, dragState.origBox.y + dy));
        }
      } else if (dragState.mode === "resize") {
        const o = dragState.origBox;
        const h = dragState.handle;
        const minW = Math.min(
          (grp.boxLaneCounts[dragState.boxIndex] || 1) <= 2 ? 0.02 : 0.04,
          Math.max(0.008, 12 / Math.max(1, canvasLayout.imgW))
        );
        const origAngle = normalizeBoxAngle(o.angle);
        if (Math.abs(origAngle) > 1e-4) {
          const origGeom = getBoxPixelGeom(o, canvasLayout);
          const { lx, ly } = canvasPtToBoxLocal(pt.pxX, pt.pxY, origGeom);
          const minWpx = minW * canvasLayout.imgW;
          const minHpx = minResizeH * canvasLayout.imgH;
          const maxWpx = canvasLayout.imgW * 1.4;
          const maxHpx = canvasLayout.imgH * 1.4;
          let l0 = 0;
          let r0 = origGeom.bw;
          let t0 = 0;
          let b0 = origGeom.bh;
          if (h.includes("w")) l0 = Math.max(r0 - maxWpx, Math.min(r0 - minWpx, lx));
          if (h.includes("e")) r0 = Math.min(l0 + maxWpx, Math.max(l0 + minWpx, lx));
          if (h.includes("n")) t0 = Math.max(b0 - maxHpx, Math.min(b0 - minHpx, ly));
          if (h.includes("s")) b0 = Math.min(t0 + maxHpx, Math.max(t0 + minHpx, ly));
          const newBw = r0 - l0;
          const newBh = b0 - t0;
          const newCenter = boxLocalToCanvasPt((l0 + r0) / 2, (t0 + b0) / 2, origGeom);
          box.w = newBw / Math.max(1, canvasLayout.imgW);
          box.h = newBh / Math.max(1, canvasLayout.imgH);
          const normCx = Math.max(0.01, Math.min(0.99, (newCenter.pxX - canvasLayout.imgX) / Math.max(1, canvasLayout.imgW)));
          const normCy = Math.max(0.01, Math.min(0.99, (newCenter.pxY - canvasLayout.imgY) / Math.max(1, canvasLayout.imgH)));
          box.x = normCx - box.w / 2;
          box.y = normCy - box.h / 2;
        } else {
          let x1 = o.x;
          let y1 = o.y;
          let x2 = o.x + o.w;
          let y2 = o.y + o.h;
          const cx = Math.max(0, Math.min(1, pt.x));
          const cy = Math.max(0, Math.min(1, pt.y));
          if (h.includes("w")) x1 = Math.min(x2 - minW, cx);
          if (h.includes("e")) x2 = Math.max(x1 + minW, cx);
          if (h.includes("n")) y1 = Math.min(y2 - minResizeH, cy);
          if (h.includes("s")) y2 = Math.max(y1 + minResizeH, cy);
          box.x = x1;
          box.y = y1;
          box.w = x2 - x1;
          box.h = y2 - y1;
        }
      } else if (dragState.mode === "draw") {
        const cx = Math.max(0, Math.min(1, pt.x));
        const cy = Math.max(0, Math.min(1, pt.y));
        const rawW = Math.max(0.004, Math.abs(cx - dragState.startX));
        const rawH = Math.max(0.003, Math.abs(cy - dragState.startY));
        box.w = Math.min(1, rawW);
        box.h = Math.min(1, rawH);
        box.x = Math.max(0, Math.min(1 - box.w, Math.min(dragState.startX, cx)));
        box.y = Math.max(0, Math.min(1 - box.h, Math.min(dragState.startY, cy)));
      }
      }

      syncRoisFromStripBoxes(blot, grp);
      if (!dragRenderRafId) {
        dragRenderRafId = requestAnimationFrame(() => {
          dragRenderRafId = 0;
          renderCanvas();
        });
      }
    });

    canvas.addEventListener("pointerup", async () => {
      if (!dragState) return;
      if (dragRenderRafId) {
        cancelAnimationFrame(dragRenderRafId);
        dragRenderRafId = 0;
      }
      const mode = dragState.mode;
      const boxIndex = dragState.boxIndex;
      const prevBox = dragState.prevBox;
      const undoSnap = dragState.undoSnap;
      const wasMoved = Boolean(dragState.moved);
      dragState = null;
      if (mode === "rotate-box") {
        canvas.style.cursor = "grab";
        if (wasMoved) lastRotateHandleClick = { boxIndex: -1, time: 0 };
      }
      if (mode === "blocked") return;
      if (mode === "rotate-box" && !wasMoved) {
        renderCanvas();
        return;
      }

      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (grp && blot) {
        normalizeGroupBoxConfig(grp);
        // 若使用者只是輕點空白處沒有拉出框，還原原本已調好的框選，直接重繪而不重算或存檔
        // 最小高度依畫布高度自適應（至少 8px，上限 2%），確保高長寬比未裁切全膜圖仍可精準框選窄條帶
        let revertedClick = false;
        const curBox = blot.stripBoxes[boxIndex];
        const baseMinDrawW = (grp.boxLaneCounts[boxIndex] || 1) <= 2 ? 0.018 : 0.028;
        const minDrawW = Math.min(baseMinDrawW, Math.max(0.008, 14 / Math.max(1, canvasLayout.imgW)));
        const minDrawH = Math.min(0.02, Math.max(0.004, 8 / Math.max(1, canvasLayout.imgH)));
        if (mode === "draw" && curBox && (curBox.w < minDrawW || curBox.h < minDrawH)) {
          blot.stripBoxes[boxIndex] = prevBox !== undefined ? prevBox : null;
          revertedClick = true;
        }
        if (revertedClick) {
          syncRoisFromStripBoxes(blot, grp);
          await renderCanvas();
          renderBoxConfigBar();
          return;
        }
        if (wasMoved && undoSnap) pushRoiUndo(undoSnap);
        const complete = isBlotRoiComplete(blot, grp);
        blot.roiConfirmed = complete;
        if (complete) {
          blot.roiConfirmedRotate = Number(blot.adj?.rotate || 0);
        }
        syncRoisFromStripBoxes(blot, grp);
        await recomputeBlotQuant(blot, grp);
        renderBlotList();
        renderBoxConfigBar();
        await renderCanvas();
        renderQuantTable();
        await renderLaneProfilePreview();
        scheduleSave();
      }
    });

    canvas.addEventListener("pointercancel", () => {
      if (!dragState) return;
      if (dragRenderRafId) {
        cancelAnimationFrame(dragRenderRafId);
        dragRenderRafId = 0;
      }
      const mode = dragState.mode;
      const boxIndex = dragState.boxIndex;
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (grp && blot && mode !== "blocked" && Number.isInteger(boxIndex)) {
        if (mode === "draw" && dragState.prevBox !== undefined) {
          blot.stripBoxes[boxIndex] = dragState.prevBox;
        } else if (dragState.origBox) {
          blot.stripBoxes[boxIndex] = dragState.origBox;
        }
        syncRoisFromStripBoxes(blot, grp);
      }
      dragState = null;
      canvas.style.cursor = "default";
      renderCanvas();
      renderBoxConfigBar();
    });
  }

  // ── Layout Composer View ──
  function clampLayoutConfig(raw) {
    const num = (v, def, min, max) => {
      const n = v === "" || v == null ? def : Number(v);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
    };
    const showLaneLabels = raw?.showLaneLabels !== false;
    const groupBrackets = raw?.groupBrackets !== false;
    const showGroupLabels =
      raw?.showGroupLabels !== undefined
        ? Boolean(raw.showGroupLabels)
        : showLaneLabels && groupBrackets;
    return {
      stripHeight: Math.round(num(raw?.stripHeight, 54, 16, 200)),
      autoFitHeight: raw?.autoFitHeight !== false,
      stripWidth: Math.round(num(raw?.stripWidth, 440, 180, 1200)),
      rowGap: Math.round(num(raw?.rowGap, 10, 0, 60)),
      padY: Math.round(num(raw?.padY, 5, 0, 100)),
      fontSize: Math.round(num(raw?.fontSize, 14, 10, 28)),
      fontFamily: raw?.fontFamily || "Arial, Helvetica, sans-serif",
      showBorder: raw?.showBorder !== false,
      borderWidth: Math.round(num(raw?.borderWidth, 1.2, 0.5, 5) * 10) / 10,
      showMw: raw?.showMw !== false,
      swapLabels: Boolean(raw?.swapLabels),
      showLaneLabels,
      showGroupLabels,
      groupBrackets,
      showSpliceLine: Boolean(raw?.showSpliceLine),
    };
  }

  function syncLayoutControls(grp, force = false) {
    normalizeGroupBoxConfig(grp);
    const cfg = clampLayoutConfig(grp.layout);
    grp.layout = cfg;
    const setIfIdle = (id, val) => {
      const el = document.getElementById(id);
      if (el && (force || document.activeElement !== el)) el.value = val;
    };
    setIfIdle("layoutStripHeight", cfg.stripHeight);
    const autoFitEl = document.getElementById("layoutAutoFitHeight");
    const stripHInput = document.getElementById("layoutStripHeight");
    const stripHRow = document.getElementById("layoutStripHeightRow");
    if (autoFitEl) autoFitEl.checked = cfg.autoFitHeight;
    if (stripHInput) stripHInput.disabled = cfg.autoFitHeight;
    if (stripHRow) stripHRow.style.opacity = cfg.autoFitHeight ? "0.55" : "1";
    setIfIdle("layoutStripWidth", cfg.stripWidth);
    setIfIdle("layoutRowGap", cfg.rowGap);
    setIfIdle("layoutPadY", cfg.padY);
    setIfIdle("layoutFontSize", cfg.fontSize);
    const ffEl = document.getElementById("layoutFontFamily");
    if (ffEl) ffEl.value = cfg.fontFamily;
    document.getElementById("layoutShowBorder").checked = cfg.showBorder;
    const bw = cfg.borderWidth;
    const bwInput = document.getElementById("layoutBorderWidth");
    const bwVal = document.getElementById("layoutBorderWidthVal");
    const bwRow = document.getElementById("layoutBorderWidthRow");
    if (bwInput) {
      if (document.activeElement !== bwInput) bwInput.value = bw;
      bwInput.disabled = !cfg.showBorder;
    }
    if (bwVal) bwVal.textContent = `${bw.toFixed(1)}px`;
    if (bwRow) bwRow.style.opacity = cfg.showBorder ? "1" : "0.45";
    document.getElementById("layoutShowMw").checked = cfg.showMw;
    document.getElementById("layoutSwapLabels").checked = Boolean(cfg.swapLabels);
    document.getElementById("layoutShowLaneLabels").checked = cfg.showLaneLabels;
    const showGroupEl = document.getElementById("layoutShowGroupLabels");
    if (showGroupEl) showGroupEl.checked = cfg.showGroupLabels;
    const groupBracketsEl = document.getElementById("layoutGroupBrackets");
    const groupBracketsRow = document.getElementById("layoutGroupBracketsRow");
    if (groupBracketsEl) {
      groupBracketsEl.checked = cfg.groupBrackets;
      groupBracketsEl.disabled = !cfg.showGroupLabels;
    }
    if (groupBracketsRow) groupBracketsRow.style.opacity = cfg.showGroupLabels ? "1" : "0.45";
    const spliceRow = document.getElementById("layoutSpliceLineRow");
    const spliceEl = document.getElementById("layoutShowSpliceLine");
    if (spliceRow) spliceRow.hidden = grp.boxCount <= 1;
    if (spliceEl) spliceEl.checked = Boolean(cfg.showSpliceLine);
  }

  function scheduleLayoutRender() {
    if (layoutRafId) cancelAnimationFrame(layoutRafId);
    layoutRafId = requestAnimationFrame(() => {
      layoutRafId = 0;
      renderLayoutView(false);
    });
  }

  async function renderLayoutView(syncControls = true) {
    const grp = getActiveGroup();
    if (!grp) return;
    normalizeGroupBoxConfig(grp);

    if (syncControls) {
      syncLayoutControls(grp);
    } else {
      const clamped = clampLayoutConfig(grp.layout);
      const bw = clamped.borderWidth;
      const bwInput = document.getElementById("layoutBorderWidth");
      const bwVal = document.getElementById("layoutBorderWidthVal");
      const bwRow = document.getElementById("layoutBorderWidthRow");
      if (bwInput) bwInput.disabled = !clamped.showBorder;
      if (bwVal) bwVal.textContent = `${bw.toFixed(1)}px`;
      if (bwRow) bwRow.style.opacity = clamped.showBorder ? "1" : "0.45";
      const stripHInput = document.getElementById("layoutStripHeight");
      const stripHRow = document.getElementById("layoutStripHeightRow");
      if (stripHInput) stripHInput.disabled = clamped.autoFitHeight;
      if (stripHRow) stripHRow.style.opacity = clamped.autoFitHeight ? "0.55" : "1";
      const groupBracketsEl = document.getElementById("layoutGroupBrackets");
      const groupBracketsRow = document.getElementById("layoutGroupBracketsRow");
      if (groupBracketsEl) groupBracketsEl.disabled = !clamped.showGroupLabels;
      if (groupBracketsRow) groupBracketsRow.style.opacity = clamped.showGroupLabels ? "1" : "0.45";
      const spliceRow = document.getElementById("layoutSpliceLineRow");
      if (spliceRow) spliceRow.hidden = grp.boxCount <= 1;
    }
    const cfg = clampLayoutConfig(grp.layout);

    const orderList = document.getElementById("layoutOrderList");
    if (!grp.blots.length) {
      orderList.innerHTML = `<div style="color:#94a3b8;font-size:12px;">本圖組尚無條帶圖片</div>`;
      document.getElementById("layoutPreviewStage").innerHTML = `<div style="color:#64748b;">請先在「條帶分析與定量」上傳條帶圖片</div>`;
      lastLayoutSvg = null;
      lastLayoutSvgArgs = null;
      return;
    }

    orderList.innerHTML = grp.blots
      .map(
        (b, idx) => `
      <div class="layout-order-item">
        <label>
          <input type="checkbox" data-layout-vis="${escapeHtml(b.id)}" ${b.visibleInLayout !== false ? "checked" : ""}>
          <span>${escapeHtml(b.name)}</span>
        </label>
        <div class="layout-order-btns">
          <button type="button" class="btn-ghost xs" data-move-blot="${idx}" data-dir="-1" ${idx === 0 ? "disabled" : ""}>↑</button>
          <button type="button" class="btn-ghost xs" data-move-blot="${idx}" data-dir="1" ${idx === grp.blots.length - 1 ? "disabled" : ""}>↓</button>
        </div>
      </div>`
      )
      .join("");

    const visibleBlots = grp.blots.filter((b) => b.visibleInLayout !== false);
    if (!visibleBlots.length) {
      document.getElementById("layoutPreviewStage").innerHTML = `<div style="color:#64748b;">請在左側「條帶排序與顯示」至少勾選一張要排版的條帶</div>`;
      lastLayoutSvg = null;
      lastLayoutSvgArgs = null;
      return;
    }

    const token = ++layoutRenderToken;
    const prepared = [];
    const missingRoiNames = [];
    const brokenImageNames = [];
    const dividerSets = [];

    // Pass 1：僅以幾何旋轉後尺寸計算共享水平裁切視窗，不一次建立 30+ 張全尺寸離屏 Canvas
    for (const blot of visibleBlots) {
      ensureBlotRoisMatchLaneCount(blot, grp);
      if (!isBlotRoiComplete(blot, grp)) {
        const missingLabels = getMissingBoxLabels(blot, grp);
        const detail = grp.boxCount > 1 && missingLabels.length < grp.boxCount ? `（尚缺 ${missingLabels.join("、")}）` : "";
        missingRoiNames.push(`${blot.name || "未命名蛋白"}${detail}`);
        continue;
      }
      const rotDeg = Number(blot.adj?.rotate || 0) + Number(blot.adj?.rotate90 || 0);
      let dims;
      if (blot.width > 0 && blot.height > 0 && window.BlotQuant.computeRotatedDims) {
        dims = window.BlotQuant.computeRotatedDims(blot.width, blot.height, rotDeg);
      } else {
        try {
          const img = await ensureImageLoaded(blot);
          blot.width = img.naturalWidth || 1;
          blot.height = img.naturalHeight || 1;
          dims = window.BlotQuant.computeRotatedDims
            ? window.BlotQuant.computeRotatedDims(blot.width, blot.height, rotDeg)
            : { width: blot.width, height: blot.height };
        } catch (err) {
          console.warn(`排版略過解碼失敗圖片「${blot.name || blot.id}」：`, err);
          brokenImageNames.push(blot.name || "未命名蛋白");
          continue;
        }
      }
      if (token !== layoutRenderToken || state.activeGroupId !== grp.id) return;

      const mergedMeta = window.BlotLayout.computeMergedDividers
        ? window.BlotLayout.computeMergedDividers(blot.stripBoxes, grp.boxLaneCounts)
        : { dividers: blot.stripBox?.dividers || null, spliceFracs: [] };
      const ownSpliceFracs =
        Array.isArray(mergedMeta.spliceFracs) && mergedMeta.spliceFracs.length === grp.boxCount - 1
          ? mergedMeta.spliceFracs
          : [];
      prepared.push({
        blot,
        width: dims.width,
        height: dims.height,
        rois: blot.rois,
        boxes: blot.stripBoxes,
        spliceFracs: ownSpliceFracs,
      });
      if (Array.isArray(mergedMeta.dividers) && mergedMeta.dividers.length === grp.laneCount - 1) {
        dividerSets.push(mergedMeta.dividers);
      }
    }

    if (!prepared.length) {
      const msg = brokenImageNames.length && !missingRoiNames.length
        ? `所勾選的條帶圖片解碼失敗（${escapeHtml(brokenImageNames.join("、"))}），請重新上傳或匯入備份。`
        : grp.boxCount > 1
          ? `所勾選的條帶尚未完成全部 ${grp.boxCount} 個測量框，請先回到「條帶分析與定量」拉出完整框選。`
          : "所勾選的條帶目前皆已清除測量框（ROI），請先回到「條帶分析與定量」拉出測量框。";
      document.getElementById("layoutPreviewStage").innerHTML = `<div style="color:#64748b;margin:auto;">${msg}</div>`;
      lastLayoutSvg = null;
      lastLayoutSvgArgs = null;
      return;
    }

    // 若啟用「依 ROI 比例自動適配高度」，自動算出不帶入框外雜帶且零變形的最佳高度
    let effectiveStripHeight = cfg.stripHeight;
    if (cfg.autoFitHeight && window.BlotLayout.computeRecommendedStripHeight) {
      const rec = window.BlotLayout.computeRecommendedStripHeight(prepared, cfg.padY, cfg.stripWidth);
      effectiveStripHeight = rec.height;
      const stripHInput = document.getElementById("layoutStripHeight");
      if (stripHInput && document.activeElement !== stripHInput) {
        stripHInput.value = effectiveStripHeight;
      }
    }

    const stripAspect = cfg.stripWidth / effectiveStripHeight;
    // 計算跨條帶共用的水平視窗比例，確保所有蛋白列的泳道位置與頂部標籤嚴格對齊（多框自動合併）
    const sharedWin = window.BlotLayout.computeSharedHorizontalSpan(prepared, cfg.padY, stripAspect, cfg.stripWidth);

    // Pass 2：逐張裁切並以輕量 layoutStripCache 快取結果；調整字體、間距、邊框、標籤時完全不需重開原圖
    const stripEntries = prepared.map((item) => {
      const cacheKey = JSON.stringify({
        id: item.blot.id,
        imgKey: item.blot.imgAssetKey || "",
        adj: item.blot.adj || {},
        pol: item.blot.polarity || "dark",
        boxes: item.boxes || null,
        rois: item.rois || null,
        padY: cfg.padY,
        ar: Number(stripAspect.toFixed(5)),
        spanX: Number(sharedWin.spanX.toFixed(5)),
      });
      return { ...item, cacheKey, cachedDataUrl: layoutStripCache.get(cacheKey) || null };
    });

    const uncachedCount = stripEntries.filter((e) => !e.cachedDataUrl).length;
    const showLayoutProgress = uncachedCount >= 6;
    const strips = [];
    let uncachedDone = 0;

    try {
      for (const entry of stripEntries) {
        if (token !== layoutRenderToken || state.activeGroupId !== grp.id) return;
        let stripDataUrl = entry.cachedDataUrl;
        if (!stripDataUrl) {
          if (showLayoutProgress) {
            showTaskProgress(
              `正在裁切排版條帶（${uncachedDone + 1} / ${uncachedCount}）`,
              uncachedDone,
              uncachedCount,
              entry.blot.name || "未命名蛋白"
            );
          }
          try {
            const adjCanvas = await getAdjustedCanvas(entry.blot);
            if (token !== layoutRenderToken || state.activeGroupId !== grp.id) return;
            const crop = window.BlotLayout.cropBlotStripDataUrl(
              adjCanvas,
              entry.blot.rois,
              cfg.padY,
              stripAspect,
              sharedWin.spanX,
              entry.blot.stripBoxes
            );
            stripDataUrl = crop.dataUrl;
            layoutStripCache.set(entry.cacheKey, stripDataUrl);
          } catch (err) {
            console.warn(`排版略過解碼失敗圖片「${entry.blot.name || entry.blot.id}」：`, err);
            brokenImageNames.push(entry.blot.name || "未命名蛋白");
            uncachedDone++;
            continue;
          }
          uncachedDone++;
          if (showLayoutProgress && uncachedDone % 2 === 0) {
            showTaskProgress(
              `正在裁切排版條帶（${uncachedDone} / ${uncachedCount}）`,
              uncachedDone,
              uncachedCount,
              entry.blot.name || "未命名蛋白"
            );
            await yieldToMain();
          }
        }
        strips.push({
          name: entry.blot.name,
          mw: entry.blot.mw || "",
          dataUrl: stripDataUrl,
          spliceFracs: entry.spliceFracs,
        });
      }
    } finally {
      if (showLayoutProgress) hideTaskProgress();
    }

    if (!strips.length) {
      document.getElementById("layoutPreviewStage").innerHTML = `<div style="color:#64748b;margin:auto;">所勾選的條帶圖片解碼失敗（${escapeHtml(brokenImageNames.join("、"))}），請重新上傳或匯入備份。</div>`;
      lastLayoutSvg = null;
      lastLayoutSvgArgs = null;
      return;
    }

    let alignedDividers = dividerSets[0] || null;
    let dividersMismatch = false;
    if (dividerSets.length > 1) {
      const len = dividerSets[0].length;
      const meanDivs = new Array(len).fill(0);
      for (let d = 0; d < len; d++) {
        let minD = Infinity;
        let maxD = -Infinity;
        for (const ds of dividerSets) {
          meanDivs[d] += ds[d];
          if (ds[d] < minD) minD = ds[d];
          if (ds[d] > maxD) maxD = ds[d];
        }
        meanDivs[d] /= dividerSets.length;
        if (maxD - minD > 0.025) dividersMismatch = true;
      }
      alignedDividers = meanDivs;
    }

    if (token !== layoutRenderToken || state.activeGroupId !== grp.id) return;
    const svgCfg = {
      ...cfg,
      stripHeight: effectiveStripHeight,
      dividers: alignedDividers,
      showSpliceLine: cfg.showSpliceLine && grp.boxCount > 1,
      window: { fL: sharedWin.fL, fR: sharedWin.fR },
    };
    lastLayoutSvgArgs = { strips, lanes: grp.lanes, cfg: svgCfg };
    // 預覽與轉 PNG 僅輸出 href（省去雙倍 xlink:href Base64 字串記憶體）；匯出可編輯 SVG 時會自動補上 xlink:href
    lastLayoutSvg = window.BlotLayout.buildLayoutSvg(strips, grp.lanes, {
      ...svgCfg,
      includeXlinkHref: false,
    });
    const notes = [];
    if (brokenImageNames.length) {
      notes.push(`<div class="stats-warn-item" style="margin-bottom:8px;">⚠️ 以下條帶圖片解碼失敗，已略過排版：${escapeHtml(brokenImageNames.join("、"))}。</div>`);
    }
    if (missingRoiNames.length) {
      notes.push(`<div class="stats-warn-item" style="margin-bottom:8px;">⚠️ 以下條帶尚未完成測量框（ROI），已暫時略過排版：${escapeHtml(missingRoiNames.join("、"))}。</div>`);
    }
    if (dividersMismatch) {
      notes.push(`<div class="stats-warn-item" style="margin-bottom:8px;">⚠️ 偵測到不同蛋白條帶的泳道分隔線比例略有差異，頂部泳道標籤已取平均位置；建議至「條帶分析與定量」點選「套用框選至全部」以完全對齊。</div>`);
    }
    if (sharedWin.clippedVertically) {
      notes.push(`<div class="stats-warn-item" style="margin-bottom:8px;">⚠️ 條帶顯示高度相對於寬度偏窄或上下留白較大，為維持所有蛋白列對齊與不變形，上下留白已自動收斂；建議調高「條帶顯示高度」或縮小「上下留白」。</div>`);
    }
    if (!cfg.autoFitHeight && sharedWin.expandedVertically) {
      const overTxt = sharedWin.maxVerticalOvercrop.toFixed(1);
      const suggestBtn = !sharedWin.hitMinHeightClamp
        ? `<button type="button" class="btn-secondary xs" data-autofit-height="1">一鍵適配為 ${sharedWin.recommendedHeight} px</button>`
        : "";
      notes.push(
        `<div class="polarity-warn-banner" style="margin-bottom:8px;"><span>⚠️ 目前「條帶顯示高度 (${effectiveStripHeight}px)」高於框選 ROI 的實際比例，為避免拉扁變形，實際裁切高度已自動延伸至框選高度的 <b>${overTxt} 倍</b>（可能帶入上下框外雜帶）；建議調低高度至約 <b>${sharedWin.recommendedHeight}px</b> 或調寬「條帶顯示寬度」。</span>${suggestBtn}</div>`
      );
    } else if (cfg.autoFitHeight && sharedWin.expandedVertically && sharedWin.hitMinHeightClamp) {
      notes.push(
        `<div class="polarity-warn-banner" style="margin-bottom:8px;"><span>⚠️ 您的 ROI 框極度扁長，即使高度已自動壓至下限 ${effectiveStripHeight}px 仍會帶入部分框外上下區域；建議將「條帶顯示寬度」調大（例如 600–900px）以精準裁切單一條帶。</span></div>`
      );
    } else if (cfg.autoFitHeight && sharedWin.expandedVertically && prepared.length > 1) {
      const overTxt = sharedWin.maxVerticalOvercrop.toFixed(1);
      notes.push(
        `<div class="polarity-warn-banner" style="margin-bottom:8px;"><span>⚠️ 此圖組各蛋白的 ROI 高度差異較大，為維持所有條帶同高且不拉伸變形，較扁的條帶實際裁切高度已自動延伸至框選高度的 <b>${overTxt} 倍</b>（可能帶入框外上下雜帶）；若需更緊密裁切，建議回到「條帶分析與定量」調整各圖 ROI 高度使其相近。</span></div>`
      );
    }
    document.getElementById("layoutPreviewStage").innerHTML = notes.join("") + lastLayoutSvg.svg;
  }

  // ── Multi-group Statistics View ──
  function renderStatsView() {
    const checksHost = document.getElementById("statsGroupCheckboxes");
    const currentGroupIds = new Set(state.groups.map((g) => g.id));
    const prevChecked = new Set(
      [...checksHost.querySelectorAll("input:checked")]
        .map((el) => el.value)
        .filter((id) => currentGroupIds.has(id))
    );
    for (const id of [...knownStatsGroupIds]) {
      if (!currentGroupIds.has(id)) knownStatsGroupIds.delete(id);
    }
    const useAllDefault = !statsGroupsInitialized;
    statsGroupsInitialized = true;

    checksHost.innerHTML = state.groups
      .map((g) => {
        const isBrandNew = !knownStatsGroupIds.has(g.id);
        knownStatsGroupIds.add(g.id);
        const excludeByDefault = Boolean(g.excludeFromStatsDefault);
        const checked = useAllDefault
          ? !excludeByDefault
          : prevChecked.has(g.id) || (isBrandNew && !excludeByDefault);
        return `
        <label class="ctrl-check">
          <input type="checkbox" class="stats-grp-cb" value="${escapeHtml(g.id)}" ${checked ? "checked" : ""}>
          <span>${escapeHtml(g.name)} (${g.blots.length} 張)</span>
        </label>`;
      })
      .join("");

    updateStatsChartAndTable();
  }

  function updateStatsChartAndTable() {
    const selectedGroupIds = [...document.querySelectorAll(".stats-grp-cb:checked")].map((el) => el.value);
    const selectedGroups = state.groups.filter((g) => selectedGroupIds.includes(g.id));

    const metric = document.getElementById("statsMetricSelect").value;

    // 依統計指標動態過濾可選蛋白：
    // - ratio（目標 / 內參比值）：排除作為內參基準或角色為內參的蛋白（避免自己除以自己恆等於 1）
    // - raw（扣除背景原始灰階值）：保留內參蛋白並排於後方標註 [內參 / QC]，方便檢視內參穩定度
    const proteinMeta = new Map(); // name -> { hasTarget: boolean, hasRef: boolean }
    selectedGroups.forEach((g) => {
      g.blots.forEach((b) => {
        const pName = (b.name || "").trim() || "未命名蛋白";
        const isRef = b.id === g.refBlotId || b.role === "reference";
        if (!proteinMeta.has(pName)) {
          proteinMeta.set(pName, { hasTarget: false, hasRef: false });
        }
        const meta = proteinMeta.get(pName);
        if (isRef) meta.hasRef = true;
        else meta.hasTarget = true;
      });
    });

    const targetProteins = [];
    const refOnlyProteins = [];
    for (const [name, meta] of proteinMeta.entries()) {
      if (meta.hasTarget) targetProteins.push({ name, isRefOnly: false });
      else if (meta.hasRef) refOnlyProteins.push({ name, isRefOnly: true });
    }

    const proteinOptions =
      metric === "ratio" ? targetProteins : [...targetProteins, ...refOnlyProteins];

    const proteinSel = document.getElementById("statsProteinSelect");
    const prevProtein = proteinSel.value;
    proteinSel.innerHTML = proteinOptions.length
      ? proteinOptions
          .map(
            (p) =>
              `<option value="${escapeHtml(p.name)}" ${p.name === prevProtein ? "selected" : ""}>${escapeHtml(p.name)}${p.isRefOnly ? " [內參 / QC]" : ""}</option>`
          )
          .join("")
      : `<option value="">${
          metric === "ratio" && refOnlyProteins.length
            ? "（無目標蛋白，可改選原始灰階值檢視內參）"
            : "（尚無資料）"
        }</option>`;
    const targetProtein = proteinSel.value;

    const isPaired = document.getElementById("statsDesignModeSelect").value === "paired";
    const ggCheckEl = document.getElementById("statsGgCheck");
    const ggWrapEl = document.getElementById("statsGgWrap");
    const useGG = ggCheckEl ? ggCheckEl.checked : true;
    const welchCheckEl = document.getElementById("statsWelchCheck");
    const welchWrapEl = document.getElementById("statsWelchWrap");
    const useWelchAnova = !isPaired && Boolean(welchCheckEl && welchCheckEl.checked);
    const normalize = document.getElementById("statsNormalizeCheck").checked;
    const perBatchCheckEl = document.getElementById("statsPerBatchNormCheck");
    const perBatchWrapEl = document.getElementById("statsPerBatchNormWrap");
    const perBatchEnabled = normalize && selectedGroups.length > 1;
    if (perBatchCheckEl) perBatchCheckEl.disabled = !perBatchEnabled;
    if (perBatchWrapEl) perBatchWrapEl.style.opacity = perBatchEnabled ? "1" : "0.45";
    const perBatchNorm = Boolean(perBatchCheckEl && perBatchCheckEl.checked && perBatchEnabled);
    const useLog2 = document.getElementById("statsLog2Check").checked;
    const errorType = document.getElementById("statsErrorBarSelect").value;
    const showDots = document.getElementById("statsShowDotsCheck").checked;
    const pairLinesWrapEl = document.getElementById("statsShowPairLinesWrap");
    const pairLinesCheckEl = document.getElementById("statsShowPairLinesCheck");
    if (pairLinesWrapEl) pairLinesWrapEl.hidden = !isPaired;
    const showPairLines = Boolean(isPaired && pairLinesCheckEl && pairLinesCheckEl.checked);
    const showSig = document.getElementById("statsShowSigCheck").checked;

    const subtitleEl = document.getElementById("statsMethodSubtitle");
    const pHeadEl = document.getElementById("statsPValColHead");
    const anovaBanner = document.getElementById("statsAnovaBanner");
    const recommendBox = document.getElementById("statsRecommendBox");
    const warningsBox = document.getElementById("statsWarningsBox");
    const pairwiseCard = document.getElementById("statsPairwiseCard");
    const pairwiseBody = document.getElementById("statsPairwiseBody");
    const pairwiseTitle = document.getElementById("statsPairwiseTitle");
    const pairwiseSub = document.getElementById("statsPairwiseSub");
    const pairwiseDiffHead = document.getElementById("statsPairwiseDiffHead");
    const pairwiseStatDiffHead = document.getElementById("statsPairwiseStatDiffHead");
    const pairwiseStatHead = document.getElementById("statsPairwiseStatHead");
    const pairwisePHead = document.getElementById("statsPairwisePHead");

    // 收集該蛋白的跨圖組記錄（帶入 batchId 以支援逐批次歸一化與批次配對）
    const records = [];
    const missingRefGroups = [];
    const missingTargetRoiGroups = [];
    const missingPartialRoiNotes = [];
    const zeroRefGroups = [];
    const droppedRefLaneNotes = [];
    const duplicateProteinGroups = [];
    const unconfirmedRoiNotes = [];
    const duplicateBatchNotes = [];
    const seenSigs = new Map();
    selectedGroups.forEach((g) => {
      const sigParts = [];
      let hasNonZeroVal = false;
      const metrics = computeGroupMetrics(g);
      const matched = metrics.filter(
        (m) => m.protein === targetProtein && !(metric === "ratio" && m.blotId === g.refBlotId)
      );
      if (!matched.length) return;
      const refBlotObj = g.refBlotId ? g.blots.find((b) => b.id === g.refBlotId) || null : null;
      const hasValidRefBlot = Boolean(refBlotObj);
      const hasAnyTargetQuant = matched.some((m) => m.netIntDen != null && Number.isFinite(m.netIntDen));
      if (!hasAnyTargetQuant) {
        missingTargetRoiGroups.push(g.name);
        return;
      }
      if (metric === "ratio" && matched.every((m) => m.ratio == null)) {
        if (!hasValidRefBlot) missingRefGroups.push(g.name);
        else zeroRefGroups.push(g.name);
        return;
      }
      const matchedBlotIds = new Set(matched.map((m) => m.blotId));
      if (matchedBlotIds.size > 1) {
        duplicateProteinGroups.push(`${g.name}（${matchedBlotIds.size} 張同名「${targetProtein}」）`);
      }
      if (matched.some((m) => !m.roiConfirmed)) {
        unconfirmedRoiNotes.push(`${g.name}（${targetProtein}）`);
      }
      if (metric === "ratio" && refBlotObj && refBlotObj.roiConfirmed === false) {
        unconfirmedRoiNotes.push(`${g.name}（內參 ${(refBlotObj.name || "").trim() || "未命名蛋白"}）`);
      }
      let droppedLanes = 0;
      let missingRoiLanes = 0;
      matched.forEach((m) => {
        const val = metric === "ratio" ? m.ratio : m.netIntDen;
        if (val != null && Number.isFinite(val)) {
          sigParts.push(`${m.group}:${val}`);
          if (Math.abs(val) > 1e-12) hasNonZeroVal = true;
          records.push({
            group: m.group,
            value: val,
            batchId: g.id,
            batchName: g.name,
            laneName: m.laneName,
            pairId: g.enablePairId ? m.pairId : "",
            pairEnabled: Boolean(g.enablePairId),
          });
        } else if (m.netIntDen == null || !Number.isFinite(m.netIntDen)) {
          missingRoiLanes += 1;
        } else if (metric === "ratio" && m.netIntDen != null && hasValidRefBlot) {
          droppedLanes += 1;
        }
      });
      if (missingRoiLanes > 0) {
        missingPartialRoiNotes.push(`${g.name}（缺 ${missingRoiLanes} 道 ROI）`);
      }
      if (droppedLanes > 0) {
        droppedRefLaneNotes.push(`${g.name}（${droppedLanes} 道）`);
      }
      if (sigParts.length && hasNonZeroVal) {
        const sig = sigParts.join("|");
        if (seenSigs.has(sig)) duplicateBatchNotes.push(`${g.name} 與 ${seenSigs.get(sig)}`);
        else seenSigs.set(sig, g.name);
      }
    });

    const expGroups = [...new Set(records.map((r) => r.group))];

    // 雙向組數防呆：
    // - 剛好 2 組：自動切換為 t-test 並停用 ANOVA 選項
    // - 3 組以上：停用未校正多重比較的 t-test 選項，自動切換為 ANOVA
    const testMethodSel = document.getElementById("statsTestMethodSelect");
    const isTwoGroups = expGroups.length === 2;
    const isThreePlus = expGroups.length >= 3;
    const anovaOptions = [...testMethodSel.options].filter(
      (opt) => opt.value === "anova_dunnett" || opt.value === "anova_tukey"
    );
    const ttestOptions = [...testMethodSel.options].filter((opt) => opt.value === "welch");
    if (isTwoGroups) {
      if (
        (testMethodSel.value === "anova_dunnett" || testMethodSel.value === "anova_tukey") &&
        !autoSwitchedFromMethod
      ) {
        autoSwitchedFromMethod = testMethodSel.value;
      }
      anovaOptions.forEach((opt) => (opt.disabled = true));
      ttestOptions.forEach((opt) => (opt.disabled = false));
      testMethodSel.value = "welch";
    } else if (isThreePlus) {
      anovaOptions.forEach((opt) => (opt.disabled = false));
      ttestOptions.forEach((opt) => (opt.disabled = true));
      if (testMethodSel.value === "welch") {
        testMethodSel.value = autoSwitchedFromMethod || "anova_dunnett";
      }
      autoSwitchedFromMethod = null;
    } else {
      anovaOptions.forEach((opt) => (opt.disabled = false));
      ttestOptions.forEach((opt) => (opt.disabled = false));
    }
    const testMethod = testMethodSel.value;

    const showGgOption =
      isPaired &&
      expGroups.length >= 3 &&
      (testMethod === "anova_dunnett" || testMethod === "anova_tukey");
    if (ggWrapEl) ggWrapEl.hidden = !showGgOption;

    const showWelchOption =
      !isPaired &&
      expGroups.length >= 3 &&
      (testMethod === "anova_dunnett" || testMethod === "anova_tukey");
    if (welchWrapEl) welchWrapEl.hidden = !showWelchOption;

    const activeWelchAnova = showWelchOption && useWelchAnova;

    const anovaPrefix = isPaired
      ? useGG && expGroups.length >= 3
        ? "RM-ANOVA (GG)"
        : "RM-ANOVA"
      : activeWelchAnova
        ? "Welch / Brown-Forsythe ANOVA"
        : "One-way ANOVA";
    const logSuffix = useLog2 ? " [Log2 尺度]" : "";
    if (subtitleEl) {
      if (testMethod === "anova_tukey") {
        subtitleEl.textContent = activeWelchAnova
          ? `${anovaPrefix} + Dunnett's T3 兩兩互相比較${logSuffix}：* p<0.05, ** p<0.01, *** p<0.001, **** p<0.0001`
          : `${anovaPrefix} + Tukey-Kramer 兩兩互相比較${logSuffix}：* p<0.05, ** p<0.01, *** p<0.001, **** p<0.0001`;
      } else if (testMethod === "anova_dunnett") {
        subtitleEl.textContent = activeWelchAnova
          ? `${anovaPrefix} + Dunnett's T3 多重比較（vs 對照組）${logSuffix}：* p<0.05, ** p<0.01, *** p<0.001, **** p<0.0001`
          : `${anovaPrefix} + Dunnett's 多重比較（vs 對照組）${logSuffix}：* p<0.05, ** p<0.01, *** p<0.001, **** p<0.0001`;
      } else {
        subtitleEl.textContent = `雙尾 ${isPaired ? "Paired" : "Welch's"} t 檢定（vs 對照組）${logSuffix}：* p<0.05, ** p<0.01, *** p<0.001, **** p<0.0001`;
      }
    }
    if (pHeadEl) {
      if (activeWelchAnova && (testMethod === "anova_tukey" || testMethod === "anova_dunnett")) {
        pHeadEl.textContent = "Dunnett T3 校正 p 值 (vs 對照組)";
      } else if (testMethod === "anova_tukey") {
        pHeadEl.textContent = "Tukey 校正 p 值 (vs 對照組)";
      } else if (testMethod === "anova_dunnett") {
        pHeadEl.textContent = "Dunnett 校正 p 值 (vs 對照組)";
      } else {
        pHeadEl.textContent = isPaired ? "Paired t 檢定 p 值 (vs 對照組)" : "Welch's t 檢定 p 值 (vs 對照組)";
      }
    }

    const ctrlSel = document.getElementById("statsControlSelect");
    const prevCtrl = ctrlSel.value;
    const preferredCtrl =
      (prevCtrl && expGroups.includes(prevCtrl) && prevCtrl) ||
      selectedGroups.map((g) => g.controlGroup).find((c) => c && expGroups.includes(c)) ||
      expGroups[0] ||
      "";
    ctrlSel.innerHTML = expGroups.length
      ? expGroups.map((g) => `<option value="${escapeHtml(g)}" ${g === preferredCtrl ? "selected" : ""}>${escapeHtml(g)}</option>`).join("")
      : `<option value="">（無分組）</option>`;
    const controlGroup = ctrlSel.value;

    const chartWrap = document.getElementById("statsChartWrap");
    const summaryBody = document.getElementById("statsSummaryBody");

    if (!records.length) {
      chartWrap.innerHTML = `<div style="color:#64748b;padding:48px;margin:auto;">${
        metric === "ratio" && !proteinOptions.length && refOnlyProteins.length
          ? "所選圖組目前僅包含內參蛋白，在「目標 / 內參比值」模式下無法計算比值；請上傳目標蛋白，或改選「扣除背景原始灰階值」以檢視內參穩定度。"
          : missingTargetRoiGroups.length && !zeroRefGroups.length && !missingRefGroups.length
            ? `目標蛋白「${escapeHtml(targetProtein)}」尚未拉出測量框（ROI），無法取得定量數據；請回到「條帶分析與定量」完成框選。`
            : zeroRefGroups.length
              ? "所選圖組已指定內參，但內參條帶尚未拉出 ROI 或扣除背景後淨灰階皆為 0，無法計算比值；請回到「條帶分析與定量」檢查內參框選與極性設定。"
              : missingRefGroups.length
                ? "所選圖組皆未指定「內參基準」，請先於「條帶分析與定量」選擇內參，或改選「扣除背景原始灰階值」。"
                : "請先上傳條帶圖片並確認所選圖組包含定量數據"
      }</div>`;
      summaryBody.innerHTML = "";
      if (anovaBanner) anovaBanner.hidden = true;
      if (recommendBox) recommendBox.hidden = true;
      if (warningsBox) {
        const emptyWarns = [];
        if (missingTargetRoiGroups.length) {
          emptyWarns.push(`以下圖組的目標蛋白「${targetProtein}」尚未拉出測量框（ROI）：${missingTargetRoiGroups.join("、")}。`);
        }
        if (missingRefGroups.length) {
          emptyWarns.push(`以下圖組尚未指定「內參基準」：${missingRefGroups.join("、")}。`);
        }
        if (zeroRefGroups.length) {
          emptyWarns.push(`以下圖組的內參條帶缺乏有效定量值（未框選 ROI 或淨值為 0）：${zeroRefGroups.join("、")}。`);
        }
        if (emptyWarns.length) {
          warningsBox.innerHTML = emptyWarns.map((w) => `<div class="stats-warn-item">⚠️ ${escapeHtml(w)}</div>`).join("");
          warningsBox.hidden = false;
        } else {
          warningsBox.hidden = true;
        }
      }
      if (pairwiseCard) pairwiseCard.hidden = true;
      lastStatsSvg = null;
      lastStatsExportData = null;
      return;
    }

    const laneOrderIncomplete = Boolean(droppedRefLaneNotes.length || missingPartialRoiNotes.length);
    const statsResult = window.BlotStats.summarizeGroups(
      records,
      controlGroup,
      {
        normalize,
        perBatchNorm,
        useLog2,
        isPaired,
        useGG,
        useWelchAnova: activeWelchAnova,
        testMethod,
        laneOrderIncomplete,
      }
    );
    const { summaries, anova, brownForsythe, pairwise, warnings, recommendation } = statsResult;

    if (recommendBox) {
      if (recommendation && recommendation.title) {
        const icon = recommendation.matched ? "✓" : "🧭";
        recommendBox.classList.toggle("is-matched", Boolean(recommendation.matched));
        recommendBox.innerHTML = `
          <div class="stats-recommend-head">
            <span class="stats-recommend-title">${icon} ${escapeHtml(recommendation.title)}</span>
            <span class="stats-recommend-meta">${escapeHtml(recommendation.meta)}</span>
          </div>
          <div class="stats-recommend-detail">${escapeHtml(recommendation.detail)}</div>`;
        recommendBox.hidden = false;
      } else {
        recommendBox.classList.remove("is-matched");
        recommendBox.innerHTML = "";
        recommendBox.hidden = true;
      }
    }

    const allWarnings = [...(warnings || [])];
    if (duplicateBatchNotes.length) {
      allWarnings.unshift(
        `偵測到數據完全相同的圖組（${duplicateBatchNotes.join("、")}），可能是複製圖組造成偽重複（pseudoreplication），請確認它們是獨立實驗，否則請取消勾選其一。`
      );
    }
    if (unconfirmedRoiNotes.length) {
      allWarnings.unshift(
        `以下條帶仍使用上傳時的預設 ROI（尚未手動拖曳確認），定量與統計結果可能不準確：${unconfirmedRoiNotes.join("、")}。`
      );
    }
    if (duplicateProteinGroups.length) {
      allWarnings.unshift(
        `偵測到同一圖組內有多張同名蛋白，已合併計入樣本數 n：${duplicateProteinGroups.join("、")}。若非刻意合併，請返回「條帶分析與定量」修改重複的蛋白名稱。`
      );
    }
    if (droppedRefLaneNotes.length) {
      allWarnings.unshift(
        `部分泳道因內參淨灰階為 0（或內參缺 ROI）無法計算比值，已排除於統計外：${droppedRefLaneNotes.join("、")}。請返回檢查內參框選與條帶極性。`
      );
    }
    if (missingPartialRoiNotes.length) {
      allWarnings.unshift(
        `以下圖組的目標蛋白「${targetProtein}」僅完成部分框選（多框模式尚有未拉出的測量框），缺框泳道已排除於統計外：${missingPartialRoiNotes.join("、")}。請返回「條帶分析與定量」完成全部測量框。`
      );
    }
    if (missingTargetRoiGroups.length) {
      allWarnings.unshift(
        `以下圖組的目標蛋白「${targetProtein}」尚未拉出測量框（ROI），已略過：${missingTargetRoiGroups.join("、")}。`
      );
    }
    if (zeroRefGroups.length) {
      allWarnings.unshift(
        `以下圖組的內參條帶無有效定量值（可能已清除 ROI 或淨值為 0），已略過：${zeroRefGroups.join("、")}。`
      );
    }
    if (missingRefGroups.length) {
      allWarnings.unshift(
        `以下圖組尚未指定「內參基準」，已自動略過以避免將原始灰階與比值混算：${missingRefGroups.join("、")}。若無內參，請改選「扣除背景原始灰階值」。`
      );
    }

    if (warningsBox) {
      if (allWarnings.length) {
        warningsBox.innerHTML = allWarnings
          .map((w) => `<div class="stats-warn-item">⚠️ ${escapeHtml(w)}</div>`)
          .join("");
        warningsBox.hidden = false;
      } else {
        warningsBox.innerHTML = "";
        warningsBox.hidden = true;
      }
    }

    if (anovaBanner) {
      if ((testMethod === "anova_dunnett" || testMethod === "anova_tukey") && (anova || brownForsythe)) {
        const fmtP = (p) => (p < 0.0001 ? "< 0.0001" : p.toFixed(4));
        const fmtF = (f) => (Number.isFinite(f) ? f.toFixed(2) : "∞");
        if (anova && anova.ggApplied) {
          anovaBanner.textContent = `${anova.type} (ε=${anova.epsilon.toFixed(3)}): F(${anova.df1.toFixed(2)}, ${anova.df2.toFixed(2)}) = ${fmtF(anova.F)}, p = ${fmtP(anova.pValue)} (${anova.sig})`;
        } else if ((anova && anova.unequalVar) || (!anova && brownForsythe)) {
          const parts = [];
          if (anova) {
            parts.push(`Welch: W(${anova.df1}, ${Number.isFinite(anova.df2) ? anova.df2.toFixed(2) : "∞"}) = ${fmtF(anova.F)}, p = ${fmtP(anova.pValue)} (${anova.sig})`);
          }
          if (brownForsythe) {
            parts.push(`Brown-Forsythe: F*(${brownForsythe.df1}, ${Number.isFinite(brownForsythe.df2) ? brownForsythe.df2.toFixed(2) : "∞"}) = ${fmtF(brownForsythe.F)}, p = ${fmtP(brownForsythe.pValue)} (${brownForsythe.sig})`);
          }
          anovaBanner.textContent = parts.join(" | ");
        } else {
          const dfDeductNote =
            anova.batchDfDeduct > 0
              ? `（df2 已扣除跨批次對照組歸一化消耗之 ${anova.batchDfDeduct} 個自由度）`
              : "";
          anovaBanner.textContent = `${anova.type}: F(${anova.df1}, ${anova.df2}) = ${fmtF(anova.F)}, p = ${fmtP(anova.pValue)} (${anova.sig})${dfDeductNote}`;
        }
        anovaBanner.hidden = false;
      } else {
        anovaBanner.hidden = true;
      }
    }

    const chartTitle = normalize
      ? `${targetProtein} 相對表達量`
      : metric === "ratio"
        ? `${targetProtein} 目標 / 內參比值`
        : `${targetProtein} 淨灰階積分`;
    lastStatsSvg = window.BlotStats.renderBarChartSvg(summaries, {
      title: chartTitle,
      yLabel: normalize ? "Relative Expression (Fold of Control)" : metric === "ratio" ? "Target / Reference Ratio" : "Net Integrated Density",
      errorType,
      showDots,
      showPairLines,
      canDrawPairLines: statsResult.canDrawPairLines,
      showSig,
      pairwise,
      testMethod,
    });
    const effectiveAnovaPrefix = statsResult.isPaired
      ? statsResult.useGG
        ? "RM-ANOVA (GG)"
        : "RM-ANOVA"
      : statsResult.useWelchAnova
        ? "Welch / Brown-Forsythe ANOVA"
        : "One-way ANOVA";
    const testMethodLabel =
      statsResult.testMethod === "welch"
        ? statsResult.isPaired
          ? "Paired t-test（雙尾配對 t 檢定）"
          : "Welch's t-test（雙尾獨立樣本 t 檢定）"
        : statsResult.testMethod === "anova_tukey"
          ? statsResult.useWelchAnova
            ? "Welch / Brown-Forsythe ANOVA + Dunnett's T3（兩兩比較）"
            : `${effectiveAnovaPrefix} + Tukey-Kramer（兩兩比較）`
          : statsResult.useWelchAnova
            ? "Welch / Brown-Forsythe ANOVA + Dunnett's T3（vs 對照組）"
            : `${effectiveAnovaPrefix} + Dunnett's（vs 對照組）`;

    lastStatsExportData = {
      protein: targetProtein,
      summaries,
      pairwise,
      records,
      meta: {
        metric,
        testMethod: statsResult.testMethod,
        testMethodLabel,
        isPaired: statsResult.isPaired,
        useGG: statsResult.useGG,
        useWelchAnova: statsResult.useWelchAnova,
        useLog2: statsResult.useLog2,
        normalize,
        applyPerBatch: statsResult.applyPerBatch,
        batchDfDeduct: statsResult.batchDfDeduct || 0,
        pairedCollapsedTechReps: statsResult.pairedCollapsedTechReps,
        pairMode: statsResult.pairMode,
        hasAnyPairId: records.some((r) => Boolean(r.pairEnabled)),
        statScaleMode: statsResult.statScaleMode,
        displayScaleDiffersFromStat: statsResult.displayScaleDiffersFromStat,
        controlGroup,
      },
    };
    chartWrap.innerHTML = lastStatsSvg.svg;

    summaryBody.innerHTML = summaries
      .map(
        (s) => `
      <tr>
        <td><b>${escapeHtml(s.group)}</b></td>
        <td class="num-cell">${s.n}</td>
        <td class="num-cell">${s.mean.toFixed(4)}</td>
        <td class="num-cell">${s.sd.toFixed(4)}</td>
        <td class="num-cell">${s.sem.toFixed(4)}</td>
        <td class="num-cell">${s.pValue != null ? (s.pValue < 0.0001 ? "< 0.0001" : s.pValue.toFixed(4)) : "—"}</td>
        <td><b>${escapeHtml(s.sig)}</b></td>
      </tr>`
      )
      .join("");

    if (pairwiseCard && pairwiseBody) {
      if (testMethod === "anova_tukey" && pairwise.length) {
        const showStatDiffCol = Boolean(statsResult.displayScaleDiffersFromStat);
        const scaleNote = useLog2
          ? "（檢定採 Log2 尺度，已並列顯示線性與 Log2 均值差）"
          : showStatDiffCol
            ? "（檢定採原始未歸一化尺度，已並列顯示歸一化與檢定尺度均值差）"
            : "";
        if (pairwiseTitle) {
          pairwiseTitle.textContent = statsResult.useWelchAnova
            ? "Dunnett's T3 兩兩互相比較結果"
            : "Tukey-Kramer 兩兩互相比較結果";
        }
        if (pairwiseSub) {
          pairwiseSub.textContent = statsResult.useWelchAnova
            ? `不假設等變異數：以 Welch-Satterthwaite 自由度與 Studentized Maximum Modulus 積分計算校正 p 值${scaleNote}`
            : `精確 Studentized Range 分布積分計算之多重比較校正 p 值${scaleNote}`;
        }
        if (pairwiseDiffHead) {
          pairwiseDiffHead.textContent = showStatDiffCol
            ? normalize
              ? "均值差 (A − B, 歸一化)"
              : "均值差 (A − B, 線性)"
            : "均值差 (A − B)";
        }
        if (pairwiseStatDiffHead) {
          pairwiseStatDiffHead.hidden = !showStatDiffCol;
          pairwiseStatDiffHead.textContent = useLog2 ? "Log2 均值差 (檢定)" : "原始尺度均值差 (檢定)";
        }
        if (pairwiseStatHead) pairwiseStatHead.textContent = statsResult.useWelchAnova ? "t 值 (Welch)" : "q 值";
        if (pairwisePHead) pairwisePHead.textContent = statsResult.useWelchAnova ? "Dunnett T3 校正 p 值" : "Tukey 校正 p 值";
        pairwiseCard.hidden = false;
        pairwiseBody.innerHTML = pairwise
          .map(
            (p) => `
          <tr>
            <td><b>${escapeHtml(p.groupA)}</b> vs <b>${escapeHtml(p.groupB)}</b></td>
            <td class="num-cell">${p.meanDiff.toFixed(4)}</td>
            ${showStatDiffCol ? `<td class="num-cell">${p.statMeanDiff.toFixed(4)}</td>` : ""}
            <td class="num-cell">${p.qValue == null ? "—" : Number.isFinite(p.qValue) ? p.qValue.toFixed(3) : "∞"}</td>
            <td class="num-cell">${p.pValue != null ? (p.pValue < 0.0001 ? "< 0.0001" : p.pValue.toFixed(4)) : "—"}</td>
            <td><b>${escapeHtml(p.sig)}</b></td>
          </tr>`
          )
          .join("");
      } else {
        pairwiseCard.hidden = true;
        pairwiseBody.innerHTML = "";
      }
    }
  }

  // ── Download Helpers ──
  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function downloadCsv(filename, headers, rows) {
    const esc = (v) => {
      let s = String(v ?? "");
      // 防止 Excel / LibreOffice CSV 公式注入（保留合法純負數如 -1.23）
      if (/^[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) {
        s = "'" + s;
      }
      return `"${s.replace(/"/g, '""')}"`;
    };
    const lines = [headers.map(esc).join(",")];
    rows.forEach((r) => lines.push(r.map(esc).join(",")));
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    triggerDownload(blob, filename);
  }

  function uint16ToBase64(u16) {
    // 明確以 little-endian 編碼，跨平台一致
    const bytes = new Uint8Array(u16.length * 2);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < u16.length; i++) dv.setUint16(i * 2, u16[i], true);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function base64ToUint16(b64) {
    const bin = atob(b64);
    const n = bin.length >> 1;
    const out = new Uint16Array(n);
    for (let i = 0; i < n; i++) out[i] = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
    return out;
  }

  /**
   * 補齊並驗證載入／匯入的狀態結構，避免缺欄位造成崩潰
   */
  function normalizeState(raw) {
    const base = createEmptyGroup("實驗圖組 1");
    const groups = (raw.groups || []).map((g, gi) => {
      const def = createEmptyGroup(g?.name || `實驗圖組 ${gi + 1}`);
      const grp = { ...def, ...g };
      grp.id = g?.id || def.id;
      grp.laneCount = Math.max(1, Math.min(30, Math.round(Number(grp.laneCount) || 6)));
      normalizeGroupBoxConfig(grp);
      const rawLayout = g?.layout || {};
      const mergedLayout = { ...base.layout, ...rawLayout };
      if (
        rawLayout.showGroupLabels === undefined &&
        (rawLayout.showLaneLabels === false || rawLayout.groupBrackets === false)
      ) {
        mergedLayout.showGroupLabels = false;
      }
      grp.layout = clampLayoutConfig(mergedLayout);
      grp.enablePairId = Boolean(g?.enablePairId);
      grp.lanes = Array.isArray(g?.lanes)
        ? g.lanes.map((l) => ({ name: l?.name ?? "", group: l?.group ?? "", pairId: l?.pairId ?? "" }))
        : def.lanes;
      while (grp.lanes.length < grp.laneCount) {
        const lastG = grp.lanes.length ? grp.lanes[grp.lanes.length - 1].group : "Control";
        grp.lanes.push({ name: `S${grp.lanes.length + 1}`, group: lastG || "Control", pairId: "" });
      }
      if (grp.lanes.length > grp.laneCount) {
        grp.lanes = grp.lanes.slice(0, grp.laneCount);
      }
      grp.blots = (Array.isArray(g?.blots) ? g.blots : []).filter((b) => hasBlotImageSource(b)).map((b) => {
        const merged = {
          role: "target",
          visibleInLayout: true,
          polarity: "dark",
          bgMode: "profile_baseline",
          rollingRadius: 100,
          quant: [],
          ...b,
          id: b.id || uid("blot"),
          adj: { brightness: 0, contrast: 0, rotate: 0, rotate90: 0, flipH: false, invert: false, ...(b.adj || {}) },
        };
        if (merged.thumbDataUrl) {
          merged.thumbDataUrl = sanitizeImageUrl(merged.thumbDataUrl);
        }
        const raw16Ok = hasValidRaw16(merged);
        if (!raw16Ok) {
          merged.raw16 = null;
          merged.hasRaw16 = false;
          delete merged.raw16AssetKey;
          if (merged.bitDepth === 16) {
            merged.bitDepth = 8;
            // 若 16-bit 原始陣列遺失而被迫降級為 8-bit，清空舊 16-bit 尺度定量以便自動以 8-bit 重算，避免跨圖混算 256× 尺度
            merged.quant = [];
          }
        } else {
          merged.hasRaw16 = true;
        }
        const allowedBitModes = ["16bit", "14bit", "12bit", "8bit"];
        merged.bitDepthMode =
          merged.bitDepth === 16 && raw16Ok
            ? allowedBitModes.includes(merged.bitDepthMode)
              ? merged.bitDepthMode
              : "16bit"
            : "8bit";
        if (!Number.isFinite(merged.roiConfirmedRotate)) {
          merged.roiConfirmedRotate = Number(merged.adj.rotate || 0);
        }
        syncRoisFromStripBoxes(merged, grp);
        return merged;
      });
      return grp;
    });
    const activeOk = groups.some((g) => g.id === raw.activeGroupId);
    return {
      version: raw.version || 2,
      activeGroupId: activeOk ? raw.activeGroupId : groups[0]?.id || "",
      activeBlotId: raw.activeBlotId || "",
      groups,
    };
  }

  /**
   * 打包備份資料：自動去重跨圖組重複圖片，並將 16-bit 陣列緊湊編碼
   */
  const _zipCrcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32Update(crc, bytes) {
    let c = crc ^ 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = _zipCrcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  async function crc32Blob(blob) {
    const CHUNK = 4 * 1024 * 1024;
    let crc = 0;
    for (let off = 0; off < blob.size; off += CHUNK) {
      const buf = await blob.slice(off, Math.min(blob.size, off + CHUNK)).arrayBuffer();
      crc = crc32Update(crc, new Uint8Array(buf));
    }
    return crc >>> 0;
  }

  function createStreamingZipWriter() {
    const encoder = new TextEncoder();
    const parts = [];
    const centralEntries = [];
    let offset = 0;
    const MAX_ZIP32 = 0xffffffff - 65536;

    return {
      async addEntry(name, data) {
        const nameBytes = encoder.encode(name);
        let blob;
        let crc;
        let size;
        if (data instanceof Blob) {
          blob = data;
          size = blob.size;
          crc = await crc32Blob(blob);
        } else if (data instanceof Uint8Array) {
          size = data.byteLength;
          crc = crc32Update(0, data);
          blob = new Blob([data]);
        } else if (typeof data === "string") {
          const u8 = encoder.encode(data);
          size = u8.byteLength;
          crc = crc32Update(0, u8);
          blob = new Blob([u8]);
        } else {
          throw new Error("不支援的 ZIP 項目資料格式");
        }
        if (offset + 30 + nameBytes.length + size > MAX_ZIP32) {
          throw new Error("備份檔總容量超過 4 GB 上限，建議分批匯出專案。");
        }

        const lh = new Uint8Array(30);
        const lhv = new DataView(lh.buffer);
        lhv.setUint32(0, 0x04034b50, true);
        lhv.setUint16(4, 20, true);
        lhv.setUint16(6, 0x0800, true); // UTF-8
        lhv.setUint16(8, 0, true); // Store
        lhv.setUint16(10, 0, true);
        lhv.setUint16(12, 0x5421, true);
        lhv.setUint32(14, crc, true);
        lhv.setUint32(18, size, true);
        lhv.setUint32(22, size, true);
        lhv.setUint16(26, nameBytes.length, true);
        lhv.setUint16(28, 0, true);

        parts.push(lh, nameBytes, blob);
        centralEntries.push({ nameBytes, crc, size, offset });
        offset += 30 + nameBytes.length + size;
      },
      finalize() {
        const cdOffset = offset;
        let cdSize = 0;
        for (const e of centralEntries) {
          const ch = new Uint8Array(46);
          const chv = new DataView(ch.buffer);
          chv.setUint32(0, 0x02014b50, true);
          chv.setUint16(4, 20, true);
          chv.setUint16(6, 20, true);
          chv.setUint16(8, 0x0800, true);
          chv.setUint16(10, 0, true);
          chv.setUint16(12, 0, true);
          chv.setUint16(14, 0x5421, true);
          chv.setUint32(16, e.crc, true);
          chv.setUint32(20, e.size, true);
          chv.setUint32(24, e.size, true);
          chv.setUint16(28, e.nameBytes.length, true);
          chv.setUint16(30, 0, true);
          chv.setUint16(32, 0, true);
          chv.setUint16(34, 0, true);
          chv.setUint16(36, 0, true);
          chv.setUint32(38, 0, true);
          chv.setUint32(42, e.offset, true);
          parts.push(ch, e.nameBytes);
          cdSize += 46 + e.nameBytes.length;
        }
        const eocd = new Uint8Array(22);
        const ev = new DataView(eocd.buffer);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(4, 0, true);
        ev.setUint16(6, 0, true);
        ev.setUint16(8, centralEntries.length, true);
        ev.setUint16(10, centralEntries.length, true);
        ev.setUint32(12, cdSize, true);
        ev.setUint32(16, cdOffset, true);
        ev.setUint16(20, 0, true);
        parts.push(eocd);
        return new Blob(parts, { type: "application/octet-stream" });
      },
    };
  }

  async function openStreamingZipFile(file) {
    const tailLen = Math.min(file.size, 65557);
    const tailStart = file.size - tailLen;
    const tailBuf = await file.slice(tailStart, file.size).arrayBuffer();
    const tailView = new DataView(tailBuf);
    let eocdPos = -1;
    for (let i = tailBuf.byteLength - 22; i >= 0; i--) {
      if (tailView.getUint32(i, true) === 0x06054b50) {
        const commentLen = tailView.getUint16(i + 20, true);
        if (i + 22 + commentLen === tailBuf.byteLength) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos < 0) throw new Error("ZIP 備份檔結構不完整（找不到中央目錄尾端）");
    const totalEntries = tailView.getUint16(eocdPos + 10, true);
    const cdSize = tailView.getUint32(eocdPos + 12, true);
    const cdOffset = tailView.getUint32(eocdPos + 16, true);
    if (cdOffset + cdSize > file.size) {
      throw new Error("ZIP 備份檔中央目錄超出檔案大小");
    }

    const cdBuf = await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
    const cdView = new DataView(cdBuf);
    const decoder = new TextDecoder("utf-8");
    const entries = new Map();
    let pos = 0;
    for (let idx = 0; idx < totalEntries && pos + 46 <= cdBuf.byteLength; idx++) {
      if (cdView.getUint32(pos, true) !== 0x02014b50) break;
      const method = cdView.getUint16(pos + 10, true);
      const compSize = cdView.getUint32(pos + 20, true);
      const uncompSize = cdView.getUint32(pos + 24, true);
      const nameLen = cdView.getUint16(pos + 28, true);
      const extraLen = cdView.getUint16(pos + 30, true);
      const commentLen = cdView.getUint16(pos + 32, true);
      const localOffset = cdView.getUint32(pos + 42, true);
      const name = decoder.decode(new Uint8Array(cdBuf, pos + 46, nameLen));
      entries.set(name, { method, compSize, uncompSize, localOffset });
      pos += 46 + nameLen + extraLen + commentLen;
    }

    async function getEntryBlob(name, mime = "application/octet-stream") {
      const meta = entries.get(name);
      if (!meta) return null;
      const lhBuf = await file.slice(meta.localOffset, meta.localOffset + 30).arrayBuffer();
      const lhv = new DataView(lhBuf);
      if (lhv.getUint32(0, true) !== 0x04034b50) {
        throw new Error(`ZIP 項目標頭損毀：${name}`);
      }
      const lNameLen = lhv.getUint16(26, true);
      const lExtraLen = lhv.getUint16(28, true);
      const dataStart = meta.localOffset + 30 + lNameLen + lExtraLen;
      const slice = file.slice(dataStart, dataStart + meta.compSize, mime);
      if (meta.method === 0) return slice;
      if (meta.method === 8 && typeof DecompressionStream !== "undefined") {
        const stream = slice.stream().pipeThrough(new DecompressionStream("deflate-raw"));
        const raw = await new Response(stream).arrayBuffer();
        return new Blob([raw], { type: mime });
      }
      throw new Error(`不支援的 ZIP 項目壓縮格式（method=${meta.method}）`);
    }

    return {
      entries,
      getEntryBlob,
      async getEntryText(name) {
        const b = await getEntryBlob(name, "application/json");
        if (!b) return null;
        return await b.text();
      },
      async getEntryArrayBuffer(name) {
        const b = await getEntryBlob(name);
        if (!b) return null;
        return await b.arrayBuffer();
      },
    };
  }

  async function gzipCompressBytes(u8) {
    const stream = new Blob([u8]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Response(stream).blob();
  }

  async function gzipDecompressToArrayBuffer(blob) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("目前瀏覽器不支援解壓縮 Gzip，請改用新版 Chrome / Edge / Safari / Firefox。");
    }
    const stream = blob.stream().pipeThrough(new DecompressionStream("gzip"));
    return new Response(stream).arrayBuffer();
  }

  /**
   * 串流二進位備份匯出（.wbcraft ZIP 容器）：
   * 圖片與 16-bit 原始像素逐筆讀取、去重並以二進位封裝，完全避開 JSON.stringify 512MB 字串上限與尖峰記憶體爆炸。
   */
  async function exportStreamingBinaryBackup(srcState) {
    const zip = createStreamingZipWriter();
    const imgRefToId = new Map();
    const raw16RefToId = new Map();
    const manifestAssets = {};
    const manifestRaw16Assets = {};

    const allBlots = [];
    for (const g of srcState.groups || []) {
      for (const b of g.blots || []) allBlots.push(b);
    }
    const totalBlots = allBlots.length;
    let exportedImgCount = 0;
    let uniqueImages = 0;
    let uniqueRaw16 = 0;
    let processedBlots = 0;
    const canGzip = typeof CompressionStream !== "undefined";

    const packedGroups = [];
    for (const g of srcState.groups || []) {
      const packedBlots = [];
      for (const b of g.blots || []) {
        processedBlots++;
        if (totalBlots >= 2) {
          showTaskProgress(
            `正在串流封裝專案備份（${processedBlots} / ${totalBlots}）`,
            processedBlots - 1,
            totalBlots,
            b.name || "未命名蛋白"
          );
          await yieldToMain();
        }
        const copy = { ...b };
        delete copy.imgAssetKey;
        delete copy.raw16AssetKey;
        delete copy._imgBlob;
        delete copy.dataUrl;
        delete copy.raw16;
        if (Array.isArray(copy.quant)) {
          copy.quant = copy.quant.map((q) => {
            if (!q || !q.profile) return q;
            const { profile, ...rest } = q;
            return rest;
          });
        }

        // 1. 圖片二進位資產去重與封裝
        const imgRefKey =
          b.imgAssetKey && window.BlotDB?.hasPersistedAsset?.(b.imgAssetKey)
            ? `k:${b.imgAssetKey}`
            : b._imgBlob instanceof Blob
              ? b._imgBlob
              : b.dataUrl || null;
        let aid = imgRefKey ? imgRefToId.get(imgRefKey) : null;
        if (!aid) {
          const imgBlob = await getBlotImageBlob(b);
          if (imgBlob) {
            aid = `img_${++uniqueImages}`;
            if (imgRefKey) imgRefToId.set(imgRefKey, aid);
            const path = `assets/${aid}.bin`;
            await zip.addEntry(path, imgBlob);
            manifestAssets[aid] = { path, mime: imgBlob.type || "image/png" };
          }
        }
        if (aid) {
          copy.assetId = aid;
          exportedImgCount++;
        }

        // 2. 16-bit 原始像素資產去重、單獨 Gzip 壓縮並封裝
        if (b.bitDepth === 16 && hasValidRaw16(b)) {
          const rawRefKey =
            b.raw16AssetKey && window.BlotDB?.hasPersistedAsset?.(b.raw16AssetKey)
              ? `k:${b.raw16AssetKey}`
              : hasInlineRaw16(b)
                ? b.raw16
                : null;
          let rid = rawRefKey ? raw16RefToId.get(rawRefKey) : null;
          if (!rid) {
            const raw16Arr = await ensureRaw16Loaded(b, false);
            if (raw16Arr && raw16Arr.length === b.width * b.height) {
              rid = `raw16_${++uniqueRaw16}`;
              if (rawRefKey) raw16RefToId.set(rawRefKey, rid);
              const u8 = new Uint8Array(raw16Arr.buffer, raw16Arr.byteOffset, raw16Arr.byteLength);
              if (canGzip) {
                const gzBlob = await gzipCompressBytes(u8);
                const path = `assets/${rid}.u16.gz`;
                await zip.addEntry(path, gzBlob);
                manifestRaw16Assets[rid] = {
                  path,
                  compressed: "gzip",
                  byteLength: raw16Arr.byteLength,
                };
              } else {
                const path = `assets/${rid}.u16`;
                await zip.addEntry(path, new Blob([u8]));
                manifestRaw16Assets[rid] = {
                  path,
                  compressed: "none",
                  byteLength: raw16Arr.byteLength,
                };
              }
            }
          }
          if (rid) {
            copy.raw16AssetId = rid;
            copy.hasRaw16 = true;
          } else {
            copy.hasRaw16 = false;
          }
        } else {
          copy.hasRaw16 = false;
        }

        packedBlots.push(copy);
        if (totalBlots >= 2) {
          showTaskProgress(
            `正在串流封裝專案備份（${processedBlots} / ${totalBlots}）`,
            processedBlots,
            totalBlots,
            b.name || "未命名蛋白"
          );
        }
      }
      packedGroups.push({ ...g, blots: packedBlots });
    }

    const manifest = {
      format: "wbcraft-backup-v3-zip",
      version: srcState.version || 2,
      activeGroupId: srcState.activeGroupId,
      activeBlotId: srcState.activeBlotId,
      assets: manifestAssets,
      raw16Assets: manifestRaw16Assets,
      groups: packedGroups,
    };
    await zip.addEntry("manifest.json", JSON.stringify(manifest));
    const blob = zip.finalize();
    return {
      blob,
      dedupCount: Math.max(0, exportedImgCount - uniqueImages),
    };
  }

  /**
   * 串流還原新版 .wbcraft ZIP 備份：逐筆解出資產並直接寫入 IndexedDB，不一次將所有原圖塞進 RAM
   */
  async function importStreamingBinaryBackup(file) {
    const zip = await openStreamingZipFile(file);
    const manifestText = await zip.getEntryText("manifest.json");
    if (!manifestText) throw new Error("備份檔缺少 manifest.json");
    const parsed = JSON.parse(manifestText);
    if (!Array.isArray(parsed.groups) || !parsed.groups.length) {
      throw new Error("備份檔格式不正確");
    }

    const assetEntries = Object.entries(parsed.assets || {});
    const raw16Entries = Object.entries(parsed.raw16Assets || {});
    const totalSteps = Math.max(1, assetEntries.length + raw16Entries.length);
    let doneSteps = 0;

    const stagedKeys = [];
    const assetIdToKey = new Map();
    const assetIdToFallbackBlob = new Map();
    const raw16IdToKey = new Map();
    const raw16IdToFallback = new Map();

    try {
      for (const [aid, meta] of assetEntries) {
        doneSteps++;
        if (totalSteps >= 2) {
          showTaskProgress(`正在串流還原圖片資產（${doneSteps} / ${totalSteps}）`, doneSteps - 1, totalSteps, aid);
          await yieldToMain();
        }
        const imgBlob = await zip.getEntryBlob(meta.path, meta.mime || "image/png");
        if (!imgBlob) throw new Error(`備份檔缺少圖片資產：${meta.path}`);
        const newKey = window.BlotDB.makeAssetKey("img");
        const ok = await window.BlotDB.putAsset(newKey, imgBlob);
        if (ok) {
          stagedKeys.push(newKey);
          assetIdToKey.set(aid, newKey);
        } else {
          assetIdToFallbackBlob.set(aid, imgBlob);
        }
      }

      for (const [rid, meta] of raw16Entries) {
        doneSteps++;
        if (totalSteps >= 2) {
          showTaskProgress(`正在串流還原 16-bit 原始像素（${doneSteps} / ${totalSteps}）`, doneSteps - 1, totalSteps, rid);
          await yieldToMain();
        }
        const rawSlice = await zip.getEntryBlob(meta.path);
        if (!rawSlice) throw new Error(`備份檔缺少 16-bit 像素資料：${meta.path}`);
        const buf =
          meta.compressed === "gzip"
            ? await gzipDecompressToArrayBuffer(rawSlice)
            : await rawSlice.arrayBuffer();
        if (buf.byteLength % 2 !== 0 || (meta.byteLength && buf.byteLength !== meta.byteLength)) {
          throw new Error(`備份檔 16-bit 像素資料長度異常：${meta.path}`);
        }
        const u16 = new Uint16Array(buf);
        const newKey = window.BlotDB.makeAssetKey("raw16");
        const ok = await window.BlotDB.putAsset(newKey, u16);
        if (ok) {
          stagedKeys.push(newKey);
          raw16IdToKey.set(rid, newKey);
        } else {
          raw16IdToFallback.set(rid, u16);
        }
      }

      const groups = (parsed.groups || []).map((g) => ({
        ...g,
        blots: (g.blots || []).map((b) => {
          const copy = { ...b };
          delete copy.imgAssetKey;
          delete copy.raw16AssetKey;
          delete copy.dataUrl;
          delete copy._imgBlob;
          delete copy.raw16;
          if (copy.assetId) {
            if (assetIdToKey.has(copy.assetId)) {
              copy.imgAssetKey = assetIdToKey.get(copy.assetId);
            } else if (assetIdToFallbackBlob.has(copy.assetId)) {
              copy._imgBlob = assetIdToFallbackBlob.get(copy.assetId);
            }
            delete copy.assetId;
          }
          if (copy.raw16AssetId) {
            if (raw16IdToKey.has(copy.raw16AssetId)) {
              copy.raw16AssetKey = raw16IdToKey.get(copy.raw16AssetId);
              copy.hasRaw16 = true;
            } else if (raw16IdToFallback.has(copy.raw16AssetId)) {
              copy.raw16 = raw16IdToFallback.get(copy.raw16AssetId);
              copy.hasRaw16 = true;
            } else {
              copy.hasRaw16 = false;
            }
            delete copy.raw16AssetId;
          }
          return copy;
        }),
      }));

      return {
        rawState: {
          version: parsed.version || 2,
          activeGroupId: parsed.activeGroupId || groups[0]?.id || "",
          activeBlotId: parsed.activeBlotId || "",
          groups,
        },
        stagedKeys,
      };
    } catch (err) {
      if (stagedKeys.length && window.BlotDB?.deleteAssets) {
        await window.BlotDB.deleteAssets(stagedKeys);
      }
      throw err;
    }
  }

  /**
   * 還原舊版 JSON / .wbcraft.gz 備份資料（自動轉為二進位 Blob 去重參照以節省記憶體）
   */
  function unpackBackupPayload(parsed) {
    const assets = parsed.assets || {};
    const raw16Assets = parsed.raw16Assets || {};
    const decodedImgBlobMap = new Map();
    const decodedRaw16Map = new Map();
    const groups = (parsed.groups || []).map((g) => ({
      ...g,
      blots: (g.blots || []).map((b) => {
        const copy = { ...b };
        delete copy.imgAssetKey;
        delete copy.raw16AssetKey;
        if (copy.assetId && assets[copy.assetId]) {
          let sharedBlob = decodedImgBlobMap.get(copy.assetId);
          if (!sharedBlob) {
            const safeUrl = sanitizeImageUrl(assets[copy.assetId]);
            sharedBlob = safeUrl && window.BlotDB?.dataUrlToBlob ? window.BlotDB.dataUrlToBlob(safeUrl) : null;
            if (sharedBlob) decodedImgBlobMap.set(copy.assetId, sharedBlob);
          }
          if (sharedBlob) {
            copy._imgBlob = sharedBlob;
          } else {
            copy.dataUrl = sanitizeImageUrl(assets[copy.assetId]);
          }
          delete copy.assetId;
        } else if (copy.dataUrl) {
          const safeUrl = sanitizeImageUrl(copy.dataUrl);
          const blob = safeUrl && window.BlotDB?.dataUrlToBlob ? window.BlotDB.dataUrlToBlob(safeUrl) : null;
          if (blob) {
            copy._imgBlob = blob;
            delete copy.dataUrl;
          } else {
            copy.dataUrl = safeUrl;
          }
        }
        if (copy.raw16AssetId && raw16Assets[copy.raw16AssetId]) {
          let sharedRaw16 = decodedRaw16Map.get(copy.raw16AssetId);
          if (!sharedRaw16) {
            sharedRaw16 = base64ToUint16(raw16Assets[copy.raw16AssetId]);
            if (sharedRaw16) decodedRaw16Map.set(copy.raw16AssetId, sharedRaw16);
          }
          copy.raw16 = sharedRaw16;
          copy.hasRaw16 = Boolean(sharedRaw16 && sharedRaw16.length);
          delete copy.raw16AssetId;
        } else if (copy.raw16 && !(copy.raw16 instanceof Uint16Array) && typeof copy.raw16 === "object") {
          copy.raw16 = Uint16Array.from(Object.values(copy.raw16));
          copy.hasRaw16 = Boolean(copy.raw16.length);
        }
        return copy;
      }),
    }));
    return {
      version: parsed.version || 2,
      activeGroupId: parsed.activeGroupId || groups[0]?.id || "",
      activeBlotId: parsed.activeBlotId || "",
      groups,
    };
  }

  async function readBackupFileAsText(file) {
    const buf = await file.arrayBuffer();
    const head = new Uint8Array(buf.slice(0, 2));
    const isGzip = head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;
    if (isGzip) {
      if (typeof DecompressionStream === "undefined") {
        throw new Error("目前瀏覽器不支援解壓縮 Gzip，請改用新版 Chrome / Edge / Safari / Firefox。");
      }
      const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
      return new Response(stream).text();
    }
    return new TextDecoder("utf-8").decode(buf);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  // ── Event Binding ──
  function bindEvents() {
    // Navigation
    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });

    // Group Management
    document.getElementById("groupList").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-group-id]");
      if (!btn) return;
      await flushPendingRotateQuant();
      clearPendingBoxAngleState();
      state.activeGroupId = btn.dataset.groupId;
      state.activeBlotId = "";
      scheduleSave();
      switchView(activeView);
    });

    document.getElementById("addGroupBtn").addEventListener("click", () => {
      const g = createEmptyGroup(`實驗圖組 ${state.groups.length + 1}`);
      state.groups.push(g);
      state.activeGroupId = g.id;
      state.activeBlotId = "";
      scheduleSave();
      switchView(activeView);
      showToast(`已新增「${g.name}」`);
    });

    const activeGrpNameEl = document.getElementById("activeGroupNameInput");
    activeGrpNameEl.addEventListener("input", (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      grp.name = e.target.value;
      renderGroupSidebar();
      if (activeView === "stats") renderStatsView();
      scheduleSave();
    });
    activeGrpNameEl.addEventListener("change", (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      const trimmed = e.target.value.trim();
      grp.name = trimmed || "未命名圖組";
      e.target.value = grp.name;
      renderGroupSidebar();
      if (activeView === "stats") renderStatsView();
      scheduleSave();
    });

    document.getElementById("duplicateGroupBtn").addEventListener("click", async () => {
      await flushPendingRotateQuant();
      const grp = getActiveGroup();
      if (!grp) return;
      // 複製圖組時僅深拷貝輕量結構，圖片 Blob / 16-bit 原始像素與 IndexedDB 資產鍵直接共享參照，零額外記憶體與磁碟開銷
      const idMap = new Map();
      const clonedBlots = (grp.blots || []).map((b) => {
        const { _imgBlob, raw16, ...meta } = b;
        const bCopy =
          typeof structuredClone === "function" ? structuredClone(meta) : JSON.parse(JSON.stringify(meta));
        const newId = uid("blot");
        idMap.set(b.id, newId);
        bCopy.id = newId;
        if (_imgBlob instanceof Blob) bCopy._imgBlob = _imgBlob;
        if (raw16 instanceof Uint16Array) bCopy.raw16 = raw16;
        return bCopy;
      });
      const { blots: _omitBlots, ...grpMeta } = grp;
      const copy =
        typeof structuredClone === "function" ? structuredClone(grpMeta) : JSON.parse(JSON.stringify(grpMeta));
      copy.id = uid("grp");
      copy.name = `${grp.name} (副本)`;
      copy.blots = clonedBlots;
      if (copy.refBlotId && idMap.has(copy.refBlotId)) {
        copy.refBlotId = idMap.get(copy.refBlotId);
      }
      // 複製出來的副本預設不自動勾選進入統計（持久化於 state，首進統計頁或重整後皆生效），避免意外造成偽重複
      copy.excludeFromStatsDefault = true;
      state.groups.push(copy);
      knownStatsGroupIds.add(copy.id);
      state.activeGroupId = copy.id;
      state.activeBlotId = copy.blots[0]?.id || "";
      scheduleSave();
      switchView(activeView);
      showToast(`已複製圖組「${copy.name}」`);
    });

    document.getElementById("deleteGroupBtn").addEventListener("click", () => {
      if (state.groups.length <= 1) {
        showToast("至少需保留一個圖組");
        return;
      }
      const grp = getActiveGroup();
      if (!confirm(`確定要刪除「${grp.name}」及其所有圖片嗎？`)) return;
      if (pendingRotateQuant?.grp?.id === grp.id) {
        clearTimeout(rotateQuantTimer);
        rotateQuantTimer = null;
        pendingRotateQuant = null;
      }
      clearPendingBoxAngleState();
      const removedUrls = (grp.blots || []).flatMap((b) => [b.dataUrl, b.thumbDataUrl]).filter(Boolean);
      const removedBlots = (grp.blots || []).slice();
      state.groups = state.groups.filter((g) => g.id !== grp.id);
      removedBlots.forEach((b) => {
        clearBlotCaches(b.id, b.raw16AssetKey);
      });
      layoutStripCache.clear();
      pruneVerifiedDataUrls(removedUrls);
      state.activeGroupId = state.groups[0].id;
      state.activeBlotId = "";
      scheduleSave();
      switchView(activeView);
      showToast("已刪除圖組");
    });

    // Backup Export / Import (自動去重圖片 + 二進位串流 ZIP 封裝，向下相容舊版 .wbcraft.gz 與 .json)
    document.getElementById("exportBackupBtn").addEventListener("click", async () => {
      if (isBusyBackup || isUploadingFiles) return showToast("目前有其他匯入或備份作業正在執行，請稍候...");
      isBusyBackup = true;
      try {
        await flushPendingRotateQuant();
        const dateStr = new Date().toISOString().slice(0, 10);
        const { blob, dedupCount } = await exportStreamingBinaryBackup(state);
        const dedupNote = dedupCount > 0 ? `，已去重 ${dedupCount} 張重複圖片` : "";
        triggerDownload(blob, `WBCraft_Backup_${dateStr}.wbcraft`);
        showToast(`已匯出專案備份（${formatBytes(blob.size)}${dedupNote}）`);
      } catch (err) {
        showToast(`匯出備份失敗：${err.message}`);
      } finally {
        isBusyBackup = false;
        hideTaskProgress();
        if (pendingSaveAfterBusy) {
          pendingSaveAfterBusy = false;
          scheduleSave();
        }
      }
    });

    const importInput = document.getElementById("importBackupInput");
    document.getElementById("importBackupBtn").addEventListener("click", () => {
      if (isBusyBackup || isUploadingFiles) return showToast("目前有其他匯入或備份作業正在執行，請稍候...");
      importInput.click();
    });
    importInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (isBusyBackup || isUploadingFiles) {
        importInput.value = "";
        showToast("目前有其他匯入或備份作業正在執行，請稍候再試");
        return;
      }
      // 立即取消所有尚未執行的自動存檔與延遲定量計時器，避免舊狀態的 GC 在串流寫入新資產中途誤刪剛解壓的備份圖片；
      // 若原本有尚未落盤的變更，先標記 pendingSaveAfterBusy，萬一匯入失敗會於 finally 自動補存。
      if (saveTimer) pendingSaveAfterBusy = true;
      clearTimeout(saveTimer);
      saveTimer = null;
      clearTimeout(rotateQuantTimer);
      rotateQuantTimer = null;
      pendingRotateQuant = null;
      clearPendingBoxAngleState();
      thumbBackfillToken++;
      isBusyBackup = true;
      let stagedKeys = [];
      try {
        const sigBuf = await file.slice(0, 4).arrayBuffer();
        const sig = new Uint8Array(sigBuf);
        const isZip =
          sig.length >= 4 && sig[0] === 0x50 && sig[1] === 0x4b && sig[2] === 0x03 && sig[3] === 0x04;

        let rawRestoredState;
        if (isZip) {
          const res = await importStreamingBinaryBackup(file);
          rawRestoredState = res.rawState;
          stagedKeys = res.stagedKeys || [];
        } else {
          showTaskProgress("正在讀取備份檔案...", 1, 2, file.name);
          await yieldToMain();
          const text = await readBackupFileAsText(file);
          const parsed = JSON.parse(text);
          if (!Array.isArray(parsed.groups) || !parsed.groups.length) {
            throw new Error("備份檔格式不正確");
          }
          rawRestoredState = unpackBackupPayload(parsed);
        }

        const nextState = normalizeState(rawRestoredState);
        if (!nextState.groups.length) throw new Error("備份檔沒有可用圖組");
        clearTimeout(saveTimer);
        clearTimeout(rotateQuantTimer);
        rotateQuantTimer = null;
        pendingRotateQuant = null;
        clearPendingBoxAngleState();
        thumbBackfillToken++;
        if (visualRafId) { cancelAnimationFrame(visualRafId); visualRafId = 0; }
        if (quantRafId) { cancelAnimationFrame(quantRafId); quantRafId = 0; }
        if (layoutRafId) { cancelAnimationFrame(layoutRafId); layoutRafId = 0; }
        if (laneMetaRafId) { cancelAnimationFrame(laneMetaRafId); laneMetaRafId = 0; }
        if (dragRenderRafId) { cancelAnimationFrame(dragRenderRafId); dragRenderRafId = 0; }
        state = nextState;
        clearAllImageCaches();
        roiUndoStack.length = 0;
        lastLayoutSvg = null;
        lastLayoutSvgArgs = null;
        lastStatsSvg = null;
        lastStatsExportData = null;
        autoSwitchedFromMethod = null;
        statsGroupsInitialized = false;
        knownStatsGroupIds.clear();
        dragState = null;
        hoverDivider = { boxIndex: -1, index: -1 };
        hoverDeleteBoxIdx = -1;
        selectedProfileLaneIdx = 0;
        profileViewMode = "grid";
        canvasZoom = 1.0;
        const zoomRange = document.getElementById("zoomRange");
        const zoomVal = document.getElementById("zoomVal");
        if (zoomRange) zoomRange.value = 1;
        if (zoomVal) zoomVal.textContent = "1.0x";
        // 交由 saveWorkspace(state, true) 寫入成功後才自動解除保護鎖與隱藏警示條
        const savedOk = await window.BlotDB.saveWorkspace(state, true);
        if (savedOk) {
          pendingSaveAfterBusy = false;
          releasePersistedMemory();
          hideWorkspaceAlert();
        }
        stagedKeys = [];
        const badge = document.getElementById("saveStatusBadge");
        if (badge) badge.textContent = savedOk ? "已自動儲存於本機" : getLockedBadgeText() || "本機儲存受限";
        await switchView(activeView);
        showToast(savedOk ? "已成功還原專案備份" : "已載入備份，但本機資料庫寫入受限");
      } catch (err) {
        if (stagedKeys.length && window.BlotDB?.deleteAssets) {
          await window.BlotDB.deleteAssets(stagedKeys);
        }
        showToast(`匯入失敗：${err.message}`);
      } finally {
        isBusyBackup = false;
        hideTaskProgress();
        importInput.value = "";
        if (pendingSaveAfterBusy) {
          pendingSaveAfterBusy = false;
          scheduleSave();
        }
      }
    });

    document.getElementById("resetAllBtn").addEventListener("click", async () => {
      if (
        !confirm(
          "確定要重置並還原為全新預設狀態嗎？\n\n此操作會清除瀏覽器中所有已儲存的圖組、圖片、定量結果與排版設定（建議先點「匯出備份」保存重要資料）。"
        )
      ) {
        return;
      }
      clearTimeout(saveTimer);
      saveTimer = null;
      pendingSaveAfterBusy = false;
      clearTimeout(rotateQuantTimer);
      rotateQuantTimer = null;
      pendingRotateQuant = null;
      clearPendingBoxAngleState();
      thumbBackfillToken++;
      if (visualRafId) { cancelAnimationFrame(visualRafId); visualRafId = 0; }
      if (quantRafId) { cancelAnimationFrame(quantRafId); quantRafId = 0; }
      if (layoutRafId) { cancelAnimationFrame(layoutRafId); layoutRafId = 0; }
      if (laneMetaRafId) { cancelAnimationFrame(laneMetaRafId); laneMetaRafId = 0; }
      if (dragRenderRafId) { cancelAnimationFrame(dragRenderRafId); dragRenderRafId = 0; }
      await window.BlotDB.clearWorkspace();
      clearAllImageCaches();
      roiUndoStack.length = 0;
      lastLayoutSvg = null;
      lastLayoutSvgArgs = null;
      lastStatsSvg = null;
      lastStatsExportData = null;
      autoSwitchedFromMethod = null;
      statsGroupsInitialized = false;
      knownStatsGroupIds.clear();
      dragState = null;
      hoverDivider = { boxIndex: -1, index: -1 };
      hoverDeleteBoxIdx = -1;
      selectedProfileLaneIdx = 0;
      profileViewMode = "grid";
      canvasZoom = 1.0;
      const zoomRange = document.getElementById("zoomRange");
      const zoomVal = document.getElementById("zoomVal");
      if (zoomRange) zoomRange.value = 1;
      if (zoomVal) zoomVal.textContent = "1.0x";
      state = createInitialState();
      const savedOk = await window.BlotDB.saveWorkspace(state, true);
      hideWorkspaceAlert();
      const badge = document.getElementById("saveStatusBadge");
      if (badge) badge.textContent = savedOk ? "已自動儲存於本機" : "本機儲存受限";
      switchView("analysis");
      showToast("已清除所有記憶並還原為全新預設狀態");
    });

    // Dropzone & Unlimited File Upload
    const dropzone = document.getElementById("uploadDropzone");
    const fileInput = document.getElementById("blotFileInput");
    dropzone.addEventListener("click", () => fileInput.click());
    dropzone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        fileInput.click();
      }
    });
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("is-dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("is-dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("is-dragover");
      handleFilesUpload(e.dataTransfer.files);
    });
    fileInput.addEventListener("change", (e) => {
      handleFilesUpload(e.target.files);
      fileInput.value = "";
    });

    // Blot List Selection, Reordering & Deletion
    document.getElementById("blotList").addEventListener("click", async (e) => {
      await flushPendingRotateQuant();
      clearPendingBoxAngleState();
      const grp = getActiveGroup();
      if (!grp) return;

      const moveBtn = e.target.closest("[data-move-analysis-blot]");
      if (moveBtn) {
        e.stopPropagation();
        const idx = Number(moveBtn.dataset.moveAnalysisBlot);
        const dir = Number(moveBtn.dataset.dir);
        const target = idx + dir;
        if (target >= 0 && target < grp.blots.length) {
          const [moved] = grp.blots.splice(idx, 1);
          grp.blots.splice(target, 0, moved);
          scheduleSave();
          renderBlotList();
          renderQuantSelectors();
          renderQuantTable();
        }
        return;
      }

      const delBtn = e.target.closest("[data-delete-blot]");
      if (delBtn) {
        e.stopPropagation();
        const bid = delBtn.dataset.deleteBlot;
        const removedBlot = grp.blots.find((b) => b.id === bid);
        if (!confirm(`確定要刪除條帶「${removedBlot?.name || "未命名蛋白"}」及其定量與框選設定嗎？`)) return;
        if (pendingRotateQuant?.blot?.id === bid) {
          clearTimeout(rotateQuantTimer);
          rotateQuantTimer = null;
          pendingRotateQuant = null;
        }
        clearPendingBoxAngleState();
        grp.blots = grp.blots.filter((b) => b.id !== bid);
        clearBlotCaches(bid, removedBlot?.raw16AssetKey);
        layoutStripCache.clear();
        const removedUrls = [removedBlot?.dataUrl, removedBlot?.thumbDataUrl].filter(Boolean);
        if (removedUrls.length) pruneVerifiedDataUrls(removedUrls);
        if (state.activeBlotId === bid) state.activeBlotId = grp.blots[0]?.id || "";
        scheduleSave();
        await renderAnalysisView();
        return;
      }
      const item = e.target.closest("[data-blot-id]");
      if (!item) return;
      state.activeBlotId = item.dataset.blotId;
      renderBlotList();
      syncBlotControls();
      await renderCanvas();
      await updatePolarityWarning(getActiveBlot());
      await renderLaneProfilePreview();
    });

    // Blot Metadata & Image Adjustment Controls
    const blotNameEl = document.getElementById("blotNameInput");
    blotNameEl.addEventListener("input", (e) => {
      const blot = getActiveBlot();
      if (!blot) return;
      blot.name = e.target.value;
      // 僅原地更新清單名稱文字，避免每次按鍵重建所有縮圖 DOM
      const activeItem = document.querySelector("#blotList .blot-item.is-active .blot-item-name");
      if (activeItem) activeItem.textContent = blot.name;
      renderQuantSelectors();
      renderQuantTable();
      if (profileViewMode === "detail") renderLaneProfilePreview();
      scheduleSave();
    });
    blotNameEl.addEventListener("change", (e) => {
      const blot = getActiveBlot();
      if (!blot) return;
      const trimmed = e.target.value.trim();
      const nextName = trimmed || "未命名蛋白";
      if (blot.name !== nextName || e.target.value !== nextName) {
        blot.name = nextName;
        e.target.value = nextName;
        const activeItem = document.querySelector("#blotList .blot-item.is-active .blot-item-name");
        if (activeItem) activeItem.textContent = blot.name;
        renderQuantSelectors();
        renderQuantTable();
        if (profileViewMode === "detail") renderLaneProfilePreview();
        scheduleSave();
      }
    });

    document.getElementById("blotRoleSelect").addEventListener("change", (e) => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      blot.role = e.target.value;
      if (blot.role === "reference") {
        if (!grp.refBlotId && !grp.refManualNone) grp.refBlotId = blot.id;
      } else if (grp.refBlotId === blot.id) {
        const otherRef = grp.blots.find((b) => b.role === "reference");
        grp.refBlotId = !grp.refManualNone && otherRef ? otherRef.id : "";
      }
      renderBlotList();
      renderBoxConfigBar();
      renderLaneMetaEditor();
      renderQuantSelectors();
      renderCanvas();
      renderQuantTable();
      scheduleSave();
    });

    document.getElementById("blotMwInput").addEventListener("input", (e) => {
      const blot = getActiveBlot();
      if (!blot) return;
      blot.mw = e.target.value;
      const activeTags = document.querySelector("#blotList .blot-item.is-active .blot-item-tags");
      if (activeTags) {
        let mwEl = activeTags.querySelector(".tag-mw");
        const mwLabel = formatMwLabel(blot.mw);
        if (mwLabel) {
          if (!mwEl) {
            mwEl = document.createElement("span");
            mwEl.className = "tag-mw";
            activeTags.appendChild(mwEl);
          }
          mwEl.textContent = mwLabel;
        } else if (mwEl) {
          mwEl.remove();
        }
      }
      scheduleSave();
    });

    document.getElementById("laneCountInput").addEventListener("change", async (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      clearPendingBoxAngleState();
      normalizeGroupBoxConfig(grp);
      const prevCounts = grp.boxLaneCounts.slice();
      const prevLaneCount = grp.laneCount;
      const rawN = parseInt(e.target.value, 10);
      const n = Number.isFinite(rawN) ? Math.max(1, Math.min(30, rawN)) : 6;
      grp.laneCount = n;
      grp.boxCount = Math.min(grp.boxCount, Math.min(MAX_BOX_COUNT, n));
      grp.boxLaneCounts = adjustBoxLaneCountsForTotal(prevCounts, n, grp.boxCount);
      e.target.value = n;
      grp.blots.forEach((b) => {
        ensureBlotRoisMatchLaneCount(b, grp);
        let dividersChanged = n !== prevLaneCount;
        for (let i = 0; i < grp.boxCount; i++) {
          const box = b.stripBoxes[i];
          if (box && prevCounts[i] !== grp.boxLaneCounts[i]) {
            box.dividers = createEqualDividers(grp.boxLaneCounts[i]);
            dividersChanged = true;
          }
        }
        if (dividersChanged) b.roiConfirmed = false;
        syncRoisFromStripBoxes(b, grp);
      });
      await recomputeGroupQuant(grp);
      scheduleSave();
      await renderAnalysisView();
    });

    document.getElementById("boxCountInput")?.addEventListener("change", async (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      clearPendingBoxAngleState();
      normalizeGroupBoxConfig(grp);
      const prevBoxCount = grp.boxCount;
      const prevBoxLaneCounts = grp.boxLaneCounts.slice();
      const maxBoxes = Math.min(MAX_BOX_COUNT, grp.laneCount);
      const rawK = parseInt(e.target.value, 10);
      const k = Number.isFinite(rawK) ? Math.max(1, Math.min(maxBoxes, rawK)) : 1;
      e.target.value = k;
      if (k === prevBoxCount) return;

      grp.boxCount = k;
      grp.boxLaneCounts = distributeLanesEvenly(grp.laneCount, k);

      grp.blots.forEach((b) => {
        ensureBlotRoisMatchLaneCount(b, { ...grp, boxCount: prevBoxCount, boxLaneCounts: prevBoxLaneCounts });
        if (k > prevBoxCount) {
          if (b.roiConfirmed === false) {
            // 尚未手動確認的預設單框，切換多框時直接清空以便依序拖曳框框 A、B...
            b.stripBoxes = new Array(k).fill(null);
          } else {
            const nextBoxes = (b.stripBoxes || []).slice(0, prevBoxCount);
            for (let i = 0; i < nextBoxes.length; i++) {
              if (nextBoxes[i]) nextBoxes[i].dividers = createEqualDividers(grp.boxLaneCounts[i]);
            }
            while (nextBoxes.length < k) nextBoxes.push(null);
            b.stripBoxes = nextBoxes;
            b.roiConfirmed = false;
          }
        } else {
          const nextBoxes = (b.stripBoxes || []).slice(0, k);
          while (nextBoxes.length < k) nextBoxes.push(null);
          for (let i = 0; i < k; i++) {
            if (nextBoxes[i]) nextBoxes[i].dividers = createEqualDividers(grp.boxLaneCounts[i]);
          }
          b.stripBoxes = nextBoxes;
          // 縮減框數會將泳道重新擠入保留框內，標記為待確認 ROI 以防誤用舊框寬度定量
          b.roiConfirmed = false;
        }
        syncRoisFromStripBoxes(b, grp);
      });

      await recomputeGroupQuant(grp);
      scheduleSave();
      await renderAnalysisView();
      if (k > 1) {
        const desc = grp.boxLaneCounts.map((c, i) => `框框 ${getBoxLabel(i)}: ${c}道`).join("、");
        showToast(`已切換為 ${k} 框模式（${desc}），請在畫布依序拖曳框選`);
      } else {
        showToast("已切換回單框模式");
      }
    });

    const boxLaneInputsWrap = document.getElementById("boxLaneInputsWrap");
    boxLaneInputsWrap?.addEventListener("focusin", (e) => {
      const angInput = e.target.closest("[data-box-angle-idx]");
      if (!angInput) return;
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      const boxIdx = Number(angInput.dataset.boxAngleIdx);
      const box = blot.stripBoxes?.[boxIdx];
      if (!box) return;
      boxAngleFocusSnap = {
        blotId: blot.id,
        boxIdx,
        origAngle: normalizeBoxAngle(box.angle),
        snap: makeRoiSnapshot(grp, blot),
      };
    });

    boxLaneInputsWrap?.addEventListener("input", (e) => {
      const angInput = e.target.closest("[data-box-angle-idx]");
      if (!angInput) return;
      if (angInput.value === "" || angInput.value === "-") return;
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      const boxIdx = Number(angInput.dataset.boxAngleIdx);
      const box = blot.stripBoxes?.[boxIdx];
      if (!box) return;
      const parsed = Number(angInput.value);
      if (!Number.isFinite(parsed)) return;
      box.angle = normalizeBoxAngle(parsed);
      syncRoisFromStripBoxes(blot, grp);
      if (visualRafId) cancelAnimationFrame(visualRafId);
      visualRafId = requestAnimationFrame(() => {
        visualRafId = 0;
        renderCanvas();
      });
      clearTimeout(boxAngleQuantTimer);
      pendingBoxAngleQuant = { blot, grp };
      boxAngleQuantTimer = setTimeout(async () => {
        boxAngleQuantTimer = null;
        pendingBoxAngleQuant = null;
        const liveGrp = state?.groups?.find((g) => g.id === grp.id);
        if (!liveGrp || !liveGrp.blots.some((b) => b.id === blot.id)) return;
        await recomputeBlotQuant(blot, grp);
        if (state.activeGroupId === grp.id) renderQuantTable();
        if (state.activeBlotId === blot.id) await renderLaneProfilePreview();
        scheduleSave();
      }, 200);
    });

    boxLaneInputsWrap?.addEventListener("change", async (e) => {
      const angInput = e.target.closest("[data-box-angle-idx]");
      if (angInput) {
        clearTimeout(boxAngleQuantTimer);
        boxAngleQuantTimer = null;
        pendingBoxAngleQuant = null;
        const grp = getActiveGroup();
        const blot = getActiveBlot();
        if (!grp || !blot) return;
        const boxIdx = Number(angInput.dataset.boxAngleIdx);
        const box = blot.stripBoxes?.[boxIdx];
        if (!box) return;
        const nextAngle = normalizeBoxAngle(angInput.value);
        if (
          boxAngleFocusSnap &&
          boxAngleFocusSnap.blotId === blot.id &&
          boxAngleFocusSnap.boxIdx === boxIdx &&
          Math.abs(nextAngle - boxAngleFocusSnap.origAngle) > 1e-4
        ) {
          pushRoiUndo(boxAngleFocusSnap.snap);
        }
        angInput.value = String(nextAngle);
        box.angle = nextAngle;
        const wrapEl = angInput.closest(".box-angle-wrap");
        if (wrapEl) wrapEl.classList.toggle("is-tilted", Math.abs(nextAngle) > 0);
        if (document.activeElement === angInput) {
          boxAngleFocusSnap = {
            blotId: blot.id,
            boxIdx,
            origAngle: nextAngle,
            snap: makeRoiSnapshot(grp, blot),
          };
        } else {
          boxAngleFocusSnap = null;
        }
        syncRoisFromStripBoxes(blot, grp);
        await recomputeBlotQuant(blot, grp);
        if (grp.boxCount <= 1 && Math.abs(nextAngle) < 1e-4) {
          renderBoxConfigBar();
        }
        await renderCanvas();
        renderQuantTable();
        await renderLaneProfilePreview();
        scheduleSave();
        return;
      }

      const input = e.target.closest("[data-box-lane-idx]");
      const grp = getActiveGroup();
      if (!input || !grp) return;
      normalizeGroupBoxConfig(grp);
      const boxIdx = Number(input.dataset.boxLaneIdx);
      const prevCounts = grp.boxLaneCounts.slice();
      const nextCounts = setSingleBoxLaneCount(grp, boxIdx, input.value);
      grp.boxLaneCounts = nextCounts;
      grp.blots.forEach((b) => {
        ensureBlotRoisMatchLaneCount(b, grp);
        let boxChanged = false;
        for (let i = 0; i < grp.boxCount; i++) {
          const box = b.stripBoxes[i];
          if (box && prevCounts[i] !== nextCounts[i]) {
            box.dividers = createEqualDividers(nextCounts[i]);
            boxChanged = true;
          }
        }
        if (boxChanged) b.roiConfirmed = false;
        syncRoisFromStripBoxes(b, grp);
      });
      await recomputeGroupQuant(grp);
      scheduleSave();
      await renderAnalysisView();
    });

    boxLaneInputsWrap?.addEventListener("click", async (e) => {
      const resetAngBtn = e.target.closest("[data-reset-box-angle]");
      if (resetAngBtn) {
        const grp = getActiveGroup();
        const blot = getActiveBlot();
        if (!grp || !blot) return;
        const boxIdx = Number(resetAngBtn.dataset.resetBoxAngle);
        const box = blot.stripBoxes?.[boxIdx];
        if (!box) return;
        pushRoiUndo(makeRoiSnapshot(grp, blot));
        box.angle = 0;
        syncRoisFromStripBoxes(blot, grp);
        await recomputeBlotQuant(blot, grp);
        renderBoxConfigBar();
        await renderCanvas();
        renderQuantTable();
        await renderLaneProfilePreview();
        scheduleSave();
        showToast("已將測量框角度歸零（Ctrl+Z 可復原）");
        return;
      }
      const btn = e.target.closest("[data-clear-single-box]");
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!btn || !grp || !blot) return;
      const boxIdx = Number(btn.dataset.clearSingleBox);
      await clearSingleBoxOnBlot(grp, blot, boxIdx);
    });

    document.getElementById("zoomRange").addEventListener("input", (e) => {
      canvasZoom = Number(e.target.value) || 1;
      document.getElementById("zoomVal").textContent = `${canvasZoom.toFixed(1)}x`;
      renderCanvas();
    });

    document.getElementById("fitCanvasBtn").addEventListener("click", () => {
      canvasZoom = 1.0;
      document.getElementById("zoomRange").value = 1;
      document.getElementById("zoomVal").textContent = "1.0x";
      renderCanvas();
    });

    // 純視覺預覽參數（亮度、對比、反相）：不影響原圖灰階定量，僅節流重繪畫布
    function onVisualParamChange() {
      const blot = getActiveBlot();
      if (!blot) return;
      blot.adj.brightness = Number(document.getElementById("brightnessRange").value);
      blot.adj.contrast = Number(document.getElementById("contrastRange").value);
      blot.adj.invert = document.getElementById("invertCheck").checked;
      if (visualRafId) cancelAnimationFrame(visualRafId);
      visualRafId = requestAnimationFrame(() => {
        visualRafId = 0;
        renderCanvas();
        updatePolarityWarning(blot);
      });
      scheduleSave();
    }

    // 會影響定量的參數（極性、位元深度、背景扣除、滾球半徑、旋轉/翻轉）
    async function onImageParamChange(targetBlot = null, targetGrp = null) {
      const validTargetGrp =
        targetGrp && typeof targetGrp === "object" && "id" in targetGrp && Array.isArray(targetGrp.blots)
          ? targetGrp
          : null;
      const validTargetBlot =
        targetBlot && typeof targetBlot === "object" && "id" in targetBlot && hasBlotImageSource(targetBlot)
          ? targetBlot
          : null;
      const grp = validTargetGrp || getActiveGroup();
      const blot = validTargetBlot || getActiveBlot();
      if (!grp || !blot) return;
      // 防禦性檢查：確保目標圖組與條帶仍存在於目前 state 中（避免刪除圖片/圖組後殘留延遲計時器重算並寫回快取）
      const liveGrp = state?.groups?.find((g) => g.id === grp.id);
      if (!liveGrp || !liveGrp.blots.some((b) => b.id === blot.id)) return;
      if (pendingRotateQuant?.blot?.id === blot.id) {
        clearTimeout(rotateQuantTimer);
        rotateQuantTimer = null;
        pendingRotateQuant = null;
      }
      const token = ++quantParamToken;
      if (state.activeBlotId === blot.id) {
        blot.polarity = document.getElementById("bandPolaritySelect").value;
        const is16BitSource = Boolean(blot.bitDepth === 16 && hasValidRaw16(blot));
        blot.bitDepthMode = is16BitSource ? document.getElementById("bitDepthModeSelect").value : "8bit";
        blot.bgMode = document.getElementById("bgModeSelect").value;
        blot.rollingRadius = Math.max(10, Math.min(500, Number(document.getElementById("rollingRadiusInput").value) || 100));
        const radiusWrap = document.getElementById("rollingRadiusWrap");
        if (radiusWrap) radiusWrap.style.display = blot.bgMode === "rolling_ball" ? "inline-flex" : "none";
        blot.adj.brightness = Number(document.getElementById("brightnessRange").value);
        blot.adj.contrast = Number(document.getElementById("contrastRange").value);
        const rawRot = Number(document.getElementById("rotateRange").value);
        const clampedRot = Number.isFinite(rawRot) ? Math.max(-90, Math.min(90, Math.round(rawRot * 10) / 10)) : 0;
        blot.adj.rotate = clampedRot;
        const confirmedRot = Number.isFinite(blot.roiConfirmedRotate) ? blot.roiConfirmedRotate : 0;
        if (Math.abs(clampedRot - confirmedRot) >= 1 && blot.roiConfirmed !== false) {
          blot.roiConfirmed = false;
          renderBlotList();
        }
        blot.adj.invert = document.getElementById("invertCheck").checked;
      }
      await recomputeBlotQuant(blot, grp);
      // 即使使用者在重算途中切換圖片，仍須排程存檔並於同圖組時更新定量表
      scheduleSave();
      if (grp.id === state.activeGroupId && state.activeBlotId !== blot.id) {
        renderQuantTable();
      }
      if (token !== quantParamToken || state.activeBlotId !== blot.id) return;
      await renderCanvas();
      await updatePolarityWarning(blot);
      renderBlotList();
      renderQuantTable();
      await renderLaneProfilePreview();
    }

    document.getElementById("polarityWarnBanner")?.addEventListener("click", async (e) => {
      const bitBtn = e.target.closest("[data-switch-bitdepth]");
      if (bitBtn) {
        const nextBit = bitBtn.dataset.switchBitdepth;
        const bitSel = document.getElementById("bitDepthModeSelect");
        if (bitSel && ["16bit", "14bit", "12bit", "8bit"].includes(nextBit)) {
          bitSel.value = nextBit;
          await onImageParamChange();
          renderBlotList();
          const bitTxt = nextBit === "12bit" ? "12-bit (0–4095)" : nextBit === "14bit" ? "14-bit (0–16383)" : nextBit;
          showToast(`已切換定量位元為「${bitTxt}」並重新定量`);
        }
        return;
      }
      const suspectedBitAllBtn = e.target.closest("[data-switch-bitdepth-suspected]");
      if (suspectedBitAllBtn) {
        const targetBit = suspectedBitAllBtn.dataset.switchBitdepthSuspected;
        const grp = getActiveGroup();
        if (grp && ["14bit", "12bit"].includes(targetBit)) {
          const matched = grp.blots.filter((b) => getBlotAlertState(b).suspectedBitMode === targetBit);
          if (matched.length) {
            matched.forEach((b) => {
              b.bitDepthMode = targetBit;
            });
            try {
              const showProg = matched.length >= 4;
              for (let i = 0; i < matched.length; i++) {
                if (showProg) {
                  showTaskProgress(`切換定量位元並重算（${i + 1} / ${matched.length}）`, i + 1, matched.length, matched[i].name);
                  await yieldToMain();
                }
                await recomputeBlotQuant(matched[i], grp);
              }
            } finally {
              hideTaskProgress();
            }
            syncBlotControls();
            renderBlotList();
            await renderCanvas();
            await updatePolarityWarning(getActiveBlot());
            renderQuantTable();
            await renderLaneProfilePreview();
            scheduleSave();
            showToast(`已將 ${matched.length} 張疑似圖片切換為「${targetBit}」並重新定量`);
          }
        }
        return;
      }
      const fixAlertsBtn = e.target.closest("[data-fix-group-alerts]");
      if (fixAlertsBtn) {
        const grp = getActiveGroup();
        if (!grp) return;
        const targets = [];
        for (const b of grp.blots) {
          const a = getBlotAlertState(b);
          let changed = false;
          if (a.overflowBitMode) {
            b.bitDepthMode = a.overflowBitMode;
            changed = true;
          } else if (a.suspectedBitMode) {
            b.bitDepthMode = a.suspectedBitMode;
            changed = true;
          }
          if (a.suggestPolarity) {
            b.polarity = a.suggestPolarity;
            changed = true;
          }
          if (changed) targets.push(b);
        }
        if (targets.length) {
          try {
            const showProg = targets.length >= 4;
            for (let i = 0; i < targets.length; i++) {
              if (showProg) {
                showTaskProgress(`修正極性／位元並重算（${i + 1} / ${targets.length}）`, i + 1, targets.length, targets[i].name);
                await yieldToMain();
              }
              await recomputeBlotQuant(targets[i], grp);
            }
          } finally {
            hideTaskProgress();
          }
          syncBlotControls();
          renderBlotList();
          await renderCanvas();
          await updatePolarityWarning(getActiveBlot());
          renderQuantTable();
          await renderLaneProfilePreview();
          scheduleSave();
          showToast(`已依原圖偵測結果修正 ${targets.length} 張條帶圖片的極性／位元設定並重新定量`);
        }
        return;
      }
      const polSuspectedBtn = e.target.closest("[data-switch-polarity-suspected]");
      if (polSuspectedBtn) {
        const nextPol = polSuspectedBtn.dataset.switchPolaritySuspected;
        const grp = getActiveGroup();
        const polSel = document.getElementById("bandPolaritySelect");
        if (grp && (nextPol === "dark" || nextPol === "light")) {
          const matched = grp.blots.filter((b) => getBlotAlertState(b).suggestPolarity === nextPol);
          if (matched.length) {
            matched.forEach((b) => {
              b.polarity = nextPol;
            });
            const activeBlot = getActiveBlot();
            if (polSel && activeBlot) polSel.value = activeBlot.polarity || "dark";
            try {
              const showProg = matched.length >= 4;
              for (let i = 0; i < matched.length; i++) {
                if (showProg) {
                  showTaskProgress(`修正條帶極性並重算（${i + 1} / ${matched.length}）`, i + 1, matched.length, matched[i].name);
                  await yieldToMain();
                }
                await recomputeBlotQuant(matched[i], grp);
              }
            } finally {
              hideTaskProgress();
            }
            renderBlotList();
            await renderCanvas();
            await updatePolarityWarning(getActiveBlot());
            renderQuantTable();
            await renderLaneProfilePreview();
            scheduleSave();
            showToast(
              nextPol === "light"
                ? `已將 ${matched.length} 張疑似圖片切換為「淺色條帶（黑底白帶）」並重新定量`
                : `已將 ${matched.length} 張疑似圖片切換為「深色條帶（白底黑帶）」並重新定量`
            );
          }
        }
        return;
      }
      const allPolBtn = e.target.closest("[data-switch-polarity-all]");
      if (allPolBtn) {
        const nextPol = allPolBtn.dataset.switchPolarityAll;
        const grp = getActiveGroup();
        const polSel = document.getElementById("bandPolaritySelect");
        if (grp && (nextPol === "dark" || nextPol === "light")) {
          grp.blots.forEach((b) => {
            b.polarity = nextPol;
          });
          if (polSel) polSel.value = nextPol;
          try {
            await recomputeGroupQuant(grp, {
              showProgress: grp.blots.length >= 4,
              label: "套用條帶極性並重算定量",
              offset: 0,
              grandTotal: grp.blots.length,
            });
          } finally {
            if (grp.blots.length >= 4) hideTaskProgress();
          }
          renderBlotList();
          await renderCanvas();
          await updatePolarityWarning(getActiveBlot());
          renderQuantTable();
          await renderLaneProfilePreview();
          scheduleSave();
          showToast(
            nextPol === "light"
              ? `已將本圖組全部 ${grp.blots.length} 張圖片切換為「淺色條帶（黑底白帶）」並重新定量`
              : `已將本圖組全部 ${grp.blots.length} 張圖片切換為「深色條帶（白底黑帶）」並重新定量`
          );
        }
        return;
      }
      const btn = e.target.closest("[data-switch-polarity]");
      if (!btn) return;
      const nextPol = btn.dataset.switchPolarity;
      const polSel = document.getElementById("bandPolaritySelect");
      if (polSel && (nextPol === "dark" || nextPol === "light")) {
        polSel.value = nextPol;
        await onImageParamChange();
        renderBlotList();
        showToast(nextPol === "light" ? "已切換為「淺色條帶（黑底白帶）」並重新定量" : "已切換為「深色條帶（白底黑帶）」並重新定量");
      }
    });

    function scheduleQuantParamChange() {
      if (quantRafId) cancelAnimationFrame(quantRafId);
      quantRafId = requestAnimationFrame(() => {
        quantRafId = 0;
        onImageParamChange();
      });
    }

    ["brightnessRange", "contrastRange", "invertCheck"].forEach((id) =>
      document.getElementById(id).addEventListener("input", () => onVisualParamChange())
    );
    ["bandPolaritySelect", "bitDepthModeSelect", "bgModeSelect"].forEach((id) =>
      document.getElementById(id).addEventListener("input", () => onImageParamChange())
    );
    const rollingRadiusEl = document.getElementById("rollingRadiusInput");
    rollingRadiusEl.addEventListener("input", () => {
      if (rollingRadiusEl.value === "") return;
      scheduleQuantParamChange();
    });
    rollingRadiusEl.addEventListener("change", async () => {
      const clamped = Math.max(10, Math.min(500, Number(rollingRadiusEl.value) || 100));
      rollingRadiusEl.value = clamped;
      await onImageParamChange();
    });

    const rotateRangeEl = document.getElementById("rotateRange");
    const rotateNumEl = document.getElementById("rotateNumberInput");
    function scheduleRotatePreviewAndDebouncedQuant(clampedRot) {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      blot.adj.rotate = clampedRot;
      const confirmedRot = Number.isFinite(blot.roiConfirmedRotate) ? blot.roiConfirmedRotate : 0;
      if (Math.abs(clampedRot - confirmedRot) >= 1 && blot.roiConfirmed !== false) {
        blot.roiConfirmed = false;
        renderBlotList();
      }
      // 拖曳期間僅重繪預覽畫布，延遲 220ms 再執行大型 16-bit 雙線性變換與定量重算以維持流暢
      if (visualRafId) cancelAnimationFrame(visualRafId);
      visualRafId = requestAnimationFrame(() => {
        visualRafId = 0;
        renderCanvas();
      });
      scheduleSave();
      clearTimeout(rotateQuantTimer);
      pendingRotateQuant = { blot, grp };
      rotateQuantTimer = setTimeout(() => {
        rotateQuantTimer = null;
        pendingRotateQuant = null;
        onImageParamChange(blot, grp);
      }, 220);
    }

    rotateRangeEl.addEventListener("input", () => {
      const parsed = Number(rotateRangeEl.value);
      const clamped = Number.isFinite(parsed) ? Math.max(-90, Math.min(90, Math.round(parsed * 10) / 10)) : 0;
      if (rotateNumEl) rotateNumEl.value = clamped;
      scheduleRotatePreviewAndDebouncedQuant(clamped);
    });
    rotateRangeEl.addEventListener("change", async () => {
      clearTimeout(rotateQuantTimer);
      rotateQuantTimer = null;
      pendingRotateQuant = null;
      await onImageParamChange();
    });
    rotateNumEl.addEventListener("input", () => {
      if (rotateNumEl.value === "" || rotateNumEl.value === "-") return;
      const parsed = Number(rotateNumEl.value);
      if (!Number.isFinite(parsed)) return;
      const clamped = Math.max(-90, Math.min(90, Math.round(parsed * 10) / 10));
      rotateRangeEl.value = clamped;
      scheduleRotatePreviewAndDebouncedQuant(clamped);
    });
    rotateNumEl.addEventListener("change", async () => {
      clearTimeout(rotateQuantTimer);
      rotateQuantTimer = null;
      pendingRotateQuant = null;
      const parsed = Number(rotateNumEl.value);
      const clamped = Number.isFinite(parsed) ? Math.max(-90, Math.min(90, Math.round(parsed * 10) / 10)) : 0;
      rotateNumEl.value = clamped;
      rotateRangeEl.value = clamped;
      await onImageParamChange();
    });

    document.getElementById("rotate90Btn").addEventListener("click", async () => {
      await flushPendingRotateQuant();
      const blot = getActiveBlot();
      if (!blot) return;
      blot.adj.rotate90 = ((blot.adj.rotate90 || 0) + 90) % 360;
      blot.roiConfirmed = false;
      clearRoiUndoForBlot(blot.id);
      syncBlotControls();
      showToast("影像已旋轉 90°，請重新拖曳確認條帶測量框（ROI）");
      await onImageParamChange();
      renderBlotList();
    });

    function isBoxLaneCountsSymmetric(counts) {
      if (!Array.isArray(counts) || counts.length <= 1) return true;
      for (let i = 0, j = counts.length - 1; i < j; i++, j--) {
        if (counts[i] !== counts[j]) return false;
      }
      return true;
    }

    function mirrorBlotStripBoxes(blot, grp) {
      for (const b of blot.stripBoxes || []) {
        if (!b) continue;
        if (Math.abs(normalizeBoxAngle(b.angle)) > 1e-4) {
          const nextCx = Math.max(0.01, Math.min(0.99, 1 - (b.x + b.w / 2)));
          b.x = nextCx - b.w / 2;
          b.angle = normalizeBoxAngle(-b.angle);
        } else {
          b.x = Math.max(0, Math.min(1 - b.w, 1 - b.x - b.w));
        }
        b.dividers = (b.dividers || []).map((d) => 1 - d).reverse();
      }
      if (grp.boxCount > 1) {
        if (isBoxLaneCountsSymmetric(grp.boxLaneCounts)) {
          blot.stripBoxes = (blot.stripBoxes || []).slice().reverse();
        } else {
          blot.roiConfirmed = false;
          return false;
        }
      }
      return true;
    }

    document.getElementById("flipHBtn").addEventListener("click", async () => {
      await flushPendingRotateQuant();
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      ensureBlotRoisMatchLaneCount(blot, grp);
      blot.adj.flipH = !blot.adj.flipH;
      // 因正向變換為「先水平翻轉再順時針旋轉」，已旋轉影像進行畫面水平翻轉時需同步反號角度（S_x · R(θ) = R(-θ) · S_x），
      // 確保畫面呈精準水平鏡像且後續旋轉方向維持順時針，同時與鏡射後的條帶框完全對齊。
      if (blot.adj.rotate) {
        const negRot = -Number(blot.adj.rotate || 0);
        blot.adj.rotate = Object.is(negRot, -0) ? 0 : negRot;
      }
      if (blot.adj.rotate90) {
        blot.adj.rotate90 = (360 - (((Number(blot.adj.rotate90) || 0) % 360) + 360) % 360) % 360;
      }
      if (Number.isFinite(blot.roiConfirmedRotate)) {
        const negConf = -Number(blot.roiConfirmedRotate || 0);
        blot.roiConfirmedRotate = Object.is(negConf, -0) ? 0 : negConf;
      }
      // 水平翻轉：同步鏡射所有條帶框與泳道分隔線；對稱多框時同步反轉框順序，不對稱多框則標記待確認提醒檢查
      const keptOrder = mirrorBlotStripBoxes(blot, grp);
      clearRoiUndoForBlot(blot.id);
      syncRoisFromStripBoxes(blot, grp);
      syncBlotControls();
      await onImageParamChange();
      if (!keptOrder) {
        renderBlotList();
        showToast("已水平翻轉：因各框泳道數不對稱，多框左右相對位置已對調，請確認各框對應之泳道");
      }
    });

    document.getElementById("resetImageAdjBtn").addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      clearTimeout(rotateQuantTimer);
      rotateQuantTimer = null;
      pendingRotateQuant = null;
      clearPendingBoxAngleState();
      ensureBlotRoisMatchLaneCount(blot, grp);
      const wasFlipped = Boolean(blot.adj?.flipH);
      const wasRotated = Boolean(blot.adj?.rotate90) || Math.abs(Number(blot.adj?.rotate || 0)) >= 0.5;
      blot.adj = { brightness: 0, contrast: 0, rotate: 0, rotate90: 0, flipH: false, invert: false };
      // 若原本有水平翻轉，同步將所有測量框與分隔線鏡射回原方向
      if (wasFlipped) {
        mirrorBlotStripBoxes(blot, grp);
        syncRoisFromStripBoxes(blot, grp);
      }
      if (wasRotated) {
        blot.roiConfirmed = false;
      }
      if (wasFlipped || wasRotated) {
        clearRoiUndoForBlot(blot.id);
      }
      syncBlotControls();
      await onImageParamChange();
      renderBlotList();
      showToast("已重設影像調整參數");
    });

    document.getElementById("autoAlignRoiBtn").addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      normalizeGroupBoxConfig(grp);
      ensureBlotRoisMatchLaneCount(blot, grp);
      pushRoiUndo(makeRoiSnapshot(grp, blot));
      const hasAnyBox = (blot.stripBoxes || []).some(Boolean);
      if (!hasAnyBox) {
        blot.stripBoxes = createSideBySideDefaultBoxes(grp);
        // 自動建立的預設框尚未經使用者對位，維持待確認 ROI 狀態
        blot.roiConfirmed = false;
      } else {
        for (let i = 0; i < grp.boxCount; i++) {
          if (blot.stripBoxes[i]) {
            blot.stripBoxes[i].dividers = createEqualDividers(grp.boxLaneCounts[i]);
          }
        }
        blot.roiConfirmed = blot.roiConfirmed !== false && isBlotRoiComplete(blot, grp);
        if (blot.roiConfirmed) {
          blot.roiConfirmedRotate = Number(blot.adj?.rotate || 0);
        }
      }
      syncRoisFromStripBoxes(blot, grp);
      await recomputeBlotQuant(blot, grp);
      renderBlotList();
      renderBoxConfigBar();
      await renderCanvas();
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
      showToast(hasAnyBox ? "已將泳道分隔線恢復為等寬均分" : "已建立預設均分測量框，請拖曳對齊條帶位置");
    });

    document.getElementById("clearRoiBtn").addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      clearPendingBoxAngleState();
      normalizeGroupBoxConfig(grp);
      ensureBlotRoisMatchLaneCount(blot, grp);
      pushRoiUndo(makeRoiSnapshot(grp, blot));
      blot.stripBoxes = new Array(grp.boxCount).fill(null);
      blot.stripBox = null;
      blot.rois = [];
      blot.quant = [];
      blot.roiConfirmed = false;
      renderBlotList();
      renderBoxConfigBar();
      await renderCanvas();
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
      showToast(
        grp.boxCount > 1
          ? `已清除全部選區，請在圖片上依序拖曳拉出 ${grp.boxCount} 個測量框（Ctrl+Z 可復原）`
          : "已清除選區，請在圖片上拖曳拉出新的長形測量框（Ctrl+Z 可復原）"
      );
    });

    document.getElementById("applyRoiAllBtn").addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return showToast("請先在目前圖片拉出測量框");
      if (pendingRotateQuant?.grp?.id === grp.id) {
        clearTimeout(rotateQuantTimer);
        rotateQuantTimer = null;
        pendingRotateQuant = null;
      }
      clearPendingBoxAngleState();
      normalizeGroupBoxConfig(grp);
      ensureBlotRoisMatchLaneCount(blot, grp);
      if (!(blot.stripBoxes || []).some(Boolean)) return showToast("請先在目前圖片拉出測量框");
      const otherCount = grp.blots.filter((b) => b.id !== blot.id).length;
      if (
        otherCount > 0 &&
        !confirm(
          `確定要將「${blot.name || "目前圖片"}」的測量框與分隔線套用並覆寫本圖組其餘 ${otherCount} 張圖片嗎？（此批次操作無法以 Ctrl+Z 復原）`
        )
      ) {
        return;
      }
      const boxesTemplate = JSON.stringify(blot.stripBoxes);
      blot.roiConfirmed = isBlotRoiComplete(blot, grp);
      blot.roiConfirmedRotate = Number(blot.adj?.rotate || 0);
      grp.blots.forEach((b) => {
        if (b.id !== blot.id) {
          b.stripBoxes = JSON.parse(boxesTemplate);
          b.stripBox = b.stripBoxes[0] || null;
          // 其他蛋白圖的垂直位置可能不同，保留「待確認 ROI」標記提醒逐張核對
          b.roiConfirmed = false;
          syncRoisFromStripBoxes(b, grp);
        }
      });
      try {
        await recomputeGroupQuant(grp, {
          showProgress: grp.blots.length >= 4,
          label: "套用框選並重算定量",
          offset: 0,
          grandTotal: grp.blots.length,
        });
      } finally {
        if (grp.blots.length >= 4) hideTaskProgress();
      }
      layoutStripCache.clear();
      renderBlotList();
      renderBoxConfigBar();
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
      showToast(
        grp.boxCount > 1
          ? `已套用多框選區與分隔線至全部 ${grp.blots.length} 張圖片，請逐張確認各條帶垂直位置`
          : `已套用水平框選與分隔線至全部 ${grp.blots.length} 張圖片，請逐張確認各條帶垂直位置`
      );
    });

    document.getElementById("applyBgAllBtn")?.addEventListener("click", async () => {
      if (isApplyingBgAll) return showToast("正在套用背景扣除方式，請稍候完成...");
      await flushPendingRotateQuant();
      const blot = getActiveBlot();
      if (!blot) return showToast("請先選擇一張條帶圖片");
      const btn = document.getElementById("applyBgAllBtn");
      const origLabel = btn ? btn.textContent : "";
      isApplyingBgAll = true;
      if (btn) {
        btn.disabled = true;
        btn.textContent = "套用中...";
      }
      try {
        const selBg = document.getElementById("bgModeSelect")?.value || blot.bgMode || "profile_baseline";
        const rawBgMode = selBg === "border" ? "local_border" : selBg;
        const radInputVal = Number(document.getElementById("rollingRadiusInput")?.value);
        const targetRadius = Math.max(
          10,
          Math.min(500, Number.isFinite(radInputVal) && radInputVal > 0 ? radInputVal : Number(blot.rollingRadius) || 100)
        );
        let totalBlots = 0;
        let affectedGroups = 0;
        for (const g of state.groups || []) {
          if (!Array.isArray(g.blots) || !g.blots.length) continue;
          affectedGroups += 1;
          for (const b of g.blots) {
            b.bgMode = rawBgMode;
            b.rollingRadius = targetRadius;
            totalBlots += 1;
          }
        }
        if (!totalBlots) {
          showToast("目前沒有可套用的條帶圖片");
          return;
        }
        let processed = 0;
        const showBgProgress = totalBlots >= 4;
        try {
          for (const g of state.groups || []) {
            if (Array.isArray(g.blots) && g.blots.length) {
              await recomputeGroupQuant(g, {
                showProgress: showBgProgress,
                label: "套用背景扣除並重算定量",
                offset: processed,
                grandTotal: totalBlots,
              });
              processed += g.blots.length;
            }
          }
        } finally {
          if (showBgProgress) hideTaskProgress();
        }
        syncBlotControls();
        renderQuantTable();
        await renderLaneProfilePreview();
        scheduleSave();
        const bgLabel = BG_MODE_LABELS[rawBgMode] || rawBgMode;
        const radiusTxt = rawBgMode === "rolling_ball" ? ` (半徑 ${targetRadius}px)` : "";
        showToast(`已將「${bgLabel}${radiusTxt}」套用至全部 ${affectedGroups} 個圖組、共 ${totalBlots} 張圖片`);
      } finally {
        isApplyingBgAll = false;
        if (btn) {
          btn.disabled = !getActiveBlot();
          btn.textContent = origLabel || "套用背景扣除方式至全部";
        }
      }
    });

    // Lane Profile Visualizer Events
    document.getElementById("profileModeGridBtn")?.addEventListener("click", () => {
      profileViewMode = "grid";
      renderLaneProfilePreview();
    });
    document.getElementById("profileModeDetailBtn")?.addEventListener("click", () => {
      profileViewMode = "detail";
      renderLaneProfilePreview();
    });
    document.getElementById("profileLaneSelect")?.addEventListener("change", (e) => {
      selectedProfileLaneIdx = Math.max(0, Number(e.target.value) || 0);
      renderLaneProfilePreview();
    });
    document.getElementById("profileSharedYCheck")?.addEventListener("change", () => {
      renderLaneProfilePreview();
    });
    document.getElementById("toggleProfileCardBtn")?.addEventListener("click", () => {
      profileCardCollapsed = !profileCardCollapsed;
      renderLaneProfilePreview();
    });
    document.getElementById("laneProfileStage")?.addEventListener("click", (e) => {
      const card = e.target.closest("[data-profile-lane]");
      if (!card) return;
      selectedProfileLaneIdx = Math.max(0, Number(card.dataset.profileLane) || 0);
      profileViewMode = "detail";
      renderLaneProfilePreview();
    });

    // Lane Meta Editor
    document.getElementById("enablePairIdCheck")?.addEventListener("change", (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      grp.enablePairId = Boolean(e.target.checked);
      renderLaneMetaEditor();
      renderQuantTable();
      scheduleSave();
    });

    document.getElementById("laneMetaGrid").addEventListener("input", (e) => {
      const input = e.target.closest("[data-lane-idx]");
      const grp = getActiveGroup();
      if (!input || !grp) return;
      const idx = Number(input.dataset.laneIdx);
      const field = input.dataset.laneField;
      if (grp.lanes[idx]) grp.lanes[idx][field] = input.value;
      if (field === "pairId") {
        if (laneMetaRafId) cancelAnimationFrame(laneMetaRafId);
        laneMetaRafId = requestAnimationFrame(() => {
          laneMetaRafId = 0;
          renderQuantTable();
        });
        scheduleSave();
        return;
      }
      renderQuantSelectors();
      if (laneMetaRafId) cancelAnimationFrame(laneMetaRafId);
      laneMetaRafId = requestAnimationFrame(() => {
        laneMetaRafId = 0;
        renderCanvas();
        renderQuantTable();
        renderLaneProfilePreview();
      });
      scheduleSave();
    });

    document.getElementById("laneMetaGrid").addEventListener("click", (e) => {
      const arrowBtn = e.target.closest("[data-pair-dropdown-idx]");
      if (!arrowBtn) return;
      e.stopPropagation();
      const idx = Number(arrowBtn.dataset.pairDropdownIdx);
      openPairIdMenu(idx, arrowBtn);
    });

    document.addEventListener("click", (e) => {
      if (activePairMenuIdx == null) return;
      if (e.target.closest("#pairIdDropdownMenu") || e.target.closest("[data-pair-dropdown-idx]")) return;
      closePairIdMenu();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && activePairMenuIdx != null) closePairIdMenu();
    });
    window.addEventListener("resize", () => {
      if (activePairMenuIdx != null) closePairIdMenu();
    });
    window.addEventListener(
      "scroll",
      (e) => {
        if (activePairMenuIdx == null) return;
        if (e.target && e.target.id === "pairIdDropdownMenu") return;
        closePairIdMenu();
      },
      true
    );

    document.getElementById("refBlotSelect").addEventListener("change", (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      grp.refBlotId = e.target.value;
      grp.refManualNone = e.target.value === "";
      renderQuantTable();
      scheduleSave();
    });

    document.getElementById("controlGroupSelect").addEventListener("change", (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      grp.controlGroup = e.target.value;
      renderQuantTable();
      scheduleSave();
    });

    document.getElementById("exportQuantCsvBtn").addEventListener("click", async () => {
      await flushPendingRotateQuant();
      const grp = getActiveGroup();
      if (!grp || !grp.blots.length) return showToast("尚無可匯出的定量資料");
      const includePairCol = Boolean(grp.enablePairId);
      const rows = computeGroupMetrics(grp).map((r) => [
        r.protein,
        r.native16Bit ? `${r.bitDepth}-bit 原圖` : "8-bit",
        r.role === "reference" ? "內參" : "目標蛋白",
        r.laneName,
        r.group,
        ...(includePairCol ? [r.pairId || ""] : []),
        r.rawIntDen ?? "",
        r.netIntDen ?? "",
        (() => {
          if (r.netIntDen == null) {
            return r.isTotalOob ? "完全超出邊界（無有效像素，已排除）" : "";
          }
          const flags = [];
          if (r.satPixels >= 3 && r.satPct >= 0.5) flags.push(`過曝 (${r.satPct.toFixed(1)}%)`);
          if (r.zeroNetWarning) flags.push("無淨訊號（請檢查 ROI 與基線）");
          if (r.outOfBoundsWarning) flags.push(`超出邊界 (${r.clippedPct.toFixed(1)}%)`);
          return flags.length ? flags.join("；") : "正常";
        })(),
        r.isSelfRef ? "" : r.ratio != null ? r.ratio.toFixed(6) : "",
        r.isSelfRef ? "" : r.normalized != null ? r.normalized.toFixed(4) : "",
      ]);
      downloadCsv(
        `${sanitizeFilename(grp.name, "WBCraft")}_灰階定量結果.csv`,
        [
          "蛋白名稱",
          "位元深度",
          "角色",
          "泳道",
          "實驗分組",
          ...(includePairCol ? ["配對編號"] : []),
          "原始積分(Raw Vol.)",
          "扣除背景體積(Adj. Vol.)",
          "訊號狀態",
          "目標/內參比值",
          "歸一化相對表達量",
        ],
        rows
      );
      showToast("已匯出 CSV 定量表格");
    });

    // Layout View Events
    const layoutNumericIds = [
      "layoutStripHeight",
      "layoutStripWidth",
      "layoutRowGap",
      "layoutPadY",
      "layoutFontSize",
    ];
    function readLayoutFormToGroup(grp) {
      const autoFitHeight = Boolean(document.getElementById("layoutAutoFitHeight")?.checked);
      // 啟用自動適配高度時保留使用者原本的手動高度設定，避免修改其他欄位把原手動高度覆寫掉
      const stripHeightVal = autoFitHeight
        ? grp.layout?.stripHeight ?? 54
        : document.getElementById("layoutStripHeight").value;
      grp.layout = clampLayoutConfig({
        stripHeight: stripHeightVal,
        autoFitHeight,
        stripWidth: document.getElementById("layoutStripWidth").value,
        rowGap: document.getElementById("layoutRowGap").value,
        padY: document.getElementById("layoutPadY").value,
        fontSize: document.getElementById("layoutFontSize").value,
        fontFamily: document.getElementById("layoutFontFamily").value,
        showBorder: document.getElementById("layoutShowBorder").checked,
        borderWidth: document.getElementById("layoutBorderWidth").value,
        showMw: document.getElementById("layoutShowMw").checked,
        swapLabels: document.getElementById("layoutSwapLabels").checked,
        showLaneLabels: document.getElementById("layoutShowLaneLabels").checked,
        showGroupLabels: Boolean(document.getElementById("layoutShowGroupLabels")?.checked),
        groupBrackets: document.getElementById("layoutGroupBrackets").checked,
        showSpliceLine: Boolean(document.getElementById("layoutShowSpliceLine")?.checked),
      });
    }
    [
      ...layoutNumericIds,
      "layoutAutoFitHeight",
      "layoutFontFamily",
      "layoutShowBorder",
      "layoutBorderWidth",
      "layoutShowMw",
      "layoutSwapLabels",
      "layoutShowLaneLabels",
      "layoutShowGroupLabels",
      "layoutGroupBrackets",
      "layoutShowSpliceLine",
    ].forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("input", () => {
        const grp = getActiveGroup();
        if (!grp) return;
        // 數值欄清空重打時先不強制寫回預設值，避免游標跳動與無法刪除
        if (layoutNumericIds.includes(id) && el.value === "") return;
        if (id === "layoutAutoFitHeight" && !el.checked) {
          // 取消自動適配高度時還原使用者原本的手動高度
          grp.layout = clampLayoutConfig({ ...grp.layout, autoFitHeight: false });
          syncLayoutControls(grp, true);
        } else {
          readLayoutFormToGroup(grp);
        }
        scheduleSave();
        scheduleLayoutRender();
      });
      if (layoutNumericIds.includes(id)) {
        el.addEventListener("change", () => {
          const grp = getActiveGroup();
          if (!grp) return;
          readLayoutFormToGroup(grp);
          syncLayoutControls(grp, true);
          scheduleSave();
          renderLayoutView(false);
        });
      }
    });

    document.getElementById("layoutPreviewStage")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-autofit-height]");
      const grp = getActiveGroup();
      if (!btn || !grp) return;
      grp.layout = clampLayoutConfig({ ...grp.layout, autoFitHeight: true });
      syncLayoutControls(grp, true);
      scheduleSave();
      renderLayoutView(false);
      showToast("已啟用「依 ROI 比例自動適配高度」，排除框外雜帶");
    });

    document.getElementById("layoutOrderList").addEventListener("click", (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      const moveBtn = e.target.closest("[data-move-blot]");
      if (moveBtn) {
        const idx = Number(moveBtn.dataset.moveBlot);
        const dir = Number(moveBtn.dataset.dir);
        const target = idx + dir;
        if (target >= 0 && target < grp.blots.length) {
          const [item] = grp.blots.splice(idx, 1);
          grp.blots.splice(target, 0, item);
          scheduleSave();
          renderLayoutView();
        }
      }
    });

    document.getElementById("layoutOrderList").addEventListener("change", (e) => {
      const cb = e.target.closest("[data-layout-vis]");
      const grp = getActiveGroup();
      if (!cb || !grp) return;
      const blot = grp.blots.find((b) => b.id === cb.dataset.layoutVis);
      if (blot) {
        blot.visibleInLayout = cb.checked;
        scheduleSave();
        renderLayoutView();
      }
    });

    document.getElementById("refreshLayoutBtn").addEventListener("click", () => renderLayoutView(true));

    document.getElementById("exportLayoutSvgBtn").addEventListener("click", () => {
      const grp = getActiveGroup();
      if (!lastLayoutSvg) return showToast("尚無可匯出的排版圖");
      // 匯出可編輯 SVG 時完整寫入 href + xlink:href 以相容舊版 Illustrator / PowerPoint
      const exportSvgStr = lastLayoutSvgArgs
        ? window.BlotLayout.buildLayoutSvg(lastLayoutSvgArgs.strips, lastLayoutSvgArgs.lanes, {
            ...lastLayoutSvgArgs.cfg,
            includeXlinkHref: true,
          }).svg
        : lastLayoutSvg.svg;
      const blob = new Blob([exportSvgStr], { type: "image/svg+xml;charset=utf-8" });
      triggerDownload(blob, `${sanitizeFilename(grp.name, "WBCraft")}_WB排版.svg`);
      showToast("已匯出可編輯 SVG 向量檔");
    });

    document.getElementById("exportLayoutPngBtn").addEventListener("click", async () => {
      const grp = getActiveGroup();
      if (!lastLayoutSvg) return showToast("尚無可匯出的排版圖");
      try {
        const pngBlob = await window.BlotLayout.svgToPngBlob(lastLayoutSvg.svg, lastLayoutSvg.width, lastLayoutSvg.height, 4, 300);
        const actualDpi = pngBlob.effectiveDpi || 300;
        triggerDownload(pngBlob, `${sanitizeFilename(grp.name, "WBCraft")}_WB排版_${actualDpi}DPI.png`);
        showToast(
          actualDpi < 300
            ? `版面尺寸超大，已自動調降至 ${actualDpi} DPI 以符合瀏覽器畫布上限並匯出 PNG`
            : "已匯出高解析度 PNG (300 DPI)"
        );
      } catch (err) {
        showToast(`匯出失敗：${err.message}`);
      }
    });

    // Stats View Events
    document.getElementById("statsGroupCheckboxes").addEventListener("change", (e) => {
      const cb = e.target.closest(".stats-grp-cb");
      if (cb && cb.checked) {
        const g = state.groups.find((item) => item.id === cb.value);
        if (g && g.excludeFromStatsDefault) {
          g.excludeFromStatsDefault = false;
          scheduleSave();
        }
      }
      updateStatsChartAndTable();
    });
    document.getElementById("statsSelectAllBtn").addEventListener("click", () => {
      let clearedDefault = false;
      state.groups.forEach((g) => {
        if (g.excludeFromStatsDefault) {
          g.excludeFromStatsDefault = false;
          clearedDefault = true;
        }
      });
      if (clearedDefault) scheduleSave();
      document.querySelectorAll(".stats-grp-cb").forEach((cb) => (cb.checked = true));
      updateStatsChartAndTable();
    });
    [
      "statsProteinSelect",
      "statsMetricSelect",
      "statsDesignModeSelect",
      "statsGgCheck",
      "statsWelchCheck",
      "statsTestMethodSelect",
      "statsNormalizeCheck",
      "statsPerBatchNormCheck",
      "statsLog2Check",
      "statsControlSelect",
      "statsErrorBarSelect",
      "statsShowDotsCheck",
      "statsShowPairLinesCheck",
      "statsShowSigCheck",
    ].forEach((id) => document.getElementById(id).addEventListener("change", updateStatsChartAndTable));

    document.getElementById("exportStatsSvgBtn").addEventListener("click", () => {
      if (!lastStatsSvg) return showToast("尚無可匯出的統計圖");
      const protein = sanitizeFilename(document.getElementById("statsProteinSelect").value, "WB");
      const blob = new Blob([lastStatsSvg.svg], { type: "image/svg+xml;charset=utf-8" });
      triggerDownload(blob, `${protein}_統計圖.svg`);
      showToast("已匯出統計圖 SVG");
    });

    document.getElementById("exportStatsPngBtn").addEventListener("click", async () => {
      if (!lastStatsSvg) return showToast("尚無可匯出的統計圖");
      const protein = sanitizeFilename(document.getElementById("statsProteinSelect").value, "WB");
      try {
        const blob = await window.BlotLayout.svgToPngBlob(lastStatsSvg.svg, lastStatsSvg.width, lastStatsSvg.height, 4, 300);
        const actualDpi = blob.effectiveDpi || 300;
        triggerDownload(blob, `${protein}_統計圖_${actualDpi}DPI.png`);
        showToast(
          actualDpi < 300
            ? `統計圖尺寸超大，已自動調降至 ${actualDpi} DPI 並匯出 PNG`
            : "已匯出統計圖 PNG (300 DPI)"
        );
      } catch (err) {
        showToast(`統計圖 PNG 匯出失敗：${err.message}`);
      }
    });

    document.getElementById("exportStatsCsvBtn").addEventListener("click", () => {
      if (!lastStatsExportData || !Array.isArray(lastStatsExportData.summaries) || !lastStatsExportData.summaries.length) {
        return showToast("尚無統計摘要可匯出");
      }
      const protein = sanitizeFilename(document.getElementById("statsProteinSelect").value, "WB");
      const pHeader = document.getElementById("statsPValColHead")?.textContent || "p值(vs對照組)";
      const fmtNum = (v) => (v == null || !Number.isFinite(v) ? "" : Number(v.toPrecision(10)));
      const fmtP = (p) =>
        p == null || !Number.isFinite(p)
          ? "—"
          : p === 0
            ? 0
            : p < 1e-6
              ? p.toExponential(4)
              : Number(p.toPrecision(6));
      const rows = lastStatsExportData.summaries.map((s) => [
        s.group,
        s.n,
        fmtNum(s.mean),
        fmtNum(s.sd),
        fmtNum(s.sem),
        fmtP(s.pValue),
        s.sig,
      ]);
      const meta = lastStatsExportData.meta;
      if (meta) {
        rows.push([]);
        rows.push(["統計設定摘要（供 Prism / R 複驗）"]);
        rows.push(["指標", meta.metric === "ratio" ? "目標 / 內參比值" : "扣除背景原始灰階值"]);
        rows.push(["實驗設計", meta.isPaired ? `配對 / 重複測量${meta.useGG ? " (Geisser-Greenhouse)" : ""}` : `獨立樣本${meta.useWelchAnova ? " (Welch / Brown-Forsythe + Dunnett T3)" : ""}`]);
        if (meta.isPaired && meta.pairMode) {
          const pairModeLabel =
            meta.pairMode === "pair_id"
              ? "單一圖組依泳道配對編號 (Pair ID)"
              : meta.pairMode === "batch_and_pair_id"
                ? "跨圖組依「圖組 + 配對編號 (Pair ID)」配對"
                : meta.pairMode === "batch"
                  ? "跨圖組依批次（每張膜為一配對單位）"
                  : "單一圖組依泳道由左至右順序配對";
          rows.push(["配對規則", pairModeLabel]);
        }
        rows.push(["檢定方法", meta.testMethodLabel || meta.testMethod]);
        const statScaleLabel =
          meta.statScaleMode === "log2" || meta.useLog2
            ? "Log2 轉換（圖表維持線性）"
            : meta.statScaleMode === "per_batch_norm" || (!meta.isPaired && meta.applyPerBatch)
              ? "跨圖組逐批次歸一化線性尺度"
              : "線性原始尺度";
        rows.push(["統計轉換尺度", statScaleLabel]);
        rows.push(["圖表歸一化", meta.normalize ? (meta.applyPerBatch ? "跨圖組逐批次歸一化 (Control=1.0)" : "依總對照組均值歸一化 (Control=1.0)") : "未歸一化"]);
        rows.push(["對照組", meta.controlGroup || ""]);
        if (meta.batchDfDeduct > 0) {
          rows.push(["批次自由度扣除", `Unpaired 跨批次逐批次對照組歸一化已於 ANOVA 組內自由度 df2 扣除 ${meta.batchDfDeduct}（有效批次數 − 1）`]);
        }
        if (meta.pairedCollapsedTechReps) {
          rows.push(["技術重複處理", "已先對各配對單位內同組技術重複取均值後再執行配對檢定"]);
        }
      }
      const anovaBanner = document.getElementById("statsAnovaBanner");
      if (anovaBanner && !anovaBanner.hidden && anovaBanner.textContent) {
        rows.push([]);
        rows.push(["整體檢定", anovaBanner.textContent]);
      } else if (Array.isArray(lastStatsExportData.summaries)) {
        const tSummaries = lastStatsExportData.summaries.filter((s) => !s.isCtrl && s.tStat != null);
        if (tSummaries.length) {
          rows.push([]);
          rows.push(["t 檢定明細", "t 值", "自由度 (df)", pHeader, "顯著性"]);
          tSummaries.forEach((s) => {
            rows.push([
              `${s.group} vs ${meta?.controlGroup || "Control"}`,
              Number.isFinite(s.tStat) ? Number(s.tStat.toPrecision(8)) : "∞",
              s.df != null ? Number(Number(s.df).toPrecision(8)) : "",
              fmtP(s.pValue),
              s.sig,
            ]);
          });
        }
      }
      if (Array.isArray(lastStatsExportData.pairwise) && lastStatsExportData.pairwise.length) {
        const pairTitleTxt = document.getElementById("statsPairwiseTitle")?.textContent || "兩兩比較";
        const pairDiffTxt = document.getElementById("statsPairwiseDiffHead")?.textContent || "均值差 (A − B)";
        const pairStatTxt = document.getElementById("statsPairwiseStatHead")?.textContent || "q值";
        const pairPTxt = document.getElementById("statsPairwisePHead")?.textContent || "校正p值";
        const includeStatDiff = Boolean(meta?.displayScaleDiffersFromStat || meta?.useLog2);
        const statDiffLabel = meta?.useLog2
          ? "Log2 均值差 (A − B, 檢定尺度)"
          : "檢定尺度均值差 (A − B, 原始值)";
        rows.push([]);
        rows.push(
          includeStatDiff
            ? [pairTitleTxt, pairDiffTxt, statDiffLabel, pairStatTxt, pairPTxt, "顯著性"]
            : [pairTitleTxt, pairDiffTxt, pairStatTxt, pairPTxt, "顯著性"]
        );
        lastStatsExportData.pairwise.forEach((p) => {
          const baseRow = [
            `${p.groupA} vs ${p.groupB}`,
            fmtNum(p.meanDiff),
            ...(includeStatDiff ? [fmtNum(p.statMeanDiff)] : []),
            p.qValue == null ? "—" : Number.isFinite(p.qValue) ? Number(p.qValue.toPrecision(8)) : "∞",
            fmtP(p.pValue),
            p.sig,
          ];
          rows.push(baseRow);
        });
      }
      if (Array.isArray(lastStatsExportData.records) && lastStatsExportData.records.length) {
        const includePairCol = Boolean(meta?.hasAnyPairId);
        rows.push([]);
        rows.push(["原始樣本明細（供 Prism / R 複驗）"]);
        rows.push(
          includePairCol
            ? ["批次 / 圖組", "泳道", "實驗分組", "配對編號", "原始統計指標值"]
            : ["批次 / 圖組", "泳道", "實驗分組", "原始統計指標值"]
        );
        lastStatsExportData.records.forEach((rec) => {
          rows.push(
            includePairCol
              ? [rec.batchName || rec.batchId || "", rec.laneName || "", rec.group, rec.pairId || "", rec.value]
              : [rec.batchName || rec.batchId || "", rec.laneName || "", rec.group, rec.value]
          );
        });
      }
      downloadCsv(
        `${protein}_統計摘要.csv`,
        ["實驗分組", "樣本數(n)", "平均值(Mean)", "標準差(SD)", "標準誤(SEM)", pHeader, "顯著性"],
        rows
      );
      showToast("已匯出統計摘要與原始樣本 CSV");
    });

    // Help Modal Events
    const helpModal = document.getElementById("helpModal");
    const openHelpBtn = document.getElementById("openHelpModalBtn");
    const closeHelpBtn = document.getElementById("closeHelpModalBtn");
    const closeHelpFooterBtn = document.getElementById("closeHelpModalFooterBtn");
    const helpTabs = document.querySelectorAll(".help-tab");
    const helpPanels = document.querySelectorAll(".help-panel");

    function setActiveHelpTab(tabName) {
      helpTabs.forEach((btn) => {
        const isActive = btn.dataset.helpTab === tabName;
        btn.classList.toggle("is-active", isActive);
        btn.setAttribute("aria-selected", isActive ? "true" : "false");
      });
      helpPanels.forEach((panel) => {
        panel.classList.toggle("is-active", panel.dataset.helpPanel === tabName);
      });
      const modalBody = helpModal?.querySelector(".modal-body");
      if (modalBody) modalBody.scrollTop = 0;
    }

    function openHelpModal() {
      if (!helpModal) return;
      helpModal.hidden = false;
      document.body.style.overflow = "hidden";
      closeHelpBtn?.focus();
    }

    function closeHelpModal() {
      if (!helpModal || helpModal.hidden) return;
      helpModal.hidden = true;
      document.body.style.overflow = "";
      openHelpBtn?.focus();
    }

    openHelpBtn?.addEventListener("click", openHelpModal);
    closeHelpBtn?.addEventListener("click", closeHelpModal);
    closeHelpFooterBtn?.addEventListener("click", closeHelpModal);

    helpModal?.addEventListener("click", (e) => {
      if (e.target === helpModal) closeHelpModal();
    });

    helpTabs.forEach((btn) => {
      btn.addEventListener("click", () => setActiveHelpTab(btn.dataset.helpTab));
    });

    document.getElementById("workspaceAlertBanner")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-ws-alert]");
      if (!btn) return;
      const action = btn.dataset.wsAlert;
      if (action === "reload") {
        window.location.reload();
      } else if (action === "import") {
        document.getElementById("importBackupInput")?.click();
      } else if (action === "force-save") {
        if (!confirm("確定要以目前這個分頁的內容覆寫本機資料庫嗎？其他分頁較新的變更將會被覆蓋。")) return;
        const ok = await window.BlotDB.saveWorkspace(state, true);
        const badge = document.getElementById("saveStatusBadge");
        if (ok) {
          hideWorkspaceAlert();
          if (badge) badge.textContent = "已自動儲存於本機";
          showToast("已以本分頁資料覆寫並解除自動存檔鎖定");
        } else {
          showToast("覆寫儲存失敗，請先匯出備份檔");
        }
      } else if (action === "unlock") {
        if (!confirm("確定要解除自動存檔鎖定並以目前畫面狀態覆寫本機資料庫嗎？（建議先匯出備份或匯入舊備份還原遺失圖片）")) return;
        // 交由 saveWorkspace(state, true) 寫入成功後才自動解除保護鎖，避免寫入失敗時鎖定已被提前解除
        const ok = await window.BlotDB.saveWorkspace(state, true);
        const badge = document.getElementById("saveStatusBadge");
        if (ok) {
          hideWorkspaceAlert();
          if (badge) badge.textContent = "已自動儲存於本機";
          showToast("已解除自動存檔鎖定並同步目前工作區");
        } else {
          showToast("解鎖後寫入失敗，自動存檔鎖定仍維持保護狀態，請檢查瀏覽器儲存空間");
        }
      }
    });

    document.addEventListener("keydown", (e) => {
      if (helpModal && !helpModal.hidden) {
        if (e.key === "Escape") {
          closeHelpModal();
          return;
        }
        if (e.key === "Tab") {
          const focusables = [...helpModal.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
            .filter((el) => el.offsetParent !== null);
          if (focusables.length) {
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (e.shiftKey && (document.activeElement === first || !helpModal.contains(document.activeElement))) {
              e.preventDefault();
              last.focus();
            } else if (!e.shiftKey && (document.activeElement === last || !helpModal.contains(document.activeElement))) {
              e.preventDefault();
              first.focus();
            }
          }
        }
        return;
      }

      // 單/多框 ROI 編輯 Ctrl+Z / Cmd+Z 復原（避免干擾文字輸入欄位的原生復原）
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        const tag = document.activeElement?.tagName;
        const isEditingText =
          tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable;
        if (!isEditingText && activeView === "analysis") {
          e.preventDefault();
          undoLastRoiEdit();
        }
      }
    });
  }

  // ── Bootstrap ──
  async function init() {
    const saved = await window.BlotDB.loadWorkspace();
    const loadFailed = Boolean(window.BlotDB.hasLoadError && window.BlotDB.hasLoadError());
    const missingAssets = window.BlotDB.getMissingAssetCount ? window.BlotDB.getMissingAssetCount() : 0;
    const missingRaw16 = window.BlotDB.getMissingRaw16Count ? window.BlotDB.getMissingRaw16Count() : 0;
    state = saved && Array.isArray(saved.groups) && saved.groups.length ? normalizeState(saved) : createInitialState();
    if (!state.groups.length) state = createInitialState();
    if (window.BlotDB.onConflict) {
      window.BlotDB.onConflict((info) => {
        const badge = document.getElementById("saveStatusBadge");
        if (badge) badge.textContent = "多分頁衝突（已鎖定自動存檔）";
        const msg =
          info?.type === "remote_clear"
            ? "偵測到另一個分頁已清空本機暫存資料，本分頁已鎖定自動存檔以免誤寫。"
            : "偵測到另一個分頁已儲存較新的工作區資料，本分頁已鎖定自動存檔以免互相覆寫或誤刪圖片。";
        showWorkspaceAlert("conflict", msg);
      });
    }
    bindEvents();
    setupCanvasInteraction();
    await renderAnalysisView();
    const badge = document.getElementById("saveStatusBadge");
    if (loadFailed) {
      if (badge) badge.textContent = "讀取異常（已鎖定自動存檔）";
      showWorkspaceAlert("load_error", "IndexedDB 讀取失敗：已鎖定自動存檔以免覆蓋原有資料，建議重新整理重試或匯入備份檔。");
      showToast("IndexedDB 讀取失敗：已鎖定自動存檔以免覆蓋舊資料");
    } else if (missingAssets > 0 || missingRaw16 > 0) {
      if (badge) badge.textContent = "資產遺失（已鎖定自動存檔）";
      const detailParts = [];
      if (missingAssets > 0) detailParts.push(`${missingAssets} 張圖片`);
      if (missingRaw16 > 0) detailParts.push(`${missingRaw16} 份 16-bit 原始像素資料`);
      showWorkspaceAlert(
        "missing_assets",
        `本機資料庫偵測到 ${detailParts.join("與 ")} 遺失；已自動鎖定存檔以保留資料庫現況與原始 ROI 設定，建議匯入備份檔還原。`
      );
      showToast(`警告：本機資料庫有 ${detailParts.join("與 ")} 遺失，已鎖定自動存檔`);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
