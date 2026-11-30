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

  let state = null;
  let activeView = "analysis";
  let imageCache = new Map(); // blotId -> HTMLImageElement
  let adjustedCache = new Map(); // blotId -> { key, canvas } (視覺預覽/排版用)
  let rawGeoCache = new Map(); // blotId -> { key, canvas, raw16Info } (期刊級原圖定量用)
  let lastLayoutSvg = null;
  let lastStatsSvg = null;
  let autoSwitchedFromMethod = null;
  let saveTimer = null;

  // Canvas drag & zoom state
  let dragState = null;
  let hoverDividerIdx = -1;
  let canvasZoom = 1.0;
  let canvasRenderToken = 0;

  function uid(prefix = "id") {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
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
      });
    }
    return lanes;
  }

  function createEmptyGroup(name = "圖組 1") {
    return {
      id: uid("grp"),
      name,
      laneCount: 6,
      lanes: createDefaultLanes(6),
      refBlotId: "",
      refManualNone: false,
      controlGroup: "Control",
      blots: [],
      layout: {
        stripHeight: 54,
        stripWidth: 440,
        rowGap: 10,
        padY: 25,
        fontSize: 14,
        fontFamily: "Arial, Helvetica, sans-serif",
        showBorder: true,
        borderWidth: 1.2,
        showMw: true,
        swapLabels: false,
        showLaneLabels: true,
        groupBrackets: true,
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

  function scheduleSave() {
    const badge = document.getElementById("saveStatusBadge");
    if (badge) badge.textContent = "儲存中...";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      const ok = await window.BlotDB.saveWorkspace(state);
      if (badge) badge.textContent = ok ? "已自動儲存於本機" : "本機儲存受限";
    }, 350);
  }

  async function ensureImageLoaded(blot) {
    if (imageCache.has(blot.id)) return imageCache.get(blot.id);
    const img = await window.BlotQuant.loadImageElement(blot.dataUrl);
    imageCache.set(blot.id, img);
    return img;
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
   * 取得僅套用幾何變換（旋轉/翻轉）的原圖資料，嚴格排除亮度/對比/反相，專供定量使用
   */
  async function getRawGeoForQuant(blot) {
    const polarity = blot.polarity || "dark";
    const geoKey = JSON.stringify({
      rotate: Number(blot.adj?.rotate || 0),
      rotate90: Number(blot.adj?.rotate90 || 0),
      flipH: Boolean(blot.adj?.flipH),
      polarity,
    });
    const cached = rawGeoCache.get(blot.id);
    if (cached && cached.key === geoKey) return cached;
    const img = await ensureImageLoaded(blot);
    const canvas = window.BlotQuant.renderRawGeometryCanvas(img, blot.adj || {}, polarity);
    let raw16Info = null;
    if (blot.raw16 && blot.raw16.length && blot.width && blot.height) {
      raw16Info = window.BlotQuant.transformRaw16(
        blot.raw16,
        blot.width,
        blot.height,
        blot.adj || {},
        polarity
      );
    }
    const entry = { key: geoKey, canvas, raw16Info };
    rawGeoCache.set(blot.id, entry);
    return entry;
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
      dividers: createEqualDividers(laneCount),
    };
  }

  function syncRoisFromStripBox(blot, laneCount) {
    const n = Math.max(1, Math.min(30, Math.round(Number(laneCount) || 6)));
    if (blot.stripBox === null) {
      blot.rois = [];
      return;
    }
    if (!blot.stripBox) {
      if (Array.isArray(blot.rois) && blot.rois.length === n) {
        const minX = Math.min(...blot.rois.map((r) => r.x));
        const maxX = Math.max(...blot.rois.map((r) => r.x + r.w));
        const minY = Math.min(...blot.rois.map((r) => r.y));
        const maxY = Math.max(...blot.rois.map((r) => r.y + r.h));
        const bw = Math.max(0.05, maxX - minX);
        const bh = Math.max(0.04, maxY - minY);
        const divs = [];
        for (let i = 0; i < n - 1; i++) {
          const mid = ((blot.rois[i].x + blot.rois[i].w) + blot.rois[i + 1].x) / 2;
          divs.push(Math.max(0.02, Math.min(0.98, (mid - minX) / bw)));
        }
        blot.stripBox = { x: minX, y: minY, w: bw, h: bh, dividers: divs };
      } else {
        blot.stripBox = createDefaultStripBox(n);
      }
    }
    const box = blot.stripBox;
    if (!Array.isArray(box.dividers) || box.dividers.length !== n - 1) {
      box.dividers = createEqualDividers(n);
    }
    const edges = [0, ...box.dividers, 1];
    const rois = [];
    for (let i = 0; i < n; i++) {
      const f0 = edges[i];
      const f1 = edges[i + 1];
      rois.push({
        x: box.x + f0 * box.w,
        y: box.y,
        w: Math.max(0.005, (f1 - f0) * box.w),
        h: box.h,
      });
    }
    blot.rois = rois;
  }

  function ensureBlotRoisMatchLaneCount(blot, laneCount) {
    syncRoisFromStripBox(blot, laneCount);
  }

  async function recomputeBlotQuant(blot, laneCount) {
    ensureBlotRoisMatchLaneCount(blot, laneCount);
    if (!blot.rois || !blot.rois.length) {
      blot.quant = [];
      return;
    }
    const { canvas, raw16Info } = await getRawGeoForQuant(blot);
    const is16BitSource = Boolean(blot.bitDepth === 16 && raw16Info);
    const bitDepthMode = is16BitSource && blot.bitDepthMode === "16bit" ? "16bit" : "8bit";
    blot.quant = window.BlotQuant.quantifyBlot(canvas, blot.rois, {
      polarity: blot.polarity || "dark",
      bgMode: blot.bgMode || "profile_baseline",
      rollingRadius: blot.rollingRadius || 50,
      bitDepthMode,
      raw16Info: bitDepthMode === "16bit" ? raw16Info : null,
    });
  }

  async function recomputeGroupQuant(grp) {
    for (const blot of grp.blots) {
      await recomputeBlotQuant(blot, grp.laneCount);
    }
  }

  // ── Sidebar & Group Management ──
  function renderGroupSidebar() {
    const list = document.getElementById("groupList");
    const grp = getActiveGroup();
    list.innerHTML = state.groups
      .map(
        (g) => `
      <button type="button" class="group-item ${g.id === grp?.id ? "is-active" : ""}" data-group-id="${g.id}">
        <span>${escapeHtml(g.name)}</span>
        <span class="group-item-count">${g.blots.length} 張</span>
      </button>`
      )
      .join("");

    const nameInput = document.getElementById("activeGroupNameInput");
    if (nameInput && grp) nameInput.value = grp.name;
  }

  // ── View Switching ──
  function switchView(viewName) {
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
    if (viewName === "layout") renderLayoutView();
    else if (viewName === "stats") renderStatsView();
    else renderAnalysisView();
  }

  // ── Analysis View ──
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

    listEl.innerHTML = grp.blots
      .map((b, idx) => {
        const isRef = b.role === "reference";
        return `
        <div class="blot-item ${b.id === activeBlot?.id ? "is-active" : ""}" data-blot-id="${b.id}">
          <img class="blot-thumb" src="${b.dataUrl}" alt="${escapeHtml(b.name)}">
          <div class="blot-item-info">
            <div class="blot-item-name">${escapeHtml(b.name)}</div>
            <div class="blot-item-tags">
              <span class="tag-pill ${isRef ? "tag-ref" : "tag-target"}">${isRef ? "內參" : "目標蛋白"}</span>
              ${b.mw ? `<span class="tag-mw">${escapeHtml(b.mw)} kDa</span>` : ""}
            </div>
          </div>
          <div class="blot-item-actions">
            <button type="button" class="btn-ghost xs" data-move-analysis-blot="${idx}" data-dir="-1" title="上移" ${idx === 0 ? "disabled" : ""}>↑</button>
            <button type="button" class="btn-ghost xs" data-move-analysis-blot="${idx}" data-dir="1" title="下移" ${idx === grp.blots.length - 1 ? "disabled" : ""}>↓</button>
            <button type="button" class="btn-ghost xs danger" data-delete-blot="${b.id}" title="刪除此圖片">✕</button>
          </div>
        </div>`;
      })
      .join("");
  }

  function syncBlotControls() {
    const grp = getActiveGroup();
    const blot = getActiveBlot();
    const disabled = !blot;

    document.getElementById("laneCountInput").value = grp ? grp.laneCount : 6;
    document.getElementById("blotNameInput").value = blot ? blot.name : "";
    document.getElementById("blotRoleSelect").value = blot ? blot.role : "target";
    document.getElementById("blotMwInput").value = blot ? blot.mw || "" : "";
    document.getElementById("bandPolaritySelect").value = blot ? blot.polarity || "dark" : "dark";
    const is16BitSource = Boolean(blot && blot.bitDepth === 16 && blot.raw16 && blot.raw16.length);
    const bitDepthWrap = document.getElementById("bitDepthModeWrap");
    const bitDepthSel = document.getElementById("bitDepthModeSelect");
    if (bitDepthWrap) bitDepthWrap.style.display = is16BitSource ? "inline-flex" : "none";
    if (bitDepthSel) bitDepthSel.value = is16BitSource && blot.bitDepthMode === "16bit" ? "16bit" : "8bit";
    const bgMode = blot ? (blot.bgMode === "border" ? "local_border" : blot.bgMode || "profile_baseline") : "profile_baseline";
    document.getElementById("bgModeSelect").value = bgMode;
    const radiusInput = document.getElementById("rollingRadiusInput");
    const radiusWrap = document.getElementById("rollingRadiusWrap");
    if (radiusInput) radiusInput.value = blot ? blot.rollingRadius || 50 : 50;
    if (radiusWrap) radiusWrap.style.display = bgMode === "rolling_ball" ? "inline-flex" : "none";
    document.getElementById("brightnessRange").value = blot?.adj?.brightness || 0;
    document.getElementById("contrastRange").value = blot?.adj?.contrast || 0;
    const rotVal = Number(blot?.adj?.rotate || 0);
    document.getElementById("rotateRange").value = rotVal;
    const rotNumEl = document.getElementById("rotateNumberInput");
    if (rotNumEl) rotNumEl.value = rotVal;
    document.getElementById("invertCheck").checked = Boolean(blot?.adj?.invert);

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

  function getDividerPillRect(box, divFrac, canvasW, canvasH) {
    const dx = (box.x + divFrac * box.w) * canvasW;
    const by = box.y * canvasH;
    const pw = 24;
    const ph = 18;
    const py = by >= ph + 12 ? by - ph - 8 : by + box.h * canvasH + 8;
    return { x: dx - pw / 2, y: py, w: pw, h: ph, cx: dx, cy: py + ph / 2 };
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
    ensureBlotRoisMatchLaneCount(blot, grp.laneCount);
    const adjCanvas = await getAdjustedCanvas(blot);
    if (token !== canvasRenderToken || state.activeBlotId !== blot.id) return;

    const maxW = 960;
    const baseScale = adjCanvas.width > maxW ? maxW / adjCanvas.width : 1;
    const cw = Math.round(adjCanvas.width * baseScale);
    const ch = Math.round(adjCanvas.height * baseScale);
    canvas.width = cw;
    canvas.height = ch;
    canvas.style.width = `${Math.round(cw * canvasZoom)}px`;
    canvas.style.height = `${Math.round(ch * canvasZoom)}px`;

    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(adjCanvas, 0, 0, cw, ch);

    const box = blot.stripBox;
    if (!box) {
      // 尚未拉框提示
      ctx.save();
      ctx.fillStyle = "rgba(15, 23, 42, 0.58)";
      drawRoundedRect(ctx, cw / 2 - 150, 14, 300, 30, 8);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.font = "600 12px 'Microsoft JhengHei', sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("請在條帶上按住滑鼠拖曳，拉出長形測量框", cw / 2, 33);
      ctx.restore();
      return;
    }

    const bx = box.x * cw;
    const by = box.y * ch;
    const bw = box.w * cw;
    const bh = box.h * ch;
    const accent = blot.role === "reference" ? "#0d9488" : "#2563eb";
    const fillTint = blot.role === "reference" ? "rgba(13, 148, 136, 0.10)" : "rgba(37, 99, 235, 0.10)";

    ctx.save();
    // 1. 外框半透明底色
    ctx.fillStyle = fillTint;
    ctx.fillRect(bx, by, bw, bh);

    // 2. 內部泳道垂直分隔線與下方泳道標籤
    const edges = [0, ...(box.dividers || []), 1];
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.4;
    for (let i = 1; i < edges.length - 1; i++) {
      const lx = bx + edges[i] * bw;
      ctx.beginPath();
      ctx.moveTo(lx, by);
      ctx.lineTo(lx, by + bh);
      ctx.stroke();
    }

    // 每個泳道的樣本標籤（置於框線下方避免擋到上方 ↔ 手把）
    ctx.font = "600 11px Arial, 'Microsoft JhengHei', sans-serif";
    ctx.textAlign = "center";
    for (let i = 0; i < edges.length - 1; i++) {
      const cellMidX = bx + ((edges[i] + edges[i + 1]) / 2) * bw;
      const label = grp.lanes[i]?.name || `L${i + 1}`;
      const labelY = by + bh + 14;
      if (labelY < ch - 2) {
        const tw = ctx.measureText(label).width + 8;
        ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
        drawRoundedRect(ctx, cellMidX - tw / 2, by + bh + 2, tw, 15, 4);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.fillText(label, cellMidX, by + bh + 13);
      }
    }

    // 3. 外框主線
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2.2;
    ctx.strokeRect(bx, by, bw, bh);

    // 4. 外框四角縮放點
    const corners = [
      [bx, by],
      [bx + bw, by],
      [bx, by + bh],
      [bx + bw, by + bh],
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
      const pill = getDividerPillRect(box, divFrac, cw, ch);
      const isHot = hoverDividerIdx === idx || (dragState?.mode === "divider" && dragState.index === idx);

      // 細虛線連接按鈕與分隔線
      ctx.save();
      ctx.strokeStyle = isHot ? accent : "rgba(37, 99, 235, 0.45)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pill.cx, pill.y + pill.h);
      ctx.lineTo(pill.cx, by);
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

    ctx.restore();
  }

  function renderLaneMetaEditor() {
    const grp = getActiveGroup();
    const grid = document.getElementById("laneMetaGrid");
    if (!grp) return;

    while (grp.lanes.length < grp.laneCount) {
      grp.lanes.push({ name: `S${grp.lanes.length + 1}`, group: "Group" });
    }
    if (grp.lanes.length > grp.laneCount) {
      grp.lanes = grp.lanes.slice(0, grp.laneCount);
    }

    grid.innerHTML = grp.lanes
      .map(
        (lane, idx) => `
      <div class="lane-meta-cell">
        <span>泳道 ${idx + 1}</span>
        <input type="text" value="${escapeHtml(lane.name)}" data-lane-idx="${idx}" data-lane-field="name" placeholder="樣本名稱">
        <input type="text" value="${escapeHtml(lane.group)}" data-lane-idx="${idx}" data-lane-field="group" placeholder="實驗分組">
      </div>`
      )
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
            `<option value="${b.id}" ${b.id === grp.refBlotId ? "selected" : ""}>${escapeHtml(b.name)}${b.role === "reference" ? " [內參]" : ""}</option>`
        )
        .join("");

    const ctrlSel = document.getElementById("controlGroupSelect");
    const uniqueGroups = [...new Set(grp.lanes.map((l) => (l.group || "").trim()).filter(Boolean))];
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
      const qList = blot.quant || [];
      const refQList = refBlot?.quant || [];
      const ratios = [];

      for (let i = 0; i < grp.laneCount; i++) {
        const q = qList[i] || {};
        const net = q.netIntDen ?? 0;
        const raw = q.rawIntDen ?? 0;
        const bgMean = q.bgMean ?? 0;
        const satPixels = q.saturatedPixels ?? 0;
        const satPct = q.saturatedPct ?? 0;
        const refNet = refBlot ? refQList[i]?.netIntDen ?? 0 : 0;
        const ratio = refBlot ? (refNet > 0 ? net / refNet : null) : net;
        ratios.push({ laneIdx: i, net, raw, bgMean, satPixels, satPct, ratio });
      }

      // 對照組均值歸一化
      const ctrlVals = ratios
        .filter((r) => (grp.lanes[r.laneIdx]?.group || "").trim() === grp.controlGroup)
        .map((r) => r.ratio)
        .filter((v) => v != null && Number.isFinite(v) && v > 0);
      const ctrlMean = ctrlVals.length
        ? ctrlVals.reduce((s, v) => s + v, 0) / ctrlVals.length
        : 0;

      ratios.forEach((r) => {
        rows.push({
          blotId: blot.id,
          protein: (blot.name || "").trim() || "未命名蛋白",
          role: blot.role,
          bitDepth: blot.quant?.[r.laneIdx]?.bitDepth || (blot.bitDepthMode === "16bit" ? 16 : 8),
          native16Bit: Boolean(blot.quant?.[r.laneIdx]?.native16Bit),
          laneIdx: r.laneIdx,
          laneName: (grp.lanes[r.laneIdx]?.name || `L${r.laneIdx + 1}`).trim(),
          group: (grp.lanes[r.laneIdx]?.group || "未分組").trim() || "未分組",
          rawIntDen: r.raw,
          bgMean: r.bgMean,
          netIntDen: r.net,
          satPixels: r.satPixels,
          satPct: r.satPct,
          ratio: refBlot ? r.ratio : null,
          normalized: ctrlMean > 0 && r.ratio != null ? r.ratio / ctrlMean : null,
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

    head.innerHTML = `
      <tr>
        <th>蛋白名稱</th>
        <th>角色</th>
        <th>泳道</th>
        <th>實驗分組</th>
        <th class="num-cell">原始積分 (Raw Vol.)</th>
        <th class="num-cell">扣除背景體積 (Adj. Vol.)</th>
        <th>飽和檢測</th>
        <th class="num-cell">目標 / 內參比值</th>
        <th class="num-cell">歸一化相對表達量</th>
      </tr>`;

    const rows = computeGroupMetrics(grp);
    body.innerHTML = rows
      .map((r) => {
        const isSat = r.satPixels >= 3 && r.satPct >= 0.5;
        const satBadge = isSat
          ? `<span class="tag-pill tag-sat" title="偵測到 ${r.satPixels} 個飽和像素 (${r.satPct.toFixed(1)}%)，條帶可能過曝影響線性定量">⚠️ 過曝 ${r.satPct.toFixed(1)}%</span>`
          : `<span class="tag-pill tag-ok">正常</span>`;
        return `
      <tr>
        <td><b>${escapeHtml(r.protein)}</b>${r.bitDepth === 16 ? ` <span class="tag-pill tag-ref">${r.native16Bit ? "16-bit 原圖" : "16-bit"}</span>` : ' <span class="tag-pill" style="background:#f1f5f9;color:#475569;">8-bit</span>'}</td>
        <td><span class="tag-pill ${r.role === "reference" ? "tag-ref" : "tag-target"}">${r.role === "reference" ? "內參" : "目標"}</span></td>
        <td>${escapeHtml(r.laneName)}</td>
        <td>${escapeHtml(r.group)}</td>
        <td class="num-cell">${r.rawIntDen.toLocaleString()}</td>
        <td class="num-cell">${r.netIntDen.toLocaleString()}</td>
        <td>${satBadge}</td>
        <td class="num-cell">${r.ratio != null ? r.ratio.toFixed(4) : "—"}</td>
        <td class="num-cell"><b>${r.normalized != null ? r.normalized.toFixed(3) : "—"}</b></td>
      </tr>`;
      })
      .join("");
  }

  async function renderAnalysisView() {
    renderGroupSidebar();
    renderBlotList();
    syncBlotControls();
    renderLaneMetaEditor();
    renderQuantSelectors();
    await renderCanvas();
    renderQuantTable();
  }

  // ── Multi-file Unlimited Upload ──
  async function handleFilesUpload(fileList) {
    const grp = getActiveGroup();
    if (!grp || !fileList || !fileList.length) return;

    let added = 0;
    for (const file of Array.from(fileList)) {
      try {
        const decoded = await window.BlotQuant.readImageFile(file);
        const baseName = file.name.replace(/\.[^.]+$/, "");
        const guessRef = /actin|gapdh|tubulin|vinculin|lamin|hsp90|histone/i.test(baseName);
        const blot = {
          id: uid("blot"),
          name: baseName,
          role: guessRef ? "reference" : "target",
          mw: "",
          visibleInLayout: true,
          dataUrl: decoded.dataUrl,
          width: decoded.width,
          height: decoded.height,
          bitDepth: decoded.bitDepth || 8,
          bitDepthMode: "8bit",
          raw16: decoded.raw16 || null,
          polarity: "dark",
          bgMode: "profile_baseline",
          rollingRadius: 50,
          adj: { brightness: 0, contrast: 0, rotate: 0, rotate90: 0, flipH: false, invert: false },
          rois: window.BlotQuant.createDefaultRois(grp.laneCount),
          quant: [],
        };
        grp.blots.push(blot);
        if (guessRef && !grp.refBlotId && !grp.refManualNone) grp.refBlotId = blot.id;
        await recomputeBlotQuant(blot, grp.laneCount);
        state.activeBlotId = blot.id;
        added++;
      } catch (err) {
        showToast(`無法讀取 ${file.name}：${err.message}`);
      }
    }

    if (added > 0) {
      scheduleSave();
      await renderAnalysisView();
      showToast(`已成功匯入 ${added} 張條帶圖片（目前共 ${grp.blots.length} 張）`);
    }
  }

  // ── Interactive Canvas ROI Pointer Handlers ──
  function getCanvasNormCoords(e) {
    const canvas = document.getElementById("blotCanvas");
    const rect = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) / rect.width,
      y: (e.clientY - rect.top) / rect.height,
      pxX: ((e.clientX - rect.left) / rect.width) * canvas.width,
      pxY: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  }

  function hitTestStripBox(box, pt, canvasW, canvasH) {
    if (!box) return { hit: "none" };
    const bx = box.x * canvasW;
    const by = box.y * canvasH;
    const bw = box.w * canvasW;
    const bh = box.h * canvasH;

    // 1. 優先檢測 ↔ 分隔線按鈕與內部垂直分隔線
    const divs = box.dividers || [];
    for (let i = 0; i < divs.length; i++) {
      const pill = getDividerPillRect(box, divs[i], canvasW, canvasH);
      if (
        pt.pxX >= pill.x - 3 &&
        pt.pxX <= pill.x + pill.w + 3 &&
        pt.pxY >= pill.y - 3 &&
        pt.pxY <= pill.y + pill.h + 3
      ) {
        return { hit: "divider", index: i, cursor: "ew-resize" };
      }
      const lx = bx + divs[i] * bw;
      if (Math.abs(pt.pxX - lx) <= 6 && pt.pxY >= by && pt.pxY <= by + bh) {
        return { hit: "divider", index: i, cursor: "ew-resize" };
      }
    }

    // 2. 四角縮放點
    const cornerHit = 9;
    if (Math.hypot(pt.pxX - bx, pt.pxY - by) <= cornerHit) return { hit: "resize", handle: "nw", cursor: "nwse-resize" };
    if (Math.hypot(pt.pxX - (bx + bw), pt.pxY - by) <= cornerHit) return { hit: "resize", handle: "ne", cursor: "nesw-resize" };
    if (Math.hypot(pt.pxX - bx, pt.pxY - (by + bh)) <= cornerHit) return { hit: "resize", handle: "sw", cursor: "nesw-resize" };
    if (Math.hypot(pt.pxX - (bx + bw), pt.pxY - (by + bh)) <= cornerHit) return { hit: "resize", handle: "se", cursor: "nwse-resize" };

    // 3. 四條外框邊
    const edgeHit = 6;
    if (pt.pxY >= by && pt.pxY <= by + bh) {
      if (Math.abs(pt.pxX - bx) <= edgeHit) return { hit: "resize", handle: "w", cursor: "ew-resize" };
      if (Math.abs(pt.pxX - (bx + bw)) <= edgeHit) return { hit: "resize", handle: "e", cursor: "ew-resize" };
    }
    if (pt.pxX >= bx && pt.pxX <= bx + bw) {
      if (Math.abs(pt.pxY - by) <= edgeHit) return { hit: "resize", handle: "n", cursor: "ns-resize" };
      if (Math.abs(pt.pxY - (by + bh)) <= edgeHit) return { hit: "resize", handle: "s", cursor: "ns-resize" };
    }

    // 4. 外框內部（整組移動）
    if (pt.pxX >= bx && pt.pxX <= bx + bw && pt.pxY >= by && pt.pxY <= by + bh) {
      return { hit: "move", cursor: "move" };
    }

    return { hit: "none", cursor: "crosshair" };
  }

  function setupCanvasInteraction() {
    const canvas = document.getElementById("blotCanvas");

    canvas.addEventListener("pointerdown", (e) => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      const pt = getCanvasNormCoords(e);
      const test = hitTestStripBox(blot.stripBox, pt, canvas.width, canvas.height);

      if (test.hit === "divider") {
        dragState = {
          mode: "divider",
          index: test.index,
          origBox: JSON.parse(JSON.stringify(blot.stripBox)),
        };
      } else if (test.hit === "resize") {
        dragState = {
          mode: "resize",
          handle: test.handle,
          startX: pt.x,
          startY: pt.y,
          origBox: JSON.parse(JSON.stringify(blot.stripBox)),
        };
      } else if (test.hit === "move") {
        dragState = {
          mode: "move",
          startX: pt.x,
          startY: pt.y,
          origBox: JSON.parse(JSON.stringify(blot.stripBox)),
        };
      } else {
        // 在空白處拖曳 → 拉出全新長形測量框並依泳道數自動等分（同時備份舊框避免輕點誤清）
        const prevBox = blot.stripBox ? JSON.parse(JSON.stringify(blot.stripBox)) : null;
        const sx = Math.max(0, Math.min(1, pt.x));
        const sy = Math.max(0, Math.min(1, pt.y));
        blot.stripBox = {
          x: sx,
          y: sy,
          w: 0.01,
          h: 0.01,
          dividers: createEqualDividers(grp.laneCount),
        };
        dragState = {
          mode: "draw",
          startX: sx,
          startY: sy,
          prevBox,
        };
      }
      canvas.setPointerCapture(e.pointerId);
      renderCanvas();
    });

    canvas.addEventListener("pointermove", (e) => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      const pt = getCanvasNormCoords(e);

      if (!dragState) {
        const test = hitTestStripBox(blot.stripBox, pt, canvas.width, canvas.height);
        canvas.style.cursor = test.cursor || "crosshair";
        const nextHover = test.hit === "divider" ? test.index : -1;
        if (nextHover !== hoverDividerIdx) {
          hoverDividerIdx = nextHover;
          renderCanvas();
        }
        return;
      }

      const box = blot.stripBox;
      if (!box) return;

      if (dragState.mode === "divider") {
        const idx = dragState.index;
        const divs = box.dividers;
        const rawFrac = (pt.x - box.x) / Math.max(0.01, box.w);
        const minGap = 0.03;
        const lo = (idx === 0 ? 0 : divs[idx - 1]) + minGap;
        const hi = (idx === divs.length - 1 ? 1 : divs[idx + 1]) - minGap;
        divs[idx] = Math.max(lo, Math.min(hi, rawFrac));
      } else if (dragState.mode === "move") {
        const dx = pt.x - dragState.startX;
        const dy = pt.y - dragState.startY;
        box.x = Math.max(0, Math.min(1 - dragState.origBox.w, dragState.origBox.x + dx));
        box.y = Math.max(0, Math.min(1 - dragState.origBox.h, dragState.origBox.y + dy));
      } else if (dragState.mode === "resize") {
        const o = dragState.origBox;
        const h = dragState.handle;
        let x1 = o.x;
        let y1 = o.y;
        let x2 = o.x + o.w;
        let y2 = o.y + o.h;
        const cx = Math.max(0, Math.min(1, pt.x));
        const cy = Math.max(0, Math.min(1, pt.y));
        if (h.includes("w")) x1 = Math.min(x2 - 0.04, cx);
        if (h.includes("e")) x2 = Math.max(x1 + 0.04, cx);
        if (h.includes("n")) y1 = Math.min(y2 - 0.03, cy);
        if (h.includes("s")) y2 = Math.max(y1 + 0.03, cy);
        box.x = x1;
        box.y = y1;
        box.w = x2 - x1;
        box.h = y2 - y1;
      } else if (dragState.mode === "draw") {
        const cx = Math.max(0, Math.min(1, pt.x));
        const cy = Math.max(0, Math.min(1, pt.y));
        box.x = Math.min(dragState.startX, cx);
        box.y = Math.min(dragState.startY, cy);
        box.w = Math.max(0.02, Math.abs(cx - dragState.startX));
        box.h = Math.max(0.02, Math.abs(cy - dragState.startY));
      }

      syncRoisFromStripBox(blot, grp.laneCount);
      renderCanvas();
    });

    canvas.addEventListener("pointerup", async () => {
      if (!dragState) return;
      const mode = dragState.mode;
      const prevBox = dragState.prevBox;
      dragState = null;
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (grp && blot) {
        // 若使用者只是輕點空白處沒有拉出框，還原原本已調好的框選，避免誤清
        if (mode === "draw" && blot.stripBox && (blot.stripBox.w < 0.03 || blot.stripBox.h < 0.025)) {
          blot.stripBox = prevBox !== undefined ? prevBox : null;
        }
        syncRoisFromStripBox(blot, grp.laneCount);
        await recomputeBlotQuant(blot, grp.laneCount);
        await renderCanvas();
        renderQuantTable();
        scheduleSave();
      }
    });
  }

  // ── Layout Composer View ──
  async function renderLayoutView() {
    const grp = getActiveGroup();
    if (!grp) return;

    const cfg = grp.layout;
    document.getElementById("layoutStripHeight").value = cfg.stripHeight;
    document.getElementById("layoutStripWidth").value = cfg.stripWidth;
    document.getElementById("layoutRowGap").value = cfg.rowGap;
    document.getElementById("layoutPadY").value = cfg.padY;
    document.getElementById("layoutFontSize").value = cfg.fontSize;
    document.getElementById("layoutFontFamily").value = cfg.fontFamily;
    document.getElementById("layoutShowBorder").checked = cfg.showBorder;
    const bw = Number(cfg.borderWidth) || 1.2;
    const bwInput = document.getElementById("layoutBorderWidth");
    const bwVal = document.getElementById("layoutBorderWidthVal");
    const bwRow = document.getElementById("layoutBorderWidthRow");
    if (bwInput) {
      bwInput.value = bw;
      bwInput.disabled = !cfg.showBorder;
    }
    if (bwVal) bwVal.textContent = `${bw.toFixed(1)}px`;
    if (bwRow) bwRow.style.opacity = cfg.showBorder ? "1" : "0.45";
    document.getElementById("layoutShowMw").checked = cfg.showMw;
    document.getElementById("layoutSwapLabels").checked = Boolean(cfg.swapLabels);
    document.getElementById("layoutShowLaneLabels").checked = cfg.showLaneLabels;
    document.getElementById("layoutGroupBrackets").checked = cfg.groupBrackets;

    const orderList = document.getElementById("layoutOrderList");
    if (!grp.blots.length) {
      orderList.innerHTML = `<div style="color:#94a3b8;font-size:12px;">本圖組尚無條帶圖片</div>`;
      document.getElementById("layoutPreviewStage").innerHTML = `<div style="color:#64748b;">請先在「條帶分析與定量」上傳條帶圖片</div>`;
      lastLayoutSvg = null;
      return;
    }

    orderList.innerHTML = grp.blots
      .map(
        (b, idx) => `
      <div class="layout-order-item">
        <label>
          <input type="checkbox" data-layout-vis="${b.id}" ${b.visibleInLayout !== false ? "checked" : ""}>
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
      return;
    }
    const strips = [];
    for (const blot of visibleBlots) {
      ensureBlotRoisMatchLaneCount(blot, grp.laneCount);
      const adjCanvas = await getAdjustedCanvas(blot);
      const croppedUrl = window.BlotLayout.cropBlotStripDataUrl(adjCanvas, blot.rois, cfg.padY);
      strips.push({
        name: blot.name,
        mw: blot.mw || "",
        dataUrl: croppedUrl,
      });
    }

    const firstDividers = visibleBlots[0]?.stripBox?.dividers || null;
    lastLayoutSvg = window.BlotLayout.buildLayoutSvg(strips, grp.lanes, {
      ...cfg,
      dividers: firstDividers,
    });
    document.getElementById("layoutPreviewStage").innerHTML = lastLayoutSvg.svg;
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
    const useAllDefault = prevChecked.size === 0;

    checksHost.innerHTML = state.groups
      .map((g) => {
        const checked = useAllDefault || prevChecked.has(g.id);
        return `
        <label class="ctrl-check">
          <input type="checkbox" class="stats-grp-cb" value="${g.id}" ${checked ? "checked" : ""}>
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
    const perBatchNorm = document.getElementById("statsPerBatchNormCheck").checked;
    const useLog2 = document.getElementById("statsLog2Check").checked;
    const errorType = document.getElementById("statsErrorBarSelect").value;
    const showDots = document.getElementById("statsShowDotsCheck").checked;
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
    const pairwiseStatHead = document.getElementById("statsPairwiseStatHead");
    const pairwisePHead = document.getElementById("statsPairwisePHead");

    // 收集該蛋白的跨圖組記錄（帶入 batchId 以支援逐批次歸一化）
    const records = [];
    const missingRefGroups = [];
    const duplicateProteinGroups = [];
    selectedGroups.forEach((g) => {
      const metrics = computeGroupMetrics(g);
      const matched = metrics.filter(
        (m) => m.protein === targetProtein && !(metric === "ratio" && m.blotId === g.refBlotId)
      );
      if (!matched.length) return;
      if (metric === "ratio" && matched.every((m) => m.ratio == null)) {
        missingRefGroups.push(g.name);
        return;
      }
      const matchedBlotIds = new Set(matched.map((m) => m.blotId));
      if (matchedBlotIds.size > 1) {
        duplicateProteinGroups.push(`${g.name}（${matchedBlotIds.size} 張同名「${targetProtein}」）`);
      }
      matched.forEach((m) => {
        const val = metric === "ratio" ? m.ratio : m.netIntDen;
        if (val != null && Number.isFinite(val)) {
          records.push({ group: m.group, value: val, batchId: g.id });
        }
      });
    });

    const expGroups = [...new Set(records.map((r) => r.group))];

    // 兩組防呆：當組數剛好為 2 時，自動切換為 t-test 並停用 ANOVA 選項；恢復 3 組以上時重新啟用並還原先前選擇
    const testMethodSel = document.getElementById("statsTestMethodSelect");
    const isTwoGroups = expGroups.length === 2;
    const anovaOptions = [...testMethodSel.options].filter(
      (opt) => opt.value === "anova_dunnett" || opt.value === "anova_tukey"
    );
    if (isTwoGroups) {
      if (
        (testMethodSel.value === "anova_dunnett" || testMethodSel.value === "anova_tukey") &&
        !autoSwitchedFromMethod
      ) {
        autoSwitchedFromMethod = testMethodSel.value;
      }
      anovaOptions.forEach((opt) => (opt.disabled = true));
      testMethodSel.value = "welch";
    } else {
      anovaOptions.forEach((opt) => (opt.disabled = false));
      if (expGroups.length >= 3 && autoSwitchedFromMethod) {
        testMethodSel.value = autoSwitchedFromMethod;
        autoSwitchedFromMethod = null;
      }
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
      chartWrap.innerHTML = `<div style="color:#64748b;padding:48px;">${
        metric === "ratio" && !proteinOptions.length && refOnlyProteins.length
          ? "所選圖組目前僅包含內參蛋白，在「目標 / 內參比值」模式下無法計算比值；請上傳目標蛋白，或改選「扣除背景原始灰階值」以檢視內參穩定度。"
          : missingRefGroups.length
            ? "所選圖組皆未指定「內參基準」，請先於「條帶分析與定量」選擇內參，或改選「扣除背景原始灰階值」。"
            : "請先上傳條帶圖片並確認所選圖組包含定量數據"
      }</div>`;
      summaryBody.innerHTML = "";
      if (anovaBanner) anovaBanner.hidden = true;
      if (recommendBox) recommendBox.hidden = true;
      if (warningsBox) {
        if (missingRefGroups.length) {
          warningsBox.innerHTML = `<div class="stats-warn-item">⚠️ 以下圖組尚未指定「內參基準」：${escapeHtml(missingRefGroups.join("、"))}。</div>`;
          warningsBox.hidden = false;
        } else {
          warningsBox.hidden = true;
        }
      }
      if (pairwiseCard) pairwiseCard.hidden = true;
      lastStatsSvg = null;
      return;
    }

    const { summaries, anova, brownForsythe, pairwise, warnings, recommendation } = window.BlotStats.summarizeGroups(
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
      }
    );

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
    if (duplicateProteinGroups.length) {
      allWarnings.unshift(
        `偵測到同一圖組內有多張同名蛋白，已合併計入樣本數 n：${duplicateProteinGroups.join("、")}。若非刻意合併，請返回「條帶分析與定量」修改重複的蛋白名稱。`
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
      if ((testMethod === "anova_dunnett" || testMethod === "anova_tukey") && anova) {
        const fmtP = (p) => (p < 0.0001 ? "< 0.0001" : p.toFixed(4));
        const fmtF = (f) => (Number.isFinite(f) ? f.toFixed(2) : "∞");
        if (anova.ggApplied) {
          anovaBanner.textContent = `${anova.type} (ε=${anova.epsilon.toFixed(3)}): F(${anova.df1.toFixed(2)}, ${anova.df2.toFixed(2)}) = ${fmtF(anova.F)}, p = ${fmtP(anova.pValue)} (${anova.sig})`;
        } else if (anova.unequalVar) {
          const wTxt = `Welch: W(${anova.df1}, ${Number.isFinite(anova.df2) ? anova.df2.toFixed(2) : "∞"}) = ${fmtF(anova.F)}, p = ${fmtP(anova.pValue)} (${anova.sig})`;
          const bfTxt = brownForsythe
            ? ` | Brown-Forsythe: F*(${brownForsythe.df1}, ${Number.isFinite(brownForsythe.df2) ? brownForsythe.df2.toFixed(2) : "∞"}) = ${fmtF(brownForsythe.F)}, p = ${fmtP(brownForsythe.pValue)} (${brownForsythe.sig})`
            : "";
          anovaBanner.textContent = wTxt + bfTxt;
        } else {
          anovaBanner.textContent = `${anova.type}: F(${anova.df1}, ${anova.df2}) = ${fmtF(anova.F)}, p = ${fmtP(anova.pValue)} (${anova.sig})`;
        }
        anovaBanner.hidden = false;
      } else {
        anovaBanner.hidden = true;
      }
    }

    lastStatsSvg = window.BlotStats.renderBarChartSvg(summaries, {
      title: `${targetProtein} 相對表達量`,
      yLabel: normalize ? "Relative Expression (Fold of Control)" : metric === "ratio" ? "Target / Reference Ratio" : "Net Integrated Density",
      errorType,
      showDots,
      showSig,
      pairwise,
      testMethod,
    });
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
        if (pairwiseTitle) {
          pairwiseTitle.textContent = activeWelchAnova
            ? "Dunnett's T3 兩兩互相比較結果"
            : "Tukey-Kramer 兩兩互相比較結果";
        }
        if (pairwiseSub) {
          pairwiseSub.textContent = activeWelchAnova
            ? "不假設等變異數：以 Welch-Satterthwaite 自由度與 Studentized Maximum Modulus 積分計算校正 p 值"
            : "精確 Studentized Range 分布積分計算之多重比較校正 p 值";
        }
        if (pairwiseStatHead) pairwiseStatHead.textContent = activeWelchAnova ? "t 值 (Welch)" : "q 值";
        if (pairwisePHead) pairwisePHead.textContent = activeWelchAnova ? "Dunnett T3 校正 p 值" : "Tukey 校正 p 值";
        pairwiseCard.hidden = false;
        pairwiseBody.innerHTML = pairwise
          .map(
            (p) => `
          <tr>
            <td><b>${escapeHtml(p.groupA)}</b> vs <b>${escapeHtml(p.groupB)}</b></td>
            <td class="num-cell">${p.meanDiff.toFixed(4)}</td>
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
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [headers.map(esc).join(",")];
    rows.forEach((r) => lines.push(r.map(esc).join(",")));
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    triggerDownload(blob, filename);
  }

  function uint16ToBase64(u16) {
    const bytes = new Uint8Array(u16.buffer, u16.byteOffset, u16.byteLength);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function base64ToUint16(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Uint16Array(bytes.buffer);
  }

  /**
   * 打包備份資料：自動去重跨圖組重複圖片，並將 16-bit 陣列緊湊編碼
   */
  function packBackupPayload(srcState) {
    const dataUrlMap = new Map();
    const raw16Map = new Map();
    const assets = {};
    const raw16Assets = {};
    let totalBlots = 0;
    let uniqueImages = 0;

    const packedGroups = (srcState.groups || []).map((g) => ({
      ...g,
      blots: (g.blots || []).map((b) => {
        totalBlots++;
        const copy = { ...b };
        if (copy.dataUrl) {
          let aid = dataUrlMap.get(copy.dataUrl);
          if (!aid) {
            aid = `img_${++uniqueImages}`;
            dataUrlMap.set(copy.dataUrl, aid);
            assets[aid] = copy.dataUrl;
          }
          copy.assetId = aid;
          delete copy.dataUrl;
        }
        if (copy.raw16 && copy.raw16.length) {
          const b64 = copy.raw16 instanceof Uint16Array
            ? uint16ToBase64(copy.raw16)
            : uint16ToBase64(Uint16Array.from(Object.values(copy.raw16)));
          let rid = raw16Map.get(b64);
          if (!rid) {
            rid = `raw16_${raw16Map.size + 1}`;
            raw16Map.set(b64, rid);
            raw16Assets[rid] = b64;
          }
          copy.raw16AssetId = rid;
          delete copy.raw16;
        } else {
          delete copy.raw16;
        }
        return copy;
      }),
    }));

    return {
      payload: {
        format: "wbcraft-backup-v2",
        version: srcState.version || 2,
        activeGroupId: srcState.activeGroupId,
        activeBlotId: srcState.activeBlotId,
        assets,
        raw16Assets,
        groups: packedGroups,
      },
      dedupCount: Math.max(0, totalBlots - uniqueImages),
    };
  }

  /**
   * 還原備份資料（同時相容壓縮去重新版與舊版純 JSON 備份）
   */
  function unpackBackupPayload(parsed) {
    const assets = parsed.assets || {};
    const raw16Assets = parsed.raw16Assets || {};
    const groups = (parsed.groups || []).map((g) => ({
      ...g,
      blots: (g.blots || []).map((b) => {
        const copy = { ...b };
        if (copy.assetId && assets[copy.assetId]) {
          copy.dataUrl = assets[copy.assetId];
          delete copy.assetId;
        }
        if (copy.raw16AssetId && raw16Assets[copy.raw16AssetId]) {
          copy.raw16 = base64ToUint16(raw16Assets[copy.raw16AssetId]);
          delete copy.raw16AssetId;
        } else if (copy.raw16 && !(copy.raw16 instanceof Uint16Array) && typeof copy.raw16 === "object") {
          copy.raw16 = Uint16Array.from(Object.values(copy.raw16));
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

  async function gzipCompressText(text) {
    const stream = new Blob([text], { type: "application/json" })
      .stream()
      .pipeThrough(new CompressionStream("gzip"));
    return new Response(stream).blob();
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
    document.getElementById("groupList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-group-id]");
      if (!btn) return;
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

    document.getElementById("activeGroupNameInput").addEventListener("input", (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      grp.name = e.target.value.trim() || "未命名圖組";
      renderGroupSidebar();
      if (activeView === "stats") renderStatsView();
      scheduleSave();
    });

    document.getElementById("duplicateGroupBtn").addEventListener("click", () => {
      const grp = getActiveGroup();
      if (!grp) return;
      const copy = typeof structuredClone === "function" ? structuredClone(grp) : JSON.parse(JSON.stringify(grp));
      copy.id = uid("grp");
      copy.name = `${grp.name} (副本)`;
      const idMap = new Map();
      copy.blots.forEach((b, idx) => {
        const oldId = b.id;
        const newId = uid("blot");
        b.id = newId;
        idMap.set(oldId, newId);
        // 若環境不支援 structuredClone，補還原 16-bit Uint16Array
        if (grp.blots[idx]?.raw16 instanceof Uint16Array && !(b.raw16 instanceof Uint16Array)) {
          b.raw16 = new Uint16Array(grp.blots[idx].raw16);
        }
      });
      if (copy.refBlotId && idMap.has(copy.refBlotId)) {
        copy.refBlotId = idMap.get(copy.refBlotId);
      }
      state.groups.push(copy);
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
      state.groups = state.groups.filter((g) => g.id !== grp.id);
      state.activeGroupId = state.groups[0].id;
      state.activeBlotId = "";
      scheduleSave();
      switchView(activeView);
      showToast("已刪除圖組");
    });

    // Backup Export / Import (自動去重圖片 + Gzip 壓縮)
    document.getElementById("exportBackupBtn").addEventListener("click", async () => {
      const dateStr = new Date().toISOString().slice(0, 10);
      const { payload, dedupCount } = packBackupPayload(state);
      const jsonText = JSON.stringify(payload);
      const dedupNote = dedupCount > 0 ? `，已去重 ${dedupCount} 張重複圖片` : "";

      if (typeof CompressionStream !== "undefined") {
        try {
          const gzBlob = await gzipCompressText(jsonText);
          triggerDownload(gzBlob, `WBCraft_Backup_${dateStr}.wbcraft.gz`);
          showToast(`已匯出壓縮備份（${formatBytes(gzBlob.size)}${dedupNote}）`);
          return;
        } catch (err) {
          console.warn("Gzip 壓縮失敗，改匯出未壓縮 JSON：", err);
        }
      }
      const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
      triggerDownload(blob, `WBCraft_Backup_${dateStr}.json`);
      showToast(`已匯出備份 JSON（${formatBytes(blob.size)}${dedupNote}）`);
    });

    const importInput = document.getElementById("importBackupInput");
    document.getElementById("importBackupBtn").addEventListener("click", () => importInput.click());
    importInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await readBackupFileAsText(file);
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed.groups) || !parsed.groups.length) {
          throw new Error("備份檔格式不正確");
        }
        state = unpackBackupPayload(parsed);
        imageCache.clear();
        adjustedCache.clear();
        rawGeoCache.clear();
        scheduleSave();
        switchView(activeView);
        showToast("已成功還原專案備份");
      } catch (err) {
        showToast(`匯入失敗：${err.message}`);
      }
      importInput.value = "";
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
      await window.BlotDB.clearWorkspace();
      imageCache.clear();
      adjustedCache.clear();
      rawGeoCache.clear();
      lastLayoutSvg = null;
      lastStatsSvg = null;
      canvasZoom = 1.0;
      const zoomRange = document.getElementById("zoomRange");
      const zoomVal = document.getElementById("zoomVal");
      if (zoomRange) zoomRange.value = 1;
      if (zoomVal) zoomVal.textContent = "1.0x";
      state = createInitialState();
      await window.BlotDB.saveWorkspace(state);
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
        grp.blots = grp.blots.filter((b) => b.id !== bid);
        imageCache.delete(bid);
        adjustedCache.delete(bid);
        rawGeoCache.delete(bid);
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
    });

    // Blot Metadata & Image Adjustment Controls
    const blotNameEl = document.getElementById("blotNameInput");
    blotNameEl.addEventListener("input", (e) => {
      const blot = getActiveBlot();
      if (!blot) return;
      blot.name = e.target.value;
      renderBlotList();
      renderQuantSelectors();
      renderQuantTable();
      scheduleSave();
    });
    blotNameEl.addEventListener("change", (e) => {
      const blot = getActiveBlot();
      if (!blot) return;
      const trimmed = e.target.value.trim();
      if (!trimmed) {
        blot.name = "未命名蛋白";
        e.target.value = blot.name;
        renderBlotList();
        renderQuantSelectors();
        renderQuantTable();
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
      renderQuantSelectors();
      renderCanvas();
      renderQuantTable();
      scheduleSave();
    });

    document.getElementById("blotMwInput").addEventListener("input", (e) => {
      const blot = getActiveBlot();
      if (!blot) return;
      blot.mw = e.target.value;
      renderBlotList();
      scheduleSave();
    });

    document.getElementById("laneCountInput").addEventListener("change", async (e) => {
      const grp = getActiveGroup();
      if (!grp) return;
      const n = Math.max(1, Math.min(30, parseInt(e.target.value, 10) || 6));
      grp.laneCount = n;
      e.target.value = n;
      grp.blots.forEach((b) => {
        if (b.stripBox) {
          b.stripBox.dividers = createEqualDividers(n);
          syncRoisFromStripBox(b, n);
        }
      });
      await recomputeGroupQuant(grp);
      scheduleSave();
      await renderAnalysisView();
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

    async function onImageParamChange() {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      blot.polarity = document.getElementById("bandPolaritySelect").value;
      const is16BitSource = Boolean(blot.bitDepth === 16 && blot.raw16 && blot.raw16.length);
      blot.bitDepthMode = is16BitSource ? document.getElementById("bitDepthModeSelect").value : "8bit";
      blot.bgMode = document.getElementById("bgModeSelect").value;
      blot.rollingRadius = Math.max(10, Math.min(250, Number(document.getElementById("rollingRadiusInput").value) || 50));
      const radiusWrap = document.getElementById("rollingRadiusWrap");
      if (radiusWrap) radiusWrap.style.display = blot.bgMode === "rolling_ball" ? "inline-flex" : "none";
      blot.adj.brightness = Number(document.getElementById("brightnessRange").value);
      blot.adj.contrast = Number(document.getElementById("contrastRange").value);
      const rawRot = Number(document.getElementById("rotateRange").value);
      const clampedRot = Number.isFinite(rawRot) ? Math.max(-90, Math.min(90, Math.round(rawRot * 10) / 10)) : 0;
      blot.adj.rotate = clampedRot;
      blot.adj.invert = document.getElementById("invertCheck").checked;
      await recomputeBlotQuant(blot, grp.laneCount);
      await renderCanvas();
      renderQuantTable();
      scheduleSave();
    }

    ["bandPolaritySelect", "bitDepthModeSelect", "bgModeSelect", "rollingRadiusInput", "brightnessRange", "contrastRange", "invertCheck"].forEach(
      (id) => document.getElementById(id).addEventListener("input", onImageParamChange)
    );

    const rotateRangeEl = document.getElementById("rotateRange");
    const rotateNumEl = document.getElementById("rotateNumberInput");
    rotateRangeEl.addEventListener("input", async () => {
      if (rotateNumEl) rotateNumEl.value = rotateRangeEl.value;
      await onImageParamChange();
    });
    rotateNumEl.addEventListener("input", async () => {
      if (rotateNumEl.value === "" || rotateNumEl.value === "-") return;
      const parsed = Number(rotateNumEl.value);
      if (!Number.isFinite(parsed)) return;
      const clamped = Math.max(-90, Math.min(90, Math.round(parsed * 10) / 10));
      rotateRangeEl.value = clamped;
      await onImageParamChange();
    });
    rotateNumEl.addEventListener("change", async () => {
      const parsed = Number(rotateNumEl.value);
      const clamped = Number.isFinite(parsed) ? Math.max(-90, Math.min(90, Math.round(parsed * 10) / 10)) : 0;
      rotateNumEl.value = clamped;
      rotateRangeEl.value = clamped;
      await onImageParamChange();
    });

    document.getElementById("rotate90Btn").addEventListener("click", async () => {
      const blot = getActiveBlot();
      if (!blot) return;
      blot.adj.rotate90 = ((blot.adj.rotate90 || 0) + 90) % 360;
      await onImageParamChange();
    });

    document.getElementById("flipHBtn").addEventListener("click", async () => {
      const blot = getActiveBlot();
      if (!blot) return;
      blot.adj.flipH = !blot.adj.flipH;
      await onImageParamChange();
    });

    document.getElementById("resetImageAdjBtn").addEventListener("click", async () => {
      const blot = getActiveBlot();
      if (!blot) return;
      blot.adj = { brightness: 0, contrast: 0, rotate: 0, rotate90: 0, flipH: false, invert: false };
      syncBlotControls();
      await onImageParamChange();
      showToast("已重設影像調整參數");
    });

    document.getElementById("autoAlignRoiBtn").addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot) return;
      if (!blot.stripBox) blot.stripBox = createDefaultStripBox(grp.laneCount);
      else blot.stripBox.dividers = createEqualDividers(grp.laneCount);
      syncRoisFromStripBox(blot, grp.laneCount);
      await recomputeBlotQuant(blot, grp.laneCount);
      await renderCanvas();
      renderQuantTable();
      scheduleSave();
      showToast("已將泳道分隔線恢復為等寬均分");
    });

    document.getElementById("clearRoiBtn").addEventListener("click", async () => {
      const blot = getActiveBlot();
      if (!blot) return;
      blot.stripBox = null;
      blot.rois = [];
      blot.quant = [];
      await renderCanvas();
      renderQuantTable();
      scheduleSave();
      showToast("已清除選區，請在圖片上拖曳拉出新的長形測量框");
    });

    document.getElementById("applyRoiAllBtn").addEventListener("click", async () => {
      const grp = getActiveGroup();
      const blot = getActiveBlot();
      if (!grp || !blot || !blot.stripBox) return showToast("請先在目前圖片拉出測量框");
      const boxTemplate = JSON.stringify(blot.stripBox);
      grp.blots.forEach((b) => {
        if (b.id !== blot.id) {
          b.stripBox = JSON.parse(boxTemplate);
          syncRoisFromStripBox(b, grp.laneCount);
        }
      });
      await recomputeGroupQuant(grp);
      renderQuantTable();
      scheduleSave();
      showToast(`已將目前長形框與分隔線套用至本圖組全部 ${grp.blots.length} 張圖片`);
    });

    // Lane Meta Editor
    document.getElementById("laneMetaGrid").addEventListener("input", (e) => {
      const input = e.target.closest("[data-lane-idx]");
      const grp = getActiveGroup();
      if (!input || !grp) return;
      const idx = Number(input.dataset.laneIdx);
      const field = input.dataset.laneField;
      if (grp.lanes[idx]) grp.lanes[idx][field] = input.value;
      renderQuantSelectors();
      renderCanvas();
      renderQuantTable();
      scheduleSave();
    });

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

    document.getElementById("exportQuantCsvBtn").addEventListener("click", () => {
      const grp = getActiveGroup();
      if (!grp || !grp.blots.length) return showToast("尚無可匯出的定量資料");
      const rows = computeGroupMetrics(grp).map((r) => [
        r.protein,
        `${r.bitDepth}-bit 原圖`,
        r.role === "reference" ? "內參" : "目標蛋白",
        r.laneName,
        r.group,
        r.rawIntDen,
        r.netIntDen,
        r.satPixels >= 3 && r.satPct >= 0.5 ? `過曝 (${r.satPct.toFixed(1)}%)` : "正常",
        r.ratio != null ? r.ratio.toFixed(6) : "",
        r.normalized != null ? r.normalized.toFixed(4) : "",
      ]);
      downloadCsv(
        `${grp.name}_灰階定量結果.csv`,
        ["蛋白名稱", "位元深度", "角色", "泳道", "實驗分組", "原始積分(Raw Vol.)", "扣除背景體積(Adj. Vol.)", "飽和檢測", "目標/內參比值", "歸一化相對表達量"],
        rows
      );
      showToast("已匯出 CSV 定量表格");
    });

    // Layout View Events
    [
      "layoutStripHeight",
      "layoutStripWidth",
      "layoutRowGap",
      "layoutPadY",
      "layoutFontSize",
      "layoutFontFamily",
      "layoutShowBorder",
      "layoutBorderWidth",
      "layoutShowMw",
      "layoutSwapLabels",
      "layoutShowLaneLabels",
      "layoutGroupBrackets",
    ].forEach((id) => {
      document.getElementById(id).addEventListener("input", () => {
        const grp = getActiveGroup();
        if (!grp) return;
        const rawGap = document.getElementById("layoutRowGap").value;
        const rawPadY = document.getElementById("layoutPadY").value;
        grp.layout = {
          stripHeight: Number(document.getElementById("layoutStripHeight").value) || 54,
          stripWidth: Number(document.getElementById("layoutStripWidth").value) || 440,
          rowGap: rawGap === "" ? 10 : Math.max(0, Number(rawGap)),
          padY: rawPadY === "" ? 25 : Math.max(0, Number(rawPadY)),
          fontSize: Number(document.getElementById("layoutFontSize").value) || 14,
          fontFamily: document.getElementById("layoutFontFamily").value,
          showBorder: document.getElementById("layoutShowBorder").checked,
          borderWidth: Number(document.getElementById("layoutBorderWidth").value) || 1.2,
          showMw: document.getElementById("layoutShowMw").checked,
          swapLabels: document.getElementById("layoutSwapLabels").checked,
          showLaneLabels: document.getElementById("layoutShowLaneLabels").checked,
          groupBrackets: document.getElementById("layoutGroupBrackets").checked,
        };
        scheduleSave();
        renderLayoutView();
      });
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

    document.getElementById("refreshLayoutBtn").addEventListener("click", renderLayoutView);

    document.getElementById("exportLayoutSvgBtn").addEventListener("click", () => {
      const grp = getActiveGroup();
      if (!lastLayoutSvg) return showToast("尚無可匯出的排版圖");
      const blob = new Blob([lastLayoutSvg.svg], { type: "image/svg+xml;charset=utf-8" });
      triggerDownload(blob, `${grp.name}_WB排版.svg`);
      showToast("已匯出可編輯 SVG 向量檔");
    });

    document.getElementById("exportLayoutPngBtn").addEventListener("click", async () => {
      const grp = getActiveGroup();
      if (!lastLayoutSvg) return showToast("尚無可匯出的排版圖");
      try {
        const pngBlob = await window.BlotLayout.svgToPngBlob(lastLayoutSvg.svg, lastLayoutSvg.width, lastLayoutSvg.height, 4);
        triggerDownload(pngBlob, `${grp.name}_WB排版_300DPI.png`);
        showToast("已匯出高解析度 PNG");
      } catch (err) {
        showToast(`匯出失敗：${err.message}`);
      }
    });

    // Stats View Events
    document.getElementById("statsGroupCheckboxes").addEventListener("change", updateStatsChartAndTable);
    document.getElementById("statsSelectAllBtn").addEventListener("click", () => {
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
      "statsShowSigCheck",
    ].forEach((id) => document.getElementById(id).addEventListener("change", updateStatsChartAndTable));

    document.getElementById("exportStatsSvgBtn").addEventListener("click", () => {
      if (!lastStatsSvg) return showToast("尚無可匯出的統計圖");
      const protein = document.getElementById("statsProteinSelect").value || "WB";
      const blob = new Blob([lastStatsSvg.svg], { type: "image/svg+xml;charset=utf-8" });
      triggerDownload(blob, `${protein}_統計圖.svg`);
      showToast("已匯出統計圖 SVG");
    });

    document.getElementById("exportStatsPngBtn").addEventListener("click", async () => {
      if (!lastStatsSvg) return showToast("尚無可匯出的統計圖");
      const protein = document.getElementById("statsProteinSelect").value || "WB";
      const blob = await window.BlotLayout.svgToPngBlob(lastStatsSvg.svg, lastStatsSvg.width, lastStatsSvg.height, 4);
      triggerDownload(blob, `${protein}_統計圖_300DPI.png`);
      showToast("已匯出統計圖 PNG");
    });

    document.getElementById("exportStatsCsvBtn").addEventListener("click", () => {
      const trs = [...document.querySelectorAll("#statsSummaryBody tr")];
      if (!trs.length) return showToast("尚無統計摘要可匯出");
      const protein = document.getElementById("statsProteinSelect").value || "WB";
      const pHeader = document.getElementById("statsPValColHead")?.textContent || "p值(vs對照組)";
      const rows = trs.map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent.trim()));
      const anovaBanner = document.getElementById("statsAnovaBanner");
      if (anovaBanner && !anovaBanner.hidden && anovaBanner.textContent) {
        rows.push([]);
        rows.push(["整體檢定", anovaBanner.textContent]);
      }
      const pairTrs = [...document.querySelectorAll("#statsPairwiseBody tr")];
      if (pairTrs.length) {
        const pairTitleTxt = document.getElementById("statsPairwiseTitle")?.textContent || "兩兩比較";
        const pairStatTxt = document.getElementById("statsPairwiseStatHead")?.textContent || "q值";
        const pairPTxt = document.getElementById("statsPairwisePHead")?.textContent || "校正p值";
        rows.push([]);
        rows.push([pairTitleTxt, "均值差", pairStatTxt, pairPTxt, "顯著性"]);
        pairTrs.forEach((tr) => rows.push([...tr.querySelectorAll("td")].map((td) => td.textContent.trim())));
      }
      downloadCsv(
        `${protein}_統計摘要.csv`,
        ["實驗分組", "樣本數(n)", "平均值(Mean)", "標準差(SD)", "標準誤(SEM)", pHeader, "顯著性"],
        rows
      );
      showToast("已匯出統計摘要 CSV");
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

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && helpModal && !helpModal.hidden) {
        closeHelpModal();
      }
    });
  }

  // ── Bootstrap ──
  async function init() {
    const saved = await window.BlotDB.loadWorkspace();
    state = saved && Array.isArray(saved.groups) && saved.groups.length ? saved : createInitialState();
    bindEvents();
    setupCanvasInteraction();
    await renderAnalysisView();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
