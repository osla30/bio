/**
 * WBCraft Main Application Controller
 * 純靜態前端 Western Blot 灰階分析、論文排版與統計工作站
 */
(function () {
  "use strict";

  function t(key, params, fallback) {
    if (window.WBCraftI18n && typeof window.WBCraftI18n.t === "function") {
      return window.WBCraftI18n.t(key, params, fallback);
    }
    return fallback || key;
  }

  function listSep() {
    return window.WBCraftI18n ? window.WBCraftI18n.listSep() : "、";
  }

  function semiSep() {
    return window.WBCraftI18n ? window.WBCraftI18n.semiSep() : "；";
  }

  function dispGroup(g) {
    return window.WBCraftI18n ? window.WBCraftI18n.displayGroup(g) : g || "未分組";
  }

  function getViewTitle(viewName) {
    if (viewName === "layout") return t("nav.layout", null, "條帶排版編輯");
    if (viewName === "stats") return t("nav.stats", null, "條帶統計繪圖");
    return t("nav.analysis", null, "條帶分析與定量");
  }

  function getBgModeLabel(mode) {
    const m = mode || "profile_baseline";
    if (m === "profile_baseline") return t("analysis.bgProfile");
    if (m === "rolling_ball") return t("analysis.bgRolling");
    if (m === "local_border" || m === "border") return t("analysis.bgLocal");
    if (m === "none") return t("analysis.bgNone");
    return m;
  }

  let activeWorkspaceAlert = null;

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
  let statsProteinsInitialized = false;
  let statsProteinExplicitEmpty = false;
  const selectedStatsProteins = new Set();
  let statsProteinOrder = [];
  const verifiedDataUrls = new Set();
  const roiUndoStack = [];
  const MAX_ROI_UNDO = 30;
  let lastUncroppedSvg = null;
  let lastUncroppedItems = [];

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

  function isNormalizationRole(role) {
    return role === "reference" || role === "total_protein";
  }

  function getBlotRoleLabel(role, short = false) {
    if (role === "total_protein") return t("common.roleTpn");
    if (role === "reference") return short ? t("common.roleRefShort") : t("common.roleRef");
    return short ? t("common.roleTargetShort") : t("common.roleTarget");
  }

  function getBlotRoleTagClass(role) {
    if (role === "total_protein") return "tag-tpn";
    if (role === "reference") return "tag-ref";
    return "tag-target";
  }

  function formatRatioNumber(val) {
    if (val == null || !Number.isFinite(val)) return "—";
    if (val === 0) return "0.0000";
    const abs = Math.abs(val);
    if (abs < 0.001) return val.toPrecision(4);
    if (abs < 0.01) return val.toFixed(5);
    return val.toFixed(4);
  }

  function getBoxAccent(boxIdx, boxCount, blotRole) {
    if (boxCount <= 1) {
      if (blotRole === "total_protein") {
        return { stroke: "#7c3aed", fill: "rgba(124, 58, 237, 0.10)" };
      }
      return blotRole === "reference"
        ? { stroke: "#0d9488", fill: "rgba(13, 148, 136, 0.10)" }
        : { stroke: "#2563eb", fill: "rgba(37, 99, 235, 0.10)" };
    }
    if (boxIdx === 0 && blotRole === "total_protein") {
      return { stroke: "#7c3aed", fill: "rgba(124, 58, 237, 0.10)" };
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
  let profileDragState = null;
  let profileDragRafId = 0;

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

  function isBlotImageMissing(blot) {
    if (!blot) return false;
    if (blot._imgBlob instanceof Blob || blot.dataUrl) return false;
    if (blot.assetMissing) return true;
    if (blot.imgAssetKey && window.BlotDB?.hasPersistedAsset) {
      return !window.BlotDB.hasPersistedAsset(blot.imgAssetKey);
    }
    return false;
  }

  function isBlotRaw16Missing(blot) {
    if (!blot || hasInlineRaw16(blot)) return false;
    if (blot.raw16Missing) return true;
    if (blot.raw16AssetKey && window.BlotDB?.hasPersistedAsset) {
      return !window.BlotDB.hasPersistedAsset(blot.raw16AssetKey);
    }
    return false;
  }

  function getBlotRaw16Channels(blot) {
    if (!blot) return 1;
    if (blot.raw16Channels === 3) return 3;
    if (blot.raw16 && blot.width > 0 && blot.height > 0 && blot.raw16.length === blot.width * blot.height * 3) {
      return 3;
    }
    return 1;
  }

  function hasInlineRaw16(blot) {
    const ch = getBlotRaw16Channels(blot);
    return Boolean(
      blot &&
        blot.raw16 &&
        blot.raw16.length &&
        blot.width > 0 &&
        blot.height > 0 &&
        blot.raw16.length === blot.width * blot.height * ch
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
    if (labelEl) labelEl.textContent = label || t("common.processing");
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

  function syncBusyLockUi() {
    const busy = Boolean(isBusyBackup || isUploadingFiles);
    const backdrop = document.getElementById("busyLockBackdrop");
    if (backdrop) backdrop.hidden = !busy;
    document.body.classList.toggle("is-busy-locked", busy);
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

  function createEmptyGroup(name = t("common.defaultGroupShort", { n: 1 })) {
    return {
      id: uid("grp"),
      name,
      laneCount: 6,
      boxCount: 1,
      boxLaneCounts: [6],
      lanes: createDefaultLanes(6),
      enablePairId: false,
      enableSampleId: false,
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
        spliceLineStyle: "white",
        treatmentRows: [],
        hiddenLanes: [],
      },
    };
  }

  function createDefaultStatsConfig() {
    return {
      selectedGroupIds: null, // null 表示預設全選（排除 excludeFromStatsDefault）
      selectedProteins: null, // null 表示預設自動勾選第 1 個蛋白
      proteinOrder: [],
      proteinExplicitEmpty: false,
      metric: "ratio",
      designMode: "unpaired",
      useGG: true,
      useWelchAnova: false,
      testMethod: "anova_dunnett",
      normalize: true,
      perBatchNorm: true,
      useLog2: false,
      controlGroup: "",
      errorType: "sd",
      showDots: false,
      showPairLines: false,
      showSig: true,
      journalBw: false,
    };
  }

  function normalizeStatsConfig(raw, groups = []) {
    const def = createDefaultStatsConfig();
    if (!raw || typeof raw !== "object") return def;
    const validGroupIds = new Set((groups || []).map((g) => g?.id).filter(Boolean));
    const rawSelGroups = Array.isArray(raw.selectedGroupIds) ? raw.selectedGroupIds : null;
    let selGroups = rawSelGroups
      ? [...new Set(rawSelGroups.filter((id) => typeof id === "string" && validGroupIds.has(id)))]
      : null;
    if (rawSelGroups && rawSelGroups.length > 0 && selGroups.length === 0) {
      // 原先勾選的圖組已全數刪除時退回預設全選，避免統計頁空白
      selGroups = null;
    }
    const selProteins = Array.isArray(raw.selectedProteins)
      ? [...new Set(raw.selectedProteins.filter((p) => typeof p === "string" && p.trim()))]
      : null;
    const protOrder = Array.isArray(raw.proteinOrder)
      ? [...new Set(raw.proteinOrder.filter((p) => typeof p === "string" && p.trim()))]
      : [];
    return {
      selectedGroupIds: selGroups,
      selectedProteins: selProteins,
      proteinOrder: protOrder,
      proteinExplicitEmpty: Boolean(raw.proteinExplicitEmpty),
      metric: raw.metric === "raw" ? "raw" : "ratio",
      designMode: raw.designMode === "paired" ? "paired" : "unpaired",
      useGG: raw.useGG !== false,
      useWelchAnova: Boolean(raw.useWelchAnova),
      testMethod: ["anova_dunnett", "anova_tukey", "welch"].includes(raw.testMethod)
        ? raw.testMethod
        : "anova_dunnett",
      normalize: raw.normalize !== false,
      perBatchNorm: raw.perBatchNorm !== false,
      useLog2: Boolean(raw.useLog2),
      controlGroup: typeof raw.controlGroup === "string" ? raw.controlGroup : "",
      errorType: raw.errorType === "sem" ? "sem" : "sd",
      showDots: Boolean(raw.showDots),
      showPairLines: Boolean(raw.showPairLines),
      showSig: raw.showSig !== false,
      journalBw: Boolean(raw.journalBw),
    };
  }

  function applyStatsConfigToDom() {
    const cfg = normalizeStatsConfig(state?.statsConfig, state?.groups || []);
    if (state) state.statsConfig = cfg;
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = v;
    };
    const setChk = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.checked = Boolean(v);
    };
    setVal("statsMetricSelect", cfg.metric);
    setVal("statsDesignModeSelect", cfg.designMode);
    setChk("statsGgCheck", cfg.useGG);
    setChk("statsWelchCheck", cfg.useWelchAnova);
    setVal("statsTestMethodSelect", cfg.testMethod);
    setChk("statsNormalizeCheck", cfg.normalize);
    setChk("statsPerBatchNormCheck", cfg.perBatchNorm);
    setChk("statsLog2Check", cfg.useLog2);
    setVal("statsErrorBarSelect", cfg.errorType);
    setChk("statsShowDotsCheck", cfg.showDots);
    setChk("statsShowPairLinesCheck", cfg.showPairLines);
    setChk("statsShowSigCheck", cfg.showSig);
    setChk("statsJournalBwCheck", cfg.journalBw);

    statsGroupsInitialized = false;
    knownStatsGroupIds.clear();
    selectedStatsProteins.clear();
    statsProteinOrder = Array.isArray(cfg.proteinOrder) ? cfg.proteinOrder.slice() : [];
    if (Array.isArray(cfg.selectedProteins)) {
      cfg.selectedProteins.forEach((p) => selectedStatsProteins.add(p));
      statsProteinsInitialized = true;
      statsProteinExplicitEmpty = Boolean(cfg.proteinExplicitEmpty && cfg.selectedProteins.length === 0);
    } else {
      statsProteinsInitialized = false;
      statsProteinExplicitEmpty = false;
    }
  }

  function captureStatsConfigFromDom() {
    if (!state) return;
    const checksHost = document.getElementById("statsGroupCheckboxes");
    const hasGroupCheckboxes = Boolean(checksHost && checksHost.querySelector(".stats-grp-cb"));
    const selectedGroupIds = hasGroupCheckboxes
      ? [...checksHost.querySelectorAll(".stats-grp-cb:checked")].map((el) => el.value)
      : state.statsConfig?.selectedGroupIds ?? null;
    const ctrlSel = document.getElementById("statsControlSelect");
    const nextCfg = normalizeStatsConfig(
      {
        selectedGroupIds,
        selectedProteins: statsProteinsInitialized ? [...selectedStatsProteins] : state.statsConfig?.selectedProteins ?? null,
        proteinOrder: statsProteinOrder.slice(),
        proteinExplicitEmpty: statsProteinExplicitEmpty,
        metric: document.getElementById("statsMetricSelect")?.value || "ratio",
        designMode: document.getElementById("statsDesignModeSelect")?.value || "unpaired",
        useGG: document.getElementById("statsGgCheck")?.checked !== false,
        useWelchAnova: Boolean(document.getElementById("statsWelchCheck")?.checked),
        testMethod: document.getElementById("statsTestMethodSelect")?.value || "anova_dunnett",
        normalize: document.getElementById("statsNormalizeCheck")?.checked !== false,
        perBatchNorm: document.getElementById("statsPerBatchNormCheck")?.checked !== false,
        useLog2: Boolean(document.getElementById("statsLog2Check")?.checked),
        controlGroup: ctrlSel && ctrlSel.value ? ctrlSel.value : state.statsConfig?.controlGroup || "",
        errorType: document.getElementById("statsErrorBarSelect")?.value || "sd",
        showDots: Boolean(document.getElementById("statsShowDotsCheck")?.checked),
        showPairLines: Boolean(document.getElementById("statsShowPairLinesCheck")?.checked),
        showSig: document.getElementById("statsShowSigCheck")?.checked !== false,
        journalBw: Boolean(document.getElementById("statsJournalBwCheck")?.checked),
      },
      state.groups || []
    );
    state.statsConfig = nextCfg;
  }

  function createInitialState() {
    const g = createEmptyGroup(t("common.defaultGroupName", { n: 1 }));
    return {
      version: 2,
      activeGroupId: g.id,
      activeBlotId: "",
      groups: [g],
      statsConfig: createDefaultStatsConfig(),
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
      showToast(t("toast.undoRoi", { name: blot.name || t("common.untitledProtein") }));
      return true;
    }
    showToast(t("toast.undoEmpty"));
    return false;
  }

  function showWorkspaceAlert(mode, messageOrSpec) {
    const banner = document.getElementById("workspaceAlertBanner");
    if (!banner) return;
    activeWorkspaceAlert = { mode, spec: messageOrSpec };
    const message =
      typeof messageOrSpec === "function" ? messageOrSpec() : String(messageOrSpec || "");
    let actionsHtml = "";
    if (mode === "conflict") {
      actionsHtml = `
        <button type="button" class="btn-secondary xs" data-ws-alert="reload">${escapeHtml(t("ws.btnReload"))}</button>
        <button type="button" class="btn-ghost xs danger" data-ws-alert="force-save">${escapeHtml(t("ws.btnForceSave"))}</button>`;
    } else if (mode === "missing_assets") {
      actionsHtml = `
        <button type="button" class="btn-secondary xs" data-ws-alert="import">${escapeHtml(t("ws.btnImportRestore"))}</button>
        <button type="button" class="btn-ghost xs danger" data-ws-alert="unlock">${escapeHtml(t("ws.btnUnlock"))}</button>`;
    } else if (mode === "load_error") {
      actionsHtml = `
        <button type="button" class="btn-secondary xs" data-ws-alert="reload">${escapeHtml(t("ws.btnReloadRetry"))}</button>
        <button type="button" class="btn-ghost xs" data-ws-alert="import">${escapeHtml(t("ws.btnImport"))}</button>`;
    }
    banner.innerHTML = `<span>⚠️ ${escapeHtml(message)}</span><span class="workspace-alert-actions">${actionsHtml}</span>`;
    banner.hidden = false;
  }

  function hideWorkspaceAlert() {
    activeWorkspaceAlert = null;
    const banner = document.getElementById("workspaceAlertBanner");
    if (!banner) return;
    banner.hidden = true;
    banner.innerHTML = "";
  }

  function getLockedBadgeText() {
    if (window.BlotDB.hasConflict && window.BlotDB.hasConflict()) {
      return t("topbar.lockConflict");
    }
    if (
      (window.BlotDB.getMissingAssetCount && window.BlotDB.getMissingAssetCount() > 0) ||
      (window.BlotDB.getMissingRaw16Count && window.BlotDB.getMissingRaw16Count() > 0)
    ) {
      return t("topbar.lockMissing");
    }
    if (window.BlotDB.hasLoadError && window.BlotDB.hasLoadError()) {
      return t("topbar.lockLoadError");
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
      if (badge) badge.textContent = getLockedBadgeText() || t("topbar.autosaveLocked");
      return;
    }
    if (badge) badge.textContent = t("topbar.saving");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      const ok = await window.BlotDB.saveWorkspace(state);
      if (ok) {
        releasePersistedMemory();
        if (badge) badge.textContent = t("topbar.savedLocal");
      } else if (window.BlotDB.hasConflict && window.BlotDB.hasConflict()) {
        if (badge) badge.textContent = t("topbar.lockConflict");
        showWorkspaceAlert("conflict", () => t("ws.conflictMsg"));
      } else {
        if (badge) badge.textContent = getLockedBadgeText() || t("topbar.storageLimited");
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
    const expectedCh = getBlotRaw16Channels(blot);
    const pxCount = blot.width * blot.height;
    const validLen = (arr) =>
      arr && (arr.length === pxCount * expectedCh || arr.length === pxCount || arr.length === pxCount * 3);
    const cached = raw16Cache.get(blot.raw16AssetKey);
    if (validLen(cached)) {
      if (cached.length === pxCount * 3) blot.raw16Channels = 3;
      return cached;
    }
    if (!window.BlotDB.getAsset) return null;
    const loaded = await window.BlotDB.getAsset(blot.raw16AssetKey, "raw16");
    if (loaded instanceof Uint16Array && validLen(loaded)) {
      if (loaded.length === pxCount * 3) blot.raw16Channels = 3;
      else if (loaded.length === pxCount) blot.raw16Channels = 1;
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
    throw new Error(t("err.assetNotFound"));
  }

  function getBlotEffectiveBitDepth(blot) {
    if (!blot) return 8;
    const has16 = Boolean(blot.bitDepth === 16 && hasValidRaw16(blot));
    if (!has16 || blot.bitDepthMode === "8bit") return 8;
    if (blot.bitDepthMode === "12bit") return 12;
    if (blot.bitDepthMode === "14bit") return 14;
    return 16;
  }

  function canUseRaw16Preview(blot) {
    if (!blot || blot.bitDepth !== 16 || !hasValidRaw16(blot)) return false;
    return !blot.isColor16 || getBlotRaw16Channels(blot) === 3;
  }

  function formatQuantChannelLabel(channel, isColor = false) {
    if (channel === "r") return t("common.channelR");
    if (channel === "g") return t("common.channelG");
    if (channel === "b") return t("common.channelB");
    return isColor ? t("common.channelLumaColor") : t("common.channelLumaGray");
  }

  async function getAdjustedCanvas(blot) {
    const polarity = blot.polarity || "dark";
    const useRaw16Preview = Boolean(
      canUseRaw16Preview(blot) &&
        blot.bitDepthMode !== "8bit" &&
        typeof window.BlotQuant.renderRaw16PreviewCanvas === "function"
    );
    const effectiveBitMode = useRaw16Preview ? blot.bitDepthMode || "16bit" : "8bit";
    const adjKey = JSON.stringify({
      adj: blot.adj || {},
      polarity,
      bitDepthMode: effectiveBitMode,
      whiteIsZero: Boolean(blot.whiteIsZero),
      raw16Ch: useRaw16Preview ? getBlotRaw16Channels(blot) : 0,
    });
    const cached = adjustedCache.get(blot.id);
    if (cached && cached.key === adjKey) return cached.canvas;
    let canvas;
    if (useRaw16Preview) {
      const raw16 = await ensureRaw16Loaded(blot);
      const rawCh = getBlotRaw16Channels(blot);
      if (raw16 && blot.width > 0 && blot.height > 0 && (!blot.isColor16 || rawCh === 3)) {
        const rawPreviewCanvas = window.BlotQuant.renderRaw16PreviewCanvas(
          raw16,
          blot.width,
          blot.height,
          effectiveBitMode,
          Boolean(blot.whiteIsZero),
          rawCh
        );
        try {
          canvas = window.BlotQuant.renderAdjustedCanvas(rawPreviewCanvas, blot.adj || {}, polarity);
        } finally {
          rawPreviewCanvas.width = 0;
          rawPreviewCanvas.height = 0;
        }
      }
    }
    if (!canvas) {
      const img = await ensureImageLoaded(blot);
      canvas = window.BlotQuant.renderAdjustedCanvas(img, blot.adj || {}, polarity);
    }
    adjustedCache.set(blot.id, { key: adjKey, canvas });
    return canvas;
  }

  /**
   * 取得僅套用幾何方向（旋轉/翻轉）、完全未套用亮度/對比/反相之原始原膜 Canvas，專供期刊 Source Data 附圖匯出使用。
   */
  async function getRawUncroppedPreviewCanvas(blot) {
    const polarity = blot.polarity || "dark";
    const useRaw16Preview = Boolean(
      canUseRaw16Preview(blot) &&
        blot.bitDepthMode !== "8bit" &&
        typeof window.BlotQuant.renderRaw16PreviewCanvas === "function"
    );
    const effectiveBitMode = useRaw16Preview ? blot.bitDepthMode || "16bit" : "8bit";
    if (useRaw16Preview) {
      const raw16 = await ensureRaw16Loaded(blot);
      const rawCh = getBlotRaw16Channels(blot);
      if (raw16 && blot.width > 0 && blot.height > 0 && (!blot.isColor16 || rawCh === 3)) {
        const rawPreviewCanvas = window.BlotQuant.renderRaw16PreviewCanvas(
          raw16,
          blot.width,
          blot.height,
          effectiveBitMode,
          Boolean(blot.whiteIsZero),
          rawCh
        );
        try {
          return window.BlotQuant.renderRawGeometryCanvas(rawPreviewCanvas, blot.adj || {}, polarity);
        } finally {
          rawPreviewCanvas.width = 0;
          rawPreviewCanvas.height = 0;
        }
      }
    }
    const img = await ensureImageLoaded(blot);
    return window.BlotQuant.renderRawGeometryCanvas(img, blot.adj || {}, polarity);
  }

  /**
   * 取得僅套用幾何變換（旋轉/翻轉）的原圖資料，嚴格排除亮度/對比/反相，專供定量使用。
   * 若為 16-bit 原圖（TIFF / 16-bit PNG），直接以原始 Uint16Array 計算，無需額外解碼 HTMLImage 與配置全尺寸 Canvas。
   */
  async function getRawGeoForQuant(blot) {
    const polarity = blot.polarity || "dark";
    const quantChannel =
      blot.quantChannel === "r" || blot.quantChannel === "g" || blot.quantChannel === "b"
        ? blot.quantChannel
        : "luma";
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
      quantChannel,
    });
    const cached = rawGeoCache.get(blot.id);
    if (cached && cached.key === geoKey) return cached;

    let raw16Info = null;
    let unrotatedRaw16Info = null;
    if (wants16Bit) {
      const raw16Arr = await ensureRaw16Loaded(blot);
      const pxCount = blot.width * blot.height;
      const isRgb3 = Boolean(raw16Arr && raw16Arr.length === pxCount * 3);
      if (raw16Arr && (raw16Arr.length === pxCount || isRgb3)) {
        const extracted = window.BlotQuant.extractRaw16Channel
          ? window.BlotQuant.extractRaw16Channel(raw16Arr, blot.width, blot.height, quantChannel, isRgb3 ? 3 : 1, polarity)
          : { data: raw16Arr, satData: null };
        let satMaxData = null;
        if (isRgb3 && quantChannel === "luma") {
          satMaxData =
            polarity === "light"
              ? extracted.satData
              : (() => {
                  const mx = new Uint16Array(pxCount);
                  for (let i = 0; i < pxCount; i++) {
                    const o = i * 3;
                    mx[i] = Math.max(raw16Arr[o], raw16Arr[o + 1], raw16Arr[o + 2]);
                  }
                  return mx;
                })();
        }
        unrotatedRaw16Info = {
          data: extracted.data,
          satData: extracted.satData,
          satMaxData,
          width: blot.width,
          height: blot.height,
          whiteIsZero,
        };
        const ceiling = window.BlotQuant.getBitDepthCeiling(bitDepthMode);
        raw16Info = window.BlotQuant.transformRaw16(
          extracted.data,
          blot.width,
          blot.height,
          blot.adj || {},
          polarity,
          ceiling.maxLevel,
          whiteIsZero
        );
        const globalRot = Number(blot.adj?.rotate || 0);
        const rotMod90 = Math.abs(globalRot % 90);
        const needsNearestSatTransform = rotMod90 > 1e-4 && Math.abs(90 - rotMod90) > 1e-4;
        if (extracted.satData) {
          const satTransformed = window.BlotQuant.transformRaw16(
            extracted.satData,
            blot.width,
            blot.height,
            blot.adj || {},
            polarity,
            ceiling.maxLevel,
            whiteIsZero,
            true
          );
          raw16Info.satData = satTransformed.data;
        } else if (needsNearestSatTransform) {
          // 單通道 16-bit 全圖微調旋轉時另備最近鄰版本供飽和偵測，避免雙線性平滑稀釋 65535/4095 過曝像素
          const satTransformed = window.BlotQuant.transformRaw16(
            extracted.data,
            blot.width,
            blot.height,
            blot.adj || {},
            polarity,
            ceiling.maxLevel,
            whiteIsZero,
            true
          );
          raw16Info.satData = satTransformed.data;
        }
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
          effectiveMode,
          quantChannel
        )
      : {
          bgBrightness: 0.5,
          relativeBgBrightness: 0.5,
          raw16Max: 0,
          suspectedBitMode: "",
          suspectedBitClipped: false,
          isDarkBackground: false,
          overflowBitMode: "",
          isColor: false,
        };
    if (!raw16Info && polarityMeta.isColor && !blot.isColor) {
      blot.isColor = true;
    }
    const rollingScale = window.BlotQuant.computeImageRollingScale
      ? window.BlotQuant.computeImageRollingScale(
          raw16Info ? null : unrotatedImg || canvas,
          unrotatedRaw16Info,
          { polarity, bitDepthMode: effectiveMode, channel: quantChannel }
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
        banner.innerHTML = `<span>${escapeHtml(t("analysis.alertBitOverflow", { max: Math.round(alert.raw16Max), curMode, bitLabel }))}</span><button type="button" class="btn-secondary xs" data-switch-bitdepth="${overflowBitMode}">${escapeHtml(t("analysis.alertBitOverflowBtn", { bitLabel }))}</button>`;
        banner.hidden = false;
        return;
      }

      // 處理 12/14-bit 未移位相機原圖（同時支援白底黑帶與黑底白帶冷光／螢光原圖）
      if (suspectedBitMode) {
        const bitLabel = suspectedBitMode === "12bit" ? "12-bit (0–4095)" : "14-bit (0–16383)";
        const curMode = blot.bitDepthMode || "16bit";
        const clipNote = suspectedBitClipped
          ? t("analysis.alertClipNoteSat", { maxVal: suspectedBitMode === "12bit" ? "4095" : "16383" })
          : t("analysis.alertClipNoteAlign");
        const batchBitBtn =
          sameSuspectedBitCount > 1
            ? `<button type="button" class="btn-ghost xs" data-switch-bitdepth-suspected="${suspectedBitMode}">${escapeHtml(t("analysis.alertBatchSuspectBitBtn", { n: sameSuspectedBitCount, mode: suspectedBitMode }))}</button>`
            : "";

        if (isDarkBackground && polarity === "dark") {
          banner.innerHTML = `<span>${escapeHtml(t("analysis.alertBitAndLightPol", { max: Math.round(alert.raw16Max), bitLabel, clipNote }))}</span><span style="display:inline-flex;gap:6px;flex-wrap:wrap;"><button type="button" class="btn-secondary xs" data-switch-bitdepth="${suspectedBitMode}">${escapeHtml(t("analysis.switchToBitBtn", { bitLabel }))}</button><button type="button" class="btn-secondary xs" data-switch-polarity="light">${escapeHtml(t("analysis.switchToLightBtn"))}</button>${batchBitBtn}</span>`;
        } else if (!isDarkBackground && polarity === "light") {
          banner.innerHTML = `<span>${escapeHtml(t("analysis.alertBitAndDarkPol", { bitLabel, curMode }))}</span><span style="display:inline-flex;gap:6px;flex-wrap:wrap;"><button type="button" class="btn-secondary xs" data-switch-bitdepth="${suspectedBitMode}">${escapeHtml(t("analysis.switchToBitBtn", { bitLabel }))}</button><button type="button" class="btn-secondary xs" data-switch-polarity="dark">${escapeHtml(t("analysis.switchToDarkBtn"))}</button>${batchBitBtn}</span>`;
        } else {
          const bgDesc = isDarkBackground ? t("analysis.bgDescDark") : t("analysis.bgDescLight");
          banner.innerHTML = `<span>${escapeHtml(t("analysis.alertBitOnly", { bgDesc, max: Math.round(alert.raw16Max), bitLabel, clipNote, curMode }))}</span><span style="display:inline-flex;gap:6px;flex-wrap:wrap;"><button type="button" class="btn-secondary xs" data-switch-bitdepth="${suspectedBitMode}">${escapeHtml(t("analysis.alertBitOverflowBtn", { bitLabel }))}</button>${batchBitBtn}</span>`;
        }
        banner.hidden = false;
        return;
      }

      let msg = "";
      if (suggestPolarity === "light") {
        msg = isInverted ? t("analysis.alertPolLightInverted") : t("analysis.alertPolLightNormal");
      } else if (suggestPolarity === "dark") {
        msg = isInverted ? t("analysis.alertPolDarkInverted") : t("analysis.alertPolDarkNormal");
      }
      if (msg && suggestPolarity) {
        const btnLabel = suggestPolarity === "light" ? t("analysis.oneClickLightPol") : t("analysis.oneClickDarkPol");
        const samePolSuspected = (grp?.blots || []).filter((b) => getBlotAlertState(b).suggestPolarity === suggestPolarity).length;
        const fixSuspectedBtn =
          samePolSuspected > 1 && samePolSuspected < (grp?.blots?.length || 0)
            ? `<button type="button" class="btn-secondary xs" data-switch-polarity-suspected="${suggestPolarity}">${escapeHtml(t("analysis.fixSuspectPolBtn", { n: samePolSuspected }))}</button>`
            : "";
        const allBtn =
          grp && grp.blots.length > 1
            ? `<button type="button" class="btn-ghost xs" data-switch-polarity-all="${suggestPolarity}">${escapeHtml(t("analysis.applyPolAllBtn", { n: grp.blots.length }))}</button>`
            : "";
        banner.innerHTML = `<span>⚠️ ${escapeHtml(msg)}</span><span style="display:inline-flex;gap:6px;flex-wrap:wrap;"><button type="button" class="btn-secondary xs" data-switch-polarity="${suggestPolarity}">${escapeHtml(btnLabel)}</button>${fixSuspectedBtn}${allBtn}</span>`;
        banner.hidden = false;
      } else if (otherAlertBlots.length > 0) {
        const previewNames = otherAlertBlots
          .slice(0, 3)
          .map((b) => b.name || t("common.untitled"))
          .join(listSep());
        const moreTxt =
          otherAlertBlots.length > 3
            ? t("common.etcCountImages", { n: otherAlertBlots.length })
            : t("common.totalImagesParen", { n: otherAlertBlots.length });
        banner.innerHTML = `<span>${t("analysis.alertOtherBlots", { names: escapeHtml(previewNames), more: escapeHtml(moreTxt) })}</span><button type="button" class="btn-secondary xs" data-fix-group-alerts="1">${escapeHtml(t("analysis.fixOtherBlotsBtn", { n: otherAlertBlots.length }))}</button>`;
        banner.hidden = false;
      } else {
        const globalRot = Number(blot.adj?.rotate || 0);
        const rotMod90 = Math.abs(globalRot % 90);
        const hasFineGlobalRot = rotMod90 >= 0.1 && Math.abs(90 - rotMod90) >= 0.1;
        const hasBoxRot = (blot.stripBoxes || []).some((b) => b && Math.abs(normalizeBoxAngle(b.angle)) >= 0.1);
        if (hasFineGlobalRot && hasBoxRot) {
          banner.innerHTML = `<span>${escapeHtml(t("analysis.alertDoubleRotate", { deg: globalRot.toFixed(1) }))}</span>`;
          banner.hidden = false;
        } else {
          banner.hidden = true;
          banner.innerHTML = "";
        }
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

  function clampUnrotatedStripBox(box) {
    if (!box || Math.abs(normalizeBoxAngle(box.angle)) > 1e-4) return;
    const w = Math.max(0.004, Math.min(1, Number.isFinite(box.w) ? box.w : 0.8));
    const h = Math.max(0.003, Math.min(1, Number.isFinite(box.h) ? box.h : 0.28));
    const x = Math.max(0, Math.min(1 - w, Number.isFinite(box.x) ? box.x : 0));
    const y = Math.max(0, Math.min(1 - h, Number.isFinite(box.y) ? box.y : 0));
    box.w = w;
    box.h = h;
    box.x = x;
    box.y = y;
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
      if (!boxes[i]) missing.push(t("common.box", { label: getBoxLabel(i) }));
    }
    return missing;
  }

  function getMissingBoxCodes(blot, grp) {
    if (!blot || !grp) return [];
    normalizeGroupBoxConfig(grp);
    const boxes = Array.isArray(blot.stripBoxes) ? blot.stripBoxes : [];
    const missing = [];
    for (let i = 0; i < grp.boxCount; i++) {
      if (!boxes[i]) missing.push(getBoxLabel(i));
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
      if (box && box.laneYOffsets) delete box.laneYOffsets;
      for (let i = 0; i < bLanes; i++) {
        const f0 = edges[i];
        const f1 = edges[i + 1];
        const peakWin =
          Array.isArray(box.lanePeakWindows) && box.lanePeakWindows[i] && typeof box.lanePeakWindows[i] === "object"
            ? box.lanePeakWindows[i]
            : null;
        rois.push({
          x: box.x + f0 * box.w,
          y: box.y,
          w: Math.max(0.005, (f1 - f0) * box.w),
          h: box.h,
          peakWindow: peakWin,
          boxIdx: bIdx,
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

  async function recomputeBlotQuant(blot, grpOrLaneCount, quantOpts = null) {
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
        channel: blot.quantChannel || "luma",
        raw16Info: is16BitSource ? raw16Info : null,
        lockedCtxPad:
          quantOpts && Number.isFinite(quantOpts.lockedCtxPad) && quantOpts.lockedCtxPad >= 0
            ? quantOpts.lockedCtxPad
            : null,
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
        const prefix = progressOpts.label || t("toast.recalcQuant");
        const baseDone = Number(progressOpts.offset) || 0;
        const grandTotal = Number(progressOpts.grandTotal) || total;
        showTaskProgress(
          `${prefix} (${baseDone + i + 1} / ${grandTotal})`,
          baseDone + i + 1,
          grandTotal,
          blot.name || t("common.untitledProtein")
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
        <span class="group-item-count">${escapeHtml(t("common.imageCount", { n: g.blots.length }))}</span>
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
    if (titleEl) titleEl.textContent = getViewTitle(viewName);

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
  async function refreshBlotThumbnailForBitDepth(blot) {
    if (!canUseRaw16Preview(blot)) return false;
    if (
      typeof window.BlotQuant.renderRaw16PreviewCanvas !== "function" ||
      typeof window.BlotQuant.createThumbnailDataUrl !== "function"
    ) {
      return false;
    }
    try {
      const raw16 = await ensureRaw16Loaded(blot);
      const rawCh = getBlotRaw16Channels(blot);
      if (!raw16 || !(blot.width > 0) || !(blot.height > 0) || (blot.isColor16 && rawCh !== 3)) return false;
      const mode = blot.bitDepthMode && blot.bitDepthMode !== "8bit" ? blot.bitDepthMode : "16bit";
      const previewCanvas = window.BlotQuant.renderRaw16PreviewCanvas(
        raw16,
        blot.width,
        blot.height,
        mode,
        Boolean(blot.whiteIsZero),
        rawCh
      );
      try {
        const defOri = blot.defaultOrientationAdj;
        const hasOri = Boolean(defOri && (Number(defOri.rotate90 || 0) % 360 !== 0 || defOri.flipH));
        let thumbSource = previewCanvas;
        let oriCanvas = null;
        if (hasOri && typeof window.BlotQuant.renderRawGeometryCanvas === "function") {
          oriCanvas = window.BlotQuant.renderRawGeometryCanvas(previewCanvas, defOri, blot.polarity || "dark");
          thumbSource = oriCanvas;
        }
        try {
          const thumb = window.BlotQuant.createThumbnailDataUrl(thumbSource, 160, 120);
          if (thumb) {
            blot.thumbDataUrl = thumb;
            return true;
          }
        } finally {
          if (oriCanvas) {
            oriCanvas.width = 0;
            oriCanvas.height = 0;
          }
        }
      } finally {
        previewCanvas.width = 0;
        previewCanvas.height = 0;
      }
    } catch {
      // 忽略單張縮圖重繪失敗
    }
    return false;
  }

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
          let thumb = "";
          if (canUseRaw16Preview(b) && b.bitDepthMode && b.bitDepthMode !== "8bit" && b.bitDepthMode !== "16bit") {
            if (await refreshBlotThumbnailForBitDepth(b)) {
              thumb = b.thumbDataUrl;
            }
          }
          if (!thumb) {
            const blob = await getBlotImageBlob(b);
            if (!blob) continue;
            const defOri = b.defaultOrientationAdj;
            const hasOri = Boolean(defOri && (Number(defOri.rotate90 || 0) % 360 !== 0 || defOri.flipH));
            if (hasOri) {
              thumb = await createOrientedThumbFromBlob(blob, defOri, b.polarity || "dark");
              if (thumb) b.thumbDataUrl = thumb;
            } else {
              const loaded = await window.BlotQuant.loadImageFromBlob(blob);
              try {
                thumb = window.BlotQuant.createThumbnailDataUrl(loaded.img, 160, 120);
                if (thumb) b.thumbDataUrl = thumb;
              } finally {
                if (loaded.objectUrl) {
                  try { URL.revokeObjectURL(loaded.objectUrl); } catch {}
                }
                if (loaded.img) {
                  try { loaded.img.src = ""; } catch {}
                }
              }
            }
          }
          if (thumb) {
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
    if (countBadge) countBadge.textContent = t("common.imageCount", { n: grp ? grp.blots.length : 0 });
    if (!grp || !grp.blots.length) {
      listEl.innerHTML = `<div style="text-align:center;color:#94a3b8;font-size:12px;padding:18px 8px;">${escapeHtml(t("analysis.blotListEmpty"))}</div>`;
      return;
    }

    normalizeGroupBoxConfig(grp);
    let needsBackfill = false;
    listEl.innerHTML = grp.blots
      .map((b, idx) => {
        const safeThumb = escapeHtml(sanitizeImageUrl(b.thumbDataUrl || ""));
        if (!safeThumb) needsBackfill = true;
        const thumbHtml = safeThumb
          ? `<img class="blot-thumb" src="${safeThumb}" alt="${escapeHtml(b.name)}" loading="lazy" decoding="async">`
          : `<div class="blot-thumb-placeholder" data-lazy-thumb="${escapeHtml(b.id)}" aria-hidden="true"></div>`;
        ensureBlotRoisMatchLaneCount(b, grp);
        const missingLabels = getMissingBoxLabels(b, grp);
        const missingCodes = getMissingBoxCodes(b, grp);
        let roiTag = "";
        if (missingLabels.length === grp.boxCount) {
          roiTag = `<span class="tag-pill tag-sat" title="${escapeHtml(t("analysis.tagNoRoiTitle"))}">${escapeHtml(t("analysis.tagNoRoi"))}</span>`;
        } else if (missingLabels.length > 0) {
          const shortMissing = missingCodes.join("/");
          roiTag = `<span class="tag-pill tag-sat" title="${escapeHtml(t("analysis.tagMissingBoxTitle", { boxes: missingLabels.join(listSep()) }))}">${escapeHtml(t("analysis.tagMissingBox", { boxes: shortMissing }))}</span>`;
        } else if (b.roiConfirmed === false) {
          roiTag = `<span class="tag-pill tag-sat" title="${escapeHtml(t("analysis.tagPendingRoiTitle"))}">${escapeHtml(t("analysis.tagPendingRoi"))}</span>`;
        }
        const alert = getBlotAlertState(b);
        const imgMissing = isBlotImageMissing(b);
        const raw16Missing = !imgMissing && isBlotRaw16Missing(b);
        let warnTag = "";
        if (imgMissing) {
          warnTag = `<span class="tag-pill tag-sat" title="${escapeHtml(t("analysis.tagMissingImgTitle"))}">${escapeHtml(t("analysis.tagMissingImg"))}</span>`;
        } else if (raw16Missing) {
          warnTag = `<span class="tag-pill tag-sat" title="${escapeHtml(t("analysis.tagMissingRaw16Title"))}">${escapeHtml(t("analysis.tagMissingRaw16"))}</span>`;
        } else if (alert.overflowBitMode) {
          warnTag = `<span class="tag-pill tag-sat" title="${escapeHtml(t("analysis.tagBitClipTitle"))}">${escapeHtml(t("analysis.tagBitClip"))}</span>`;
        } else if (alert.suspectedBitMode) {
          const clipHint = alert.suspectedBitClipped ? t("analysis.tagSuspectBitClipped") : "";
          warnTag = `<span class="tag-pill tag-sat" title="${escapeHtml(t("analysis.tagSuspectBitTitle", { mode: alert.suspectedBitMode, clip: clipHint }))}">${escapeHtml(t("analysis.tagSuspectBit", { mode: alert.suspectedBitMode }))}</span>`;
        } else if (alert.suggestPolarity === "light") {
          warnTag = `<span class="tag-pill tag-sat" title="${escapeHtml(t("analysis.tagSuspectDarkBgTitle"))}">${escapeHtml(t("analysis.tagSuspectDarkBg"))}</span>`;
        } else if (alert.suggestPolarity === "dark") {
          warnTag = `<span class="tag-pill tag-sat" title="${escapeHtml(t("analysis.tagSuspectLightBgTitle"))}">${escapeHtml(t("analysis.tagSuspectLightBg"))}</span>`;
        }
        return `
        <div class="blot-item ${b.id === activeBlot?.id ? "is-active" : ""}" data-blot-id="${escapeHtml(b.id)}">
          ${thumbHtml}
          <div class="blot-item-info">
            <div class="blot-item-name">${escapeHtml(b.name)}</div>
            <div class="blot-item-tags">
              <span class="tag-pill ${getBlotRoleTagClass(b.role)}">${escapeHtml(getBlotRoleLabel(b.role, b.role === "reference"))}</span>
              ${formatMwLabel(b.mw) ? `<span class="tag-mw">${escapeHtml(formatMwLabel(b.mw))}</span>` : ""}
              ${roiTag}
              ${warnTag}
            </div>
          </div>
          <div class="blot-item-actions">
            <button type="button" class="btn-ghost xs" data-move-analysis-blot="${idx}" data-dir="-1" title="${escapeHtml(t("common.moveUp"))}" ${idx === 0 ? "disabled" : ""}>↑</button>
            <button type="button" class="btn-ghost xs" data-clone-blot="${escapeHtml(b.id)}" title="${escapeHtml(t("analysis.cloneBlotTitle"))}">⧉</button>
            <button type="button" class="btn-ghost xs" data-move-analysis-blot="${idx}" data-dir="1" title="${escapeHtml(t("common.moveDown"))}" ${idx === grp.blots.length - 1 ? "disabled" : ""}>↓</button>
            <button type="button" class="btn-ghost xs danger" data-delete-blot="${escapeHtml(b.id)}" title="${escapeHtml(t("analysis.deleteBlotTitle"))}">✕</button>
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
      if (titleEl) titleEl.textContent = t("analysis.boxAngleTitle");
      const accent = getBoxAccent(0, 1, blot?.role || "target");
      inputsWrap.innerHTML = `
        <div class="box-lane-pill is-drawn">
          <span class="box-lane-dot" style="background:${accent.stroke}"></span>
          <span>${escapeHtml(t("common.measureBox"))}</span>
          <label class="box-angle-wrap" title="${escapeHtml(t("analysis.boxAngleWrapTitle"))}">
            <span class="box-angle-icon">↻</span>
            <input type="number" class="box-angle-input" min="-90" max="90" step="0.1" value="${ang0}" data-box-angle-idx="0" aria-label="${escapeHtml(t("analysis.boxAngleAria"))}">
            <span>°</span>
          </label>
          <button type="button" class="box-lane-clear-btn" data-reset-box-angle="0" title="${escapeHtml(t("analysis.resetAngleTitle"))}">${escapeHtml(t("analysis.resetAngleBtn"))}</button>
        </div>`;
      statusEl.textContent = t("analysis.resetAngleHint");
      return;
    }

    bar.hidden = false;
    if (titleEl) titleEl.textContent = t("analysis.boxSettingsTitle");
    const maxForOne = Math.max(1, grp.laneCount - (grp.boxCount - 1));

    inputsWrap.innerHTML = grp.boxLaneCounts
      .map((cnt, i) => {
        const label = getBoxLabel(i);
        const accent = getBoxAccent(i, grp.boxCount, blot?.role || "target");
        const box = boxes[i];
        const isDrawn = Boolean(box);
        const ang = isDrawn ? normalizeBoxAngle(box.angle) : 0;
        const angleCtrl = isDrawn
          ? `<label class="box-angle-wrap ${Math.abs(ang) > 0 ? "is-tilted" : ""}" title="${escapeHtml(t("analysis.multiBoxAngleTitle", { label }))}">
              <span class="box-angle-icon">↻</span>
              <input type="number" class="box-angle-input" min="-90" max="90" step="0.1" value="${ang}" data-box-angle-idx="${i}" aria-label="${escapeHtml(t("analysis.multiBoxAngleAria", { label }))}">
              <span>°</span>
            </label>`
          : "";
        const clearBtn = isDrawn
          ? `<button type="button" class="box-lane-clear-btn" data-clear-single-box="${i}" title="${escapeHtml(t("analysis.clearBoxTitle", { label }))}">✕</button>`
          : "";
        return `
        <div class="box-lane-pill ${isDrawn ? "is-drawn" : ""}">
          <span class="box-lane-dot" style="background:${accent.stroke}"></span>
          <span>${escapeHtml(t("common.box", { label }))}</span>
          <input type="number" min="1" max="${maxForOne}" value="${cnt}" data-box-lane-idx="${i}" aria-label="${escapeHtml(t("analysis.boxLaneCountAria", { label }))}">
          <span>${escapeHtml(t("analysis.laneUnit"))}</span>
          ${angleCtrl}
          ${clearBtn}
        </div>`;
      })
      .join("");

    if (!blot) {
      statusEl.textContent = t("analysis.boxStatusTotal", { lanes: grp.laneCount, boxes: grp.boxCount });
    } else {
      const drawnCount = boxes.filter(Boolean).length;
      const nextEmpty = boxes.findIndex((b) => !b);
      if (nextEmpty === -1) {
        statusEl.textContent = t("analysis.boxStatusDone", { boxes: grp.boxCount, lanes: grp.laneCount });
      } else {
        statusEl.textContent = t("analysis.boxStatusNext", {
          drawn: drawnCount,
          boxes: grp.boxCount,
          label: getBoxLabel(nextEmpty),
          cnt: grp.boxLaneCounts[nextEmpty],
        });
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
    const isColorSource = Boolean(
      blot &&
        (blot.isColor ||
          (blot.isColor16 && getBlotRaw16Channels(blot) === 3) ||
          (blot.quantChannel && blot.quantChannel !== "luma"))
    );
    const quantChannelWrap = document.getElementById("quantChannelWrap");
    const quantChannelSel = document.getElementById("quantChannelSelect");
    if (quantChannelWrap) quantChannelWrap.style.display = isColorSource ? "inline-flex" : "none";
    const allowedChannels = ["luma", "r", "g", "b"];
    if (quantChannelSel) {
      quantChannelSel.value =
        blot && allowedChannels.includes(blot.quantChannel) ? blot.quantChannel : "luma";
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
      flipHBtn.title = flipH ? t("analysis.flipHActiveTitle") : t("analysis.flipHTitle");
    }

    [
      "blotNameInput",
      "blotRoleSelect",
      "blotMwInput",
      "bandPolaritySelect",
      "bitDepthModeSelect",
      "quantChannelSelect",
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
      "autoDetectDividersBtn",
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
    renderTpnGuideBanner(blot);
  }

  function renderTpnGuideBanner(blot) {
    const banner = document.getElementById("tpnGuideBanner");
    if (!banner) return;
    if (!blot || blot.role !== "total_protein") {
      banner.hidden = true;
      banner.innerHTML = "";
      return;
    }
    const isColor = Boolean(blot.isColor || (blot.isColor16 && getBlotRaw16Channels(blot) === 3));
    const showGreenBtn = isColor && blot.quantChannel !== "g";
    const showRollingBtn = (blot.bgMode || "profile_baseline") !== "rolling_ball";
    banner.innerHTML = `
      <span>${t("analysis.tpnBannerHtml")}</span>
      <span class="tpn-guide-actions">
        <button type="button" class="btn-secondary xs" data-tpn-expand-roi="1" title="${escapeHtml(t("analysis.tpnExpandTitle"))}">${escapeHtml(t("analysis.tpnExpandBtn"))}</button>
        ${showRollingBtn ? `<button type="button" class="btn-secondary xs" data-tpn-rolling-bg="1" title="${escapeHtml(t("analysis.tpnRollingTitle"))}">${escapeHtml(t("analysis.tpnRollingBtn"))}</button>` : ""}
        ${showGreenBtn ? `<button type="button" class="btn-secondary xs" data-tpn-green-ch="1" title="${escapeHtml(t("analysis.tpnGreenTitle"))}">${escapeHtml(t("analysis.tpnGreenBtn"))}</button>` : ""}
      </span>
    `;
    banner.hidden = false;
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
    const padX = pw / 2 + 2;
    const padY = ph / 2 + 2;
    const overflowOf = (pt) =>
      Math.max(0, padX - pt.pxX) +
      Math.max(0, pt.pxX - (layout.canvasW - padX)) +
      Math.max(0, padY - pt.pxY) +
      Math.max(0, pt.pxY - (layout.canvasH - padY));
    const aboveCenterPt = boxLocalToCanvasPt(dx, -ph / 2 - 6, g);
    const belowCenterPt = boxLocalToCanvasPt(dx, g.bh + 6 + ph / 2, g);
    const aboveOver = overflowOf(aboveCenterPt);
    const belowOver = overflowOf(belowCenterPt);
    const isBelow = aboveOver > 0 && belowOver < aboveOver;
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
    const half = size / 2;
    const pad = half + 2;
    const overflowOf = (pt) =>
      Math.max(0, pad - pt.pxX) +
      Math.max(0, pt.pxX - (layout.canvasW - pad)) +
      Math.max(0, pad - pt.pxY) +
      Math.max(0, pt.pxY - (layout.canvasH - pad));
    const divs = box.dividers || [];
    const lastDivX = divs.length ? divs[divs.length - 1] * g.bw : -Infinity;
    const abovePt = boxLocalToCanvasPt(g.bw - half, -size - 6 + half, g);
    const belowPt = boxLocalToCanvasPt(g.bw - half, g.bh + 6 + half, g);
    const aboveOver = overflowOf(abovePt);
    const belowOver = overflowOf(belowPt);
    const clearsDivider = g.bw - size - (lastDivX + 14) >= 2;
    let x = g.bw - size;
    let y;
    if (clearsDivider && aboveOver === 0) {
      y = -size - 6;
    } else if (belowOver === 0 || belowOver < aboveOver) {
      y = g.bh + 6;
    } else {
      y = -size - 6;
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
      showToast(t("toast.imgDecodeFail", { name: blot.name || t("common.untitled") }));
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
    const boxes = Array.isArray(blot.stripBoxes) ? blot.stripBoxes : [];
    const boxCount = grp.boxCount;
    // 於圖片四周預留深色安全邊距；若有大角度旋轉框靠近邊緣則自動擴張邊距（拖曳期間凍結邊距避免游標抖動）
    let padLeft = 36;
    let padRight = 36;
    let padTop = 32;
    let padBot = 28;
    if (dragState && canvasLayout.imgW === imgW && canvasLayout.imgH === imgH && canvasLayout.canvasW > imgW) {
      padLeft = canvasLayout.imgX;
      padTop = canvasLayout.imgY;
      padRight = Math.max(36, canvasLayout.canvasW - imgW - padLeft);
      padBot = Math.max(28, canvasLayout.canvasH - imgH - padTop);
    } else {
      const MAX_EXTRA_PAD = 160;
      const baseLayout = { imgX: 0, imgY: 0, imgW, imgH, canvasW: imgW, canvasH: imgH };
      for (let bIdx = 0; bIdx < boxCount; bIdx++) {
        const box = boxes[bIdx];
        if (!box || Math.abs(normalizeBoxAngle(box.angle)) < 1e-4) continue;
        const g = getBoxPixelGeom(box, baseLayout);
        // 檢查旋轉後外框四角與旋轉把手、分隔線按鈕之涵蓋範圍
        const probePts = [
          boxLocalToCanvasPt(-34, -26, g),
          boxLocalToCanvasPt(g.bw + 34, -26, g),
          boxLocalToCanvasPt(-34, g.bh + 26, g),
          boxLocalToCanvasPt(g.bw + 34, g.bh + 26, g),
        ];
        for (const p of probePts) {
          if (p.pxX < -padLeft) padLeft = Math.min(MAX_EXTRA_PAD, Math.ceil(-p.pxX));
          if (p.pxX > imgW + padRight) padRight = Math.min(MAX_EXTRA_PAD, Math.ceil(p.pxX - imgW));
          if (p.pxY < -padTop) padTop = Math.min(MAX_EXTRA_PAD, Math.ceil(-p.pxY));
          if (p.pxY > imgH + padBot) padBot = Math.min(MAX_EXTRA_PAD, Math.ceil(p.pxY - imgH));
        }
      }
    }
    const cw = imgW + padLeft + padRight;
    const ch = imgH + padTop + padBot;
    canvasLayout = { imgX: padLeft, imgY: padTop, imgW, imgH, canvasW: cw, canvasH: ch };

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
    ctx.drawImage(adjCanvas, padLeft, padTop, imgW, imgH);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
    ctx.lineWidth = 1;
    ctx.strokeRect(padLeft - 0.5, padTop - 0.5, imgW + 1, imgH + 1);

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

      // 2. 內部泳道垂直分隔線與波峰層級（Band-level）單道定量區間導引線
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
      if (Array.isArray(box.lanePeakWindows) && box.lanePeakWindows.some(Boolean)) {
        ctx.save();
        for (let i = 0; i < edges.length - 1; i++) {
          const pw = box.lanePeakWindows[i];
          if (!pw || !Number.isFinite(pw.startFrac) || !Number.isFinite(pw.endFrac)) continue;
          const cellX = edges[i] * bw;
          const cellW = (edges[i + 1] - edges[i]) * bw;
          const yTop = pw.startFrac * bh;
          const yBot = pw.endFrac * bh;
          const segH = Math.max(2, yBot - yTop);
          ctx.fillStyle = "rgba(13, 148, 136, 0.16)";
          ctx.fillRect(cellX + 1.5, yTop, Math.max(1, cellW - 3), segH);
          ctx.strokeStyle = "#f59e0b";
          ctx.lineWidth = 1.6;
          ctx.setLineDash([3, 2]);
          ctx.strokeRect(cellX + 1.5, yTop, Math.max(1, cellW - 3), segH);
        }
        ctx.restore();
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
          ? t("analysis.canvasGuideSingle")
          : drawnCount === 0
            ? t("analysis.canvasGuideMultiFirst", { label: getBoxLabel(nextEmpty), cnt: grp.boxLaneCounts[nextEmpty], total: boxCount })
            : t("analysis.canvasGuideMultiNext", { drawn: drawnCount, total: boxCount, label: getBoxLabel(nextEmpty), cnt: grp.boxLaneCounts[nextEmpty] });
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
      `<button type="button" class="pair-id-option pair-id-option-clear" role="option" data-pair-val="">${escapeHtml(t("common.clear"))}</button>`;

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
    const sampleToggleEl = document.getElementById("enableSampleIdCheck");
    if (sampleToggleEl) sampleToggleEl.checked = Boolean(grp.enableSampleId);

    while (grp.lanes.length < grp.laneCount) {
      // 新泳道繼承最後一道的分組，避免憑空產生「Group」假分組
      const lastGroup = grp.lanes.length ? grp.lanes[grp.lanes.length - 1].group : "Control";
      grp.lanes.push({ name: `S${grp.lanes.length + 1}`, group: lastGroup || "Control", pairId: "" });
    }
    if (grp.lanes.length > grp.laneCount) {
      grp.lanes = grp.lanes.slice(0, grp.laneCount);
    }

    const showPairInput = Boolean(grp.enablePairId);
    const showSampleInput = Boolean(grp.enableSampleId);
    const activeBlot = getActiveBlot();
    grid.innerHTML = grp.lanes
      .map((lane, idx) => {
        let boxBadge = "";
        if (grp.boxCount > 1) {
          const { boxIdx } = getLaneBoxIndex(grp.boxLaneCounts, idx);
          const accent = getBoxAccent(boxIdx, grp.boxCount, activeBlot?.role || "target");
          boxBadge = `<span class="lane-box-badge" style="background:${accent.stroke}">${escapeHtml(t("common.boxShort", { label: getBoxLabel(boxIdx) }))}</span>`;
        }
        const pairInputHtml = showPairInput
          ? `
        <div class="pair-id-combo">
          <input type="text" value="${escapeHtml(lane.pairId || "")}" data-lane-idx="${idx}" data-lane-field="pairId" placeholder="${escapeHtml(t("quant.pairPlaceholder"))}" autocomplete="off">
          <button type="button" class="pair-id-arrow" data-pair-dropdown-idx="${idx}" title="${escapeHtml(t("quant.pairDropTitle"))}" aria-label="${escapeHtml(t("quant.pairDropAria", { n: idx + 1 }))}" aria-haspopup="listbox" aria-expanded="false">▾</button>
        </div>`
          : "";
        const sampleInputHtml = showSampleInput
          ? `<input type="text" value="${escapeHtml(lane.sampleId || "")}" data-lane-idx="${idx}" data-lane-field="sampleId" placeholder="${escapeHtml(t("quant.samplePlaceholder"))}" title="${escapeHtml(t("quant.sampleTitle"))}" autocomplete="off">`
          : "";
        return `
      <div class="lane-meta-cell">
        <div class="lane-meta-head">
          <span>${escapeHtml(t("common.laneN", { n: idx + 1 }))}</span>
          ${boxBadge}
        </div>
        <input type="text" value="${escapeHtml(lane.name)}" data-lane-idx="${idx}" data-lane-field="name" placeholder="${escapeHtml(t("quant.laneNamePlaceholder"))}">
        <input type="text" value="${escapeHtml(lane.group)}" data-lane-idx="${idx}" data-lane-field="group" placeholder="${escapeHtml(t("quant.laneGroupPlaceholder"))}">
        ${pairInputHtml}
        ${sampleInputHtml}
      </div>`;
      })
      .join("");
  }

  function renderQuantSelectors() {
    const grp = getActiveGroup();
    if (!grp) return;

    const refSel = document.getElementById("refBlotSelect");
    const refs = grp.blots.filter((b) => isNormalizationRole(b.role));

    // 若原內參／總蛋白基準已被刪除則清空；僅在未手動選「不除基準」時自動帶入第一張內參或總蛋白
    if (grp.refBlotId && !grp.blots.some((b) => b.id === grp.refBlotId)) {
      grp.refBlotId = "";
    }
    if (!grp.refBlotId && !grp.refManualNone && refs.length) {
      grp.refBlotId = refs[0].id;
    }

    refSel.innerHTML =
      `<option value="">${escapeHtml(t("quant.noRefOpt"))}</option>` +
      grp.blots
        .map((b) => {
          const suffix =
            b.role === "total_protein" ? t("quant.refTpnSuffix") : b.role === "reference" ? t("quant.refHkpSuffix") : "";
          return `<option value="${escapeHtml(b.id)}" ${b.id === grp.refBlotId ? "selected" : ""}>${escapeHtml(b.name)}${escapeHtml(suffix)}</option>`;
        })
        .join("");

    const ctrlSel = document.getElementById("controlGroupSelect");
    const uniqueGroups = [...new Set(grp.lanes.map((l) => (l.group || "").trim() || "未分組"))];
    if (!grp.controlGroup || !uniqueGroups.includes(grp.controlGroup)) {
      grp.controlGroup = uniqueGroups[0] || "";
    }
    ctrlSel.innerHTML = uniqueGroups.length
      ? uniqueGroups
          .map((g) => `<option value="${escapeHtml(g)}" ${g === grp.controlGroup ? "selected" : ""}>${escapeHtml(dispGroup(g))}</option>`)
          .join("")
      : `<option value="">${escapeHtml(t("quant.noGroupOpt"))}</option>`;
  }

  function computeGroupMetrics(grp) {
    const refBlot = grp.blots.find((b) => b.id === grp.refBlotId) || null;
    const isTpnRef = Boolean(refBlot && refBlot.role === "total_protein");
    const refQListAll = refBlot?.quant || [];
    const validRefNets = [];
    if (isTpnRef) {
      for (let i = 0; i < grp.laneCount; i++) {
        const rq = refQListAll[i];
        const ok = Boolean(rq) && (rq.area == null || rq.area > 0) && Number.isFinite(rq.netIntDen) && rq.netIntDen > 0;
        if (ok) validRefNets.push(rq.netIntDen);
      }
    }
    const tpnMaxNet = validRefNets.length ? Math.max(...validRefNets) : 0;
    const tpnMeanNet = validRefNets.length ? validRefNets.reduce((s, v) => s + v, 0) / validRefNets.length : 0;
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
        const area = hasQ && Number.isFinite(q.area) ? q.area : null;
        const roiW = hasQ && Number.isFinite(q.roiW) ? q.roiW : null;
        const bgMean = q.bgMean ?? 0;
        const satPixels = q.saturatedPixels ?? 0;
        const satPct = q.saturatedPct ?? 0;
        const clippedPct = q.clippedPct ?? 0;
        const outOfBoundsWarning = Boolean((hasQ || isTotalOob) && q.outOfBoundsWarning);
        const zeroNetWarning = Boolean(hasQ && q.zeroNetWarning);
        const refQ = refBlot ? refQList[i] : null;
        const refValid = Boolean(refQ) && (refQ.area == null || refQ.area > 0) && Number.isFinite(refQ.netIntDen);
        const refNet = refValid ? refQ.netIntDen : 0;
        const lnf = isTpnRef && refNet > 0 && tpnMaxNet > 0 ? refNet / tpnMaxNet : null;
        const tpnPctOfMean = isTpnRef && refNet > 0 && tpnMeanNet > 0 ? (refNet / tpnMeanNet) * 100 : null;
        const tpnNormVol = !isSelfRef && hasQ && lnf != null && lnf > 0 ? net / lnf : null;
        const ratio = !hasQ || isSelfRef ? null : refBlot ? (refNet > 0 ? net / refNet : null) : net;
        ratios.push({
          laneIdx: i,
          net,
          raw,
          area,
          roiW,
          bgMean,
          satPixels,
          satPct,
          clippedPct,
          outOfBoundsWarning,
          isTotalOob,
          zeroNetWarning,
          ratio,
          lnf,
          tpnPctOfMean,
          tpnNormVol,
        });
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
          protein: (blot.name || "").trim() || t("common.untitledProtein"),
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
          quantChannel: ["r", "g", "b"].includes(blot.quantChannel) ? blot.quantChannel : "luma",
          isColor: Boolean(blot.isColor || blot.isColor16),
          laneIdx: r.laneIdx,
          laneName: (grp.lanes[r.laneIdx]?.name || `L${r.laneIdx + 1}`).trim(),
          group: (grp.lanes[r.laneIdx]?.group || "未分組").trim() || "未分組",
          pairId: (grp.lanes[r.laneIdx]?.pairId || "").trim(),
          sampleId: (grp.lanes[r.laneIdx]?.sampleId || "").trim(),
          area: r.area,
          roiW: r.roiW,
          rawIntDen: r.raw,
          bgMean: r.bgMean,
          netIntDen: r.net,
          satPixels: r.satPixels,
          satPct: r.satPct,
          clippedPct: r.clippedPct,
          outOfBoundsWarning: r.outOfBoundsWarning,
          isTotalOob: r.isTotalOob,
          zeroNetWarning: r.zeroNetWarning,
          rollingSlopeWarning: Boolean(laneQuant?.rollingSlopeWarning) && !laneQuant?.hasPeakWindow,
          rollVsLinearPct: laneQuant?.rollVsLinearPct ?? null,          hasPeakWindow: Boolean(laneQuant?.hasPeakWindow),
          hasCustomBaseline: Boolean(laneQuant?.hasCustomBaseline),
          peakBaselineMode: laneQuant?.peakBaselineMode || null,
          isTpnRef,
          lnf: r.lnf,
          tpnPctOfMean: r.tpnPctOfMean,
          tpnNormVol: r.tpnNormVol,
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
      body.innerHTML = `<tr><td style="text-align:center;color:#94a3b8;padding:24px;">${escapeHtml(t("quant.tableEmpty"))}</td></tr>`;
      return;
    }

    const showPairCol = Boolean(grp.enablePairId);
    const showSampleCol = Boolean(grp.enableSampleId);
    const refBlotObj = grp.refBlotId ? grp.blots.find((b) => b.id === grp.refBlotId) || null : null;
    const isTpnRef = Boolean(refBlotObj && refBlotObj.role === "total_protein");
    head.innerHTML = `
      <tr>
        <th>${escapeHtml(t("quant.thProtein"))}</th>
        <th>${escapeHtml(t("quant.thRole"))}</th>
        <th>${escapeHtml(t("quant.thLane"))}</th>
        <th>${escapeHtml(t("quant.thGroup"))}</th>
        ${showPairCol ? `<th>${escapeHtml(t("quant.thPairId"))}</th>` : ""}
        ${showSampleCol ? `<th title="${escapeHtml(t("quant.thSampleIdTitle"))}">${escapeHtml(t("quant.thSampleId"))}</th>` : ""}
        <th class="num-cell" title="${escapeHtml(t("quant.thAreaTitle"))}">${escapeHtml(t("quant.thArea"))}</th>
        <th class="num-cell">${escapeHtml(t("quant.thRawVol"))}</th>
        <th class="num-cell">${escapeHtml(t("quant.thAdjVol"))}</th>
        <th>${escapeHtml(t("quant.thStatus"))}</th>
        <th class="num-cell">${escapeHtml(isTpnRef ? t("quant.thRatioTpn") : t("quant.thRatioHkp"))}</th>
        <th class="num-cell">${escapeHtml(t("quant.thNorm"))}</th>
      </tr>`;

    const rows = computeGroupMetrics(grp);
    const tpnQcBanner = document.getElementById("tpnQcBanner");
    if (tpnQcBanner) {
      if (isTpnRef && refBlotObj) {
        const refVals = (refBlotObj.quant || [])
          .filter((q) => q && (q.area == null || q.area > 0) && Number.isFinite(q.netIntDen) && q.netIntDen > 0)
          .map((q) => q.netIntDen);
        if (refVals.length >= 2) {
          const meanV = refVals.reduce((s, v) => s + v, 0) / refVals.length;
          const sdV = Math.sqrt(refVals.reduce((s, v) => s + (v - meanV) ** 2, 0) / (refVals.length - 1));
          const cvPct = meanV > 0 ? (sdV / meanV) * 100 : 0;
          const maxV = Math.max(...refVals);
          const minLnf = maxV > 0 ? Math.min(...refVals) / maxV : 0;
          const maxDevPct = meanV > 0 ? Math.max(...refVals.map((v) => Math.abs((v - meanV) / meanV) * 100)) : 0;
          const isWarn = cvPct > 15 || maxDevPct > 25;
          tpnQcBanner.classList.toggle("is-warn", isWarn);
          const tpnName = escapeHtml(refBlotObj.name || t("common.roleTpn"));
          tpnQcBanner.innerHTML = `
            <span>${isWarn ? "⚠️" : "🧬"} ${t("quant.tpnQcEnabled", { name: tpnName })}</span>
            <span>${t("quant.tpnQcValidLanes", { valid: refVals.length, total: grp.laneCount })}</span>
            <span>${isWarn ? t("quant.tpnQcCvWarn", { cv: cvPct.toFixed(1) }) : t("quant.tpnQcCvOk", { cv: cvPct.toFixed(1) })}</span>
            <span>${t("quant.tpnQcLnf", { min: minLnf.toFixed(3) })}</span>
          `;
          tpnQcBanner.hidden = false;
        } else {
          tpnQcBanner.classList.add("is-warn");
          tpnQcBanner.innerHTML = `<span>${t("quant.tpnQcIncomplete", { name: escapeHtml(refBlotObj.name || t("common.roleTpn")) })}</span>`;
          tpnQcBanner.hidden = false;
        }
      } else {
        tpnQcBanner.hidden = true;
        tpnQcBanner.innerHTML = "";
      }
    }
    const bitWarnBox = document.getElementById("quantBitDepthWarnBox");
    if (bitWarnBox) {
      const bitWarns = [];
      const refBlot = grp.refBlotId ? grp.blots.find((b) => b.id === grp.refBlotId) || null : null;
      const quantBlots = (grp.blots || []).filter((b) => Array.isArray(b.quant) && b.quant.some((q) => q && Number.isFinite(q.netIntDen)));
      if (refBlot && Array.isArray(refBlot.quant) && refBlot.quant.some((q) => q && Number.isFinite(q.netIntDen))) {
        const refBits = getBlotEffectiveBitDepth(refBlot);
        const mismatchedTargets = quantBlots.filter((b) => b.id !== refBlot.id && getBlotEffectiveBitDepth(b) !== refBits);
        if (mismatchedTargets.length) {
          const names = mismatchedTargets.map((b) => `${b.name || t("common.untitledProtein")} (${getBlotEffectiveBitDepth(b)}-bit)`).join(listSep());
          bitWarns.push(
            t("quant.warnTargetRefBits", {
              refName: refBlot.name || t("common.untitledProtein"),
              refBits,
              names,
            })
          );
        }
      } else if (quantBlots.length > 1) {
        const bitSet = new Set(quantBlots.map((b) => getBlotEffectiveBitDepth(b)));
        if (bitSet.size > 1) {
          bitWarns.push(
            t("quant.warnMixedBits", {
              bits: [...bitSet].sort((a, b) => a - b).map((v) => `${v}-bit`).join(" / "),
            })
          );
        }
      }
      const unequalWidthBlots = [];
      for (const b of grp.blots || []) {
        if (!Array.isArray(b.quant) || b.quant.length < 2) continue;
        const widths = [];
        for (let i = 0; i < grp.laneCount; i++) {
          const q = b.quant[i];
          if (q && (q.area == null || q.area > 0) && Number.isFinite(q.roiW) && q.roiW > 0) {
            widths.push(q.roiW);
          }
        }
        if (widths.length >= 2) {
          const minW = Math.min(...widths);
          const maxW = Math.max(...widths);
          if (minW > 0 && (maxW - minW) / minW > 0.2) {
            const diffPct = Math.round(((maxW - minW) / minW) * 100);
            unequalWidthBlots.push(
              t("quant.warnUnequalWidthItem", { name: b.name || t("common.untitledProtein"), min: minW, max: maxW, pct: diffPct })
            );
          }
        }
      }
      if (unequalWidthBlots.length) {
        bitWarns.push(t("quant.warnUnequalWidth", { blots: unequalWidthBlots.join(listSep()) }));
      }
      if (bitWarns.length) {
        bitWarnBox.innerHTML = bitWarns.map((w) => `<div class="stats-warn-item">⚠️ ${escapeHtml(w)}</div>`).join("");
        bitWarnBox.hidden = false;
      } else {
        bitWarnBox.innerHTML = "";
        bitWarnBox.hidden = true;
      }
    }
    body.innerHTML = rows
      .map((r) => {
        const hasData = r.netIntDen != null;
        const isSat = hasData && r.satPixels >= 3 && r.satPct >= 0.5;
        const isZeroNet = hasData && r.zeroNetWarning;
        const isOob = hasData && r.outOfBoundsWarning;
        let satBadge;
        if (!hasData) {
          satBadge = r.isTotalOob
            ? `<span class="tag-pill tag-sat" title="${escapeHtml(t("quant.badgeTotalOobTitle"))}">${escapeHtml(t("quant.badgeTotalOob"))}</span>`
            : `<span style="color:#94a3b8;">—</span>`;
        } else {
          const badges = [];
          if (isSat) {
            badges.push(`<span class="tag-pill tag-sat" title="${escapeHtml(t("quant.badgeSatTitle", { px: r.satPixels, pct: r.satPct.toFixed(1) }))}">${escapeHtml(t("quant.badgeSat", { pct: r.satPct.toFixed(1) }))}</span>`);
          }
          if (isZeroNet) {
            badges.push(`<span class="tag-pill tag-sat" title="${escapeHtml(t("quant.badgeZeroNetTitle"))}">${escapeHtml(t("quant.badgeZeroNet"))}</span>`);
          }
          if (r.rollingSlopeWarning) {
            const pctTxt = r.rollVsLinearPct != null ? `${r.rollVsLinearPct > 0 ? "+" : ""}${r.rollVsLinearPct.toFixed(0)}%` : "";
            badges.push(`<span class="tag-pill tag-sat" title="${escapeHtml(t("quant.badgeRollSlopeTitle", { pct: pctTxt }))}">${escapeHtml(t("quant.badgeRollSlope", { pct: pctTxt }))}</span>`);
          }
          if (isOob) {
            badges.push(`<span class="tag-pill tag-sat" title="${escapeHtml(t("quant.badgeOobTitle", { pct: r.clippedPct.toFixed(1) }))}">${escapeHtml(t("quant.badgeOob", { pct: r.clippedPct.toFixed(0) }))}</span>`);
          }
          if (r.hasPeakWindow) {
            const pkTitle = r.hasCustomBaseline
              ? t("quant.badgePeakCustomTitle")
              : r.peakBaselineMode === "blot_bg"
                ? t("quant.badgePeakBlotBgTitle")
                : t("quant.badgePeakValleyTitle");
            badges.push(`<span class="tag-pill" style="background:#fef3c7;color:#b45309;" title="${escapeHtml(pkTitle)}">${escapeHtml(r.hasCustomBaseline ? t("quant.badgePeakCustom") : t("quant.badgePeakWindow"))}</span>`);
          }
          satBadge = badges.length ? badges.join(" ") : `<span class="tag-pill tag-ok">${escapeHtml(t("common.normal"))}</span>`;
        }
        const depthBadge = r.native16Bit
          ? ` <span class="tag-pill tag-ref">${escapeHtml(t("quant.badgeBitRaw", { bits: r.bitDepth }))}</span>`
          : ' <span class="tag-pill" style="background:#f1f5f9;color:#475569;">8-bit</span>';
        const channelBadge =
          r.quantChannel === "r"
            ? ` <span class="tag-pill" style="background:#fee2e2;color:#b91c1c;" title="${escapeHtml(t("quant.badgeChRTitle"))}">${escapeHtml(t("common.channelR"))}</span>`
            : r.quantChannel === "g"
              ? ` <span class="tag-pill" style="background:#dcfce7;color:#15803d;" title="${escapeHtml(t("quant.badgeChGTitle"))}">${escapeHtml(t("common.channelG"))}</span>`
              : r.quantChannel === "b"
                ? ` <span class="tag-pill" style="background:#dbeafe;color:#1d4ed8;" title="${escapeHtml(t("quant.badgeChBTitle"))}">${escapeHtml(t("common.channelB"))}</span>`
                : "";
        const roiBadge = !r.roiConfirmed
          ? ` <span class="tag-pill tag-sat" title="${escapeHtml(t("quant.badgePendingRoiTitle"))}">${escapeHtml(t("analysis.tagPendingRoi"))}</span>`
          : "";
        const ratioCell = r.isSelfRef
          ? r.isTpnRef && r.lnf != null
            ? `<span style="color:#6d28d9;font-weight:600;" title="${escapeHtml(t("quant.lnfTitle"))}">LNF ${r.lnf.toFixed(3)}</span>`
            : `<span style="color:#94a3b8;" title="${escapeHtml(t("quant.selfRefTitle"))}">${escapeHtml(t("quant.selfRefDash"))}</span>`
          : r.ratio != null
            ? `<span title="${r.isTpnRef && r.lnf != null ? escapeHtml(t("quant.tpnNormTitle", { lnf: r.lnf.toFixed(3), vol: Math.round(r.tpnNormVol || 0).toLocaleString() })) : ""}">${formatRatioNumber(r.ratio)}</span>`
            : "—";
        const normCell = r.isSelfRef
          ? r.isTpnRef && r.tpnPctOfMean != null
            ? `<span style="color:${Math.abs(r.tpnPctOfMean - 100) > 25 ? "#b45309" : "#475569"};" title="${escapeHtml(t("quant.tpnLoadTitle"))}">${escapeHtml(t("quant.tpnLoad", { pct: r.tpnPctOfMean.toFixed(0) }))}</span>`
            : `<span style="color:#94a3b8;" title="${escapeHtml(t("quant.selfRefNormTitle"))}">—</span>`
          : `<b>${r.normalized != null ? r.normalized.toFixed(3) : "—"}</b>`;
        return `
      <tr>
        <td><b>${escapeHtml(r.protein)}</b>${depthBadge}${channelBadge}${roiBadge}</td>
        <td><span class="tag-pill ${getBlotRoleTagClass(r.role)}">${escapeHtml(getBlotRoleLabel(r.role, true))}</span></td>
        <td>${escapeHtml(r.laneName)}</td>
        <td>${escapeHtml(dispGroup(r.group))}</td>
        ${showPairCol ? `<td>${r.pairId ? escapeHtml(r.pairId) : `<span style="color:#94a3b8;">—</span>`}</td>` : ""}
        ${showSampleCol ? `<td>${r.sampleId ? escapeHtml(r.sampleId) : `<span style="color:#94a3b8;">—</span>`}</td>` : ""}
        <td class="num-cell">${r.area != null ? r.area.toLocaleString() : "—"}</td>
        <td class="num-cell">${r.rawIntDen != null ? r.rawIntDen.toLocaleString() : "—"}</td>
        <td class="num-cell">${r.netIntDen != null ? r.netIntDen.toLocaleString() : "—"}</td>
        <td>${satBadge}</td>
        <td class="num-cell">${ratioCell}</td>
        <td class="num-cell">${normCell}</td>
      </tr>`;
      })
      .join("");
  }

  // BG_MODE_LABELS replaced by dynamic getBgModeLabel() helper above

  function getLanePeakWindow(blot, grp, laneIdx) {
    if (!blot || !grp || !Array.isArray(blot.stripBoxes)) return null;
    const { boxIdx, localIdx } = getLaneBoxIndex(grp.boxLaneCounts, laneIdx);
    const box = blot.stripBoxes[boxIdx];
    if (!box || !Array.isArray(box.lanePeakWindows)) return null;
    const pw = box.lanePeakWindows[localIdx];
    return pw && typeof pw === "object" && Number.isFinite(pw.startFrac) && Number.isFinite(pw.endFrac) ? pw : null;
  }

  function setLanePeakWindow(blot, grp, laneIdx, pw) {
    if (!blot || !grp || !Array.isArray(blot.stripBoxes)) return false;
    const { boxIdx, localIdx } = getLaneBoxIndex(grp.boxLaneCounts, laneIdx);
    const box = blot.stripBoxes[boxIdx];
    const bLanes = grp.boxLaneCounts[boxIdx] || 1;
    if (!box) return false;
    if (!pw) {
      if (Array.isArray(box.lanePeakWindows)) {
        box.lanePeakWindows[localIdx] = null;
        if (box.lanePeakWindows.every((v) => !v)) delete box.lanePeakWindows;
      }
      return true;
    }
    if (!Array.isArray(box.lanePeakWindows) || box.lanePeakWindows.length !== bLanes) {
      box.lanePeakWindows = new Array(bLanes).fill(null);
    }
    box.lanePeakWindows[localIdx] = {
      startFrac: Number(pw.startFrac),
      endFrac: Number(pw.endFrac),
      baseStartFrac: Number.isFinite(pw.baseStartFrac) ? Number(pw.baseStartFrac) : null,
      baseEndFrac: Number.isFinite(pw.baseEndFrac) ? Number(pw.baseEndFrac) : null,
      useBlotBg: Boolean(pw.useBlotBg),
    };
    return true;
  }

  function countBlotPeakWindows(blot) {
    let cnt = 0;
    for (const box of blot?.stripBoxes || []) {
      if (!box || !Array.isArray(box.lanePeakWindows)) continue;
      for (const pw of box.lanePeakWindows) {
        if (pw && Number.isFinite(pw.startFrac) && Number.isFinite(pw.endFrac)) cnt++;
      }
    }
    return cnt;
  }

  function countBlotLocalPeakBaselines(blot) {
    let cnt = 0;
    for (const box of blot?.stripBoxes || []) {
      if (!box || !Array.isArray(box.lanePeakWindows)) continue;
      for (const pw of box.lanePeakWindows) {
        if (pw && Number.isFinite(pw.startFrac) && Number.isFinite(pw.endFrac) && !pw.useBlotBg) cnt++;
      }
    }
    return cnt;
  }

  function setBlotPeakWindowsUseBlotBg(blot, useBlotBg) {
    let changed = 0;
    for (const box of blot?.stripBoxes || []) {
      if (!box || !Array.isArray(box.lanePeakWindows)) continue;
      for (const pw of box.lanePeakWindows) {
        if (pw && Number.isFinite(pw.startFrac) && Number.isFinite(pw.endFrac) && Boolean(pw.useBlotBg) !== Boolean(useBlotBg)) {
          pw.useBlotBg = Boolean(useBlotBg);
          changed++;
        }
      }
    }
    return changed;
  }

  async function renderLaneProfilePreview(renderOpts = {}) {
    const bodyEl = document.getElementById("laneProfileBody");
    const stageEl = document.getElementById("laneProfileStage");
    const metricsEl = document.getElementById("laneProfileMetrics");
    const toolsBar = document.getElementById("profileBandToolsBar");
    const laneNavWrap = document.getElementById("profileLaneNavWrap");
    const prevLaneBtn = document.getElementById("profilePrevLaneBtn");
    const nextLaneBtn = document.getElementById("profileNextLaneBtn");
    const autoPeakLaneBtn = document.getElementById("autoDetectPeakLaneBtn");
    const autoPeakAllBtn = document.getElementById("autoDetectPeakAllBtn");
    const baseModeWrap = document.getElementById("peakBaselineModeWrap");
    const baseModeSel = document.getElementById("peakBaselineModeSelect");
    const resetPeakLaneBtn = document.getElementById("resetPeakLaneBtn");
    const resetPeakAllBtn = document.getElementById("resetPeakAllBtn");
    const bandStatusPill = document.getElementById("profileBandStatusPill");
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
      toggleBtn.textContent = profileCardCollapsed ? t("profile.expand") : t("profile.collapse");
      toggleBtn.setAttribute("aria-expanded", profileCardCollapsed ? "false" : "true");
    }
    bodyEl.hidden = profileCardCollapsed;
    if (profileCardCollapsed) return;

    const grp = getActiveGroup();
    const blot = getActiveBlot();
    if (!grp || !blot) {
      if (laneSelWrap) laneSelWrap.hidden = true;
      if (sharedYWrap) sharedYWrap.hidden = true;
      if (toolsBar) toolsBar.hidden = true;
      if (metricsEl) metricsEl.hidden = true;
      stageEl.innerHTML = `<div class="profile-empty">${escapeHtml(t("profile.emptyNoBlot"))}</div>`;
      return;
    }

    ensureBlotRoisMatchLaneCount(blot, grp);
    if (!blot.rois || !blot.rois.length || blot.rois.every((r) => !r)) {
      if (laneSelWrap) laneSelWrap.hidden = true;
      if (sharedYWrap) sharedYWrap.hidden = true;
      if (toolsBar) toolsBar.hidden = true;
      if (metricsEl) metricsEl.hidden = true;
      stageEl.innerHTML = `<div class="profile-empty">${escapeHtml(t("profile.emptyNoRoi"))}</div>`;
      return;
    }

    // 從 IndexedDB 載入的舊 quant 不含暫存剖面陣列，於檢視時即時重算補回（排除本來就無 profile 的完全越界泳道）
    const token = ++profileRenderToken;
    const isTotalOobQuant = (q) => Boolean(q && q.area === 0 && q.outOfBoundsWarning);
    const needsRecompute =
      !Array.isArray(blot.quant) ||
      blot.quant.length !== blot.rois.length ||
      blot.rois.some((roi, idx) =>
        roi
          ? !blot.quant[idx] || (!blot.quant[idx].profile && !isTotalOobQuant(blot.quant[idx]))
          : blot.quant[idx] != null
      );
    if (needsRecompute) {
      await recomputeBlotQuant(blot, grp);
      if (token !== profileRenderToken || state.activeBlotId !== blot.id) return;
      renderQuantTable();
    }

    const qList = blot.quant || [];
    if (!qList.length || qList.every((q) => !q)) {
      if (toolsBar) toolsBar.hidden = true;
      return;
    }
    if (selectedProfileLaneIdx >= qList.length || !qList[selectedProfileLaneIdx]) {
      const firstValid = qList.findIndex((q) => Boolean(q));
      selectedProfileLaneIdx = firstValid >= 0 ? firstValid : 0;
    }

    if (laneSel) {
      laneSel.innerHTML = qList
        .map((q, idx) => {
          const ln = (grp.lanes[idx]?.name || `L${idx + 1}`).trim();
          const lg = dispGroup((grp.lanes[idx]?.group || "未分組").trim());
          const suffix = !q ? t("profile.laneOptNoRoi") : q.hasPeakWindow ? " ✂" : "";
          return `<option value="${idx}" ${idx === selectedProfileLaneIdx ? "selected" : ""} ${!q ? "disabled" : ""}>${escapeHtml(t("profile.laneOptFmt", { idx: idx + 1, name: ln, group: lg, suffix }))}</option>`;
        })
        .join("");
    }

    const isDetail = profileViewMode === "detail";
    const totalPeakCount = countBlotPeakWindows(blot);
    const curPeakWin = getLanePeakWindow(blot, grp, selectedProfileLaneIdx);
    const validLaneIndices = qList.map((q, i) => (q ? i : -1)).filter((i) => i >= 0);
    const curValidPos = validLaneIndices.indexOf(selectedProfileLaneIdx);

    if (laneSelWrap) laneSelWrap.hidden = !isDetail;
    if (sharedYWrap) sharedYWrap.hidden = isDetail;
    if (toolsBar) toolsBar.hidden = false;
    if (laneNavWrap) laneNavWrap.hidden = !isDetail || validLaneIndices.length <= 1;
    if (prevLaneBtn) prevLaneBtn.disabled = curValidPos <= 0;
    if (nextLaneBtn) nextLaneBtn.disabled = curValidPos < 0 || curValidPos >= validLaneIndices.length - 1;
    if (autoPeakLaneBtn) autoPeakLaneBtn.hidden = !isDetail;
    if (autoPeakAllBtn) autoPeakAllBtn.hidden = false;
    if (baseModeWrap) baseModeWrap.hidden = !isDetail || !curPeakWin;
    if (baseModeSel && curPeakWin) {
      baseModeSel.value = curPeakWin.useBlotBg ? "blot_bg" : "local_linear";
    }
    if (resetPeakLaneBtn) resetPeakLaneBtn.hidden = !isDetail || !curPeakWin;
    if (resetPeakAllBtn) resetPeakAllBtn.hidden = totalPeakCount === 0;
    if (bandStatusPill) {
      if (totalPeakCount > 0) {
        bandStatusPill.textContent = t("profile.bandStatus", { count: totalPeakCount, total: validLaneIndices.length });
        bandStatusPill.hidden = false;
      } else {
        bandStatusPill.hidden = true;
      }
    }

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
                <span class="profile-mini-vol">${escapeHtml(t("profile.miniNoRoi"))}</span>
              </div>
              <div style="height:78px;display:grid;place-items:center;font-size:11px;color:#94a3b8;background:#fff;border:1px dashed var(--border);border-radius:6px;">${escapeHtml(t("profile.miniWaitBox", { label: getBoxLabel(boxIdx) }))}</div>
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
            ? t("profile.miniOob")
            : `${isSat || isZeroNet || isOob ? "⚠️ " : ""}${q.netIntDen.toLocaleString()}`;
          return `
            <button type="button" class="profile-mini-card ${idx === selectedProfileLaneIdx ? "is-selected" : ""} ${q.hasPeakWindow ? "has-peak-window" : ""}" data-profile-lane="${idx}" title="${escapeHtml(t("profile.miniTitle", { idx: idx + 1 }))}">
              <div class="profile-mini-head">
                <span class="profile-mini-title">${escapeHtml(ln)}${lg ? ` · ${escapeHtml(lg)}` : ""}</span>
                <span class="profile-mini-vol">${escapeHtml(volLabel)}</span>
              </div>
              ${svg}
            </button>`;
        })
        .join("")}</div>`;
    } else {
      const q = qList[selectedProfileLaneIdx];
      if (!q) return;
      const ln = (grp.lanes[selectedProfileLaneIdx]?.name || `L${selectedProfileLaneIdx + 1}`).trim();
      const lg = dispGroup((grp.lanes[selectedProfileLaneIdx]?.group || "未分組").trim());
      const bgLabel = q.hasPeakWindow && !q.profile?.useBlotBg
        ? q.hasCustomBaseline
          ? t("profile.bgCustom")
          : t("profile.bgValley")
        : `${getBgModeLabel(blot.bgMode || "profile_baseline")}${blot.bgMode === "rolling_ball" ? ` (R=${blot.rollingRadius || 100}px)` : ""}${q.hasPeakWindow ? t("profile.bgPeakSuffix") : ""}`;
      const isTotalOob = Boolean(q.area === 0 && q.outOfBoundsWarning);
      const isSat = !isTotalOob && q.saturatedPixels >= 3 && q.saturatedPct >= 0.5;
      const isZeroNet = !isTotalOob && Boolean(q.zeroNetWarning);
      const isOob = !isTotalOob && Boolean(q.outOfBoundsWarning);
      const statusParts = [];
      if (isTotalOob) {
        statusParts.push(t("profile.stTotalOob"));
      } else {
        if (isSat) statusParts.push(t("profile.stSat", { pct: q.saturatedPct.toFixed(1), px: q.saturatedPixels }));
        if (isZeroNet) statusParts.push(t("profile.stZeroNet"));
        if (q.rollingSlopeWarning && !q.hasPeakWindow) statusParts.push(t("profile.stRollSlope", { pct: (q.rollVsLinearPct || 0).toFixed(0) }));
        if (isOob) statusParts.push(t("profile.stOob", { pct: (q.clippedPct || 0).toFixed(1) }));
      }
      const statusText = statusParts.length ? statusParts.join(semiSep()) : t("common.normal");
      if (metricsEl) {
        metricsEl.hidden = false;
        metricsEl.innerHTML = `
          <span class="profile-metric-pill">${escapeHtml(t("profile.metricProtein"))}<b>${escapeHtml(blot.name || t("common.untitled"))}</b></span>
          <span class="profile-metric-pill">${escapeHtml(t("profile.metricBg"))}<b>${escapeHtml(bgLabel)}</b></span>
          <span class="profile-metric-pill">${escapeHtml(t("profile.metricNet"))}<b>${q.netIntDen.toLocaleString()}</b></span>
          <span class="profile-metric-pill">${escapeHtml(t("profile.metricBgMean"))}<b>${q.bgMean.toFixed(1)}</b></span>
          <span class="profile-metric-pill">${escapeHtml(t("profile.metricPeak"))}<b>${(q.profile?.peakSignal || 0).toFixed(1)} / ${q.profile?.maxLevel || 255}</b></span>
          <span class="profile-metric-pill">${escapeHtml(t("profile.metricStatus"))}<b>${escapeHtml(statusText)}</b></span>
        `;
      }
      const svg = window.BlotQuant.renderLaneProfileSvg(q, {
        compact: false,
        laneTitle: t("profile.laneOptFmt", { idx: selectedProfileLaneIdx + 1, name: ln, group: lg, suffix: "" }),
        yMax: Number.isFinite(renderOpts.lockedYMax) && renderOpts.lockedYMax > 0 ? renderOpts.lockedYMax : 0,
      });
      stageEl.innerHTML = `<div class="profile-detail-wrap">${svg}<div class="profile-detail-hint">${t("profile.detailHintHtml")}</div></div>`;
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
  /**
   * 精確判斷檔名是否為常見 Western Blot 內參（加嚴詞邊界並排除修飾態、切割態及 Actinin / Laminin / γ-Tubulin / F-Actin 等常見目標蛋白）
   */
  function isLikelyTotalProteinBlotName(baseName) {
    const name = String(baseName || "").trim();
    if (!name) return false;
    return /(?:^|[\s_\-/])(?:ponceau(?:[\s_\-]?s)?|stain[\s_\-]*free|total[\s_\-]*protein|tpn|revert(?:[\s_\-]?700)?|no[\s_\-]*stain|coomassie|sypro[\s_\-]*ruby|memcode|amido[\s_\-]*black)(?=$|[\s_\-/0-9])|總蛋白|麗春紅/i.test(
      name
    );
  }

  function isLikelyPonceauName(baseName) {
    return /ponceau|麗春紅/i.test(String(baseName || ""));
  }

  function isLikelyReferenceBlotName(baseName) {
    const name = String(baseName || "").trim();
    if (!name) return false;
    // 排除修飾態、切割態及容易誤判為內參之目標蛋白（如 α-Actinin、Laminin、Prolactin、γ-Tubulin、F-Actin、G-Actin、α-SMA）
    const isExcludedTarget =
      /(?:^|[\s_\-/])(?:p|phospho|ac|acetyl|me\d?|methyl|ub|ubiq|cleaved|cl)[\s_\-]|(?:^|[\s_\-/])(?:a|alpha|α)[\s_\-]?(?:sma|actin)(?=$|[\s_\-/0-9])|(?:^|[\s_\-/])(?:f|g)[\s_\-]?actin(?=$|[\s_\-/0-9])|(?:^|[\s_\-/])(?:g|gamma|γ)[\s_\-]?tubulin(?=$|[\s_\-/0-9])|actinin|laminin|prolactin|galactin|smooth[\s_\-]*muscle/i.test(
        name
      );
    if (isExcludedTarget) return false;
    return /(?:^|[\s_\-/])(?:gapdh|(?:(?:b|beta|β)[\s_\-]?)?actin|(?:(?:a|alpha|α|b|beta|β)[\s_\-]?)?tubulin|vinculin|lamin(?:[\s_\-]?(?:a(?:\/c)?|b\d?|c))?)(?=$|[\s_\-/0-9])/i.test(
      name
    );
  }

  /**
   * 彈出多頁 TIFF 選頁視窗，回傳使用者選取的頁碼索引陣列（空陣列表示略過此檔）
   */
  function promptTiffPageSelection(fileName, arrayBuffer, tiffInfo) {
    const modal = document.getElementById("tiffPageModal");
    const titleEl = document.getElementById("tiffPageModalTitle");
    const subEl = document.getElementById("tiffPageModalSub");
    const gridEl = document.getElementById("tiffPageGrid");
    const hintEl = document.getElementById("tiffPageCountHint");
    const confirmBtn = document.getElementById("confirmTiffPageModalBtn");
    const skipBtn = document.getElementById("skipTiffPageModalBtn");
    const closeBtn = document.getElementById("closeTiffPageModalBtn");
    const selectFirstBtn = document.getElementById("tiffPageSelectFirstBtn");
    const selectAllBtn = document.getElementById("tiffPageSelectAllBtn");

    if (!modal || !gridEl || !confirmBtn) {
      const firstSupported = (tiffInfo.pages || []).find((p) => p.supported);
      return Promise.resolve(firstSupported ? [firstSupported.pageIndex] : []);
    }

    const pages = tiffInfo.pages || [];
    const supportedPages = pages.filter((p) => p.supported);
    // 智慧預選：若第 1 頁為 8-bit 彩色（常見為 ChemiDoc 白光 Marker）且存在 16-bit 灰階冷光頁，預設勾選所有 16-bit 灰階頁，否則預設第 1 個可用頁
    const defaultSelected = new Set();
    const firstPage = pages[0];
    const has16GrayAfterColorFirst =
      firstPage &&
      firstPage.supported &&
      firstPage.bitDepth === 8 &&
      firstPage.samplesPerPixel >= 3 &&
      supportedPages.some((p) => p.pageIndex > 0 && p.bitDepth === 16 && p.samplesPerPixel < 3);
    if (has16GrayAfterColorFirst) {
      supportedPages.forEach((p) => {
        if (p.pageIndex > 0 && p.bitDepth === 16 && p.samplesPerPixel < 3) defaultSelected.add(p.pageIndex);
      });
    } else if (supportedPages.length) {
      defaultSelected.add(supportedPages[0].pageIndex);
    }

    const selectedSet = new Set(defaultSelected);
    if (titleEl) titleEl.textContent = t("tiff.modalTitleCount", { count: tiffInfo.pageCount });
    if (subEl) {
      subEl.textContent = t("tiff.modalSubFile", { file: fileName });
    }

    const updateSelectionUi = () => {
      gridEl.querySelectorAll(".tiff-page-card").forEach((card) => {
        const idx = Number(card.dataset.pageIndex);
        const checked = selectedSet.has(idx);
        card.classList.toggle("is-selected", checked);
        const cb = card.querySelector('input[type="checkbox"]');
        if (cb) cb.checked = checked;
      });
      if (hintEl) {
        hintEl.textContent = t("tiff.selectedHint", { sel: selectedSet.size, total: supportedPages.length });
      }
      confirmBtn.disabled = selectedSet.size === 0;
    };

    gridEl.innerHTML = pages
      .map((p) => {
        const modeTxt = p.supported
          ? `${p.bitDepth}-bit ${p.samplesPerPixel >= 3 ? t("tiff.rgbColor") : t("tiff.grayscale")}${p.orientation && p.orientation !== 1 ? t("tiff.orientation", { ori: p.orientation }) : ""}`
          : t("tiff.unsupported");
        const dimTxt = p.width && p.height ? `${p.width} × ${p.height} px` : t("tiff.dimUnknown");
        return `
          <label class="tiff-page-card ${p.supported ? "" : "is-unsupported"} ${selectedSet.has(p.pageIndex) ? "is-selected" : ""}" data-page-index="${p.pageIndex}">
            <div class="tiff-page-thumb-wrap" data-tiff-thumb-slot="${p.pageIndex}">
              <span class="tiff-page-thumb-msg">${escapeHtml(p.supported ? t("tiff.loadingPreview") : t("tiff.cannotPreview"))}</span>
            </div>
            <div class="tiff-page-card-head">
              <input type="checkbox" ${selectedSet.has(p.pageIndex) ? "checked" : ""} ${p.supported ? "" : "disabled"}>
              <span>${escapeHtml(t("tiff.pageN", { n: p.pageIndex + 1 }))}</span>
            </div>
            <div class="tiff-page-meta">${escapeHtml(dimTxt)}<br>${escapeHtml(modeTxt)}</div>
            ${p.unsupportedReason ? `<div class="tiff-page-err">${escapeHtml(p.unsupportedReason)}</div>` : ""}
          </label>`;
      })
      .join("");
    updateSelectionUi();

    let cancelled = false;
    modal.hidden = false;

    // 非同步逐頁生成縮圖（上限 16 頁避免大型多頁 TIFF 佔用過多記憶體）
    (async () => {
      const previewPages = supportedPages.slice(0, 16);
      for (const p of previewPages) {
        if (cancelled || modal.hidden) break;
        const slot = gridEl.querySelector(`[data-tiff-thumb-slot="${p.pageIndex}"]`);
        try {
          const dec = await window.BlotQuant.decodeBasicTiffToDataUrl(arrayBuffer, p.pageIndex, { thumbnailOnly: true });
          if (cancelled || modal.hidden) break;
          if (slot && dec.thumbDataUrl) {
            const safeUrl = sanitizeImageUrl(dec.thumbDataUrl);
            slot.innerHTML = safeUrl ? `<img src="${escapeHtml(safeUrl)}" alt="${escapeHtml(t("tiff.pageN", { n: p.pageIndex + 1 }))}">` : `<span class="tiff-page-thumb-msg">${escapeHtml(t("tiff.previewSkipped"))}</span>`;
          }
        } catch (err) {
          if (slot) slot.innerHTML = `<span class="tiff-page-thumb-msg">${escapeHtml(t("tiff.previewFailed"))}</span>`;
        }
        await yieldToMain();
      }
      if (!cancelled && supportedPages.length > 16) {
        for (const p of supportedPages.slice(16)) {
          const slot = gridEl.querySelector(`[data-tiff-thumb-slot="${p.pageIndex}"]`);
          if (slot) slot.innerHTML = `<span class="tiff-page-thumb-msg">${escapeHtml(t("tiff.decodeOnImport", { n: p.pageIndex + 1 }))}</span>`;
        }
      }
    })();

    return new Promise((resolve) => {
      const finish = (indices) => {
        cancelled = true;
        modal.hidden = true;
        cleanup();
        resolve(indices);
      };
      const onGridChange = (e) => {
        const card = e.target.closest(".tiff-page-card");
        if (!card || card.classList.contains("is-unsupported")) return;
        const idx = Number(card.dataset.pageIndex);
        const cb = card.querySelector('input[type="checkbox"]');
        if (cb?.checked) selectedSet.add(idx);
        else selectedSet.delete(idx);
        updateSelectionUi();
      };
      const onConfirm = () => finish([...selectedSet].sort((a, b) => a - b));
      const onSkip = () => finish([]);
      const onSelectFirst = () => {
        selectedSet.clear();
        if (supportedPages.length) selectedSet.add(supportedPages[0].pageIndex);
        updateSelectionUi();
      };
      const onSelectAll = () => {
        selectedSet.clear();
        supportedPages.forEach((p) => selectedSet.add(p.pageIndex));
        updateSelectionUi();
      };
      const onBackdropClick = (e) => {
        if (e.target === modal) finish([]);
      };
      const onKeyDown = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          finish([]);
        }
      };
      const cleanup = () => {
        gridEl.removeEventListener("change", onGridChange);
        confirmBtn.removeEventListener("click", onConfirm);
        skipBtn?.removeEventListener("click", onSkip);
        closeBtn?.removeEventListener("click", onSkip);
        selectFirstBtn?.removeEventListener("click", onSelectFirst);
        selectAllBtn?.removeEventListener("click", onSelectAll);
        modal.removeEventListener("click", onBackdropClick);
        document.removeEventListener("keydown", onKeyDown, true);
      };
      gridEl.addEventListener("change", onGridChange);
      confirmBtn.addEventListener("click", onConfirm);
      skipBtn?.addEventListener("click", onSkip);
      closeBtn?.addEventListener("click", onSkip);
      selectFirstBtn?.addEventListener("click", onSelectFirst);
      selectAllBtn?.addEventListener("click", onSelectAll);
      modal.addEventListener("click", onBackdropClick);
      document.addEventListener("keydown", onKeyDown, true);
    });
  }

  async function createOrientedThumbFromBlob(blob, adj, polarity = "dark") {
    if (!(blob instanceof Blob)) return "";
    const loaded = await window.BlotQuant.loadImageFromBlob(blob);
    try {
      const geoCanvas = window.BlotQuant.renderRawGeometryCanvas(loaded.img, adj, polarity);
      try {
        return window.BlotQuant.createThumbnailDataUrl(geoCanvas, 160, 120);
      } finally {
        geoCanvas.width = 0;
        geoCanvas.height = 0;
      }
    } finally {
      if (loaded.objectUrl) {
        try { URL.revokeObjectURL(loaded.objectUrl); } catch {}
      }
      if (loaded.img) {
        try { loaded.img.src = ""; } catch {}
      }
    }
  }

  async function handleFilesUpload(fileList) {
    if (isBusyBackup) {
      showToast(t("common.busyBackupNotice"));
      return;
    }
    if (isUploadingFiles) {
      showToast(t("common.busyUploadNotice"));
      return;
    }
    const grp = getActiveGroup();
    if (!grp || !fileList || !fileList.length) return;
    normalizeGroupBoxConfig(grp);

    const files = Array.from(fileList);
    const totalFiles = files.length;
    const showProgress = totalFiles >= 2 || files.some((f) => /\.tiff?$/i.test(f.name) || f.size > 4 * 1024 * 1024);
    isUploadingFiles = true;
    syncBusyLockUi();
    if (saveTimer) pendingSaveAfterBusy = true;
    clearTimeout(saveTimer);
    saveTimer = null;

    let added = 0;
    const autoRefNames = [];
    const autoTpnNames = [];
    const autoPonceauGreenNames = [];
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
            t("toast.importProgress", { cur: i + 1, total: totalFiles }),
            i,
            totalFiles,
            `${file.name} (${formatBytes(file.size)})`
          );
          await yieldToMain();
        }
        try {
          const ext = (file.name.split(".").pop() || "").toLowerCase();
          const isTiffFile = ext === "tif" || ext === "tiff" || file.type === "image/tiff";
          const decodedItems = [];

          if (isTiffFile && window.BlotQuant.inspectTiffPages) {
            const buf = await file.arrayBuffer();
            const tiffInfo = window.BlotQuant.inspectTiffPages(buf);
            let targetPages = [0];
            if (tiffInfo.pageCount > 1) {
              if (showProgress) hideTaskProgress();
              targetPages = await promptTiffPageSelection(file.name, buf, tiffInfo);
              if (showProgress) {
                showTaskProgress(
                  t("toast.importProgress", { cur: i + 1, total: totalFiles }),
                  i,
                  totalFiles,
                  t("toast.importPagesSub", { file: file.name, n: targetPages.length })
                );
              }
              if (!targetPages.length) continue;
            }
            for (const pageIdx of targetPages) {
              const dec = await window.BlotQuant.decodeBasicTiffToDataUrl(buf, pageIdx);
              decodedItems.push({
                decoded: dec,
                pageSuffix: tiffInfo.pageCount > 1 ? `_P${pageIdx + 1}` : "",
              });
            }
          } else {
            const dec = await window.BlotQuant.readImageFile(file);
            decodedItems.push({ decoded: dec, pageSuffix: "" });
          }

          for (const item of decodedItems) {
            const decoded = item.decoded;
            if (decoded.native16BitPng) native16PngFiles.push(file.name);
            if (decoded.downgraded16BitPng) downgraded16PngFiles.push(file.name);
            const initAdj = { brightness: 0, contrast: 0, rotate: 0, rotate90: 0, flipH: false, invert: false };
            let defaultOrientationAdj = null;
            let thumbDataUrl = decoded.thumbDataUrl || "";
            if (decoded.orientation && decoded.orientation !== 1 && window.BlotQuant.tiffOrientationToAdj) {
              const oriAdj = window.BlotQuant.tiffOrientationToAdj(decoded.orientation);
              initAdj.rotate90 = oriAdj.rotate90;
              initAdj.flipH = oriAdj.flipH;
              defaultOrientationAdj = { rotate90: oriAdj.rotate90, flipH: oriAdj.flipH };
              orientedFiles.push(`${file.name}${item.pageSuffix} (Orientation=${decoded.orientation})`);
              if (decoded.imgBlob instanceof Blob) {
                try {
                  const oriThumb = await createOrientedThumbFromBlob(decoded.imgBlob, initAdj, "dark");
                  if (oriThumb) thumbDataUrl = oriThumb;
                } catch {}
              }
            }
            const baseName = `${file.name.replace(/\.[^.]+$/, "")}${item.pageSuffix}`;
            const guessTpn = isLikelyTotalProteinBlotName(baseName);
            const guessRef = !guessTpn && isLikelyReferenceBlotName(baseName);
            const is16BitRaw = Boolean(decoded.bitDepth === 16 && decoded.raw16 && decoded.raw16.length);
            const initBoxes = createDefaultStripBoxes(grp);
            if (guessTpn) {
              // 總蛋白（Stain-Free / Ponceau S）預設展開全泳道高度框（8%–92%）
              initBoxes.forEach((b) => {
                if (b) {
                  b.y = 0.08;
                  b.h = 0.84;
                }
              });
            }
            const isColorImg = Boolean(decoded.isColor || decoded.isColor16);
            const autoGreenCh = Boolean(guessTpn && isColorImg && isLikelyPonceauName(baseName));
            if (autoGreenCh) autoPonceauGreenNames.push(baseName);
            const blot = {
              id: uid("blot"),
              name: baseName,
              role: guessTpn ? "total_protein" : guessRef ? "reference" : "target",
              mw: "",
              visibleInLayout: true,
              roiConfirmed: false,
              roiConfirmedRotate: 0,
              _imgBlob: decoded.imgBlob || null,
              thumbDataUrl,
              width: decoded.width,
              height: decoded.height,
              bitDepth: decoded.bitDepth || 8,
              bitDepthMode: is16BitRaw ? "16bit" : "8bit",
              raw16: decoded.raw16 || null,
              raw16Channels: decoded.raw16Channels || (is16BitRaw ? 1 : 0),
              hasRaw16: is16BitRaw,
              whiteIsZero: Boolean(decoded.whiteIsZero),
              isColor: isColorImg,
              isColor16: Boolean(decoded.isColor16),
              quantChannel: autoGreenCh ? "g" : "luma",
              polarity: "dark",
              bgMode: guessTpn ? "rolling_ball" : "profile_baseline",
              rollingRadius: guessTpn ? 200 : 100,
              adj: initAdj,
              ...(defaultOrientationAdj ? { defaultOrientationAdj } : {}),
              stripBoxes: initBoxes,
              stripBox: initBoxes[0] || null,
              rois: [],
              quant: [],
            };
            if (!state.groups.includes(grp)) break;
            grp.blots.push(blot);
            if ((guessTpn || guessRef) && !grp.refBlotId && !grp.refManualNone) {
              grp.refBlotId = blot.id;
              if (guessTpn) autoTpnNames.push(blot.name);
              else autoRefNames.push(blot.name);
            }
            await recomputeBlotQuant(blot, grp);
            const upAlert = getBlotAlertState(blot);
            if (upAlert.suggestPolarity === "light") suspectedDarkBgFiles.push(blot.name);
            if (upAlert.suspectedBitMode) suspectedLowBitFiles.push(`${blot.name} (${upAlert.suspectedBitMode})`);
            state.activeBlotId = blot.id;
            added++;

            // 大量匯入時每完成一張即增量落盤並釋放該張 RAM 緩衝，避免 30+ 張高解析 TIFF 同時堆積在記憶體中
            if (!state.groups.includes(grp)) break;
            const locked = window.BlotDB.isAutoSaveLocked ? window.BlotDB.isAutoSaveLocked() : false;
            if (!locked) {
              if (badge) badge.textContent = t("topbar.saving");
              const savedOk = await window.BlotDB.saveWorkspace(state);
              if (savedOk) {
                pendingSaveAfterBusy = false;
                releasePersistedMemory();
                if (badge) badge.textContent = t("topbar.savedLocal");
              } else if (window.BlotDB.hasConflict && window.BlotDB.hasConflict()) {
                if (badge) badge.textContent = t("topbar.lockConflict");
                showWorkspaceAlert("conflict", () => t("ws.conflictMsg"));
              } else if (badge) {
                badge.textContent = getLockedBadgeText() || t("topbar.storageLimited");
              }
            }
          }
          if (showProgress) {
            showTaskProgress(
              t("toast.importProgress", { cur: i + 1, total: totalFiles }),
              i + 1,
              totalFiles,
              t("toast.importDoneSub", { file: file.name })
            );
            await yieldToMain();
          }
        } catch (err) {
          showToast(t("toast.importReadErr", { file: file.name, msg: err.message }));
        }
      }
    } finally {
      isUploadingFiles = false;
      syncBusyLockUi();
      if (showProgress) hideTaskProgress();
      if (pendingSaveAfterBusy) {
        pendingSaveAfterBusy = false;
        scheduleSave();
      }
    }

    if (added > 0) {
      if (activeView === "layout") {
        await renderLayoutView();
      } else if (activeView === "stats") {
        renderStatsView();
      } else {
        await renderAnalysisView();
      }
      showToast(t("toast.importSuccess", { added, total: grp.blots.length }));
      if (autoTpnNames.length) {
        showToast(t("toast.autoTpn", { names: autoTpnNames.join(listSep()) }));
      }
      if (autoPonceauGreenNames.length) {
        showToast(t("toast.autoPonceauGreen", { names: autoPonceauGreenNames.join(listSep()) }));
      }
      if (autoRefNames.length) {
        showToast(t("toast.autoRef", { names: autoRefNames.join(listSep()) }));
      }
      if (native16PngFiles.length) {
        showToast(t("toast.native16Png", { names: native16PngFiles.join(listSep()) }));
      }
      if (downgraded16PngFiles.length) {
        showToast(t("toast.downgraded16Png", { names: downgraded16PngFiles.join(listSep()) }));
      }
      if (orientedFiles.length) {
        showToast(t("toast.tiffOriented", { names: orientedFiles.join(listSep()) }));
      }
      if (suspectedDarkBgFiles.length) {
        const sample = suspectedDarkBgFiles.slice(0, 3).join(listSep());
        const tail = suspectedDarkBgFiles.length > 3 ? t("common.etcCountImages", { n: suspectedDarkBgFiles.length }) : "";
        showToast(t("toast.suspectDarkBg", { sample, tail }));
      }
      if (suspectedLowBitFiles.length) {
        const sample = suspectedLowBitFiles.slice(0, 3).join(listSep());
        const tail = suspectedLowBitFiles.length > 3 ? t("common.etcCountImages", { n: suspectedLowBitFiles.length }) : "";
        showToast(t("toast.suspectLowBit", { sample, tail }));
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
    await updatePolarityWarning(blot);
    renderQuantTable();
    await renderLaneProfilePreview();
    scheduleSave();
    showToast(t("toast.boxCleared", { label: getBoxLabel(boxIdx) }));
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
            clampUnrotatedStripBox(box);
            syncRoisFromStripBoxes(blot, grp);
            await recomputeBlotQuant(blot, grp);
            renderBoxConfigBar();
            await renderCanvas();
            await updatePolarityWarning(blot);
            renderQuantTable();
            await renderLaneProfilePreview();
            scheduleSave();
            const lbl = grp.boxCount > 1 ? t("common.box", { label: getBoxLabel(test.boxIndex) }) : t("common.measureBox");
            showToast(t("toast.angleZero", { label: lbl }));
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
          showToast(t("toast.maxBoxReached", { max: grp.boxCount, next: grp.boxCount + 1 }));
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
          const maxX = Math.max(0, 1 - dragState.origBox.w);
          const maxY = Math.max(0, 1 - dragState.origBox.h);
          box.x = Math.max(0, Math.min(maxX, dragState.origBox.x + dx));
          box.y = Math.max(0, Math.min(maxY, dragState.origBox.y + dy));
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
        if (mode === "rotate-box" && curBox) {
          clampUnrotatedStripBox(curBox);
        }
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
        await updatePolarityWarning(blot);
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
      spliceLineStyle:
        raw?.spliceLineStyle === "black_solid" || raw?.spliceLineStyle === "black_dashed"
          ? raw.spliceLineStyle
          : "white",
      treatmentRows: Array.isArray(raw?.treatmentRows)
        ? raw.treatmentRows.map((tr) => ({
            id: tr?.id || uid("tr"),
            label: String(tr?.label ?? ""),
            values: Array.isArray(tr?.values) ? tr.values.map((v) => String(v ?? "−")) : [],
          }))
        : [],
      hiddenLanes: Array.isArray(raw?.hiddenLanes)
        ? [...new Set(raw.hiddenLanes.filter((i) => Number.isInteger(i) && i >= 0))].sort((a, b) => a - b)
        : [],
    };
  }

  function normalizeContiguousHiddenLanes(hiddenLanes, laneCount) {
    const n = Math.max(0, Math.round(Number(laneCount) || 0));
    if (n <= 1) return [];
    const hiddenSet = new Set(
      Array.isArray(hiddenLanes)
        ? hiddenLanes.filter((i) => Number.isInteger(i) && i >= 0 && i < n)
        : []
    );
    if (!hiddenSet.size) return [];
    const visible = [];
    for (let i = 0; i < n; i++) {
      if (!hiddenSet.has(i)) visible.push(i);
    }
    if (!visible.length || visible.length === n) return [];

    // 嚴格防呆：僅允許連續區間 [start, end] 顯示（只能隱藏左右兩側，禁止隱藏中間泳道以免拼接修圖）
    let bestStart = visible[0];
    let bestEnd = visible[0];
    let runStart = visible[0];
    let runPrev = visible[0];
    for (let k = 1; k < visible.length; k++) {
      if (visible[k] === runPrev + 1) {
        runPrev = visible[k];
      } else {
        if (runPrev - runStart > bestEnd - bestStart) {
          bestStart = runStart;
          bestEnd = runPrev;
        }
        runStart = visible[k];
        runPrev = visible[k];
      }
    }
    if (runPrev - runStart > bestEnd - bestStart) {
      bestStart = runStart;
      bestEnd = runPrev;
    }
    const out = [];
    for (let i = 0; i < n; i++) {
      if (i < bestStart || i > bestEnd) out.push(i);
    }
    return out;
  }

  function getEffectiveLaneDisplayOrder(grp) {
    const n = grp?.laneCount || 0;
    if (n <= 0) return [];
    const normalizedHidden = normalizeContiguousHiddenLanes(grp?.layout?.hiddenLanes, n);
    if (grp?.layout && Array.isArray(grp.layout.hiddenLanes)) {
      if (
        normalizedHidden.length !== grp.layout.hiddenLanes.length ||
        normalizedHidden.some((v, idx) => grp.layout.hiddenLanes[idx] !== v)
      ) {
        grp.layout.hiddenLanes = normalizedHidden;
      }
    }
    const hiddenSet = new Set(normalizedHidden);
    const visible = [];
    for (let i = 0; i < n; i++) {
      if (!hiddenSet.has(i)) visible.push(i);
    }
    return visible.length ? visible : Array.from({ length: n }, (_, i) => i);
  }

  function getVisibleLaneRange(grp) {
    const order = getEffectiveLaneDisplayOrder(grp);
    if (!order.length) return { start: 0, end: -1, count: 0 };
    return { start: order[0], end: order[order.length - 1], count: order.length };
  }

  function syncGroupLayoutAfterLaneCountChange(grp) {
    if (!grp || !grp.layout) return;
    const n = grp.laneCount || 0;
    if (Array.isArray(grp.layout.hiddenLanes)) {
      grp.layout.hiddenLanes = normalizeContiguousHiddenLanes(grp.layout.hiddenLanes, n);
    }
    if (Array.isArray(grp.layout.treatmentRows)) {
      grp.layout.treatmentRows.forEach((tr) => {
        if (!tr) return;
        const vals = Array.isArray(tr.values) ? tr.values.slice(0, n) : [];
        while (vals.length < n) vals.push("−");
        tr.values = vals;
      });
    }
  }

  function hasNonContiguousDisplayedLanes(grp, order = null) {
    const eff = order || getEffectiveLaneDisplayOrder(grp);
    for (let k = 0; k < eff.length - 1; k++) {
      if (eff[k + 1] !== eff[k] + 1) return true;
    }
    return false;
  }

  function renderTreatmentMatrixEditor(grp) {
    const host = document.getElementById("treatmentMatrixList");
    if (!host || !grp) return;
    const rows = Array.isArray(grp.layout?.treatmentRows) ? grp.layout.treatmentRows : [];
    if (!rows.length) {
      host.innerHTML = `<div style="font-size:11.5px;color:#64748b;">${escapeHtml(t("layout.treatmentEmpty"))}</div>`;
      return;
    }
    host.innerHTML = rows
      .map((tr, rIdx) => {
        const vals = Array.isArray(tr.values) ? tr.values : [];
        const cells = Array.from({ length: grp.laneCount }, (_, li) => {
          const v = String(vals[li] ?? "−").trim() || "−";
          const isPlus = v === "+";
          return `<button type="button" class="treatment-cell-btn ${isPlus ? "is-plus" : ""}" data-tr-toggle="${rIdx}" data-tr-lane="${li}" title="${escapeHtml(t("layout.treatmentCellTitle"))}">${escapeHtml(v)}</button>`;
        }).join("");
        return `
      <div class="treatment-row-card">
        <div class="treatment-row-top">
          <input type="text" class="input-compact" style="flex:1;min-width:0;" value="${escapeHtml(tr.label || "")}" data-tr-label="${rIdx}" placeholder="${escapeHtml(t("layout.treatmentPlaceholder"))}">
          <button type="button" class="btn-ghost xs danger" data-tr-del="${rIdx}" title="${escapeHtml(t("layout.treatmentDelTitle"))}">✕</button>
        </div>
        <div class="treatment-cells-wrap">${cells}</div>
      </div>`;
      })
      .join("");
  }

  function renderLayoutLaneOrderEditor(grp) {
    const host = document.getElementById("layoutLaneOrderList");
    if (!host || !grp) return;
    const n = grp.laneCount || 0;
    const { start, end, count } = getVisibleLaneRange(grp);
    const rangeTxt =
      count === n
        ? t("layout.laneRangeAll", { n })
        : t("layout.laneRangeSub", { start: start + 1, end: end + 1, count, n });
    const hintHtml = `<div class="layout-lane-range-hint">${t("layout.laneRangeHint", { range: rangeTxt })}</div>`;
    const itemsHtml = Array.from({ length: n }, (_, laneIdx) => {
      const isVis = laneIdx >= start && laneIdx <= end;
      const isAdjHidden = !isVis && (laneIdx === start - 1 || laneIdx === end + 1);
      const isLockedHidden = !isVis && !isAdjHidden;
      const lName = grp.lanes[laneIdx]?.name || `L${laneIdx + 1}`;
      const lGrp = grp.lanes[laneIdx]?.group || "";
      let badgeHtml = "";
      let itemTitle = "";
      if (isLockedHidden) {
        badgeHtml = `<span class="layout-lane-badge is-lock" title="${escapeHtml(t("layout.laneLockedBadgeTitle"))}">${escapeHtml(t("layout.laneLockedBadge"))}</span>`;
        itemTitle = t("layout.laneLockedItemTitle");
      } else if (isAdjHidden) {
        badgeHtml = `<span class="layout-lane-badge is-edge" title="${escapeHtml(t("layout.laneEdgeBadgeTitle"))}">${escapeHtml(t("layout.laneEdgeBadge"))}</span>`;
        itemTitle = t("layout.laneEdgeItemTitle");
      } else if (count > 1) {
        const distLeft = laneIdx - start;
        const distRight = end - laneIdx;
        if (distLeft <= distRight) {
          itemTitle =
            laneIdx === start
              ? t("layout.laneHideLeftSingle", { n: laneIdx + 1 })
              : t("layout.laneHideLeftMulti", { n: laneIdx + 1, keepStart: laneIdx + 2, keepEnd: end + 1 });
        } else {
          itemTitle =
            laneIdx === end
              ? t("layout.laneHideRightSingle", { n: laneIdx + 1 })
              : t("layout.laneHideRightMulti", { n: laneIdx + 1, total: n, keepStart: start + 1, keepEnd: laneIdx });
        }
      }
      return `
      <div class="layout-lane-order-item ${isLockedHidden ? "is-locked" : ""}" style="opacity:${isVis ? "1" : isAdjHidden ? "0.68" : "0.42"};" title="${escapeHtml(itemTitle)}">
        <label style="display:flex;align-items:center;gap:6px;cursor:${isLockedHidden ? "not-allowed" : "pointer"};min-width:0;flex:1;">
          <input type="checkbox" data-layout-lane-vis="${laneIdx}" ${isVis ? "checked" : ""} ${isLockedHidden ? "disabled" : ""}>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">#${laneIdx + 1} ${escapeHtml(lName)}${lGrp ? ` (${escapeHtml(lGrp)})` : ""}</span>
        </label>
        ${badgeHtml}
      </div>`;
    }).join("");
    host.innerHTML = hintHtml + itemsHtml;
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
    const spliceStyleRow = document.getElementById("layoutSpliceStyleRow");
    const spliceStyleSel = document.getElementById("layoutSpliceStyleSelect");
    const hasSpliceOption = grp.boxCount > 1 || hasNonContiguousDisplayedLanes(grp);
    if (spliceRow) spliceRow.hidden = !hasSpliceOption;
    if (spliceEl) spliceEl.checked = Boolean(cfg.showSpliceLine);
    if (spliceStyleRow) {
      spliceStyleRow.hidden = !hasSpliceOption;
      spliceStyleRow.style.opacity = cfg.showSpliceLine ? "1" : "0.45";
    }
    if (spliceStyleSel) {
      spliceStyleSel.value = cfg.spliceLineStyle || "white";
      spliceStyleSel.disabled = !cfg.showSpliceLine;
    }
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
      renderTreatmentMatrixEditor(grp);
      renderLayoutLaneOrderEditor(grp);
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
      const spliceStyleRow = document.getElementById("layoutSpliceStyleRow");
      const spliceStyleSel = document.getElementById("layoutSpliceStyleSelect");
      const hasSpliceOption = grp.boxCount > 1 || hasNonContiguousDisplayedLanes(grp);
      if (spliceRow) spliceRow.hidden = !hasSpliceOption;
      if (spliceStyleRow) {
        spliceStyleRow.hidden = !hasSpliceOption;
        spliceStyleRow.style.opacity = clamped.showSpliceLine ? "1" : "0.45";
      }
      if (spliceStyleSel) spliceStyleSel.disabled = !clamped.showSpliceLine;
    }
    const cfg = clampLayoutConfig(grp.layout);

    const orderList = document.getElementById("layoutOrderList");
    if (!grp.blots.length) {
      orderList.innerHTML = `<div style="color:#94a3b8;font-size:12px;">${escapeHtml(t("layout.noBlotsSide"))}</div>`;
      document.getElementById("layoutPreviewStage").innerHTML = `<div style="color:#64748b;">${escapeHtml(t("layout.noBlotsStage"))}</div>`;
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
      document.getElementById("layoutPreviewStage").innerHTML = `<div style="color:#64748b;">${escapeHtml(t("layout.noSelectedStage"))}</div>`;
      lastLayoutSvg = null;
      lastLayoutSvgArgs = null;
      return;
    }

    const token = ++layoutRenderToken;
    const laneDisplayOrder = getEffectiveLaneDisplayOrder(grp);
    const hasCustomLaneDisplay =
      laneDisplayOrder.length !== grp.laneCount || laneDisplayOrder.some((idx, pos) => idx !== pos);
    const hasAnySpliceBoundary = grp.boxCount > 1 || hasNonContiguousDisplayedLanes(grp, laneDisplayOrder);
    const displayedLanes = laneDisplayOrder.map((idx) => grp.lanes[idx] || { name: `L${idx + 1}`, group: "" });
    const displayedTreatmentRows = (cfg.treatmentRows || []).map((tr) => ({
      label: tr.label,
      values: laneDisplayOrder.map((idx) => tr.values?.[idx] ?? "−"),
    }));
    const prepared = [];
    const missingRoiNames = [];
    const brokenImageNames = [];
    const dividerSets = [];

    // Pass 1：僅以幾何旋轉後尺寸計算共享水平裁切視窗，不一次建立 30+ 張全尺寸離屏 Canvas
    for (const blot of visibleBlots) {
      ensureBlotRoisMatchLaneCount(blot, grp);
      if (!isBlotRoiComplete(blot, grp)) {
        const missingLabels = getMissingBoxLabels(blot, grp);
        const detail = grp.boxCount > 1 && missingLabels.length < grp.boxCount ? t("layout.missingBoxDetail", { boxes: missingLabels.join(listSep()) }) : "";
        missingRoiNames.push(`${blot.name || t("common.untitledProtein")}${detail}`);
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
          brokenImageNames.push(blot.name || t("common.untitledProtein"));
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
        laneDisplayOrder: hasCustomLaneDisplay ? laneDisplayOrder : null,
        spliceFracs: ownSpliceFracs,
      });
      if (Array.isArray(mergedMeta.dividers) && mergedMeta.dividers.length === grp.laneCount - 1) {
        dividerSets.push(mergedMeta.dividers);
      }
    }

    if (!prepared.length) {
      const msg = brokenImageNames.length && !missingRoiNames.length
        ? escapeHtml(t("layout.brokenDecode", { names: brokenImageNames.join(listSep()) }))
        : grp.boxCount > 1
          ? escapeHtml(t("layout.incompleteBoxes", { boxes: grp.boxCount }))
          : escapeHtml(t("layout.clearedBoxes"));
      document.getElementById("layoutPreviewStage").innerHTML = `<div style="color:#64748b;margin:auto;">${msg}</div>`;
      lastLayoutSvg = null;
      lastLayoutSvgArgs = null;
      return;
    }

    // 單條帶蛋白與全泳道總蛋白（Stain-Free / Ponceau S）之 ROI 高度天然差異極大：
    // 計算單條帶共用高度與水平視窗時排除總蛋白，避免總蛋白全泳道高度拉高所有單條帶造成框外雜帶過度裁切；
    // 總蛋白列本身則維持相同 sharedWin.spanX（確保泳道 100% 上下垂直對齊）並以自身自然長寬比高度繪製。
    const singleBandPrepared = prepared.filter((it) => it.blot.role !== "total_protein");
    const heightBasisItems = singleBandPrepared.length ? singleBandPrepared : prepared;

    // 若啟用「依 ROI 比例自動適配高度」，自動算出不帶入框外雜帶且零變形的最佳高度
    let effectiveStripHeight = cfg.stripHeight;
    if (cfg.autoFitHeight && window.BlotLayout.computeRecommendedStripHeight) {
      const rec = window.BlotLayout.computeRecommendedStripHeight(heightBasisItems, cfg.padY, cfg.stripWidth);
      effectiveStripHeight = rec.height;
      const stripHInput = document.getElementById("layoutStripHeight");
      if (stripHInput && document.activeElement !== stripHInput) {
        stripHInput.value = effectiveStripHeight;
      }
    }

    const stripAspect = cfg.stripWidth / effectiveStripHeight;
    // 計算跨條帶共用的水平視窗比例，確保所有蛋白列（含總蛋白）的泳道位置與頂部標籤嚴格對齊
    const sharedWin = window.BlotLayout.computeSharedHorizontalSpan(heightBasisItems, cfg.padY, stripAspect, cfg.stripWidth);

    let tpnHeightClamped = false;
    const TPN_MAX_STRIP_H = 420;
    const computeRowStripHeight = (item) => {
      if (item.blot.role !== "total_protein") return effectiveStripHeight;
      const boxes = (item.boxes || []).filter((b) => b && Number.isFinite(b.w) && b.w > 0 && b.h > 0);
      let roiWpx = 0;
      let roiHpx = 0;
      if (Array.isArray(item.laneDisplayOrder) && item.laneDisplayOrder.length && Array.isArray(item.rois)) {
        for (const idx of item.laneDisplayOrder) {
          const r = item.rois[idx];
          if (!r || !Number.isFinite(r.w)) continue;
          const hasBoxMeta = Number.isFinite(r.boxW) && r.boxW > 0 && Number.isFinite(r.laneF0) && Number.isFinite(r.laneF1);
          roiWpx += (hasBoxMeta ? Math.max(1e-4, r.laneF1 - r.laneF0) * r.boxW : Math.max(1e-4, r.w)) * item.width;
          const sh = Math.max(1e-4, hasBoxMeta && Number.isFinite(r.boxH) ? r.boxH : r.h) * item.height;
          if (sh > roiHpx) roiHpx = sh;
        }
      } else if (boxes.length) {
        roiWpx = boxes.reduce((s, b) => s + b.w * item.width, 0);
        roiHpx = boxes.reduce((m, b) => Math.max(m, b.h * item.height), 0);
      }
      if (roiWpx <= 0 || roiHpx <= 0) return effectiveStripHeight;
      const padYFrac = Math.max(0, Number(cfg.padY) || 0) / 100;
      const idealH = Math.round((cfg.stripWidth * roiHpx * (1 + 2 * padYFrac)) / Math.max(1, roiWpx * sharedWin.spanX));
      if (idealH > TPN_MAX_STRIP_H) tpnHeightClamped = true;
      return Math.max(effectiveStripHeight, Math.min(TPN_MAX_STRIP_H, idealH));
    };

    // Pass 2：逐張裁切並以輕量 layoutStripCache 快取結果；調整字體、間距、邊框、標籤與拼接線時不需重開原圖
    const stripEntries = prepared.map((item) => {
      const rowStripHeight = computeRowStripHeight(item);
      const rowAspect = cfg.stripWidth / rowStripHeight;
      const cacheKey = JSON.stringify({
        id: item.blot.id,
        imgKey: item.blot.imgAssetKey || "",
        adj: item.blot.adj || {},
        pol: item.blot.polarity || "dark",
        bitMode:
          canUseRaw16Preview(item.blot)
            ? item.blot.bitDepthMode || "16bit"
            : "8bit",
        boxes: item.boxes || null,
        rois: item.rois || null,
        laneOrder: hasCustomLaneDisplay ? laneDisplayOrder : null,
        padY: cfg.padY,
        ar: Number(rowAspect.toFixed(5)),
        spanX: Number(sharedWin.spanX.toFixed(5)),
      });
      return { ...item, rowStripHeight, rowAspect, cacheKey, cachedEntry: layoutStripCache.get(cacheKey) || null };
    });

    const uncachedCount = stripEntries.filter((e) => !e.cachedEntry).length;
    const showLayoutProgress = uncachedCount >= 6;
    const strips = [];
    const customDividerSets = [];
    let uncachedDone = 0;

    try {
      for (const entry of stripEntries) {
        if (token !== layoutRenderToken || state.activeGroupId !== grp.id) return;
        let cached = entry.cachedEntry;
        if (!cached) {
          if (showLayoutProgress) {
            showTaskProgress(
              t("layout.progressCrop", { cur: uncachedDone + 1, total: uncachedCount }),
              uncachedDone,
              uncachedCount,
              entry.blot.name || t("common.untitledProtein")
            );
          }
          try {
            const adjCanvas = await getAdjustedCanvas(entry.blot);
            if (token !== layoutRenderToken || state.activeGroupId !== grp.id) return;
            const crop = window.BlotLayout.cropBlotStripDataUrl(
              adjCanvas,
              entry.blot.rois,
              cfg.padY,
              entry.rowAspect,
              sharedWin.spanX,
              entry.blot.stripBoxes,
              { laneDisplayOrder: hasCustomLaneDisplay ? laneDisplayOrder : null }
            );
            cached = {
              dataUrl: crop.dataUrl,
              dividers: Array.isArray(crop.dividers) ? crop.dividers : null,
              spliceFracs: Array.isArray(crop.spliceFracs) ? crop.spliceFracs : entry.spliceFracs,
            };
            layoutStripCache.set(entry.cacheKey, cached);
          } catch (err) {
            console.warn(`排版略過解碼失敗圖片「${entry.blot.name || entry.blot.id}」：`, err);
            brokenImageNames.push(entry.blot.name || t("common.untitledProtein"));
            uncachedDone++;
            continue;
          }
          uncachedDone++;
          if (showLayoutProgress && uncachedDone % 2 === 0) {
            showTaskProgress(
              t("layout.progressCrop", { cur: uncachedDone, total: uncachedCount }),
              uncachedDone,
              uncachedCount,
              entry.blot.name || t("common.untitledProtein")
            );
            await yieldToMain();
          }
        }
        const dataUrl = typeof cached === "string" ? cached : cached.dataUrl;
        const customDivs = typeof cached === "string" ? null : cached.dividers;
        const rowSpliceFracs = typeof cached === "string" ? entry.spliceFracs : cached.spliceFracs;
        if (Array.isArray(customDivs) && customDivs.length === displayedLanes.length - 1) {
          customDividerSets.push(customDivs);
        }
        strips.push({
          name: entry.blot.name,
          mw: entry.blot.mw || "",
          dataUrl,
          spliceFracs: rowSpliceFracs,
          stripHeight: entry.rowStripHeight,
        });
      }
    } finally {
      if (showLayoutProgress) hideTaskProgress();
    }

    if (!strips.length) {
      document.getElementById("layoutPreviewStage").innerHTML = `<div style="color:#64748b;margin:auto;">${escapeHtml(t("layout.brokenDecode", { names: brokenImageNames.join(listSep()) }))}</div>`;
      lastLayoutSvg = null;
      lastLayoutSvgArgs = null;
      return;
    }

    const effectiveDivSets = hasCustomLaneDisplay && customDividerSets.length ? customDividerSets : dividerSets;
    let alignedDividers = effectiveDivSets[0] || null;
    let dividersMismatch = false;
    if (effectiveDivSets.length > 1) {
      const len = effectiveDivSets[0].length;
      const meanDivs = new Array(len).fill(0);
      for (let d = 0; d < len; d++) {
        let minD = Infinity;
        let maxD = -Infinity;
        for (const ds of effectiveDivSets) {
          meanDivs[d] += ds[d];
          if (ds[d] < minD) minD = ds[d];
          if (ds[d] > maxD) maxD = ds[d];
        }
        meanDivs[d] /= effectiveDivSets.length;
        if (maxD - minD > 0.025) dividersMismatch = true;
      }
      alignedDividers = meanDivs;
    }

    if (token !== layoutRenderToken || state.activeGroupId !== grp.id) return;
    const svgCfg = {
      ...cfg,
      stripHeight: effectiveStripHeight,
      dividers: alignedDividers,
      treatmentRows: displayedTreatmentRows,
      // 拼接線嚴格遵循使用者勾選狀態與選擇的樣式（白 / 黑實線 / 黑虛線）
      showSpliceLine: Boolean(cfg.showSpliceLine && hasAnySpliceBoundary),
      window: { fL: sharedWin.fL, fR: sharedWin.fR },
    };
    lastLayoutSvgArgs = { strips, lanes: displayedLanes, cfg: svgCfg };
    // 預覽與轉 PNG 僅輸出 href（省去雙倍 xlink:href Base64 字串記憶體）；匯出可編輯 SVG 時會自動補上 xlink:href
    lastLayoutSvg = window.BlotLayout.buildLayoutSvg(strips, displayedLanes, {
      ...svgCfg,
      includeXlinkHref: false,
    });
    const notes = [];
    if (brokenImageNames.length) {
      notes.push(`<div class="stats-warn-item" style="margin-bottom:8px;">${escapeHtml(t("layout.warnBroken", { names: brokenImageNames.join(listSep()) }))}</div>`);
    }
    if (missingRoiNames.length) {
      notes.push(`<div class="stats-warn-item" style="margin-bottom:8px;">${escapeHtml(t("layout.warnMissingRoi", { names: missingRoiNames.join(listSep()) }))}</div>`);
    }
    if (dividersMismatch) {
      notes.push(`<div class="stats-warn-item" style="margin-bottom:8px;">${escapeHtml(t("layout.warnDivMismatch"))}</div>`);
    }
    if (sharedWin.clippedVertically) {
      notes.push(`<div class="stats-warn-item" style="margin-bottom:8px;">${escapeHtml(t("layout.warnPadShrink"))}</div>`);
    }
    if (!cfg.autoFitHeight && sharedWin.expandedVertically) {
      const overTxt = sharedWin.maxVerticalOvercrop.toFixed(1);
      const suggestBtn = !sharedWin.hitMinHeightClamp
        ? `<button type="button" class="btn-secondary xs" data-autofit-height="1">${escapeHtml(t("layout.autoFitSuggestBtn", { h: sharedWin.recommendedHeight }))}</button>`
        : "";
      notes.push(
        `<div class="polarity-warn-banner" style="margin-bottom:8px;"><span>${t("layout.warnOverHeight", { h: effectiveStripHeight, over: overTxt, rec: sharedWin.recommendedHeight })}</span>${suggestBtn}</div>`
      );
    } else if (cfg.autoFitHeight && sharedWin.expandedVertically && sharedWin.hitMinHeightClamp) {
      notes.push(
        `<div class="polarity-warn-banner" style="margin-bottom:8px;"><span>${escapeHtml(t("layout.warnExtremeFlat", { h: effectiveStripHeight }))}</span></div>`
      );
    } else if (cfg.autoFitHeight && sharedWin.expandedVertically && heightBasisItems.length > 1) {
      const overTxt = sharedWin.maxVerticalOvercrop.toFixed(1);
      notes.push(
        `<div class="polarity-warn-banner" style="margin-bottom:8px;"><span>${t("layout.warnMixedRoiHeight", { over: overTxt })}</span></div>`
      );
    }
    if (tpnHeightClamped) {
      notes.push(
        `<div class="stats-warn-item" style="margin-bottom:8px;">${escapeHtml(t("layout.warnTpnMaxH", { maxH: TPN_MAX_STRIP_H }))}</div>`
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
    const useInitialSelection = !statsGroupsInitialized;
    const savedGroupIds = Array.isArray(state.statsConfig?.selectedGroupIds)
      ? new Set(state.statsConfig.selectedGroupIds.filter((id) => currentGroupIds.has(id)))
      : null;
    statsGroupsInitialized = true;

    checksHost.innerHTML = state.groups
      .map((g) => {
        const isBrandNew = !knownStatsGroupIds.has(g.id);
        knownStatsGroupIds.add(g.id);
        const excludeByDefault = Boolean(g.excludeFromStatsDefault);
        const checked = useInitialSelection
          ? savedGroupIds
            ? savedGroupIds.has(g.id)
            : !excludeByDefault
          : prevChecked.has(g.id) || (isBrandNew && !excludeByDefault);
        return `
        <label class="ctrl-check">
          <input type="checkbox" class="stats-grp-cb" value="${escapeHtml(g.id)}" ${checked ? "checked" : ""}>
          <span>${escapeHtml(g.name)} (${escapeHtml(t("common.imageCount", { n: g.blots.length }))})</span>
        </label>`;
      })
      .join("");

    updateStatsChartAndTable();
  }

  function collectProteinStatsInput(selectedGroups, targetProtein, metric) {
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
    const statsTargetBitDepthGroups = new Map(); // bitDepth -> Set(groupName)
    const statsTargetRefBitMismatch = [];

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
      const matchedBlots = g.blots.filter((b) => matchedBlotIds.has(b.id));
      const refBits = hasValidRefBlot ? getBlotEffectiveBitDepth(refBlotObj) : null;
      matchedBlots.forEach((mb) => {
        const mbBits = getBlotEffectiveBitDepth(mb);
        if (!statsTargetBitDepthGroups.has(mbBits)) statsTargetBitDepthGroups.set(mbBits, new Set());
        statsTargetBitDepthGroups.get(mbBits).add(g.name);
        if (metric === "ratio" && refBits != null && mbBits !== refBits) {
          statsTargetRefBitMismatch.push(t("stats.noteTargetRefBitItem", { group: g.name, mb: mbBits, ref: refBits }));
        }
      });
      if (matchedBlotIds.size > 1) {
        duplicateProteinGroups.push(t("stats.noteDupProteinItem", { group: g.name, cnt: matchedBlotIds.size, protein: targetProtein }));
      }
      if (matched.some((m) => !m.roiConfirmed)) {
        unconfirmedRoiNotes.push(`${g.name} (${targetProtein})`);
      }
      if (metric === "ratio" && refBlotObj && refBlotObj.roiConfirmed === false) {
        unconfirmedRoiNotes.push(t("stats.noteUnconfirmedRefItem", { group: g.name, name: (refBlotObj.name || "").trim() || t("common.untitledProtein") }));
      }
      let droppedLanes = 0;
      let missingRoiLanes = 0;
      matched.forEach((m) => {
        const val = metric === "ratio" ? m.ratio : m.netIntDen;
        if (val != null && Number.isFinite(val)) {
          sigParts.push(`${m.group}:${val}`);
          if (Math.abs(val) > 1e-12) hasNonZeroVal = true;
          records.push({
            protein: targetProtein,
            group: m.group,
            value: val,
            batchId: g.id,
            batchName: g.name,
            laneName: m.laneName,
            pairId: g.enablePairId ? m.pairId : "",
            pairEnabled: Boolean(g.enablePairId),
            sampleId: g.enableSampleId ? m.sampleId : "",
            sampleEnabled: Boolean(g.enableSampleId),
          });
        } else if (m.netIntDen == null || !Number.isFinite(m.netIntDen)) {
          missingRoiLanes += 1;
        } else if (metric === "ratio" && m.netIntDen != null && hasValidRefBlot) {
          droppedLanes += 1;
        }
      });
      if (missingRoiLanes > 0) {
        missingPartialRoiNotes.push(t("stats.noteMissingPartialItem", { group: g.name, cnt: missingRoiLanes }));
      }
      if (droppedLanes > 0) {
        droppedRefLaneNotes.push(t("stats.noteDroppedRefItem", { group: g.name, cnt: droppedLanes }));
      }
      if (sigParts.length && hasNonZeroVal) {
        const sig = sigParts.join("|");
        if (seenSigs.has(sig)) duplicateBatchNotes.push(t("stats.noteDupBatchPair", { g1: g.name, g2: seenSigs.get(sig) }));
        else seenSigs.set(sig, g.name);
      }
    });

    return {
      protein: targetProtein,
      records,
      missingRefGroups,
      missingTargetRoiGroups,
      missingPartialRoiNotes,
      zeroRefGroups,
      droppedRefLaneNotes,
      duplicateProteinGroups,
      unconfirmedRoiNotes,
      duplicateBatchNotes,
      statsTargetBitDepthGroups,
      statsTargetRefBitMismatch,
    };
  }

  function formatAnovaBannerText(anova, brownForsythe, compact = false) {
    if (!anova && !brownForsythe) return "";
    const fmtP = (p) => (p < 0.0001 ? "< 0.0001" : p.toFixed(4));
    const fmtF = (f) => (Number.isFinite(f) ? f.toFixed(2) : "∞");
    if (anova && anova.ggApplied) {
      return `${anova.type} (ε=${anova.epsilon.toFixed(3)}): F(${anova.df1.toFixed(2)}, ${anova.df2.toFixed(2)}) = ${fmtF(anova.F)}, p = ${fmtP(anova.pValue)} (${anova.sig})`;
    }
    if ((anova && anova.unequalVar) || (!anova && brownForsythe)) {
      const parts = [];
      if (anova) {
        parts.push(`Welch: W(${anova.df1}, ${Number.isFinite(anova.df2) ? anova.df2.toFixed(2) : "∞"}) = ${fmtF(anova.F)}, p = ${fmtP(anova.pValue)} (${anova.sig})`);
      }
      if (brownForsythe) {
        parts.push(`Brown-Forsythe: F*(${brownForsythe.df1}, ${Number.isFinite(brownForsythe.df2) ? brownForsythe.df2.toFixed(2) : "∞"}) = ${fmtF(brownForsythe.F)}, p = ${fmtP(brownForsythe.pValue)} (${brownForsythe.sig})`);
      }
      return parts.join(" | ");
    }
    const dfDeductNote =
      !compact && anova.batchDfDeduct > 0
        ? t("stats.batchDfNote", { n: anova.batchDfDeduct })
        : "";
    return `${anova.type}: F(${anova.df1}, ${anova.df2}) = ${fmtF(anova.F)}, p = ${fmtP(anova.pValue)} (${anova.sig})${dfDeductNote}`;
  }

  function getStatsExportBaseName() {
    const proteins = Array.isArray(lastStatsExportData?.proteins)
      ? lastStatsExportData.proteins.filter(Boolean)
      : lastStatsExportData?.protein
        ? [lastStatsExportData.protein]
        : [];
    if (!proteins.length) return "WB";
    if (proteins.length === 1) return sanitizeFilename(proteins[0], "WB");
    const head = proteins.slice(0, 3).join("_");
    const suffix = proteins.length > 3 ? t("stats.multiFileSuffix", { n: proteins.length }) : "";
    return sanitizeFilename(`${head}${suffix}`, t("stats.multiFileFallback"));
  }

  function updateStatsChartAndTable() {
    const selectedGroupIds = [...document.querySelectorAll(".stats-grp-cb:checked")].map((el) => el.value);
    const selectedGroups = state.groups.filter((g) => selectedGroupIds.includes(g.id));

    const metric = document.getElementById("statsMetricSelect").value;

    // 依統計指標動態過濾可選蛋白：
    // - ratio（目標 / 內參或總蛋白比值）：排除作為基準或角色為內參／總蛋白的條帶（避免自己除以自己恆等於 1）
    // - raw（扣除背景原始灰階值）：保留內參與總蛋白並排於後方標註 [內參 / QC] 或 [總蛋白 TPN / QC]，方便檢視上樣穩定度
    const proteinMeta = new Map(); // name -> { hasTarget: boolean, hasRef: boolean, hasTpn: boolean }
    selectedGroups.forEach((g) => {
      g.blots.forEach((b) => {
        const pName = (b.name || "").trim() || t("common.untitledProtein");
        const isTpn = b.role === "total_protein";
        const isRef = b.id === g.refBlotId || isNormalizationRole(b.role);
        if (!proteinMeta.has(pName)) {
          proteinMeta.set(pName, { hasTarget: false, hasRef: false, hasTpn: false });
        }
        const meta = proteinMeta.get(pName);
        if (isTpn) meta.hasTpn = true;
        if (isRef) meta.hasRef = true;
        else meta.hasTarget = true;
      });
    });

    const targetProteins = [];
    const refOnlyProteins = [];
    for (const [name, meta] of proteinMeta.entries()) {
      if (meta.hasTarget) targetProteins.push({ name, isRefOnly: false, isTpnOnly: false });
      else if (meta.hasRef) refOnlyProteins.push({ name, isRefOnly: true, isTpnOnly: meta.hasTpn });
    }

    const rawProteinOptions =
      metric === "ratio" ? targetProteins : [...targetProteins, ...refOnlyProteins];
    const availableNameSet = new Set(rawProteinOptions.map((p) => p.name));
    statsProteinOrder = statsProteinOrder.filter((name) => availableNameSet.has(name));
    rawProteinOptions.forEach((p) => {
      if (!statsProteinOrder.includes(p.name)) statsProteinOrder.push(p.name);
    });
    const optionByName = new Map(rawProteinOptions.map((p) => [p.name, p]));
    const proteinOptions = statsProteinOrder.map((name) => optionByName.get(name)).filter(Boolean);

    for (const name of [...selectedStatsProteins]) {
      if (!availableNameSet.has(name)) selectedStatsProteins.delete(name);
    }
    if (proteinOptions.length) {
      if (!statsProteinsInitialized || (selectedStatsProteins.size === 0 && !statsProteinExplicitEmpty)) {
        selectedStatsProteins.add(proteinOptions[0].name);
        statsProteinsInitialized = true;
      }
    } else {
      statsProteinsInitialized = false;
      statsProteinExplicitEmpty = false;
    }

    const proteinChecksHost = document.getElementById("statsProteinCheckboxes");
    if (proteinChecksHost) {
      if (proteinOptions.length) {
        proteinChecksHost.innerHTML = proteinOptions
          .map((p, idx) => {
            const checked = selectedStatsProteins.has(p.name);
            const showOrder = proteinOptions.length > 1;
            const orderBtns = showOrder
              ? `<span class="stats-protein-order-btns">
                  <button type="button" class="icon-btn-xs" data-move-stats-protein="${escapeHtml(p.name)}" data-dir="-1" title="${escapeHtml(t("stats.moveProteinUpTitle"))}" ${idx === 0 ? "disabled" : ""}>↑</button>
                  <button type="button" class="icon-btn-xs" data-move-stats-protein="${escapeHtml(p.name)}" data-dir="1" title="${escapeHtml(t("stats.moveProteinDownTitle"))}" ${idx === proteinOptions.length - 1 ? "disabled" : ""}>↓</button>
                </span>`
              : "";
            const qcTag = p.isRefOnly ? (p.isTpnOnly ? t("stats.tagTpnQc") : t("stats.tagRefQc")) : "";
            return `
            <div class="stats-protein-item">
              <label class="ctrl-check" title="${escapeHtml(p.name)}${escapeHtml(qcTag)}">
                <input type="checkbox" class="stats-protein-cb" value="${escapeHtml(p.name)}" ${checked ? "checked" : ""}>
                <span>${escapeHtml(p.name)}${escapeHtml(qcTag)}</span>
              </label>
              ${orderBtns}
            </div>`;
          })
          .join("");
      } else {
        proteinChecksHost.innerHTML = `<div style="color:#64748b;font-size:12px;padding:4px 2px;">${escapeHtml(
          metric === "ratio" && refOnlyProteins.length ? t("stats.noTargetOpt") : t("stats.noDataOpt")
        )}</div>`;
      }
    }

    const selectedProteins = proteinOptions
      .filter((p) => selectedStatsProteins.has(p.name))
      .map((p) => p.name);
    const isMultiSelection = selectedProteins.length > 1;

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
    if (perBatchWrapEl) {
      perBatchWrapEl.style.opacity = perBatchEnabled ? "1" : "0.45";
      const labelSpan = perBatchWrapEl.querySelector("span");
      if (labelSpan) {
        labelSpan.textContent = isPaired ? t("stats.perBatchPairedLabel") : t("stats.perBatchLabel");
      }
    }
    const perBatchNorm = Boolean(perBatchCheckEl && perBatchCheckEl.checked && perBatchEnabled);
    const useLog2 = document.getElementById("statsLog2Check").checked;
    const errorType = document.getElementById("statsErrorBarSelect").value;
    const showDots = document.getElementById("statsShowDotsCheck").checked;
    const pairLinesWrapEl = document.getElementById("statsShowPairLinesWrap");
    const pairLinesCheckEl = document.getElementById("statsShowPairLinesCheck");
    if (pairLinesWrapEl) pairLinesWrapEl.hidden = !isPaired || isMultiSelection;
    const showPairLines = Boolean(isPaired && !isMultiSelection && pairLinesCheckEl && pairLinesCheckEl.checked);
    const showSig = document.getElementById("statsShowSigCheck").checked;
    const journalBw = Boolean(document.getElementById("statsJournalBwCheck")?.checked);

    const subtitleEl = document.getElementById("statsMethodSubtitle");
    const pHeadEl = document.getElementById("statsPValColHead");
    const proteinColHead = document.getElementById("statsProteinColHead");
    const pairwiseProteinHead = document.getElementById("statsPairwiseProteinHead");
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

    // 依序收集各選定蛋白的跨圖組記錄
    const collectedInputs = selectedProteins.map((pName) =>
      collectProteinStatsInput(selectedGroups, pName, metric)
    );
    const expGroups = [];
    const expGroupSet = new Set();
    collectedInputs.forEach((inp) => {
      inp.records.forEach((r) => {
        if (!expGroupSet.has(r.group)) {
          expGroupSet.add(r.group);
          expGroups.push(r.group);
        }
      });
    });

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
    const logSuffix = useLog2 ? t("stats.logSuffix") : "";
    const multiPrefix = isMultiSelection ? `${t("stats.multiIndPrefix")}${anovaPrefix}` : anovaPrefix;
    if (subtitleEl) {
      if (testMethod === "anova_tukey") {
        subtitleEl.textContent = activeWelchAnova
          ? t("stats.subT3Pairwise", { prefix: multiPrefix, log: logSuffix })
          : t("stats.subTukeyPairwise", { prefix: multiPrefix, log: logSuffix });
      } else if (testMethod === "anova_dunnett") {
        subtitleEl.textContent = activeWelchAnova
          ? t("stats.subT3Ctrl", { prefix: multiPrefix, log: logSuffix })
          : t("stats.subDunnettCtrl", { prefix: multiPrefix, log: logSuffix });
      } else {
        subtitleEl.textContent = t("stats.subTTest", {
          multi: isMultiSelection ? t("stats.multiIndPrefix") : "",
          kind: isPaired ? "Paired" : "Welch's",
          log: logSuffix,
        });
      }
    }
    if (pHeadEl) {
      if (activeWelchAnova && (testMethod === "anova_tukey" || testMethod === "anova_dunnett")) {
        pHeadEl.textContent = t("stats.pHeadT3");
      } else if (testMethod === "anova_tukey") {
        pHeadEl.textContent = t("stats.pHeadTukey");
      } else if (testMethod === "anova_dunnett") {
        pHeadEl.textContent = t("stats.pHeadDunnett");
      } else {
        pHeadEl.textContent = isPaired ? t("stats.pHeadPairedT") : t("stats.pHeadWelchT");
      }
    }

    const ctrlSel = document.getElementById("statsControlSelect");
    const prevCtrl = ctrlSel.value;
    const savedCtrl = state?.statsConfig?.controlGroup || "";
    const preferredCtrl =
      (prevCtrl && expGroups.includes(prevCtrl) && prevCtrl) ||
      (savedCtrl && expGroups.includes(savedCtrl) && savedCtrl) ||
      selectedGroups.map((g) => g.controlGroup).find((c) => c && expGroups.includes(c)) ||
      expGroups[0] ||
      "";
    ctrlSel.innerHTML = expGroups.length
      ? expGroups.map((g) => `<option value="${escapeHtml(g)}" ${g === preferredCtrl ? "selected" : ""}>${escapeHtml(dispGroup(g))}</option>`).join("")
      : `<option value="">${escapeHtml(t("stats.noGroupsOpt"))}</option>`;
    const controlGroup = ctrlSel.value;

    const chartWrap = document.getElementById("statsChartWrap");
    const summaryBody = document.getElementById("statsSummaryBody");

    const validInputs = collectedInputs.filter((inp) => inp.records.length > 0);
    if (!selectedProteins.length || !validInputs.length) {
      const firstInp = collectedInputs[0];
      const missingTargetRoiGroups = firstInp?.missingTargetRoiGroups || [];
      const zeroRefGroups = firstInp?.zeroRefGroups || [];
      const missingRefGroups = firstInp?.missingRefGroups || [];
      const targetLabel = selectedProteins.join(listSep());
      chartWrap.innerHTML = `<div style="color:#64748b;padding:48px;margin:auto;">${escapeHtml(
        proteinOptions.length && !selectedProteins.length
          ? t("stats.emptySelectProtein")
          : metric === "ratio" && !proteinOptions.length && refOnlyProteins.length
            ? t("stats.emptyRefOnly")
            : missingTargetRoiGroups.length && !zeroRefGroups.length && !missingRefGroups.length
              ? t("stats.emptyNoTargetRoi", { label: targetLabel })
              : zeroRefGroups.length
                ? t("stats.emptyZeroRef")
                : missingRefGroups.length
                  ? t("stats.emptyNoRef")
                  : t("stats.emptyUploadFirst")
      )}</div>`;
      summaryBody.innerHTML = "";
      if (proteinColHead) proteinColHead.hidden = true;
      if (pairwiseProteinHead) pairwiseProteinHead.hidden = true;
      if (anovaBanner) anovaBanner.hidden = true;
      if (recommendBox) recommendBox.hidden = true;
      if (warningsBox) {
        const emptyWarns = [];
        if (missingTargetRoiGroups.length) {
          emptyWarns.push(t("stats.warnEmptyNoTargetRoi", { label: targetLabel, groups: missingTargetRoiGroups.join(listSep()) }));
        }
        if (missingRefGroups.length) {
          emptyWarns.push(t("stats.warnEmptyNoRef", { groups: missingRefGroups.join(listSep()) }));
        }
        if (zeroRefGroups.length) {
          emptyWarns.push(t("stats.warnEmptyZeroRef", { groups: zeroRefGroups.join(listSep()) }));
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

    const proteinEntries = validInputs.map((inp) => {
      const laneOrderIncomplete = Boolean(inp.droppedRefLaneNotes.length || inp.missingPartialRoiNotes.length);
      const statsResult = window.BlotStats.summarizeGroups(
        inp.records,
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
      return { protein: inp.protein, input: inp, statsResult };
    });

    const isMultiChart = proteinEntries.length > 1;
    const primaryEntry = proteinEntries[0];
    const primaryResult = primaryEntry.statsResult;

    const formatSingleTestMethodLabel = (res) => {
      const effPrefix = res.isPaired
        ? res.useGG
          ? "RM-ANOVA (GG)"
          : "RM-ANOVA"
        : res.useWelchAnova
          ? "Welch / Brown-Forsythe ANOVA"
          : "One-way ANOVA";
      return res.testMethod === "welch"
        ? res.isPaired
          ? t("stats.methodPairedT")
          : t("stats.methodWelchT")
        : res.testMethod === "anova_tukey"
          ? res.useWelchAnova
            ? t("stats.methodT3Pairwise")
            : t("stats.methodTukey", { prefix: effPrefix })
          : res.useWelchAnova
            ? t("stats.methodT3Ctrl")
            : t("stats.methodDunnett", { prefix: effPrefix });
    };

    const formatShortMethodTag = (res) => {
      if (res.testMethod === "welch") return res.isPaired ? "Paired t" : "Welch t";
      if (res.testMethod === "anova_tukey") return res.useWelchAnova ? "Dunnett's T3" : "Tukey";
      return res.useWelchAnova ? "Dunnett's T3" : "Dunnett";
    };

    if (recommendBox) {
      if (!isMultiChart) {
        const recommendation = primaryResult.recommendation;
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
      } else {
        const recItems = proteinEntries
          .map((pe) => ({ protein: pe.protein, rec: pe.statsResult.recommendation }))
          .filter((it) => it.rec && it.rec.title);
        if (recItems.length) {
          const unmatchedItems = recItems.filter((it) => !it.rec.matched);
          const allMatched = unmatchedItems.length === 0;
          recommendBox.classList.toggle("is-matched", allMatched);
          if (allMatched) {
            const uniqueTitles = [...new Set(recItems.map((it) => it.rec.title))];
            const titleText =
              uniqueTitles.length === 1
                ? uniqueTitles[0]
                : t("stats.multiRecAllOkTitle", { n: proteinEntries.length });
            const metaText = t("stats.multiRecAllOkMeta", { n: proteinEntries.length });
            const detailHtml =
              uniqueTitles.length === 1
                ? escapeHtml(recItems[0].rec.detail)
                : recItems
                    .map((it) => `<div><b>[${escapeHtml(it.protein)}]</b> ${escapeHtml(it.rec.title)} (${escapeHtml(it.rec.meta)})</div>`)
                    .join("");
            recommendBox.innerHTML = `
              <div class="stats-recommend-head">
                <span class="stats-recommend-title">✓ ${escapeHtml(titleText)}</span>
                <span class="stats-recommend-meta">${escapeHtml(metaText)}</span>
              </div>
              <div class="stats-recommend-detail">${detailHtml}</div>`;
          } else {
            const firstUnmatched = unmatchedItems[0];
            const titleText =
              unmatchedItems.length === 1
                ? `[${firstUnmatched.protein}] ${firstUnmatched.rec.title}`
                : t("stats.multiRecWarnTitle", {
                    unmatched: unmatchedItems.length,
                    total: proteinEntries.length,
                    names: unmatchedItems.map((u) => u.protein).join(listSep()),
                  });
            const metaText = t("stats.multiRecWarnMeta", { total: proteinEntries.length, unmatched: unmatchedItems.length });
            const detailHtml = unmatchedItems
              .map(
                (u) =>
                  `<div><b>[${escapeHtml(u.protein)}]</b> ${escapeHtml(u.rec.title)} (${escapeHtml(u.rec.meta)}): ${escapeHtml(u.rec.detail)}</div>`
              )
              .join("");
            recommendBox.innerHTML = `
              <div class="stats-recommend-head">
                <span class="stats-recommend-title">🧭 ${escapeHtml(titleText)}</span>
                <span class="stats-recommend-meta">${escapeHtml(metaText)}</span>
              </div>
              <div class="stats-recommend-detail">${detailHtml}</div>`;
          }
          recommendBox.hidden = false;
        } else {
          recommendBox.classList.remove("is-matched");
          recommendBox.innerHTML = "";
          recommendBox.hidden = true;
        }
      }
    }

    const allWarnings = [];
    const seenWarnSet = new Set();
    const pushWarn = (msg) => {
      if (msg && !seenWarnSet.has(msg)) {
        seenWarnSet.add(msg);
        allWarnings.push(msg);
      }
    };

    const skippedProteins = collectedInputs.filter((inp) => !inp.records.length).map((inp) => inp.protein);
    if (skippedProteins.length) {
      pushWarn(t("stats.warnSkippedProteins", { proteins: skippedProteins.join(listSep()) }));
    }

    proteinEntries.forEach(({ protein: pName, input: inp, statsResult }) => {
      const pTag = isMultiChart ? `[${pName}] ` : "";
      if (inp.missingRefGroups.length) {
        pushWarn(t("stats.warnMissingRefGroups", { groups: inp.missingRefGroups.join(listSep()) }));
      }
      if (inp.zeroRefGroups.length) {
        pushWarn(t("stats.warnZeroRefGroups", { groups: inp.zeroRefGroups.join(listSep()) }));
      }
      if (inp.missingTargetRoiGroups.length) {
        pushWarn(t("stats.warnMissingTargetRoiGroups", { protein: pName, groups: inp.missingTargetRoiGroups.join(listSep()) }));
      }
      if (inp.missingPartialRoiNotes.length) {
        pushWarn(t("stats.warnMissingPartialRoi", { protein: pName, notes: inp.missingPartialRoiNotes.join(listSep()) }));
      }
      if (inp.droppedRefLaneNotes.length) {
        pushWarn(t("stats.warnDroppedRefLanes", { pTag, notes: inp.droppedRefLaneNotes.join(listSep()) }));
      }
      if (inp.duplicateProteinGroups.length) {
        pushWarn(t("stats.warnDuplicateProtein", { notes: inp.duplicateProteinGroups.join(listSep()) }));
      }
      if (inp.unconfirmedRoiNotes.length) {
        pushWarn(t("stats.warnUnconfirmedRoi", { notes: inp.unconfirmedRoiNotes.join(listSep()) }));
      }
      if (inp.duplicateBatchNotes.length) {
        pushWarn(t("stats.warnDuplicateBatch", { pTag, notes: inp.duplicateBatchNotes.join(listSep()) }));
      }
      if (inp.statsTargetRefBitMismatch.length) {
        pushWarn(t("stats.warnTargetRefBit", { pTag, notes: inp.statsTargetRefBitMismatch.join(listSep()) }));
      }
      if (inp.statsTargetBitDepthGroups.size > 1) {
        const desc = [...inp.statsTargetBitDepthGroups.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([bits, gSet]) => `${bits}-bit (${[...gSet].join(listSep())})`)
          .join(" vs ");
        pushWarn(t("stats.warnMixedBitGroups", { pTag, desc }));
      }
      (statsResult.warnings || []).forEach((w) => pushWarn(`${pTag}${w}`));
    });

    if (isMultiChart) {
      const partialGroupProteins = proteinEntries
        .filter((pe) => pe.statsResult.summaries.length < expGroups.length)
        .map((pe) => pe.protein);
      if (partialGroupProteins.length) {
        pushWarn(t("stats.warnPartialGroups", { proteins: partialGroupProteins.join(listSep()) }));
      }
      const mixedMethodsCheck = new Set(proteinEntries.map((pe) => formatSingleTestMethodLabel(pe.statsResult)));
      if (mixedMethodsCheck.size > 1) {
        const desc = proteinEntries
          .map((pe) => `${pe.protein} (${formatShortMethodTag(pe.statsResult)})`)
          .join(listSep());
        pushWarn(t("stats.warnMixedProteinMethods", { desc }));
      }
      if (!normalize) {
        const perProtMax = proteinEntries
          .map((pe) => Math.max(0, ...pe.statsResult.summaries.map((s) => s.mean)))
          .filter((v) => v > 0);
        if (perProtMax.length >= 2) {
          const ratioSpread = Math.max(...perProtMax) / Math.min(...perProtMax);
          if (ratioSpread > 10) {
            pushWarn(t("stats.warnMultiScaleSpread", { spread: ratioSpread.toFixed(1) }));
          }
        }
      }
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
      if (testMethod === "anova_dunnett" || testMethod === "anova_tukey") {
        if (!isMultiChart) {
          const txt = formatAnovaBannerText(primaryResult.anova, primaryResult.brownForsythe, false);
          if (txt) {
            anovaBanner.textContent = txt;
            anovaBanner.style.whiteSpace = "";
            anovaBanner.hidden = false;
          } else {
            anovaBanner.hidden = true;
          }
        } else {
          const bannerParts = proteinEntries
            .map((pe) => {
              const t = formatAnovaBannerText(pe.statsResult.anova, pe.statsResult.brownForsythe, true);
              return t ? `${pe.protein}: ${t}` : "";
            })
            .filter(Boolean);
          if (bannerParts.length) {
            const pipeSep = window.WBCraftI18n && window.WBCraftI18n.isEn() ? " | " : " ｜ ";
            anovaBanner.textContent = bannerParts.join(pipeSep);
            anovaBanner.style.whiteSpace = "normal";
            anovaBanner.hidden = false;
          } else {
            anovaBanner.hidden = true;
          }
        }
      } else {
        anovaBanner.hidden = true;
      }
    }

    const allSelectedUseTpn =
      selectedGroups.length > 0 &&
      selectedGroups.every((g) => {
        const rb = g.refBlotId ? g.blots.find((b) => b.id === g.refBlotId) : null;
        return rb && rb.role === "total_protein";
      });
    const yLabel = normalize
      ? "Relative Expression (Fold of Control)"
      : metric === "ratio"
        ? allSelectedUseTpn
          ? "Target / Total Protein Ratio (TPN)"
          : "Target / Reference Ratio"
        : "Net Integrated Density";

    const perProteinMethodLabels = proteinEntries.map((pe) => formatSingleTestMethodLabel(pe.statsResult));
    const uniqueMethodLabels = [...new Set(perProteinMethodLabels)];
    const hasMixedMethods = uniqueMethodLabels.length > 1;
    const anyUseWelchAnova = proteinEntries.some((pe) => pe.statsResult.useWelchAnova);
    const anyUseGG = proteinEntries.some((pe) => pe.statsResult.useGG);
    const anyApplyPerBatch = proteinEntries.some((pe) => pe.statsResult.applyPerBatch);
    const anyAnovaMethod = proteinEntries.some(
      (pe) => pe.statsResult.testMethod === "anova_dunnett" || pe.statsResult.testMethod === "anova_tukey"
    );
    const allWelchT = proteinEntries.every((pe) => pe.statsResult.testMethod === "welch");
    const hasNonPairwiseProtein = proteinEntries.some((pe) => pe.statsResult.testMethod === "welch");

    // 依實際各蛋白檢定結果校正頂部副標與摘要表 p 值欄名，避免混合 2 組（t-test）與 ≥3 組（ANOVA）時文案落差
    if (subtitleEl) {
      if (hasMixedMethods) {
        const methodSummary = proteinEntries
          .map((pe) => `${pe.protein}: ${formatShortMethodTag(pe.statsResult)}`)
          .join(listSep());
        subtitleEl.textContent = t("stats.subMixed", { summary: methodSummary, log: logSuffix });
      } else if (allWelchT) {
        subtitleEl.textContent = t("stats.subTTest", {
          multi: isMultiChart ? t("stats.multiIndPrefix") : "",
          kind: primaryResult.isPaired ? "Paired" : "Welch's",
          log: logSuffix,
        });
      }
    }

    if (!isMultiChart) {
      lastStatsSvg = window.BlotStats.renderBarChartSvg(primaryResult.summaries, {
        title: primaryEntry.protein,
        yLabel,
        errorType,
        showDots,
        showPairLines,
        canDrawPairLines: primaryResult.canDrawPairLines,
        showSig,
        journalBw,
        pairwise: primaryResult.pairwise,
        testMethod,
      });
    } else {
      lastStatsSvg = window.BlotStats.renderGroupedBarChartSvg(
        proteinEntries.map((pe) => ({ protein: pe.protein, summaries: pe.statsResult.summaries })),
        expGroups,
        {
          yLabel,
          errorType,
          showDots,
          showSig,
          journalBw,
          testMethod,
          hasNonPairwiseProtein,
        }
      );
    }

    if (pHeadEl) {
      if (hasMixedMethods) {
        pHeadEl.textContent = t("stats.pHeadMixed");
      } else if (allWelchT) {
        pHeadEl.textContent = primaryResult.isPaired ? t("stats.pHeadPairedT") : t("stats.pHeadWelchT");
      } else if (anyUseWelchAnova && anyAnovaMethod) {
        pHeadEl.textContent = t("stats.pHeadT3");
      } else if (primaryResult.testMethod === "anova_tukey") {
        pHeadEl.textContent = t("stats.pHeadTukey");
      } else if (primaryResult.testMethod === "anova_dunnett") {
        pHeadEl.textContent = t("stats.pHeadDunnett");
      }
    }

    const testMethodLabel = hasMixedMethods
      ? t("stats.methodMixed", {
          summary: proteinEntries
            .map((pe) => `${pe.protein}: ${formatShortMethodTag(pe.statsResult)}`)
            .join(semiSep()),
        })
      : uniqueMethodLabels[0];

    const allExportRecords = proteinEntries.flatMap((pe) => pe.input.records);
    lastStatsExportData = {
      isMultiProtein: isMultiChart,
      protein: primaryEntry.protein,
      proteins: proteinEntries.map((pe) => pe.protein),
      summaries: primaryResult.summaries,
      pairwise: primaryResult.pairwise,
      records: primaryEntry.input.records,
      pairedMatrix: primaryResult.pairedMatrix || null,
      proteinEntries: proteinEntries.map((pe) => ({
        protein: pe.protein,
        summaries: pe.statsResult.summaries,
        anova: pe.statsResult.anova,
        brownForsythe: pe.statsResult.brownForsythe,
        pairwise: pe.statsResult.pairwise,
        pairedMatrix: pe.statsResult.pairedMatrix || null,
        pairedCollapsedTechReps: pe.statsResult.pairedCollapsedTechReps,
        displayScaleDiffersFromStat: pe.statsResult.displayScaleDiffersFromStat,
        testMethod: pe.statsResult.testMethod,
        testMethodLabel: formatSingleTestMethodLabel(pe.statsResult),
        shortMethodTag: formatShortMethodTag(pe.statsResult),
        useWelchAnova: pe.statsResult.useWelchAnova,
        useGG: pe.statsResult.useGG,
        applyPerBatch: pe.statsResult.applyPerBatch,
        batchDfDeduct: pe.statsResult.batchDfDeduct || 0,
        log2Blocked: Boolean(pe.statsResult.log2Blocked),
        records: pe.input.records,
        exportRecords: Array.isArray(pe.statsResult.exportRecords) ? pe.statsResult.exportRecords : [],
      })),
      meta: {
        metric,
        testMethod: hasMixedMethods ? "mixed" : primaryResult.testMethod,
        testMethodLabel,
        hasMixedMethods,
        isPaired: primaryResult.isPaired,
        useGG: anyUseGG,
        useWelchAnova: anyUseWelchAnova,
        useLog2: primaryResult.useLog2,
        normalize,
        applyPerBatch: anyApplyPerBatch,
        batchDfDeduct: primaryResult.batchDfDeduct || 0,
        pairedCollapsedTechReps: proteinEntries.some((pe) => pe.statsResult.pairedCollapsedTechReps),
        pairMode: proteinEntries.map((pe) => pe.statsResult.pairMode).find(Boolean) || null,
        hasAnyPairId: allExportRecords.some((r) => Boolean(r.pairEnabled)),
        hasAnySampleId: allExportRecords.some((r) => Boolean(r.sampleId) || Boolean(r.sampleEnabled)),
        statScaleMode: primaryResult.useLog2
          ? "log2"
          : !primaryResult.isPaired && anyApplyPerBatch
            ? "per_batch_norm"
            : "raw",
        displayScaleDiffersFromStat: proteinEntries.some((pe) => pe.statsResult.displayScaleDiffersFromStat),
        controlGroup,
      },
    };
    chartWrap.innerHTML = lastStatsSvg.svg;

    if (proteinColHead) proteinColHead.hidden = !isMultiChart;
    if (!isMultiChart) {
      summaryBody.innerHTML = primaryResult.summaries
        .map(
          (s) => `
      <tr>
        <td><b>${escapeHtml(dispGroup(s.group))}</b></td>
        <td class="num-cell">${s.n}</td>
        <td class="num-cell">${s.mean.toFixed(4)}</td>
        <td class="num-cell">${s.sd.toFixed(4)}</td>
        <td class="num-cell">${s.sem.toFixed(4)}</td>
        <td class="num-cell">${s.pValue != null ? (s.pValue < 0.0001 ? "< 0.0001" : s.pValue.toFixed(4)) : "—"}</td>
        <td><b>${escapeHtml(s.sig)}</b></td>
      </tr>`
        )
        .join("");
    } else {
      summaryBody.innerHTML = proteinEntries
        .flatMap((pe, pIdx) => {
          const st = window.BlotStats.getGroupedSeriesStyle
            ? window.BlotStats.getGroupedSeriesStyle(pIdx, journalBw)
            : { fill: "#0f766e", stroke: "#0f172a" };
          const swatch = `<span class="stats-protein-swatch" style="background:${st.fill};border-color:${st.stroke};"></span>`;
          const methodTag = formatShortMethodTag(pe.statsResult);
          const methodBadge = hasMixedMethods
            ? ` <span class="tag-pill tag-method" title="${escapeHtml(formatSingleTestMethodLabel(pe.statsResult))}">${escapeHtml(methodTag)}</span>`
            : "";
          return pe.statsResult.summaries.map(
            (s) => `
      <tr>
        <td>${swatch}<b>${escapeHtml(pe.protein)}</b>${methodBadge}</td>
        <td><b>${escapeHtml(dispGroup(s.group))}</b></td>
        <td class="num-cell">${s.n}</td>
        <td class="num-cell">${s.mean.toFixed(4)}</td>
        <td class="num-cell">${s.sd.toFixed(4)}</td>
        <td class="num-cell">${s.sem.toFixed(4)}</td>
        <td class="num-cell" title="${escapeHtml(methodTag)}">${s.pValue != null ? (s.pValue < 0.0001 ? "< 0.0001" : s.pValue.toFixed(4)) : "—"}</td>
        <td><b>${escapeHtml(s.sig)}</b></td>
      </tr>`
          );
        })
        .join("");
    }

    if (pairwiseCard && pairwiseBody) {
      const pairwiseEntries = proteinEntries.filter(
        (pe) => Array.isArray(pe.statsResult.pairwise) && pe.statsResult.pairwise.length > 0
      );
      const allPairwiseRows = pairwiseEntries.flatMap((pe) =>
        pe.statsResult.pairwise.map((p) => ({ protein: pe.protein, ...p }))
      );
      if (testMethod === "anova_tukey" && allPairwiseRows.length) {
        const pairwiseUsesT3 = pairwiseEntries.some((pe) => pe.statsResult.useWelchAnova);
        const showStatDiffCol = Boolean(pairwiseEntries.some((pe) => pe.statsResult.displayScaleDiffersFromStat));
        const scaleNote = useLog2
          ? t("stats.pairwiseScaleLog2")
          : showStatDiffCol
            ? t("stats.pairwiseScaleRaw")
            : "";
        if (pairwiseTitle) {
          pairwiseTitle.textContent = pairwiseUsesT3
            ? t("stats.pairwiseTitleT3")
            : t("stats.pairwiseTitleTukey");
        }
        if (pairwiseSub) {
          pairwiseSub.textContent = pairwiseUsesT3
            ? t("stats.pairwiseSubT3", { scaleNote })
            : t("stats.pairwiseSubTukey", { scaleNote });
        }
        if (pairwiseDiffHead) {
          pairwiseDiffHead.textContent = showStatDiffCol
            ? normalize
              ? t("stats.thPairDiffNorm")
              : t("stats.thPairDiffLin")
            : t("stats.thPairDiff");
        }
        if (pairwiseStatDiffHead) {
          pairwiseStatDiffHead.hidden = !showStatDiffCol;
          pairwiseStatDiffHead.textContent = useLog2 ? t("stats.thPairStatDiffLog2") : t("stats.thPairStatDiffRaw");
        }
        if (pairwiseStatHead) pairwiseStatHead.textContent = pairwiseUsesT3 ? t("stats.thPairStatT") : t("stats.thPairStatQ");
        if (pairwisePHead) pairwisePHead.textContent = pairwiseUsesT3 ? t("stats.thPairPT3") : t("stats.thPairPTukey");
        if (pairwiseProteinHead) pairwiseProteinHead.hidden = !isMultiChart;
        pairwiseCard.hidden = false;
        pairwiseBody.innerHTML = allPairwiseRows
          .map(
            (p) => `
          <tr>
            ${isMultiChart ? `<td><b>${escapeHtml(p.protein)}</b></td>` : ""}
            <td><b>${escapeHtml(dispGroup(p.groupA))}</b> vs <b>${escapeHtml(dispGroup(p.groupB))}</b></td>
            <td class="num-cell">${p.meanDiff.toFixed(4)}</td>
            ${showStatDiffCol ? `<td class="num-cell">${p.statMeanDiff.toFixed(4)}</td>` : ""}
            <td class="num-cell">${p.qValue == null ? "—" : Number.isFinite(p.qValue) ? p.qValue.toFixed(3) : "∞"}</td>
            <td class="num-cell">${p.pValue != null ? (p.pValue < 0.0001 ? "< 0.0001" : p.pValue.toFixed(4)) : "—"}</td>
            <td><b>${escapeHtml(p.sig)}</b></td>
          </tr>`
          )
          .join("");
      } else {
        if (pairwiseProteinHead) pairwiseProteinHead.hidden = true;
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

  function sanitizeXlsxSheetName(name, usedNames) {
    let base = String(name || "Sheet")
      .replace(/[:\\/?*\[\]]/g, "_")
      .trim();
    if (!base) base = "Sheet";
    base = base.slice(0, 31);
    let candidate = base;
    let idx = 2;
    while (usedNames.has(candidate)) {
      const suffix = `_${idx++}`;
      candidate = base.slice(0, 31 - suffix.length) + suffix;
    }
    usedNames.add(candidate);
    return candidate;
  }

  function sanitizeXlsxCell(val) {
    if (val === null || val === undefined) return "";
    if (typeof val === "number") return Number.isFinite(val) ? val : "";
    if (typeof val === "boolean") return val;
    // Native .xlsx string cells (t="s") are never evaluated as formulas by Excel,
    // so preserve exact text (e.g., "+Drug", "-Ctrl", "-/-") without adding a literal quote.
    return String(val);
  }

  function computeXlsxColWidths(aoa) {
    const widths = [];
    const displayLen = (str) => {
      let len = 0;
      for (const ch of String(str ?? "")) {
        len += ch.charCodeAt(0) > 255 ? 2 : 1;
      }
      return len;
    };
    (aoa || []).forEach((row) => {
      if (!Array.isArray(row)) return;
      row.forEach((cell, ci) => {
        const w = displayLen(cell);
        if (!widths[ci] || w > widths[ci]) widths[ci] = w;
      });
    });
    return widths.map((w) => ({ wch: Math.max(10, Math.min(48, w + 3)) }));
  }

  function downloadXlsx(filename, sheets) {
    if (!window.XLSX || !window.XLSX.utils) {
      showToast(t("toast.excelFallbackCsv"));
      if (sheets && sheets[0] && sheets[0].rows && sheets[0].rows.length) {
        const [hdr, ...rest] = sheets[0].rows;
        downloadCsv(filename.replace(/\.xlsx$/i, ".csv"), hdr, rest);
      }
      return;
    }
    const wb = window.XLSX.utils.book_new();
    const usedNames = new Set();
    (sheets || []).forEach((sh) => {
      const safeRows = (sh.rows || []).map((row) =>
        Array.isArray(row) ? row.map(sanitizeXlsxCell) : []
      );
      const ws = window.XLSX.utils.aoa_to_sheet(safeRows);
      ws["!cols"] = computeXlsxColWidths(safeRows);
      const sheetName = sanitizeXlsxSheetName(sh.name || "Sheet1", usedNames);
      window.XLSX.utils.book_append_sheet(wb, ws, sheetName);
    });
    const out = window.XLSX.write(wb, { bookType: "xlsx", type: "array" });
    const blob = new Blob([out], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    triggerDownload(blob, filename);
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
    const base = createEmptyGroup(t("common.defaultGroupName", { n: 1 }));
    const groups = (raw.groups || []).map((g, gi) => {
      const def = createEmptyGroup(g?.name || t("common.defaultGroupName", { n: gi + 1 }));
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
      grp.enableSampleId = Boolean(g?.enableSampleId);
      grp.lanes = Array.isArray(g?.lanes)
        ? g.lanes.map((l) => ({ name: l?.name ?? "", group: l?.group ?? "", pairId: l?.pairId ?? "", sampleId: l?.sampleId ?? "" }))
        : def.lanes;
      while (grp.lanes.length < grp.laneCount) {
        const lastG = grp.lanes.length ? grp.lanes[grp.lanes.length - 1].group : "Control";
        grp.lanes.push({ name: `S${grp.lanes.length + 1}`, group: lastG || "Control", pairId: "" });
      }
      if (grp.lanes.length > grp.laneCount) {
        grp.lanes = grp.lanes.slice(0, grp.laneCount);
      }
      grp.blots = (Array.isArray(g?.blots) ? g.blots : []).filter((b) => hasBlotImageSource(b) || b?.assetMissing).map((b) => {
        const merged = {
          role: "target",
          visibleInLayout: true,
          polarity: "dark",
          bgMode: "profile_baseline",
          rollingRadius: 100,
          quantChannel: "luma",
          quant: [],
          ...b,
          id: b.id || uid("blot"),
          adj: { brightness: 0, contrast: 0, rotate: 0, rotate90: 0, flipH: false, invert: false, ...(b.adj || {}) },
        };
        if (merged.bgMode === "border") {
          merged.bgMode = "local_border";
        }
        if (!["luma", "r", "g", "b"].includes(merged.quantChannel)) {
          merged.quantChannel = "luma";
        }
        if (merged.defaultOrientationAdj && typeof merged.defaultOrientationAdj === "object") {
          merged.defaultOrientationAdj = {
            rotate90: ((Number(merged.defaultOrientationAdj.rotate90 || 0) % 360) + 360) % 360,
            flipH: Boolean(merged.defaultOrientationAdj.flipH),
          };
        }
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
        if (Array.isArray(merged.stripBoxes)) {
          merged.stripBoxes.forEach((sb) => clampUnrotatedStripBox(sb));
          syncRoisFromStripBoxes(merged, grp);
        }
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
      statsConfig: normalizeStatsConfig(raw.statsConfig, groups),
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
          throw new Error(t("err.zipUnsupportedType"));
        }
        if (offset + 30 + nameBytes.length + size > MAX_ZIP32) {
          throw new Error(t("err.zipTooLarge"));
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
    if (eocdPos < 0) throw new Error(t("err.zipNoEocd"));
    const totalEntries = tailView.getUint16(eocdPos + 10, true);
    const cdSize = tailView.getUint32(eocdPos + 12, true);
    const cdOffset = tailView.getUint32(eocdPos + 16, true);
    if (cdOffset + cdSize > file.size) {
      throw new Error(t("err.zipCdOutOfBounds"));
    }

    const cdBuf = await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
    const cdView = new DataView(cdBuf);
    const decoder = new TextDecoder("utf-8");
    const entries = new Map();
    let pos = 0;
    for (let idx = 0; idx < totalEntries && pos + 46 <= cdBuf.byteLength; idx++) {
      if (cdView.getUint32(pos, true) !== 0x02014b50) break;
      const method = cdView.getUint16(pos + 10, true);
      const crc32 = cdView.getUint32(pos + 16, true);
      const compSize = cdView.getUint32(pos + 20, true);
      const uncompSize = cdView.getUint32(pos + 24, true);
      const nameLen = cdView.getUint16(pos + 28, true);
      const extraLen = cdView.getUint16(pos + 30, true);
      const commentLen = cdView.getUint16(pos + 32, true);
      const localOffset = cdView.getUint32(pos + 42, true);
      const name = decoder.decode(new Uint8Array(cdBuf, pos + 46, nameLen));
      entries.set(name, { method, crc32, compSize, uncompSize, localOffset });
      pos += 46 + nameLen + extraLen + commentLen;
    }

    async function getEntryBlob(name, mime = "application/octet-stream") {
      const meta = entries.get(name);
      if (!meta) return null;
      const lhBuf = await file.slice(meta.localOffset, meta.localOffset + 30).arrayBuffer();
      const lhv = new DataView(lhBuf);
      if (lhv.getUint32(0, true) !== 0x04034b50) {
        throw new Error(t("err.zipBadHeader", { name }));
      }
      const lNameLen = lhv.getUint16(26, true);
      const lExtraLen = lhv.getUint16(28, true);
      const dataStart = meta.localOffset + 30 + lNameLen + lExtraLen;
      if (dataStart + meta.compSize > file.size) {
        throw new Error(t("err.zipTruncated", { name }));
      }
      const slice = file.slice(dataStart, dataStart + meta.compSize, mime);
      if (meta.method === 0) {
        const actualCrc = await crc32Blob(slice);
        if (actualCrc !== meta.crc32) {
          throw new Error(t("err.zipCrc", { name }));
        }
        return slice;
      }
      if (meta.method === 8 && typeof DecompressionStream !== "undefined") {
        const stream = slice.stream().pipeThrough(new DecompressionStream("deflate-raw"));
        const raw = await new Response(stream).arrayBuffer();
        const actualCrc = crc32Update(0, new Uint8Array(raw));
        if (actualCrc !== meta.crc32) {
          throw new Error(t("err.zipCrc", { name }));
        }
        return new Blob([raw], { type: mime });
      }
      throw new Error(t("err.zipMethod", { method: meta.method }));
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
      throw new Error(t("err.noGzip"));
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
            t("toast.backupPackProgress", { cur: processedBlots, total: totalBlots }),
            processedBlots - 1,
            totalBlots,
            b.name || t("common.untitledProtein")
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
            const expectedPx = b.width * b.height;
            if (raw16Arr && (raw16Arr.length === expectedPx || raw16Arr.length === expectedPx * 3)) {
              if (raw16Arr.length === expectedPx * 3) copy.raw16Channels = 3;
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
            t("toast.backupPackProgress", { cur: processedBlots, total: totalBlots }),
            processedBlots,
            totalBlots,
            b.name || t("common.untitledProtein")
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
      statsConfig: srcState.statsConfig || createDefaultStatsConfig(),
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
    if (!manifestText) throw new Error(t("err.noManifest"));
    const parsed = JSON.parse(manifestText);
    if (!Array.isArray(parsed.groups) || !parsed.groups.length) {
      throw new Error(t("err.badBackupFormat"));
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
          showTaskProgress(t("toast.backupRestoreImg", { cur: doneSteps, total: totalSteps }), doneSteps - 1, totalSteps, aid);
          await yieldToMain();
        }
        const imgBlob = await zip.getEntryBlob(meta.path, meta.mime || "image/png");
        if (!imgBlob) throw new Error(t("err.missingImgAsset", { path: meta.path }));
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
          showTaskProgress(t("toast.backupRestoreRaw16", { cur: doneSteps, total: totalSteps }), doneSteps - 1, totalSteps, rid);
          await yieldToMain();
        }
        const rawSlice = await zip.getEntryBlob(meta.path);
        if (!rawSlice) throw new Error(t("err.missingRaw16Asset", { path: meta.path }));
        const buf =
          meta.compressed === "gzip"
            ? await gzipDecompressToArrayBuffer(rawSlice)
            : await rawSlice.arrayBuffer();
        if (buf.byteLength % 2 !== 0 || (meta.byteLength && buf.byteLength !== meta.byteLength)) {
          throw new Error(t("err.badRaw16Len", { path: meta.path }));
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
              delete copy.assetMissing;
            } else if (assetIdToFallbackBlob.has(copy.assetId)) {
              copy._imgBlob = assetIdToFallbackBlob.get(copy.assetId);
              delete copy.assetMissing;
            }
            delete copy.assetId;
          }
          if (copy.raw16AssetId) {
            if (raw16IdToKey.has(copy.raw16AssetId)) {
              copy.raw16AssetKey = raw16IdToKey.get(copy.raw16AssetId);
              copy.hasRaw16 = true;
              delete copy.raw16Missing;
            } else if (raw16IdToFallback.has(copy.raw16AssetId)) {
              copy.raw16 = raw16IdToFallback.get(copy.raw16AssetId);
              copy.hasRaw16 = true;
              delete copy.raw16Missing;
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
          statsConfig: parsed.statsConfig || null,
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
      statsConfig: parsed.statsConfig || null,
      groups,
    };
  }

  async function readBackupFileAsText(file) {
    const buf = await file.arrayBuffer();
    const head = new Uint8Array(buf.slice(0, 2));
    const isGzip = head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;
    if (isGzip) {
      if (typeof DecompressionStream === "undefined") {
        throw new Error(t("err.noGzip"));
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
    // Language Switcher
    document.querySelectorAll("[data-set-lang]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (window.WBCraftI18n) {
          window.WBCraftI18n.setLang(btn.dataset.setLang);
        }
      });
    });

    // Navigation
    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (isBusyBackup || isUploadingFiles) {
          return showToast(t("common.busyNotice"));
        }
        switchView(btn.dataset.view);
      });
    });

    // Group Management
    document.getElementById("groupList").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-group-id]");
      if (!btn) return;
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
      await flushPendingRotateQuant();
      clearPendingBoxAngleState();
      state.activeGroupId = btn.dataset.groupId;
      state.activeBlotId = "";
      scheduleSave();
      switchView(activeView);
    });

    document.getElementById("addGroupBtn").addEventListener("click", () => {
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
      const g = createEmptyGroup(t("common.defaultGroupName", { n: state.groups.length + 1 }));
      state.groups.push(g);
      if (Array.isArray(state.statsConfig?.selectedGroupIds) && !g.excludeFromStatsDefault) {
        state.statsConfig.selectedGroupIds.push(g.id);
      }
      state.activeGroupId = g.id;
      state.activeBlotId = "";
      scheduleSave();
      switchView(activeView);
      showToast(t("toast.groupAdded", { name: g.name }));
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
      grp.name = trimmed || t("common.untitledGroup");
      e.target.value = grp.name;
      renderGroupSidebar();
      if (activeView === "stats") renderStatsView();
      scheduleSave();
    });

    document.getElementById("duplicateGroupBtn").addEventListener("click", async () => {
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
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
      copy.name = t("common.groupCopyName", { name: grp.name });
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
      showToast(t("toast.groupDuplicated", { name: copy.name }));
    });

    document.getElementById("deleteGroupBtn").addEventListener("click", () => {
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
      if (state.groups.length <= 1) {
        showToast(t("toast.groupKeepOne"));
        return;
      }
      const grp = getActiveGroup();
      if (!confirm(t("toast.groupDeleteConfirm", { name: grp.name }))) return;
      if (pendingRotateQuant?.grp?.id === grp.id) {
        clearTimeout(rotateQuantTimer);
        rotateQuantTimer = null;
        pendingRotateQuant = null;
      }
      clearPendingBoxAngleState();
      const removedUrls = (grp.blots || []).flatMap((b) => [b.dataUrl, b.thumbDataUrl]).filter(Boolean);
      const removedBlots = (grp.blots || []).slice();
      state.groups = state.groups.filter((g) => g.id !== grp.id);
      if (Array.isArray(state.statsConfig?.selectedGroupIds)) {
        const hadItems = state.statsConfig.selectedGroupIds.length > 0;
        state.statsConfig.selectedGroupIds = state.statsConfig.selectedGroupIds.filter((id) => id !== grp.id);
        if (hadItems && state.statsConfig.selectedGroupIds.length === 0) {
          state.statsConfig.selectedGroupIds = null;
        }
      }
      removedBlots.forEach((b) => {
        clearBlotCaches(b.id, b.raw16AssetKey);
      });
      layoutStripCache.clear();
      pruneVerifiedDataUrls(removedUrls);
      state.activeGroupId = state.groups[0].id;
      state.activeBlotId = "";
      scheduleSave();
      switchView(activeView);
      showToast(t("toast.groupDeleted"));
    });

    // Backup Export / Import (自動去重圖片 + 二進位串流 ZIP 封裝，向下相容舊版 .wbcraft.gz 與 .json)
    document.getElementById("exportBackupBtn").addEventListener("click", async () => {
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyOtherNotice"));
      isBusyBackup = true;
      syncBusyLockUi();
      try {
        await flushPendingRotateQuant();
        const dateStr = new Date().toISOString().slice(0, 10);
        const { blob, dedupCount } = await exportStreamingBinaryBackup(state);
        const dedupNote = dedupCount > 0 ? t("toast.backupDedupNote", { n: dedupCount }) : "";
        triggerDownload(blob, `WBCraft_Backup_${dateStr}.wbcraft`);
        showToast(t("toast.backupExported", { size: formatBytes(blob.size), dedup: dedupNote }));
      } catch (err) {
        showToast(t("toast.backupExportFail", { msg: err.message }));
      } finally {
        isBusyBackup = false;
        syncBusyLockUi();
        hideTaskProgress();
        if (pendingSaveAfterBusy) {
          pendingSaveAfterBusy = false;
          scheduleSave();
        }
      }
    });

    const importInput = document.getElementById("importBackupInput");
    document.getElementById("importBackupBtn").addEventListener("click", () => {
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyOtherNotice"));
      importInput.click();
    });
    importInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (isBusyBackup || isUploadingFiles) {
        importInput.value = "";
        showToast(t("common.busyOtherRetry"));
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
      syncBusyLockUi();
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
          showTaskProgress(t("toast.backupReading"), 1, 2, file.name);
          await yieldToMain();
          const text = await readBackupFileAsText(file);
          const parsed = JSON.parse(text);
          if (!Array.isArray(parsed.groups) || !parsed.groups.length) {
            throw new Error(t("err.badBackupFormat"));
          }
          rawRestoredState = unpackBackupPayload(parsed);
        }

        const nextState = normalizeState(rawRestoredState);
        if (!nextState.groups.length) throw new Error(t("err.noGroupsInBackup"));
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
        applyStatsConfigToDom();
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
        if (badge) badge.textContent = savedOk ? t("topbar.savedLocal") : getLockedBadgeText() || t("topbar.storageLimited");
        await switchView(activeView);
        showToast(savedOk ? t("toast.backupRestored") : t("toast.backupRestoredLimited"));
      } catch (err) {
        if (stagedKeys.length && window.BlotDB?.deleteAssets) {
          await window.BlotDB.deleteAssets(stagedKeys);
        }
        showToast(t("toast.backupImportFail", { msg: err.message }));
      } finally {
        isBusyBackup = false;
        syncBusyLockUi();
        hideTaskProgress();
        importInput.value = "";
        if (pendingSaveAfterBusy) {
          pendingSaveAfterBusy = false;
          scheduleSave();
        }
      }
    });

    document.getElementById("resetAllBtn").addEventListener("click", async () => {
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
      if (!confirm(t("toast.resetConfirm"))) {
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
      statsProteinsInitialized = false;
      statsProteinExplicitEmpty = false;
      selectedStatsProteins.clear();
      statsProteinOrder = [];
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
      applyStatsConfigToDom();
      const savedOk = await window.BlotDB.saveWorkspace(state, true);
      hideWorkspaceAlert();
      const badge = document.getElementById("saveStatusBadge");
      if (badge) badge.textContent = savedOk ? t("topbar.savedLocal") : t("topbar.storageLimited");
      switchView("analysis");
      showToast(t("toast.resetDone"));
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
        if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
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

      const cloneBtn = e.target.closest("[data-clone-blot]");
      if (cloneBtn) {
        e.stopPropagation();
        if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
        const bid = cloneBtn.dataset.cloneBlot;
        const srcIdx = grp.blots.findIndex((b) => b.id === bid);
        if (srcIdx < 0) return;
        const src = grp.blots[srcIdx];
        if (!hasBlotImageSource(src)) return showToast(t("toast.cloneMissingSource"));
        normalizeGroupBoxConfig(grp);
        ensureBlotRoisMatchLaneCount(src, grp);

        const baseTitle = String(src.name || t("common.untitledProtein")).replace(/\s*\(Band\s*\d+\)\s*$/i, "").trim() || t("common.untitledProtein");
        const existingNames = new Set(grp.blots.map((b) => String(b.name || "").trim()));
        let seq = 2;
        let nextName = `${baseTitle} (Band ${seq})`;
        while (existingNames.has(nextName)) {
          seq += 1;
          nextName = `${baseTitle} (Band ${seq})`;
        }

        const clonedBoxes = (src.stripBoxes || []).map((box) => {
          if (!box) return null;
          const { laneYOffsets, lanePeakWindows, ...rest } = box;
          const copyBox = JSON.parse(JSON.stringify(rest));
          if (src.role === "total_protein") {
            copyBox.y = 0.38;
            copyBox.h = 0.24;
          } else {
            const shift = Math.min(0.18, copyBox.h + 0.03);
            if (copyBox.y + copyBox.h + shift <= 0.98) {
              copyBox.y = Number((copyBox.y + shift).toFixed(4));
            } else if (copyBox.y - shift >= 0.02) {
              copyBox.y = Number((copyBox.y - shift).toFixed(4));
            }
          }
          return copyBox;
        });

        const clonedBlot = {
          id: uid("blot"),
          name: nextName,
          role: "target",
          mw: "",
          visibleInLayout: true,
          roiConfirmed: false,
          roiConfirmedRotate: Number(src.adj?.rotate || 0),
          ...(src.imgAssetKey ? { imgAssetKey: src.imgAssetKey } : {}),
          ...(src._imgBlob instanceof Blob ? { _imgBlob: src._imgBlob } : {}),
          ...(src.dataUrl ? { dataUrl: src.dataUrl } : {}),
          thumbDataUrl: src.thumbDataUrl || "",
          width: src.width,
          height: src.height,
          bitDepth: src.bitDepth || 8,
          bitDepthMode: src.bitDepthMode || "8bit",
          ...(src.raw16AssetKey ? { raw16AssetKey: src.raw16AssetKey } : {}),
          ...(src.raw16 ? { raw16: src.raw16 } : {}),
          raw16Channels: src.raw16Channels || 0,
          hasRaw16: Boolean(src.hasRaw16),
          whiteIsZero: Boolean(src.whiteIsZero),
          isColor: Boolean(src.isColor),
          isColor16: Boolean(src.isColor16),
          quantChannel: src.quantChannel || "luma",
          polarity: src.polarity || "dark",
          bgMode: src.role === "total_protein" ? "profile_baseline" : src.bgMode || "profile_baseline",
          rollingRadius: src.role === "total_protein" ? 100 : src.rollingRadius || 100,
          adj: { ...(src.adj || { brightness: 0, contrast: 0, rotate: 0, rotate90: 0, flipH: false, invert: false }) },
          ...(src.defaultOrientationAdj ? { defaultOrientationAdj: { ...src.defaultOrientationAdj } } : {}),
          stripBoxes: clonedBoxes,
          stripBox: clonedBoxes[0] || null,
          rois: [],
          quant: [],
        };

        grp.blots.splice(srcIdx + 1, 0, clonedBlot);
        state.activeBlotId = clonedBlot.id;
        syncRoisFromStripBoxes(clonedBlot, grp);
        await recomputeBlotQuant(clonedBlot, grp);
        layoutStripCache.clear();
        scheduleSave();
        await renderAnalysisView();
        showToast(t("toast.cloneDone", { name: nextName }));
        return;
      }

      const delBtn = e.target.closest("[data-delete-blot]");
      if (delBtn) {
        e.stopPropagation();
        if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
        const bid = delBtn.dataset.deleteBlot;
        const removedBlot = grp.blots.find((b) => b.id === bid);
        if (!confirm(t("toast.deleteBlotConfirm", { name: removedBlot?.name || t("common.untitledProtein") }))) return;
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
      const nextName = trimmed || t("common.untitledProtein");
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
      const prevRole = blot.role;
      blot.role = e.target.value;
      if (isNormalizationRole(blot.role)) {
        if (!grp.refBlotId && !grp.refManualNone) grp.refBlotId = blot.id;
        else if (blot.role === "total_protein" && !grp.refManualNone) {
          // 切換為總蛋白（TPN）時，若目前基準非總蛋白則可自動設為基準（或讓使用者於下方切換）
          const curRef = grp.blots.find((b) => b.id === grp.refBlotId);
          if (!curRef || curRef.role !== "total_protein") {
            grp.refBlotId = blot.id;
          }
        }
      } else if (grp.refBlotId === blot.id) {
        const otherRef = grp.blots.find((b) => isNormalizationRole(b.role));
        grp.refBlotId = !grp.refManualNone && otherRef ? otherRef.id : "";
      }
      renderBlotList();
      renderBoxConfigBar();
      renderLaneMetaEditor();
      renderQuantSelectors();
      syncBlotControls();
      renderCanvas();
      renderQuantTable();
      scheduleSave();
      if (blot.role === "total_protein" && prevRole !== "total_protein") {
        showToast(t("toast.setTpnRole"));
      }
    });

    document.getElementById("tpnGuideBanner")?.addEventListener("click", async (e) => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      if (e.target.closest("[data-tpn-expand-roi]")) {
        ensureBlotRoisMatchLaneCount(blot, grp);
        pushRoiUndo(makeRoiSnapshot(grp, blot));
        const hasAnyBox = (blot.stripBoxes || []).some(Boolean);
        if (!hasAnyBox) {
          blot.stripBoxes = createSideBySideDefaultBoxes(grp);
        }
        for (const box of blot.stripBoxes || []) {
          if (!box) continue;
          box.y = 0.08;
          box.h = 0.84;
          delete box.lanePeakWindows;
        }
        blot.stripBox = blot.stripBoxes[0] || null;
        blot.roiConfirmed = isBlotRoiComplete(blot, grp);
        blot.roiConfirmedRotate = Number(blot.adj?.rotate || 0);
        syncRoisFromStripBoxes(blot, grp);
        await recomputeBlotQuant(blot, grp);
        layoutStripCache.clear();
        renderBlotList();
        await renderCanvas();
        renderQuantTable();
        await renderLaneProfilePreview();
        scheduleSave();
        showToast(t("toast.tpnExpanded"));
        return;
      }
      if (e.target.closest("[data-tpn-rolling-bg]")) {
        blot.bgMode = "rolling_ball";
        blot.rollingRadius = 200;
        if (countBlotLocalPeakBaselines(blot) > 0) {
          setBlotPeakWindowsUseBlotBg(blot, true);
          syncRoisFromStripBoxes(blot, grp);
        }
        syncBlotControls();
        await recomputeBlotQuant(blot, grp);
        renderQuantTable();
        await renderLaneProfilePreview();
        scheduleSave();
        showToast(t("toast.tpnRollingSet"));
        return;
      }
      if (e.target.closest("[data-tpn-green-ch]")) {
        blot.quantChannel = "g";
        clearBlotCaches(blot.id, null);
        syncBlotControls();
        await recomputeBlotQuant(blot, grp);
        renderBlotList();
        await updatePolarityWarning(blot);
        renderQuantTable();
        await renderLaneProfilePreview();
        scheduleSave();
        showToast(t("toast.tpnGreenSet"));
      }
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
      if (isBusyBackup || isUploadingFiles) {
        e.target.value = grp.laneCount;
        return showToast(t("common.busyNotice"));
      }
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
            delete box.lanePeakWindows;
            dividersChanged = true;
          }
        }
        if (dividersChanged) b.roiConfirmed = false;
        syncRoisFromStripBoxes(b, grp);
      });
      syncGroupLayoutAfterLaneCountChange(grp);
      await recomputeGroupQuant(grp);
      scheduleSave();
      await renderAnalysisView();
    });

    document.getElementById("boxCountInput")?.addEventListener("change", async (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      if (isBusyBackup || isUploadingFiles) {
        normalizeGroupBoxConfig(grp);
        e.target.value = grp.boxCount;
        return showToast(t("common.busyNotice"));
      }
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
              if (nextBoxes[i]) {
                nextBoxes[i].dividers = createEqualDividers(grp.boxLaneCounts[i]);
                delete nextBoxes[i].lanePeakWindows;
              }
            }
            while (nextBoxes.length < k) nextBoxes.push(null);
            b.stripBoxes = nextBoxes;
            b.roiConfirmed = false;
          }
        } else {
          const nextBoxes = (b.stripBoxes || []).slice(0, k);
          while (nextBoxes.length < k) nextBoxes.push(null);
          for (let i = 0; i < k; i++) {
            if (nextBoxes[i]) {
              nextBoxes[i].dividers = createEqualDividers(grp.boxLaneCounts[i]);
              delete nextBoxes[i].lanePeakWindows;
            }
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
        const desc = grp.boxLaneCounts.map((c, i) => t("toast.multiBoxItem", { label: getBoxLabel(i), cnt: c })).join(listSep());
        showToast(t("toast.multiBoxSwitched", { k, desc }));
      } else {
        showToast(t("toast.singleBoxSwitched"));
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
        origGeom: { x: box.x, y: box.y, w: box.w, h: box.h },
        snap: makeRoiSnapshot(grp, blot),
      };
    });

    boxLaneInputsWrap?.addEventListener("input", (e) => {
      if (isBusyBackup || isUploadingFiles) return;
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
      if (
        !boxAngleFocusSnap ||
        boxAngleFocusSnap.blotId !== blot.id ||
        boxAngleFocusSnap.boxIdx !== boxIdx
      ) {
        boxAngleFocusSnap = {
          blotId: blot.id,
          boxIdx,
          origAngle: normalizeBoxAngle(box.angle),
          origGeom: { x: box.x, y: box.y, w: box.w, h: box.h },
          snap: makeRoiSnapshot(grp, blot),
        };
      }
      const nextAngle = normalizeBoxAngle(parsed);
      if (
        boxAngleFocusSnap &&
        boxAngleFocusSnap.blotId === blot.id &&
        boxAngleFocusSnap.boxIdx === boxIdx &&
        boxAngleFocusSnap.origGeom
      ) {
        box.x = boxAngleFocusSnap.origGeom.x;
        box.y = boxAngleFocusSnap.origGeom.y;
        box.w = boxAngleFocusSnap.origGeom.w;
        box.h = boxAngleFocusSnap.origGeom.h;
      }
      box.angle = nextAngle;
      // 若輸入暫時為 0°，先以原幾何夾回預覽與定量；若接著繼續鍵入如 0.5° 會由 origGeom 還原不丟失座標
      if (Math.abs(nextAngle) <= 1e-4) clampUnrotatedStripBox(box);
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
        if (state.activeBlotId === blot.id) {
          await updatePolarityWarning(blot);
          await renderLaneProfilePreview();
        }
        scheduleSave();
      }, 200);
    });

    boxLaneInputsWrap?.addEventListener("change", async (e) => {
      if (isBusyBackup || isUploadingFiles) {
        renderBoxConfigBar();
        return showToast(t("common.busyNotice"));
      }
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
          boxAngleFocusSnap.origGeom
        ) {
          box.x = boxAngleFocusSnap.origGeom.x;
          box.y = boxAngleFocusSnap.origGeom.y;
          box.w = boxAngleFocusSnap.origGeom.w;
          box.h = boxAngleFocusSnap.origGeom.h;
        }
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
        clampUnrotatedStripBox(box);
        const wrapEl = angInput.closest(".box-angle-wrap");
        if (wrapEl) wrapEl.classList.toggle("is-tilted", Math.abs(nextAngle) > 0);
        if (document.activeElement === angInput) {
          boxAngleFocusSnap = {
            blotId: blot.id,
            boxIdx,
            origAngle: nextAngle,
            origGeom: { x: box.x, y: box.y, w: box.w, h: box.h },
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
        await updatePolarityWarning(blot);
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
            delete box.lanePeakWindows;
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
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
      const resetAngBtn = e.target.closest("[data-reset-box-angle]");
      if (resetAngBtn) {
        const grp = getActiveGroup();
        const blot = getActiveBlot();
        if (!grp || !blot) return;
        const boxIdx = Number(resetAngBtn.dataset.resetBoxAngle);
        const box = blot.stripBoxes?.[boxIdx];
        if (!box || Math.abs(normalizeBoxAngle(box.angle)) <= 1e-4) return;
        pushRoiUndo(makeRoiSnapshot(grp, blot));
        box.angle = 0;
        clampUnrotatedStripBox(box);
        syncRoisFromStripBoxes(blot, grp);
        await recomputeBlotQuant(blot, grp);
        renderBoxConfigBar();
        await renderCanvas();
        await updatePolarityWarning(blot);
        renderQuantTable();
        await renderLaneProfilePreview();
        scheduleSave();
        showToast(t("toast.boxAngleZero"));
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
      let bitDepthChanged = false;
      if (state.activeBlotId === blot.id) {
        blot.polarity = document.getElementById("bandPolaritySelect").value;
        const is16BitSource = Boolean(blot.bitDepth === 16 && hasValidRaw16(blot));
        const prevBitMode = blot.bitDepthMode;
        blot.bitDepthMode = is16BitSource ? document.getElementById("bitDepthModeSelect").value : "8bit";
        bitDepthChanged = is16BitSource && blot.bitDepthMode !== prevBitMode;
        const chSel = document.getElementById("quantChannelSelect");
        if (chSel && ["luma", "r", "g", "b"].includes(chSel.value)) {
          blot.quantChannel = chSel.value;
        }
        const prevBgMode = blot.bgMode === "border" ? "local_border" : blot.bgMode || "profile_baseline";
        const nextBgMode = document.getElementById("bgModeSelect").value;
        blot.bgMode = nextBgMode;
        blot.rollingRadius = Math.max(10, Math.min(500, Number(document.getElementById("rollingRadiusInput").value) || 100));
        const radiusWrap = document.getElementById("rollingRadiusWrap");
        if (radiusWrap) radiusWrap.style.display = blot.bgMode === "rolling_ball" ? "inline-flex" : "none";
        if (nextBgMode !== prevBgMode) {
          const localPeakCnt = countBlotLocalPeakBaselines(blot);
          if (localPeakCnt > 0) {
            const syncPeakBg = confirm(t("toast.bgSwitchPeakConfirm", { cnt: localPeakCnt }));
            if (syncPeakBg) {
              setBlotPeakWindowsUseBlotBg(blot, true);
              syncRoisFromStripBoxes(blot, grp);
            }
          }
          renderTpnGuideBanner(blot);
        }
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
      if (bitDepthChanged) {
        await refreshBlotThumbnailForBitDepth(blot);
      }
      await recomputeBlotQuant(blot, grp);
      // 即使使用者在重算途中切換圖片，仍須排程存檔並於同圖組時更新定量表與縮圖清單
      scheduleSave();
      if (grp.id === state.activeGroupId && state.activeBlotId !== blot.id) {
        if (bitDepthChanged) renderBlotList();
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
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
      const bitBtn = e.target.closest("[data-switch-bitdepth]");
      if (bitBtn) {
        const nextBit = bitBtn.dataset.switchBitdepth;
        const bitSel = document.getElementById("bitDepthModeSelect");
        if (bitSel && ["16bit", "14bit", "12bit", "8bit"].includes(nextBit)) {
          bitSel.value = nextBit;
          await onImageParamChange();
          renderBlotList();
          const bitTxt = nextBit === "12bit" ? "12-bit (0–4095)" : nextBit === "14bit" ? "14-bit (0–16383)" : nextBit;
          showToast(t("toast.bitSwitched", { label: bitTxt }));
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
                  showTaskProgress(t("toast.bitSwitchProgress", { cur: i + 1, total: matched.length }), i + 1, matched.length, matched[i].name);
                  await yieldToMain();
                }
                await refreshBlotThumbnailForBitDepth(matched[i]);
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
            showToast(t("toast.bitSwitchedBatch", { n: matched.length, mode: targetBit }));
          }
        }
        return;
      }
      const fixAlertsBtn = e.target.closest("[data-fix-group-alerts]");
      if (fixAlertsBtn) {
        const grp = getActiveGroup();
        if (!grp) return;
        const targets = [];
        const bitChangedSet = new Set();
        for (const b of grp.blots) {
          const a = getBlotAlertState(b);
          let changed = false;
          if (a.overflowBitMode) {
            if (b.bitDepthMode !== a.overflowBitMode) bitChangedSet.add(b.id);
            b.bitDepthMode = a.overflowBitMode;
            changed = true;
          } else if (a.suspectedBitMode) {
            if (b.bitDepthMode !== a.suspectedBitMode) bitChangedSet.add(b.id);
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
                showTaskProgress(t("toast.fixAlertsProgress", { cur: i + 1, total: targets.length }), i + 1, targets.length, targets[i].name);
                await yieldToMain();
              }
              if (bitChangedSet.has(targets[i].id)) {
                await refreshBlotThumbnailForBitDepth(targets[i]);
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
          showToast(t("toast.fixAlertsDone", { n: targets.length }));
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
                  showTaskProgress(t("toast.fixPolProgress", { cur: i + 1, total: matched.length }), i + 1, matched.length, matched[i].name);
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
                ? t("toast.fixPolLight", { n: matched.length })
                : t("toast.fixPolDark", { n: matched.length })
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
              label: t("toast.applyPolProgress"),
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
              ? t("toast.applyPolLightAll", { n: grp.blots.length })
              : t("toast.applyPolDarkAll", { n: grp.blots.length })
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
        showToast(nextPol === "light" ? t("toast.polLight") : t("toast.polDark"));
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
    ["bandPolaritySelect", "bitDepthModeSelect", "quantChannelSelect", "bgModeSelect"].forEach((id) =>
      document.getElementById(id)?.addEventListener("input", () => onImageParamChange())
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
      showToast(t("toast.rotated90"));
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
        if (Array.isArray(b.lanePeakWindows)) {
          b.lanePeakWindows = b.lanePeakWindows.slice().reverse();
        }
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
        showToast(t("toast.flippedAsym"));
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
      const defOri = blot.defaultOrientationAdj || { rotate90: 0, flipH: false };
      const targetRot90 = ((Number(defOri.rotate90 || 0) % 360) + 360) % 360;
      const targetFlipH = Boolean(defOri.flipH);
      const curRot90 = ((Number(blot.adj?.rotate90 || 0) % 360) + 360) % 360;
      const flipChanged = Boolean(blot.adj?.flipH) !== targetFlipH;
      const rotChanged = curRot90 !== targetRot90 || Math.abs(Number(blot.adj?.rotate || 0)) >= 0.5;
      blot.adj = { brightness: 0, contrast: 0, rotate: 0, rotate90: targetRot90, flipH: targetFlipH, invert: false };
      // 若水平翻轉狀態發生改變，同步將所有測量框與分隔線鏡射回目標方向
      if (flipChanged) {
        mirrorBlotStripBoxes(blot, grp);
        syncRoisFromStripBoxes(blot, grp);
      }
      if (rotChanged) {
        blot.roiConfirmed = false;
      }
      if (flipChanged || rotChanged) {
        clearRoiUndoForBlot(blot.id);
      }
      syncBlotControls();
      await onImageParamChange();
      renderBlotList();
      const keptOri = targetRot90 !== 0 || targetFlipH;
      showToast(keptOri ? t("toast.resetImgKeptOri") : t("toast.resetImg"));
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
      await updatePolarityWarning(blot);
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
      showToast(hasAnyBox ? t("toast.divAligned") : t("toast.divCreated"));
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
      await updatePolarityWarning(blot);
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
      showToast(
        grp.boxCount > 1
          ? t("toast.roiClearedMulti", { k: grp.boxCount })
          : t("toast.roiClearedSingle")
      );
    });

    document.getElementById("applyRoiAllBtn").addEventListener("click", async () => {
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return showToast(t("toast.needRoiFirst"));
      if (pendingRotateQuant?.grp?.id === grp.id) {
        clearTimeout(rotateQuantTimer);
        rotateQuantTimer = null;
        pendingRotateQuant = null;
      }
      clearPendingBoxAngleState();
      normalizeGroupBoxConfig(grp);
      ensureBlotRoisMatchLaneCount(blot, grp);
      if (!(blot.stripBoxes || []).some(Boolean)) return showToast(t("toast.needRoiFirst"));
      const otherBlots = grp.blots.filter((b) => b.id !== blot.id);
      const otherCount = otherBlots.length;
      const srcIsTpn = blot.role === "total_protein";
      const crossRoleCount = otherBlots.filter((b) => (b.role === "total_protein") !== srcIsTpn).length;
      const crossRoleHint = crossRoleCount > 0 ? t("toast.applyRoiCrossRoleHint", { n: crossRoleCount }) : "";
      if (
        otherCount > 0 &&
        !confirm(
          t("toast.applyRoiConfirm", {
            name: blot.name || t("toast.curImageFallback"),
            other: otherCount,
            hint: crossRoleHint,
          })
        )
      ) {
        return;
      }
      const cleanSrcBoxes = (blot.stripBoxes || []).map((box) => {
        if (!box) return null;
        const { laneYOffsets, lanePeakWindows, ...rest } = box;
        return rest;
      });
      blot.roiConfirmed = isBlotRoiComplete(blot, grp);
      blot.roiConfirmedRotate = Number(blot.adj?.rotate || 0);
      grp.blots.forEach((b) => {
        if (b.id !== blot.id) {
          const dstIsTpn = b.role === "total_protein";
          const preserveVertical = srcIsTpn !== dstIsTpn;
          const prevBoxes = Array.isArray(b.stripBoxes) ? b.stripBoxes : [];
          b.stripBoxes = cleanSrcBoxes.map((srcBox, idx) => {
            if (!srcBox) return null;
            const cloned = JSON.parse(JSON.stringify(srcBox));
            if (preserveVertical) {
              const oldBox = prevBoxes[idx];
              if (oldBox && Number.isFinite(oldBox.y) && Number.isFinite(oldBox.h) && oldBox.h > 0) {
                cloned.y = oldBox.y;
                cloned.h = oldBox.h;
              } else if (dstIsTpn) {
                cloned.y = 0.08;
                cloned.h = 0.84;
              } else {
                cloned.y = 0.34;
                cloned.h = 0.28;
              }
            }
            return cloned;
          });
          b.stripBox = b.stripBoxes[0] || null;
          // 其他蛋白圖的垂直位置可能不同，保留「待確認 ROI」標記提醒逐張核對
          b.roiConfirmed = false;
          syncRoisFromStripBoxes(b, grp);
        }
      });
      try {
        await recomputeGroupQuant(grp, {
          showProgress: grp.blots.length >= 4,
          label: t("toast.applyRoiProgress"),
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
      const preserveSuffix = crossRoleCount > 0 ? t("toast.applyRoiPreserve") : "";
      showToast(
        grp.boxCount > 1
          ? t("toast.applyRoiDoneMulti", { n: grp.blots.length, preserve: preserveSuffix })
          : t("toast.applyRoiDoneSingle", { n: grp.blots.length, preserve: preserveSuffix })
      );
    });

    document.getElementById("applyBgAllBtn")?.addEventListener("click", async () => {
      if (isBusyBackup || isUploadingFiles) return showToast(t("common.busyNotice"));
      if (isApplyingBgAll) return showToast(t("toast.applyingBgWait"));
      await flushPendingRotateQuant();
      const blot = getActiveBlot();
      if (!blot) return showToast(t("toast.selectBlotFirst"));
      const btn = document.getElementById("applyBgAllBtn");
      isApplyingBgAll = true;
      if (btn) {
        btn.disabled = true;
        btn.textContent = t("analysis.applyingBg");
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
        let localBaselineBlots = 0;
        let localBaselineLanes = 0;
        for (const g of state.groups || []) {
          if (!Array.isArray(g.blots) || !g.blots.length) continue;
          affectedGroups += 1;
          for (const b of g.blots) {
            totalBlots += 1;
            const lc = countBlotLocalPeakBaselines(b);
            if (lc > 0) {
              localBaselineBlots += 1;
              localBaselineLanes += lc;
            }
          }
        }
        if (!totalBlots) {
          showToast(t("toast.noBlotsToApply"));
          return;
        }
        let overridePeakLocalBg = false;
        if (localBaselineLanes > 0) {
          overridePeakLocalBg = confirm(t("toast.applyBgPeakConfirm", { blots: localBaselineBlots, lanes: localBaselineLanes }));
        }
        for (const g of state.groups || []) {
          if (!Array.isArray(g.blots) || !g.blots.length) continue;
          for (const b of g.blots) {
            b.bgMode = rawBgMode;
            b.rollingRadius = targetRadius;
            if (overridePeakLocalBg && countBlotLocalPeakBaselines(b) > 0) {
              setBlotPeakWindowsUseBlotBg(b, true);
              syncRoisFromStripBoxes(b, g);
            }
          }
        }
        let processed = 0;
        const showBgProgress = totalBlots >= 4;
        try {
          for (const g of state.groups || []) {
            if (Array.isArray(g.blots) && g.blots.length) {
              await recomputeGroupQuant(g, {
                showProgress: showBgProgress,
                label: t("toast.applyBgProgress"),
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
        const bgLabel = getBgModeLabel(rawBgMode);
        const radiusTxt = rawBgMode === "rolling_ball" ? t("toast.radiusFmt", { r: targetRadius }) : "";
        const peakNote =
          localBaselineLanes > 0
            ? overridePeakLocalBg
              ? t("toast.applyBgPeakSynced", { lanes: localBaselineLanes })
              : t("toast.applyBgPeakKept", { lanes: localBaselineLanes })
            : "";
        showToast(t("toast.applyBgDone", { bg: bgLabel, radius: radiusTxt, groups: affectedGroups, blots: totalBlots, peakNote }));
      } finally {
        isApplyingBgAll = false;
        if (btn) {
          btn.disabled = !getActiveBlot();
          btn.textContent = t("analysis.applyBgAllBtn");
        }
      }
    });

    // Lane Profile Visualizer & Band-level Peak Segmentation Events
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
    document.getElementById("profilePrevLaneBtn")?.addEventListener("click", () => {
      const blot = getActiveBlot();
      const valid = (blot?.quant || []).map((q, i) => (q ? i : -1)).filter((i) => i >= 0);
      const pos = valid.indexOf(selectedProfileLaneIdx);
      if (pos > 0) {
        selectedProfileLaneIdx = valid[pos - 1];
        renderLaneProfilePreview();
      }
    });
    document.getElementById("profileNextLaneBtn")?.addEventListener("click", () => {
      const blot = getActiveBlot();
      const valid = (blot?.quant || []).map((q, i) => (q ? i : -1)).filter((i) => i >= 0);
      const pos = valid.indexOf(selectedProfileLaneIdx);
      if (pos >= 0 && pos < valid.length - 1) {
        selectedProfileLaneIdx = valid[pos + 1];
        renderLaneProfilePreview();
      }
    });
    document.getElementById("autoDetectPeakLaneBtn")?.addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      const q = blot.quant?.[selectedProfileLaneIdx];
      if (!q?.profile) return showToast(t("toast.noProfileData"));
      const detected = window.BlotQuant.autoDetectLanePeakValley?.(q.profile);
      if (!detected) return showToast(t("toast.noPeakDetected"));
      pushRoiUndo(makeRoiSnapshot(grp, blot));
      setLanePeakWindow(blot, grp, selectedProfileLaneIdx, detected);
      syncRoisFromStripBoxes(blot, grp);
      await recomputeBlotQuant(blot, grp);
      await renderCanvas();
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
      showToast(t("toast.peakDetectedOne", { n: selectedProfileLaneIdx + 1 }));
    });
    document.getElementById("autoDetectPeakAllBtn")?.addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      ensureBlotRoisMatchLaneCount(blot, grp);
      if (!Array.isArray(blot.quant) || blot.quant.length !== blot.rois.length) {
        await recomputeBlotQuant(blot, grp);
      }
      const qList = blot.quant || [];
      pushRoiUndo(makeRoiSnapshot(grp, blot));
      let hitCount = 0;
      for (let i = 0; i < qList.length; i++) {
        const prof = qList[i]?.profile;
        if (!prof) continue;
        const detected = window.BlotQuant.autoDetectLanePeakValley?.(prof);
        if (detected) {
          setLanePeakWindow(blot, grp, i, detected);
          hitCount++;
        }
      }
      if (!hitCount) {
        roiUndoStack.pop();
        return showToast(t("toast.noPeakAll"));
      }
      syncRoisFromStripBoxes(blot, grp);
      await recomputeBlotQuant(blot, grp);
      await renderCanvas();
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
      showToast(t("toast.peakDetectedAll", { n: hitCount }));
    });
    document.getElementById("peakBaselineModeSelect")?.addEventListener("change", async (e) => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      const cur = getLanePeakWindow(blot, grp, selectedProfileLaneIdx);
      if (!cur) return;
      pushRoiUndo(makeRoiSnapshot(grp, blot));
      setLanePeakWindow(blot, grp, selectedProfileLaneIdx, {
        ...cur,
        useBlotBg: e.target.value === "blot_bg",
      });
      syncRoisFromStripBoxes(blot, grp);
      await recomputeBlotQuant(blot, grp);
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
    });
    document.getElementById("resetPeakLaneBtn")?.addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      if (!getLanePeakWindow(blot, grp, selectedProfileLaneIdx)) return;
      pushRoiUndo(makeRoiSnapshot(grp, blot));
      setLanePeakWindow(blot, grp, selectedProfileLaneIdx, null);
      syncRoisFromStripBoxes(blot, grp);
      await recomputeBlotQuant(blot, grp);
      await renderCanvas();
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
      showToast(t("toast.peakResetOne", { n: selectedProfileLaneIdx + 1 }));
    });
    document.getElementById("resetPeakAllBtn")?.addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot || countBlotPeakWindows(blot) === 0) return;
      pushRoiUndo(makeRoiSnapshot(grp, blot));
      for (const box of blot.stripBoxes || []) {
        if (box) delete box.lanePeakWindows;
      }
      syncRoisFromStripBoxes(blot, grp);
      await recomputeBlotQuant(blot, grp);
      await renderCanvas();
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
      showToast(t("toast.peakResetAll"));
    });

    const profileStageEl = document.getElementById("laneProfileStage");
    profileStageEl?.addEventListener("click", (e) => {
      const card = e.target.closest("[data-profile-lane]");
      if (!card) return;
      selectedProfileLaneIdx = Math.max(0, Number(card.dataset.profileLane) || 0);
      profileViewMode = "detail";
      renderLaneProfilePreview();
    });

    profileStageEl?.addEventListener("dblclick", async (e) => {
      const handleEl = e.target.closest("[data-peak-handle]");
      if (!handleEl) return;
      const hType = handleEl.dataset.peakHandle;
      if (hType !== "base-start" && hType !== "base-end") return;
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      const cur = getLanePeakWindow(blot, grp, selectedProfileLaneIdx);
      if (!cur) return;
      pushRoiUndo(makeRoiSnapshot(grp, blot));
      const next = { ...cur, useBlotBg: false };
      if (hType === "base-start") next.baseStartFrac = null;
      if (hType === "base-end") next.baseEndFrac = null;
      setLanePeakWindow(blot, grp, selectedProfileLaneIdx, next);
      syncRoisFromStripBoxes(blot, grp);
      await recomputeBlotQuant(blot, grp);
      renderQuantTable();
      await renderLaneProfilePreview();
      scheduleSave();
      showToast(t("toast.baseSnapped"));
    });

    profileStageEl?.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const handleEl = e.target.closest("[data-peak-handle]");
      if (!handleEl) return;
      const svgEl = handleEl.closest("svg[data-profile-interactive]");
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!svgEl || !grp || !blot) return;
      e.preventDefault();

      const rect = svgEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const ds = svgEl.dataset;
      const handleType = handleEl.dataset.peakHandle;
      const n = Number(ds.n) || 2;
      const roiOffset = Number(ds.roiOffset) || 0;
      const roiLen = Math.max(2, Number(ds.roiLen) || 2);
      const segStart = Number(ds.segStart) || roiOffset;
      const segEnd = Number(ds.segEnd) || roiOffset + roiLen - 1;
      const parsedCtxPad = Number(ds.ctxPad);
      const lockedCtxPad =
        Number.isFinite(parsedCtxPad) && parsedCtxPad >= 0
          ? parsedCtxPad
          : Math.max(roiOffset, Math.max(0, n - (roiOffset + roiLen)));
      const yMax = Number(ds.ymax) || 255;
      const maxLevel = Number(ds.maxLevel) || 255;

      pushRoiUndo(makeRoiSnapshot(grp, blot));
      const span = Math.max(1, roiLen - 1);
      const existing = getLanePeakWindow(blot, grp, selectedProfileLaneIdx);
      const curPw = existing
        ? { ...existing }
        : {
            startFrac: Number(((segStart - roiOffset) / span).toFixed(4)),
            endFrac: Number(((segEnd - roiOffset) / span).toFixed(4)),
            baseStartFrac: null,
            baseEndFrac: null,
            useBlotBg: false,
          };

      profileDragState = {
        pointerId: e.pointerId,
        handleType,
        grp,
        blot,
        laneIdx: selectedProfileLaneIdx,
        rect,
        svgW: Number(ds.w) || 700,
        svgH: Number(ds.h) || 234,
        padL: Number(ds.padL) || 56,
        plotW: Number(ds.plotW) || 624,
        padT: Number(ds.padT) || 48,
        plotH: Number(ds.plotH) || 156,
        n,
        roiOffset,
        roiLen,
        lockedCtxPad,
        yMax,
        maxLevel,
        pw: curPw,
        moved: false,
        pendingClientX: e.clientX,
        pendingClientY: e.clientY,
      };
    });

    async function applyProfileDragFrame() {
      profileDragRafId = 0;
      const st = profileDragState;
      if (!st) return;
      const { rect, svgW, svgH, padL, plotW, padT, plotH, n, roiOffset, roiLen, lockedCtxPad, yMax, maxLevel, handleType, pw } = st;
      const svgX = ((st.pendingClientX - rect.left) / rect.width) * svgW;
      const svgY = ((st.pendingClientY - rect.top) / rect.height) * svgH;
      const span = Math.max(1, roiLen - 1);

      const curStartIdx = Math.max(0, Math.min(n - 2, roiOffset + Math.round(pw.startFrac * span)));
      const curEndIdx = Math.max(curStartIdx + 1, Math.min(n - 1, roiOffset + Math.round(pw.endFrac * span)));

      if (handleType === "start") {
        const rawIdx = Math.round(((svgX - padL) / Math.max(1, plotW)) * (n - 1));
        const clampedIdx = Math.max(0, Math.min(curEndIdx - 2, rawIdx));
        pw.startFrac = Number(((clampedIdx - roiOffset) / span).toFixed(4));
      } else if (handleType === "end") {
        const rawIdx = Math.round(((svgX - padL) / Math.max(1, plotW)) * (n - 1));
        const clampedIdx = Math.min(n - 1, Math.max(curStartIdx + 2, rawIdx));
        pw.endFrac = Number(((clampedIdx - roiOffset) / span).toFixed(4));
      } else if (handleType === "base-start" || handleType === "base-end") {
        const val = ((padT + plotH - svgY) / Math.max(1, plotH)) * yMax;
        const fracVal = Math.max(0, Math.min(1.04, val / Math.max(1, maxLevel)));
        pw.useBlotBg = false;
        if (handleType === "base-start") pw.baseStartFrac = Number(fracVal.toFixed(5));
        else pw.baseEndFrac = Number(fracVal.toFixed(5));
      }

      setLanePeakWindow(st.blot, st.grp, st.laneIdx, pw);
      syncRoisFromStripBoxes(st.blot, st.grp);
      // 拖曳期間鎖定 ctxPad 與 yMax，避免波峰超出 ROI 時動態擴張 X 軸造成游標與把手脫鉤
      await recomputeBlotQuant(st.blot, st.grp, { lockedCtxPad });
      if (state.activeBlotId !== st.blot.id) return;
      renderQuantTable();
      await renderLaneProfilePreview({ lockedYMax: yMax });
      await renderCanvas();
    }

    window.addEventListener("pointermove", (e) => {
      if (!profileDragState || e.pointerId !== profileDragState.pointerId) return;
      profileDragState.moved = true;
      profileDragState.pendingClientX = e.clientX;
      profileDragState.pendingClientY = e.clientY;
      if (!profileDragRafId) {
        profileDragRafId = requestAnimationFrame(applyProfileDragFrame);
      }
    });

    async function finishProfileDrag(e) {
      if (!profileDragState) return;
      if (e && e.pointerId !== undefined && e.pointerId !== profileDragState.pointerId) return;
      const st = profileDragState;
      profileDragState = null;
      if (profileDragRafId) {
        cancelAnimationFrame(profileDragRafId);
        profileDragRafId = 0;
      }
      if (!st.moved) {
        // 未實際拖曳則回收預存的 undo 快照
        roiUndoStack.pop();
        return;
      }
      setLanePeakWindow(st.blot, st.grp, st.laneIdx, st.pw);
      syncRoisFromStripBoxes(st.blot, st.grp);
      await recomputeBlotQuant(st.blot, st.grp);
      renderQuantTable();
      await renderLaneProfilePreview();
      await renderCanvas();
      scheduleSave();
    }
    window.addEventListener("pointerup", finishProfileDrag);
    window.addEventListener("pointercancel", finishProfileDrag);

    // Lane Meta Editor
    document.getElementById("enablePairIdCheck")?.addEventListener("change", (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      grp.enablePairId = Boolean(e.target.checked);
      renderLaneMetaEditor();
      renderQuantTable();
      scheduleSave();
    });

    document.getElementById("enableSampleIdCheck")?.addEventListener("change", (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      grp.enableSampleId = Boolean(e.target.checked);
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
      if (field === "pairId" || field === "sampleId") {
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

    function buildQuantExportPayload(grp, asNumeric) {
      const includePairCol = Boolean(grp.enablePairId);
      const includeSampleCol = Boolean(grp.enableSampleId);
      const refBlotObj = grp.refBlotId ? grp.blots.find((b) => b.id === grp.refBlotId) || null : null;
      const isTpnRef = Boolean(refBlotObj && refBlotObj.role === "total_protein");
      const metricsRows = computeGroupMetrics(grp);
      const headers = [
        t("quant.expColProtein"),
        t("quant.expColBits"),
        t("quant.expColChannel"),
        t("quant.expColRole"),
        t("quant.expColLane"),
        t("quant.expColGroup"),
        ...(includePairCol ? [t("quant.expColPairId")] : []),
        ...(includeSampleCol ? [t("quant.expColSampleId")] : []),
        t("quant.expColArea"),
        t("quant.expColRawVol"),
        t("quant.expColAdjVol"),
        t("quant.expColStatus"),
        ...(isTpnRef ? [t("quant.expColLnf"), t("quant.expColTpnVol")] : []),
        isTpnRef ? t("quant.expColRatioTpn") : t("quant.expColRatioHkp"),
        t("quant.expColNorm"),
      ];
      const fmtFixed = (val, digits) => {
        if (val == null || !Number.isFinite(val)) return "";
        return asNumeric ? Number(val.toFixed(digits)) : val.toFixed(digits);
      };
      const rows = metricsRows.map((r) => [
        r.protein,
        r.native16Bit ? t("quant.badgeBitRaw", { bits: r.bitDepth }) : "8-bit",
        formatQuantChannelLabel(r.quantChannel, r.isColor),
        getBlotRoleLabel(r.role, false),
        r.laneName,
        dispGroup(r.group),
        ...(includePairCol ? [r.pairId || ""] : []),
        ...(includeSampleCol ? [r.sampleId || ""] : []),
        r.area ?? "",
        r.rawIntDen ?? "",
        r.netIntDen ?? "",
        (() => {
          if (r.netIntDen == null) {
            return r.isTotalOob ? t("quant.expFlagTotalOob") : "";
          }
          const flags = [];
          if (r.satPixels >= 3 && r.satPct >= 0.5) flags.push(t("quant.expFlagSat", { pct: r.satPct.toFixed(1) }));
          if (r.zeroNetWarning) flags.push(t("quant.expFlagZeroNet"));
          if (r.rollingSlopeWarning) flags.push(t("quant.expFlagRollSlope", { pct: (r.rollVsLinearPct || 0).toFixed(0) }));
          if (r.outOfBoundsWarning) flags.push(t("quant.expFlagOob", { pct: r.clippedPct.toFixed(1) }));
          if (r.hasPeakWindow) flags.push(r.hasCustomBaseline ? t("quant.expFlagPeakCustom") : t("quant.expFlagPeakValley"));
          return flags.length ? flags.join(semiSep()) : t("common.normal");
        })(),
        ...(isTpnRef
          ? [
              fmtFixed(r.lnf, 4),
              r.isSelfRef ? "" : r.tpnNormVol != null ? Math.round(r.tpnNormVol) : "",
            ]
          : []),
        r.isSelfRef ? "" : fmtFixed(r.ratio, 6),
        r.isSelfRef ? "" : fmtFixed(r.normalized, 4),
      ]);
      return { headers, rows };
    }

    document.getElementById("exportQuantCsvBtn").addEventListener("click", async () => {
      await flushPendingRotateQuant();
      const grp = getActiveGroup();
      if (!grp || !grp.blots.length) return showToast(t("toast.noQuantExport"));
      const { headers, rows } = buildQuantExportPayload(grp, false);
      downloadCsv(
        `${sanitizeFilename(grp.name, "WBCraft")}_${t("quant.expFileSuffix")}.csv`,
        headers,
        rows
      );
      showToast(t("toast.quantCsvDone"));
    });

    document.getElementById("exportQuantXlsxBtn")?.addEventListener("click", async () => {
      await flushPendingRotateQuant();
      const grp = getActiveGroup();
      if (!grp || !grp.blots.length) return showToast(t("toast.noQuantExport"));
      const { headers, rows } = buildQuantExportPayload(grp, true);
      downloadXlsx(
        `${sanitizeFilename(grp.name, "WBCraft")}_${t("quant.expFileSuffix")}.xlsx`,
        [{ name: t("quant.expSheetName"), rows: [headers, ...rows] }]
      );
      showToast(t("toast.quantXlsxDone"));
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
        spliceLineStyle: document.getElementById("layoutSpliceStyleSelect")?.value || "white",
        treatmentRows: grp.layout?.treatmentRows || [],
        hiddenLanes: Array.isArray(grp.layout?.hiddenLanes) ? grp.layout.hiddenLanes : [],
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
      "layoutSpliceStyleSelect",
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
      showToast(t("toast.autoFitEnabled"));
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
      if (!lastLayoutSvg) return showToast(t("toast.noLayoutExport"));
      // 匯出可編輯 SVG 時完整寫入 href + xlink:href 以相容舊版 Illustrator / PowerPoint
      const exportSvgStr = lastLayoutSvgArgs
        ? window.BlotLayout.buildLayoutSvg(lastLayoutSvgArgs.strips, lastLayoutSvgArgs.lanes, {
            ...lastLayoutSvgArgs.cfg,
            includeXlinkHref: true,
          }).svg
        : lastLayoutSvg.svg;
      const blob = new Blob([exportSvgStr], { type: "image/svg+xml;charset=utf-8" });
      triggerDownload(blob, `${sanitizeFilename(grp.name, "WBCraft")}_${t("layout.fileSuffix")}.svg`);
      showToast(t("toast.layoutSvgDone"));
    });

    document.getElementById("exportLayoutPngBtn").addEventListener("click", async () => {
      const grp = getActiveGroup();
      if (!lastLayoutSvg) return showToast(t("toast.noLayoutExport"));
      try {
        const pngBlob = await window.BlotLayout.svgToPngBlob(lastLayoutSvg.svg, lastLayoutSvg.width, lastLayoutSvg.height, 4, 300);
        const actualDpi = pngBlob.effectiveDpi || 300;
        triggerDownload(pngBlob, `${sanitizeFilename(grp.name, "WBCraft")}_${t("layout.fileSuffix")}_${actualDpi}DPI.png`);
        showToast(
          actualDpi < 300
            ? t("toast.layoutPngDownscaled", { dpi: actualDpi })
            : t("toast.layoutPngDone")
        );
      } catch (err) {
        showToast(t("toast.exportFail", { msg: err.message }));
      }
    });

    // 智慧偵測分隔線
    document.getElementById("autoDetectDividersBtn")?.addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      ensureBlotRoisMatchLaneCount(blot, grp);
      if (!blot.stripBoxes || blot.stripBoxes.every((b) => !b)) return showToast(t("toast.needRoiDraw"));
      pushRoiUndo(makeRoiSnapshot(grp, blot));
      try {
        const { canvas, raw16Info } = await getRawGeoForQuant(blot);
        const is16 = Boolean(blot.bitDepth === 16 && raw16Info);
        for (let bIdx = 0; bIdx < grp.boxCount; bIdx++) {
          const box = blot.stripBoxes[bIdx];
          const bLanes = grp.boxLaneCounts[bIdx] || 1;
          if (!box || bLanes < 2) continue;
          const detected = window.BlotQuant.autoDetectLaneDividers(canvas, box, bLanes, {
            polarity: blot.polarity || "dark",
            bitDepthMode: is16 ? blot.bitDepthMode || "16bit" : "8bit",
            channel: blot.quantChannel || "luma",
            raw16Info: is16 ? raw16Info : null,
          });
          if (detected.length === bLanes - 1) box.dividers = detected;
        }
        syncRoisFromStripBoxes(blot, grp);
        await recomputeBlotQuant(blot, grp);
        await renderCanvas();
        renderQuantTable();
        await renderLaneProfilePreview();
        scheduleSave();
        showToast(t("toast.autoDetectDivDone"));
      } catch (err) {
        showToast(t("toast.autoDetectDivFail", { msg: err.message }));
      }
    });

    // 多列 + / − 條件矩陣編輯事件
    document.getElementById("addTreatmentRowBtn")?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const grp = getActiveGroup();
      if (!grp) return;
      const details = document.getElementById("treatmentMatrixDetails");
      if (details) details.open = true;
      const rows = Array.isArray(grp.layout.treatmentRows) ? grp.layout.treatmentRows : [];
      const half = Math.max(1, Math.floor(grp.laneCount / 2));
      rows.push({
        id: uid("tr"),
        label: `Condition ${rows.length + 1}`,
        values: Array.from({ length: grp.laneCount }, (_, i) => (i < half ? "−" : "+")),
      });
      grp.layout.treatmentRows = rows;
      renderTreatmentMatrixEditor(grp);
      scheduleSave();
      scheduleLayoutRender();
    });
    document.getElementById("treatmentMatrixList")?.addEventListener("input", (e) => {
      const inp = e.target.closest("[data-tr-label]");
      const grp = getActiveGroup();
      if (!inp || !grp) return;
      const rIdx = Number(inp.dataset.trLabel);
      if (grp.layout.treatmentRows?.[rIdx]) {
        grp.layout.treatmentRows[rIdx].label = inp.value;
        scheduleSave();
        scheduleLayoutRender();
      }
    });
    document.getElementById("treatmentMatrixList")?.addEventListener("click", (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      const delBtn = e.target.closest("[data-tr-del]");
      if (delBtn) {
        const rIdx = Number(delBtn.dataset.trDel);
        grp.layout.treatmentRows.splice(rIdx, 1);
        renderTreatmentMatrixEditor(grp);
        scheduleSave();
        scheduleLayoutRender();
        return;
      }
      const toggleBtn = e.target.closest("[data-tr-toggle]");
      if (toggleBtn) {
        const rIdx = Number(toggleBtn.dataset.trToggle);
        const lIdx = Number(toggleBtn.dataset.trLane);
        const row = grp.layout.treatmentRows?.[rIdx];
        if (!row) return;
        while (row.values.length < grp.laneCount) row.values.push("−");
        if (e.shiftKey) {
          const custom = prompt(t("layout.treatmentPrompt", { n: lIdx + 1 }), row.values[lIdx] || "−");
          if (custom != null) row.values[lIdx] = custom.trim() || "−";
        } else {
          row.values[lIdx] = row.values[lIdx] === "+" ? "−" : "+";
        }
        renderTreatmentMatrixEditor(grp);
        scheduleSave();
        scheduleLayoutRender();
      }
    });

    // 排版泳道顯示與隱藏事件（學術倫理防修圖防呆：僅允許裁切左右兩側連續泳道，禁止隱藏中間泳道）
    document.getElementById("resetLayoutLaneOrderBtn")?.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const grp = getActiveGroup();
      if (!grp) return;
      grp.layout.hiddenLanes = [];
      renderLayoutLaneOrderEditor(grp);
      syncLayoutControls(grp, true);
      scheduleSave();
      renderLayoutView(false);
      showToast(t("toast.lanesAllRestored"));
    });
    document.getElementById("layoutLaneOrderList")?.addEventListener("change", (e) => {
      const cb = e.target.closest("[data-layout-lane-vis]");
      const grp = getActiveGroup();
      if (!cb || !grp) return;
      const n = grp.laneCount || 0;
      const laneIdx = Number(cb.dataset.layoutLaneVis);
      const { start, end, count } = getVisibleLaneRange(grp);
      let nextStart = start;
      let nextEnd = end;
      let toastMsg = "";

      if (cb.checked) {
        // 僅允許恢復緊鄰目前連續區間左右邊界的相鄰泳道，禁止跨過中間隱藏道單獨顯示外側泳道
        if (laneIdx === start - 1) {
          nextStart = laneIdx;
        } else if (laneIdx === end + 1) {
          nextEnd = laneIdx;
        } else if (laneIdx < start || laneIdx > end) {
          cb.checked = false;
          return showToast(t("toast.laneUnlockOrder"));
        }
      } else {
        if (count <= 1) {
          cb.checked = true;
          return showToast(t("toast.laneKeepOne"));
        }
        const distLeft = laneIdx - start;
        const distRight = end - laneIdx;
        if (distLeft <= distRight) {
          // 靠近或等距左側：自動隱藏 laneIdx 與其左側所有泳道（0..laneIdx）
          nextStart = laneIdx + 1;
          if (laneIdx > 0) {
            toastMsg = t("toast.laneHidLeft", { n: laneIdx + 1, start: nextStart + 1, end: nextEnd + 1 });
          }
        } else {
          // 靠近右側：自動隱藏 laneIdx 與其右側所有泳道（laneIdx..n-1）
          nextEnd = laneIdx - 1;
          if (laneIdx < n - 1) {
            toastMsg = t("toast.laneHidRight", { n: laneIdx + 1, total: n, start: nextStart + 1, end: nextEnd + 1 });
          }
        }
      }

      const nextHidden = [];
      for (let i = 0; i < n; i++) {
        if (i < nextStart || i > nextEnd) nextHidden.push(i);
      }
      grp.layout.hiddenLanes = nextHidden;
      renderLayoutLaneOrderEditor(grp);
      syncLayoutControls(grp, true);
      scheduleSave();
      renderLayoutView(false);
      if (toastMsg) showToast(toastMsg);
    });

    // 期刊未裁切原膜附圖（Uncropped Source Blots）彈窗與匯出
    async function renderUncroppedModalPreview() {
      const grp = getActiveGroup();
      const stage = document.getElementById("uncroppedPreviewStage");
      if (!grp || !stage) return;
      const cols = Number(document.getElementById("uncroppedColsSelect")?.value || 2);
      const uncroppedMode = document.getElementById("uncroppedModeSelect")?.value === "adjusted" ? "adjusted" : "raw";
      const hasHiddenLayoutBlots = (grp.blots || []).some((b) => b.visibleInLayout === false);
      const includeHiddenWrap = document.getElementById("uncroppedIncludeHiddenWrap");
      const includeHiddenChk = document.getElementById("uncroppedIncludeHiddenCheck");
      if (includeHiddenWrap) includeHiddenWrap.hidden = !hasHiddenLayoutBlots;
      const includeHidden = Boolean(hasHiddenLayoutBlots && includeHiddenChk?.checked);
      const targetBlots = includeHidden
        ? grp.blots || []
        : (grp.blots || []).filter((b) => b.visibleInLayout !== false);
      if (!targetBlots.length) {
        lastUncroppedItems = [];
        lastUncroppedSvg = null;
        stage.innerHTML = `<div style="padding:36px;color:#64748b;">${escapeHtml(t("uncropped.allHiddenMsg"))}</div>`;
        return;
      }
      stage.innerHTML = `<div style="padding:36px;color:#64748b;">${escapeHtml(t("uncropped.generating"))}</div>`;
      const visibleRange = getVisibleLaneRange(grp);
      const UNCROPPED_MAX_DIM = 1800;
      const items = [];
      for (const blot of targetBlots) {
        try {
          let srcCanvas;
          let shouldRelease = false;
          let hasDisplayAdjustment = false;
          let displayDisclosure = "Display: Unadjusted original";
          if (uncroppedMode === "adjusted") {
            srcCanvas = await getAdjustedCanvas(blot);
            const bVal = Number(blot.adj?.brightness || 0);
            const cVal = Number(blot.adj?.contrast || 0);
            const inv = Boolean(blot.adj?.invert);
            const adjTokens = [];
            if (bVal !== 0) adjTokens.push(`Brightness ${bVal > 0 ? `+${bVal}` : bVal}`);
            if (cVal !== 0) adjTokens.push(`Contrast ${cVal > 0 ? `+${cVal}` : cVal}`);
            if (inv) adjTokens.push("Inverted");
            if (adjTokens.length) {
              hasDisplayAdjustment = true;
              displayDisclosure = `Display: Uniform linear adj (${adjTokens.join(", ")})`;
            }
          } else {
            srcCanvas = await getRawUncroppedPreviewCanvas(blot);
            shouldRelease = true;
          }
          const origW = srcCanvas.width;
          const origH = srcCanvas.height;
          let dataUrl;
          const maxSide = Math.max(origW, origH);
          if (maxSide > UNCROPPED_MAX_DIM) {
            // 超大高解析原圖依長邊上限 1800px 降採樣封裝（版面寬度 450–650px 下仍達 >300 DPI），避免多張 TIFF 造成瀏覽器記憶體尖峰
            const scale = UNCROPPED_MAX_DIM / maxSide;
            const tmp = document.createElement("canvas");
            tmp.width = Math.max(1, Math.round(origW * scale));
            tmp.height = Math.max(1, Math.round(origH * scale));
            const tctx = tmp.getContext("2d");
            tctx.imageSmoothingEnabled = true;
            tctx.imageSmoothingQuality = "high";
            tctx.drawImage(srcCanvas, 0, 0, tmp.width, tmp.height);
            dataUrl = tmp.toDataURL("image/png");
            tmp.width = 0;
            tmp.height = 0;
          } else {
            dataUrl = srcCanvas.toDataURL("image/png");
          }
          if (shouldRelease) {
            srcCanvas.width = 0;
            srcCanvas.height = 0;
          }
          items.push({
            name: blot.name,
            mw: blot.mw || "",
            role: blot.role,
            dataUrl,
            width: origW,
            height: origH,
            origWidth: origW,
            origHeight: origH,
            stripBoxes: blot.stripBoxes || [],
            boxLaneCounts: grp.boxLaneCounts || [grp.laneCount],
            lanes: grp.lanes || [],
            visibleLaneRange: visibleRange,
            totalLaneCount: grp.laneCount,
            hiddenInMainFigure: blot.visibleInLayout === false,
            bitDepth: getBlotEffectiveBitDepth(blot),
            bgMode: blot.bgMode || "profile_baseline",
            polarity: blot.polarity || "dark",
            hasDisplayAdjustment,
            displayDisclosure,
          });
        } catch {}
      }
      lastUncroppedItems = items;
      if (!items.length) {
        stage.innerHTML = `<div style="padding:36px;color:#64748b;">${escapeHtml(t("uncropped.noImages"))}</div>`;
        lastUncroppedSvg = null;
        return;
      }
      lastUncroppedSvg = window.BlotLayout.buildUncroppedBlotsSvg(items, {
        groupTitle: `${grp.name} — Uncropped Original Western Blots`,
        columns: cols,
        isAdjustedMode: uncroppedMode === "adjusted",
        includeXlinkHref: false,
      });
      stage.innerHTML = lastUncroppedSvg.svg;
    }

    const uncroppedModal = document.getElementById("uncroppedModal");
    document.getElementById("openUncroppedModalBtn")?.addEventListener("click", async () => {
      const grp = getActiveGroup();
      if (!grp || !grp.blots.length) return showToast(t("toast.uploadBlotFirst"));
      const incChk = document.getElementById("uncroppedIncludeHiddenCheck");
      if (incChk) incChk.checked = false;
      if (uncroppedModal) uncroppedModal.hidden = false;
      await renderUncroppedModalPreview();
    });
    document.getElementById("closeUncroppedModalBtn")?.addEventListener("click", () => {
      if (uncroppedModal) uncroppedModal.hidden = true;
    });
    uncroppedModal?.addEventListener("click", (e) => {
      if (e.target === uncroppedModal) uncroppedModal.hidden = true;
    });
    document.getElementById("uncroppedModeSelect")?.addEventListener("change", renderUncroppedModalPreview);
    document.getElementById("uncroppedColsSelect")?.addEventListener("change", renderUncroppedModalPreview);
    document.getElementById("uncroppedIncludeHiddenCheck")?.addEventListener("change", renderUncroppedModalPreview);
    document.getElementById("exportUncroppedSvgBtn")?.addEventListener("click", () => {
      const grp = getActiveGroup();
      if (!lastUncroppedItems.length) return showToast(t("toast.noUncroppedExport"));
      const cols = Number(document.getElementById("uncroppedColsSelect")?.value || 2);
      const isAdj = document.getElementById("uncroppedModeSelect")?.value === "adjusted";
      const fullSvg = window.BlotLayout.buildUncroppedBlotsSvg(lastUncroppedItems, {
        groupTitle: `${grp?.name || "WBCraft"} — Uncropped Original Western Blots`,
        columns: cols,
        isAdjustedMode: isAdj,
        includeXlinkHref: true,
      });
      triggerDownload(new Blob([fullSvg.svg], { type: "image/svg+xml;charset=utf-8" }), `${sanitizeFilename(grp?.name, "WBCraft")}_${t("uncropped.fileSuffix")}.svg`);
      showToast(t("toast.uncroppedSvgDone"));
    });
    document.getElementById("exportUncroppedPngBtn")?.addEventListener("click", async () => {
      const grp = getActiveGroup();
      if (!lastUncroppedSvg) return showToast(t("toast.noUncroppedExport"));
      try {
        const pngBlob = await window.BlotLayout.svgToPngBlob(lastUncroppedSvg.svg, lastUncroppedSvg.width, lastUncroppedSvg.height, 3, 300);
        triggerDownload(pngBlob, `${sanitizeFilename(grp?.name, "WBCraft")}_${t("uncropped.fileSuffix")}_300DPI.png`);
        showToast(t("toast.uncroppedPngDone"));
      } catch (err) {
        showToast(t("toast.exportFail", { msg: err.message }));
      }
    });
    document.getElementById("openUncroppedPrintBtn")?.addEventListener("click", () => {
      const grp = getActiveGroup();
      if (!lastUncroppedItems.length) return showToast(t("toast.noUncroppedPrint"));
      const isAdj = document.getElementById("uncroppedModeSelect")?.value === "adjusted";
      const html = window.BlotLayout.buildUncroppedReportHtml(lastUncroppedItems, {
        groupTitle: `${grp?.name || "WBCraft"} — Uncropped Original Western Blots`,
        isAdjustedMode: isAdj,
      });
      const win = window.open("", "_blank");
      if (win) {
        win.document.open();
        win.document.write(html);
        win.document.close();
      } else {
        triggerDownload(new Blob([html], { type: "text/html;charset=utf-8" }), `${sanitizeFilename(grp?.name, "WBCraft")}_${t("uncropped.printFileSuffix")}.html`);
        showToast(t("toast.uncroppedHtmlDone"));
      }
    });

    // Stats View Events（所有設定變更即時同步寫入 state.statsConfig 並持久化至 IndexedDB 與備份檔）
    function onStatsSettingChanged() {
      updateStatsChartAndTable();
      captureStatsConfigFromDom();
      scheduleSave();
    }

    document.getElementById("statsGroupCheckboxes").addEventListener("change", (e) => {
      const cb = e.target.closest(".stats-grp-cb");
      if (cb && cb.checked) {
        const g = state.groups.find((item) => item.id === cb.value);
        if (g && g.excludeFromStatsDefault) {
          g.excludeFromStatsDefault = false;
        }
      }
      onStatsSettingChanged();
    });
    document.getElementById("statsSelectAllBtn").addEventListener("click", () => {
      state.groups.forEach((g) => {
        if (g.excludeFromStatsDefault) g.excludeFromStatsDefault = false;
      });
      document.querySelectorAll(".stats-grp-cb").forEach((cb) => (cb.checked = true));
      onStatsSettingChanged();
    });
    document.getElementById("statsProteinCheckboxes")?.addEventListener("change", (e) => {
      const cb = e.target.closest(".stats-protein-cb");
      if (!cb) return;
      if (cb.checked) {
        selectedStatsProteins.add(cb.value);
        statsProteinExplicitEmpty = false;
      } else {
        selectedStatsProteins.delete(cb.value);
        statsProteinExplicitEmpty = selectedStatsProteins.size === 0;
      }
      statsProteinsInitialized = true;
      onStatsSettingChanged();
    });
    document.getElementById("statsProteinCheckboxes")?.addEventListener("click", (e) => {
      const moveBtn = e.target.closest("[data-move-stats-protein]");
      if (!moveBtn) return;
      e.preventDefault();
      const name = moveBtn.dataset.moveStatsProtein;
      const dir = Number(moveBtn.dataset.dir);
      const idx = statsProteinOrder.indexOf(name);
      const targetIdx = idx + dir;
      if (idx >= 0 && targetIdx >= 0 && targetIdx < statsProteinOrder.length) {
        const [moved] = statsProteinOrder.splice(idx, 1);
        statsProteinOrder.splice(targetIdx, 0, moved);
        onStatsSettingChanged();
      }
    });
    document.getElementById("statsProteinSelectAllBtn")?.addEventListener("click", () => {
      const cbs = [...document.querySelectorAll(".stats-protein-cb")];
      if (!cbs.length) return;
      cbs.forEach((cb) => selectedStatsProteins.add(cb.value));
      statsProteinsInitialized = true;
      statsProteinExplicitEmpty = false;
      onStatsSettingChanged();
    });
    document.getElementById("statsProteinSingleBtn")?.addEventListener("click", () => {
      const cbs = [...document.querySelectorAll(".stats-protein-cb")];
      if (!cbs.length) return;
      const keep = cbs.find((cb) => cb.checked)?.value || cbs[0].value;
      selectedStatsProteins.clear();
      selectedStatsProteins.add(keep);
      statsProteinsInitialized = true;
      statsProteinExplicitEmpty = false;
      onStatsSettingChanged();
    });
    [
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
      "statsJournalBwCheck",
    ].forEach((id) => document.getElementById(id).addEventListener("change", onStatsSettingChanged));

    document.getElementById("exportStatsSvgBtn").addEventListener("click", () => {
      if (!lastStatsSvg) return showToast(t("toast.noStatsChart"));
      const baseName = getStatsExportBaseName();
      const blob = new Blob([lastStatsSvg.svg], { type: "image/svg+xml;charset=utf-8" });
      triggerDownload(blob, `${baseName}_${t("stats.chartFileSuffix")}.svg`);
      showToast(t("toast.statsSvgDone"));
    });

    document.getElementById("exportStatsPngBtn").addEventListener("click", async () => {
      if (!lastStatsSvg) return showToast(t("toast.noStatsChart"));
      const baseName = getStatsExportBaseName();
      try {
        const blob = await window.BlotLayout.svgToPngBlob(lastStatsSvg.svg, lastStatsSvg.width, lastStatsSvg.height, 4, 300);
        const actualDpi = blob.effectiveDpi || 300;
        triggerDownload(blob, `${baseName}_${t("stats.chartFileSuffix")}_${actualDpi}DPI.png`);
        showToast(
          actualDpi < 300
            ? t("toast.statsPngDownscaled", { dpi: actualDpi })
            : t("toast.statsPngDone")
        );
      } catch (err) {
        showToast(t("toast.statsPngFail", { msg: err.message }));
      }
    });

    function buildStatsExportBundle() {
      const entries = Array.isArray(lastStatsExportData?.proteinEntries)
        ? lastStatsExportData.proteinEntries
        : [];
      if (!lastStatsExportData || !entries.length) return null;

      const isMulti = Boolean(lastStatsExportData.isMultiProtein && entries.length > 1);
      const baseName = getStatsExportBaseName();
      const pHeader = document.getElementById("statsPValColHead")?.textContent || t("stats.thPValDefault");
      const fmtNum = (v) => (v == null || !Number.isFinite(v) ? "" : Number(v.toPrecision(10)));
      const fmtP = (p) =>
        p == null || !Number.isFinite(p)
          ? "—"
          : p === 0
            ? 0
            : p < 1e-6
              ? p.toExponential(4)
              : Number(p.toPrecision(6));

      const csvHeaders = isMulti
        ? [t("stats.thProtein"), t("stats.thGroup"), t("stats.thN"), t("stats.thMean"), t("stats.thSd"), t("stats.thSem"), pHeader, t("stats.thSig")]
        : [t("stats.thGroup"), t("stats.thN"), t("stats.thMean"), t("stats.thSd"), t("stats.thSem"), pHeader, t("stats.thSig")];

      const summaryDataRows = isMulti
        ? entries.flatMap((pe) =>
            pe.summaries.map((s) => [
              pe.protein,
              dispGroup(s.group),
              s.n,
              fmtNum(s.mean),
              fmtNum(s.sd),
              fmtNum(s.sem),
              fmtP(s.pValue),
              s.sig,
            ])
          )
        : entries[0].summaries.map((s) => [
            dispGroup(s.group),
            s.n,
            fmtNum(s.mean),
            fmtNum(s.sd),
            fmtNum(s.sem),
            fmtP(s.pValue),
            s.sig,
          ]);

      const metaRows = [];
      const meta = lastStatsExportData.meta;
      if (meta) {
        metaRows.push([t("stats.expMetaHeader")]);
        if (isMulti) {
          metaRows.push([t("stats.expMetaProteins"), entries.map((pe) => pe.protein).join(listSep())]);
        }
        metaRows.push([t("stats.expMetaMetric"), meta.metric === "ratio" ? t("stats.metricRatioExport") : t("stats.metricRaw")]);
        metaRows.push([
          t("stats.expMetaDesign"),
          meta.isPaired
            ? t("stats.expDesignPaired", { gg: meta.useGG ? " (Geisser-Greenhouse)" : "" })
            : t("stats.expDesignUnpaired", { welch: meta.useWelchAnova ? " (Welch / Brown-Forsythe + Dunnett T3)" : "" }),
        ]);
        if (meta.isPaired && meta.pairMode) {
          const pairModeLabel =
            meta.pairMode === "pair_id"
              ? t("stats.expPairRuleSingleId")
              : meta.pairMode === "batch_and_pair_id"
                ? t("stats.expPairRuleBatchId")
                : meta.pairMode === "batch"
                  ? t("stats.expPairRuleBatch")
                  : t("stats.expPairRuleOrder");
          metaRows.push([t("stats.expPairRule"), pairModeLabel]);
        }
        metaRows.push([t("stats.expMetaMethod"), meta.testMethodLabel || meta.testMethod]);
        const blockedEntries = entries.filter((pe) => pe.log2Blocked);
        const allLog2Blocked = blockedEntries.length > 0 && blockedEntries.length === entries.length;
        const statScaleLabel =
          meta.statScaleMode === "log2" || meta.useLog2
            ? allLog2Blocked
              ? t("stats.expScaleLog2AllBlk")
              : blockedEntries.length
                ? t("stats.expScaleLog2PartBlk")
                : t("stats.expScaleLog2Ok")
            : meta.statScaleMode === "per_batch_norm" || (!meta.isPaired && meta.applyPerBatch)
              ? t("stats.expScalePerBatch")
              : t("stats.expScaleRaw");
        metaRows.push([t("stats.expMetaScale"), statScaleLabel]);
        if (blockedEntries.length) {
          metaRows.push([
            t("stats.expLog2BlkKey"),
            isMulti
              ? t("stats.expLog2BlkMulti", { proteins: blockedEntries.map((pe) => pe.protein).join(listSep()) })
              : t("stats.expLog2BlkSingle"),
          ]);
        }
        metaRows.push([
          t("stats.expMetaNorm"),
          meta.normalize
            ? meta.applyPerBatch
              ? t("stats.expNormPerBatch")
              : t("stats.expNormGlobal")
            : t("stats.expNormNone"),
        ]);
        metaRows.push([t("stats.expMetaCtrl"), meta.controlGroup ? dispGroup(meta.controlGroup) : ""]);
        if (!isMulti && meta.batchDfDeduct > 0) {
          metaRows.push([t("stats.expMetaDfKey"), t("stats.expMetaDfSingle", { n: meta.batchDfDeduct })]);
        } else if (isMulti) {
          const dfDeductNotes = entries
            .filter((pe) => (pe.batchDfDeduct || 0) > 0)
            .map((pe) => t("stats.expMetaDfItem", { protein: pe.protein, n: pe.batchDfDeduct }));
          if (dfDeductNotes.length) {
            metaRows.push([t("stats.expMetaDfKey"), t("stats.expMetaDfMulti", { notes: dfDeductNotes.join(listSep()) })]);
          }
        }
        if (meta.pairedCollapsedTechReps) {
          metaRows.push([t("stats.expMetaTechRepKey"), t("stats.expMetaTechRepVal")]);
        }
      }

      const anovaRows = [];
      const anovaLines = entries
        .map((pe) => ({ protein: pe.protein, text: formatAnovaBannerText(pe.anova, pe.brownForsythe, false) }))
        .filter((item) => item.text);
      if (anovaLines.length) {
        if (isMulti) {
          anovaRows.push([t("stats.expOmnibusMulti"), t("stats.expOmnibusResult")]);
          anovaLines.forEach((item) => anovaRows.push([item.protein, item.text]));
        } else {
          anovaRows.push([t("stats.expOmnibusSingle"), anovaLines[0].text]);
        }
      }

      const postHocRows = [];
      const tRows = entries.flatMap((pe) =>
        pe.summaries
          .filter((s) => !s.isCtrl && s.tStat != null)
          .map((s) => ({ protein: pe.protein, s }))
      );
      if (tRows.length) {
        const tPHeader = meta?.isPaired ? t("stats.pHeadPairedT") : t("stats.pHeadWelchT");
        postHocRows.push(
          isMulti
            ? [t("stats.thProtein"), t("stats.expTDetail"), t("stats.expTVal"), t("stats.expDf"), tPHeader, t("stats.thSig")]
            : [t("stats.expTDetail"), t("stats.expTVal"), t("stats.expDf"), tPHeader, t("stats.thSig")]
        );
        tRows.forEach(({ protein: pName, s }) => {
          postHocRows.push([
            ...(isMulti ? [pName] : []),
            `${dispGroup(s.group)} vs ${meta?.controlGroup ? dispGroup(meta.controlGroup) : "Control"}`,
            Number.isFinite(s.tStat) ? Number(s.tStat.toPrecision(8)) : "∞",
            s.df != null ? Number(Number(s.df).toPrecision(8)) : "",
            fmtP(s.pValue),
            s.sig,
          ]);
        });
      }

      const dunnettRows = entries.flatMap((pe) =>
        pe.summaries
          .filter((s) => !s.isCtrl && s.postHocStat != null)
          .map((s) => ({ protein: pe.protein, s }))
      );
      if (dunnettRows.length) {
        const statNames = [...new Set(dunnettRows.map((item) => item.s.postHocStatName).filter(Boolean))];
        const statColLabel = statNames.length === 1 ? statNames[0] : t("stats.expStatCol");
        const postHocPHeader = dunnettRows.every((item) => item.s.postHocStatName === "t (Dunnett's T3)")
          ? t("stats.pHeadT3")
          : t("stats.pHeadDunnett");
        if (postHocRows.length) postHocRows.push([]);
        postHocRows.push(
          isMulti
            ? [t("stats.thProtein"), t("stats.expPostHocDetail"), statColLabel, t("stats.expDf"), postHocPHeader, t("stats.thSig")]
            : [t("stats.expPostHocDetail"), statColLabel, t("stats.expDf"), postHocPHeader, t("stats.thSig")]
        );
        dunnettRows.forEach(({ protein: pName, s }) => {
          postHocRows.push([
            ...(isMulti ? [pName] : []),
            `${dispGroup(s.group)} vs ${meta?.controlGroup ? dispGroup(meta.controlGroup) : "Control"}`,
            Number.isFinite(s.postHocStat) ? Number(s.postHocStat.toPrecision(8)) : "∞",
            s.postHocDf != null ? Number(Number(s.postHocDf).toPrecision(8)) : "",
            fmtP(s.pValue),
            s.sig,
          ]);
        });
      }

      const pairwiseEntries = entries.filter((pe) => Array.isArray(pe.pairwise) && pe.pairwise.length > 0);
      const allPairwise = pairwiseEntries.flatMap((pe) => pe.pairwise.map((p) => ({ protein: pe.protein, ...p })));
      if (allPairwise.length) {
        const pairTitleTxt = document.getElementById("statsPairwiseTitle")?.textContent || t("stats.expPairwiseFallback");
        const pairDiffTxt = document.getElementById("statsPairwiseDiffHead")?.textContent || t("stats.thPairDiff");
        const pairStatTxt = document.getElementById("statsPairwiseStatHead")?.textContent || t("stats.expStatColQ");
        const pairPTxt = document.getElementById("statsPairwisePHead")?.textContent || t("stats.expPColAdj");
        const includeStatDiff = Boolean(
          pairwiseEntries.some((pe) => pe.displayScaleDiffersFromStat) || meta?.useLog2
        );
        const statDiffLabel = meta?.useLog2 ? t("stats.expStatDiffLog2") : t("stats.expStatDiffRaw");
        if (postHocRows.length) postHocRows.push([]);
        postHocRows.push([
          ...(isMulti ? [t("stats.thProtein")] : []),
          pairTitleTxt,
          pairDiffTxt,
          ...(includeStatDiff ? [statDiffLabel] : []),
          pairStatTxt,
          pairPTxt,
          t("stats.thSig"),
        ]);
        allPairwise.forEach((p) => {
          postHocRows.push([
            ...(isMulti ? [p.protein] : []),
            `${dispGroup(p.groupA)} vs ${dispGroup(p.groupB)}`,
            fmtNum(p.meanDiff),
            ...(includeStatDiff ? [fmtNum(p.statMeanDiff)] : []),
            p.qValue == null ? "—" : Number.isFinite(p.qValue) ? Number(p.qValue.toPrecision(8)) : "∞",
            fmtP(p.pValue),
            p.sig,
          ]);
        });
      }

      const pairedMatrixRows = [];
      if (meta?.isPaired) {
        entries.forEach((pe) => {
          if (!pe.pairedMatrix?.rows?.length) return;
          const pm = pe.pairedMatrix;
          const scaleNote = meta.useLog2 ? t("stats.expScaleLog2Note") : t("stats.expScaleRawNote");
          const pPrefix = isMulti ? `[${pe.protein}] ` : "";
          if (pairedMatrixRows.length) pairedMatrixRows.push([]);
          pairedMatrixRows.push([
            pe.pairedCollapsedTechReps
              ? t("stats.expPairedMatCollapsed", { prefix: pPrefix, scale: scaleNote })
              : t("stats.expPairedMatDirect", { prefix: pPrefix, scale: scaleNote }),
          ]);
          pairedMatrixRows.push([t("stats.expPairedUnitCol"), ...pm.groupNames.map(dispGroup)]);
          pm.rows.forEach((r) => {
            pairedMatrixRows.push([r.pairLabel, ...r.statValues.map((v) => fmtNum(v))]);
          });
          if (pe.displayScaleDiffersFromStat) {
            const dispScaleLabel = meta.normalize
              ? pe.applyPerBatch
                ? t("stats.expDispScalePerBatch")
                : t("stats.expDispScaleNorm")
              : t("stats.expDispScaleRaw");
            pairedMatrixRows.push([]);
            pairedMatrixRows.push([t("stats.expPairedDispMat", { prefix: pPrefix, scale: dispScaleLabel })]);
            pairedMatrixRows.push([t("stats.expPairedUnitCol"), ...pm.groupNames.map(dispGroup)]);
            pm.rows.forEach((r) => {
              pairedMatrixRows.push([r.pairLabel, ...r.linearValues.map((v) => fmtNum(v))]);
            });
          }
        });
      }

      const sampleDetailRows = [];
      const allExportRecs = entries.flatMap((pe) =>
        Array.isArray(pe.exportRecords) && pe.exportRecords.length
          ? pe.exportRecords.map((rec) => ({ ...rec, protein: rec.protein || pe.protein }))
          : (pe.records || []).map((rec) => ({
              protein: rec.protein || pe.protein,
              batchId: rec.batchId || "",
              batchName: rec.batchName || rec.batchId || "",
              laneName: rec.laneName || "",
              group: rec.group,
              pairId: rec.pairId || "",
              rawValue: rec.value,
              linearValue: rec.value,
              statValue: rec.value,
            }))
      );
      if (allExportRecs.length) {
        const includePairCol = Boolean(meta?.hasAnyPairId);
        const includeSampleCol = Boolean(meta?.hasAnySampleId);
        const includeLinearCol = Boolean(meta?.normalize);
        const includeLog2Col = Boolean(meta?.useLog2);
        const linearColLabel = meta?.applyPerBatch
          ? !meta?.isPaired && !meta?.useLog2
            ? t("stats.expColNormBoth")
            : t("stats.expColNormChartBatch")
          : t("stats.expColNormChart");
        const log2ColLabel =
          !meta?.isPaired && meta?.applyPerBatch
            ? t("stats.expColLog2Batch")
            : t("stats.expColLog2Raw");
        sampleDetailRows.push([
          ...(isMulti ? [t("stats.thProtein")] : []),
          t("stats.expColBatch"),
          t("quant.expColLane"),
          t("stats.thGroup"),
          ...(includePairCol ? [t("quant.expColPairId")] : []),
          ...(includeSampleCol ? [t("quant.expColSampleId"), t("stats.expColMergedLanes")] : []),
          t("stats.expColRawMetric"),
          ...(includeLinearCol ? [linearColLabel] : []),
          ...(includeLog2Col ? [log2ColLabel] : []),
        ]);
        allExportRecs.forEach((rec) => {
          sampleDetailRows.push([
            ...(isMulti ? [rec.protein || ""] : []),
            rec.batchName || rec.batchId || "",
            rec.laneName || "",
            dispGroup(rec.group),
            ...(includePairCol ? [rec.pairId || ""] : []),
            ...(includeSampleCol ? [rec.sampleId || "", rec.techRepN || 1] : []),
            fmtNum(rec.rawValue),
            ...(includeLinearCol ? [fmtNum(rec.linearValue)] : []),
            ...(includeLog2Col ? [fmtNum(rec.statValue)] : []),
          ]);
        });
      }

      // Combine for flat CSV
      const flatCsvRows = [...summaryDataRows];
      if (metaRows.length) { flatCsvRows.push([]); flatCsvRows.push(...metaRows); }
      if (anovaRows.length) { flatCsvRows.push([]); flatCsvRows.push(...anovaRows); }
      if (postHocRows.length) { flatCsvRows.push([]); flatCsvRows.push(...postHocRows); }
      if (pairedMatrixRows.length) { flatCsvRows.push([]); flatCsvRows.push(...pairedMatrixRows); }
      if (sampleDetailRows.length) {
        flatCsvRows.push([]);
        flatCsvRows.push([t("stats.expSampleDetailHeader")]);
        flatCsvRows.push(...sampleDetailRows);
      }

      // Clean multi-sheet workbook for Excel (.xlsx)
      const summarySheetRows = [csvHeaders, ...summaryDataRows];
      if (anovaRows.length) { summarySheetRows.push([]); summarySheetRows.push(...anovaRows); }
      if (metaRows.length) { summarySheetRows.push([]); summarySheetRows.push(...metaRows); }

      const sheets = [{ name: t("stats.expSheetSummary"), rows: summarySheetRows }];
      if (postHocRows.length) sheets.push({ name: t("stats.expSheetPostHoc"), rows: postHocRows });
      if (pairedMatrixRows.length) sheets.push({ name: t("stats.expSheetPaired"), rows: pairedMatrixRows });
      if (sampleDetailRows.length) sheets.push({ name: t("stats.expSheetSamples"), rows: sampleDetailRows });

      return { baseName, csvHeaders, flatCsvRows, sheets };
    }

    document.getElementById("exportStatsCsvBtn").addEventListener("click", () => {
      const bundle = buildStatsExportBundle();
      if (!bundle) return showToast(t("toast.noStatsExport"));
      downloadCsv(`${bundle.baseName}_${t("stats.summaryFileSuffix")}.csv`, bundle.csvHeaders, bundle.flatCsvRows);
      showToast(t("toast.statsCsvDone"));
    });

    document.getElementById("exportStatsXlsxBtn")?.addEventListener("click", () => {
      const bundle = buildStatsExportBundle();
      if (!bundle) return showToast(t("toast.noStatsExport"));
      downloadXlsx(`${bundle.baseName}_${t("stats.summaryFileSuffix")}.xlsx`, bundle.sheets);
      showToast(t("toast.statsXlsxDone", { n: bundle.sheets.length }));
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
        if (!confirm(t("ws.confirmForceSave"))) return;
        const ok = await window.BlotDB.saveWorkspace(state, true);
        const badge = document.getElementById("saveStatusBadge");
        if (ok) {
          hideWorkspaceAlert();
          if (badge) badge.textContent = t("topbar.savedLocal");
          showToast(t("ws.toastForceSaveOk"));
        } else {
          showToast(t("ws.toastForceSaveFail"));
        }
      } else if (action === "unlock") {
        if (!confirm(t("ws.confirmUnlock"))) return;
        // 清理已確認遺失的失效資產鍵並標記 assetMissing / raw16Missing，避免重整後反覆觸發資產遺失鎖定，同時於清單保留明顯標記
        const detachedBackups = [];
        for (const g of state.groups || []) {
          for (const b of g.blots || []) {
            const snap = {};
            if (isBlotImageMissing(b) && b.imgAssetKey) {
              snap.imgAssetKey = b.imgAssetKey;
              snap.assetMissing = b.assetMissing;
              b.assetMissing = true;
              delete b.imgAssetKey;
            }
            if (isBlotRaw16Missing(b) && b.raw16AssetKey) {
              snap.raw16AssetKey = b.raw16AssetKey;
              snap.raw16Missing = b.raw16Missing;
              snap.hasRaw16 = b.hasRaw16;
              b.raw16Missing = true;
              b.hasRaw16 = false;
              delete b.raw16AssetKey;
            }
            if (Object.keys(snap).length) detachedBackups.push({ b, snap });
          }
        }
        // 交由 saveWorkspace(state, true) 寫入成功後才自動解除保護鎖，避免寫入失敗時鎖定已被提前解除
        const ok = await window.BlotDB.saveWorkspace(state, true);
        const badge = document.getElementById("saveStatusBadge");
        if (ok) {
          hideWorkspaceAlert();
          renderBlotList();
          if (badge) badge.textContent = t("topbar.savedLocal");
          showToast(t("ws.toastUnlockOk"));
        } else {
          // 若寫入失敗，還原記憶體內原本的資產鍵以免狀態不一致
          detachedBackups.forEach(({ b, snap }) => {
            if ("imgAssetKey" in snap) {
              b.imgAssetKey = snap.imgAssetKey;
              if (snap.assetMissing === undefined) delete b.assetMissing;
              else b.assetMissing = snap.assetMissing;
            }
            if ("raw16AssetKey" in snap) {
              b.raw16AssetKey = snap.raw16AssetKey;
              b.hasRaw16 = snap.hasRaw16;
              if (snap.raw16Missing === undefined) delete b.raw16Missing;
              else b.raw16Missing = snap.raw16Missing;
            }
          });
          showToast(t("ws.toastUnlockFail"));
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

      // 串流備份或大量匯入期間停用復原等狀態修改快捷鍵
      if (isBusyBackup || isUploadingFiles) {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
          e.preventDefault();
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

  // ── Live Bilingual Re-render ──
  async function refreshLanguageUi() {
    closePairIdMenu();
    const titleEl = document.getElementById("viewTitle");
    if (titleEl) titleEl.textContent = getViewTitle(activeView);
    const badge = document.getElementById("saveStatusBadge");
    if (badge) {
      const lockedText = getLockedBadgeText();
      badge.textContent = lockedText || t("topbar.savedLocal");
    }
    if (activeWorkspaceAlert) {
      showWorkspaceAlert(activeWorkspaceAlert.mode, activeWorkspaceAlert.spec);
    }
    if (!state) return;
    renderGroupSidebar();
    if (activeView === "layout") {
      await renderLayoutView(false);
    } else if (activeView === "stats") {
      renderStatsView();
    } else {
      await renderAnalysisView();
    }
    const uncroppedModalEl = document.getElementById("uncroppedModal");
    if (uncroppedModalEl && !uncroppedModalEl.hidden) {
      document.getElementById("uncroppedModeSelect")?.dispatchEvent(new Event("change"));
    }
  }

  // ── Bootstrap ──
  async function init() {
    if (window.WBCraftI18n) {
      window.WBCraftI18n.applyDom(document);
      window.WBCraftI18n.onChange(() => {
        refreshLanguageUi();
      });
    }
    const saved = await window.BlotDB.loadWorkspace();
    const loadFailed = Boolean(window.BlotDB.hasLoadError && window.BlotDB.hasLoadError());
    const missingAssets = window.BlotDB.getMissingAssetCount ? window.BlotDB.getMissingAssetCount() : 0;
    const missingRaw16 = window.BlotDB.getMissingRaw16Count ? window.BlotDB.getMissingRaw16Count() : 0;
    state = saved && Array.isArray(saved.groups) && saved.groups.length ? normalizeState(saved) : createInitialState();
    if (!state.groups.length) state = createInitialState();
    applyStatsConfigToDom();
    if (window.BlotDB.onConflict) {
      window.BlotDB.onConflict((info) => {
        const badge = document.getElementById("saveStatusBadge");
        if (badge) badge.textContent = t("topbar.lockConflict");
        showWorkspaceAlert("conflict", () =>
          info?.type === "remote_clear" ? t("ws.conflictResetMsg") : t("ws.conflictUpdateMsg")
        );
      });
    }
    bindEvents();
    setupCanvasInteraction();
    await renderAnalysisView();
    const badge = document.getElementById("saveStatusBadge");
    if (loadFailed) {
      if (badge) badge.textContent = t("topbar.lockLoadError");
      showWorkspaceAlert("load_error", () => t("ws.loadErrorBanner"));
      showToast(t("ws.loadErrorToast"));
    } else if (missingAssets > 0 || missingRaw16 > 0) {
      if (badge) badge.textContent = t("topbar.lockMissing");
      const buildMissingDetails = () => {
        const parts = [];
        if (missingAssets > 0) parts.push(t("ws.missingImages", { n: missingAssets }));
        if (missingRaw16 > 0) parts.push(t("ws.missingRaw16", { n: missingRaw16 }));
        return parts.join(t("ws.andJoin"));
      };
      showWorkspaceAlert("missing_assets", () => t("ws.missingAssetsBanner", { details: buildMissingDetails() }));
      showToast(t("ws.missingAssetsToast", { details: buildMissingDetails() }));
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
