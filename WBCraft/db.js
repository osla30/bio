/**
 * WBCraft IndexedDB Persistence Layer (v2 - Decoupled Assets Store)
 *
 * 雙 ObjectStore 架構：
 * 1. `state`：僅儲存輕量專案結構、ROI、泳道標籤與定量摘要（數 KB），
 *    每次調整參數寫入耗時極低，不再反覆序列化數十 MB 的原圖 Base64。
 * 2. `assets`：獨立儲存圖片二進位 Blob 與 16-bit Uint16Array 原始像素，
 *    採內容鍵值參考與自動垃圾回收（GC），跨圖組複製零重複寫入。
 * 3. 完全向下相容舊版 v1（單一 state store 內嵌 dataUrl），載入時無縫升級。
 */
(function (global) {
  "use strict";

  const DB_NAME = "WBCraftStudioDB";
  const DB_VERSION = 2;
  const STORE_NAME = "state";
  const ASSETS_STORE = "assets";
  const STATE_KEY = "workspace_v1";

  let dbPromise = null;
  let lastLoadError = null;
  let lastMissingAssetCount = 0;
  let lastMissingRaw16Count = 0;
  let persistedAssetKeys = new Set();
  let assetKeySeq = 0;
  let opQueue = Promise.resolve();
  let knownRevision = 0;
  let knownWriteId = "";
  let conflictDetected = false;
  let conflictListener = null;
  const tabId = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  let syncChannel = null;

  function makeWriteId() {
    return `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  try {
    if (typeof global.BroadcastChannel === "function") {
      syncChannel = new global.BroadcastChannel("WBCraftStudioSync");
      syncChannel.onmessage = (evt) => {
        const msg = evt?.data;
        if (!msg || msg.tabId === tabId) return;
        if (
          msg.type === "saved" &&
          ((Number.isFinite(msg.revision) && msg.revision !== knownRevision) ||
            (msg.writeId && msg.writeId !== knownWriteId))
        ) {
          conflictDetected = true;
          if (typeof conflictListener === "function") {
            conflictListener({ type: "remote_save", remoteRevision: msg.revision, localRevision: knownRevision });
          }
        } else if (msg.type === "cleared") {
          conflictDetected = true;
          if (typeof conflictListener === "function") {
            conflictListener({ type: "remote_clear", remoteRevision: 0, localRevision: knownRevision });
          }
        }
      };
    }
  } catch {
    syncChannel = null;
  }

  function broadcastSync(payload) {
    if (!syncChannel) return;
    try {
      syncChannel.postMessage({ ...payload, tabId });
    } catch {}
  }

  function isAutoSaveLocked() {
    return Boolean(
      lastLoadError || lastMissingAssetCount > 0 || lastMissingRaw16Count > 0 || conflictDetected
    );
  }

  function enqueueWrite(task) {
    const next = opQueue.then(task, task);
    opQueue = next.catch(() => {});
    return next;
  }

  function makeAssetKey(prefix) {
    assetKeySeq += 1;
    return `${prefix}_${Date.now().toString(36)}_${assetKeySeq.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  function dataUrlToBlob(dataUrl) {
    try {
      const commaIdx = dataUrl.indexOf(",");
      if (commaIdx < 0) return null;
      const header = dataUrl.slice(0, commaIdx);
      const b64 = dataUrl.slice(commaIdx + 1);
      const mimeMatch = /data:([^;]+);base64/i.exec(header);
      const mime = mimeMatch ? mimeMatch[1] : "image/png";
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: mime });
    } catch {
      return null;
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error("讀取圖片 Blob 失敗"));
      reader.readAsDataURL(blob);
    });
  }

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error("瀏覽器不支援 IndexedDB"));
        return;
      }
      const req = global.indexedDB.open(DB_NAME, DB_VERSION);
      let settled = false;
      const openTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        dbPromise = null;
        reject(new Error("IndexedDB 開啟逾時（可能被其他分頁鎖定或瀏覽器隱私模式阻擋）"));
      }, 5000);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
        if (!db.objectStoreNames.contains(ASSETS_STORE)) {
          db.createObjectStore(ASSETS_STORE);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (settled) {
          db.close();
          return;
        }
        settled = true;
        clearTimeout(openTimer);
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(openTimer);
        dbPromise = null;
        reject(req.error);
      };
      req.onblocked = () => {
        console.warn("IndexedDB 開啟被其他分頁鎖定，等待解鎖中...");
      };
    });
    return dbPromise;
  }

  async function loadWorkspace() {
    lastLoadError = null;
    lastMissingAssetCount = 0;
    lastMissingRaw16Count = 0;
    conflictDetected = false;
    try {
      const db = await openDB();
      const hasAssetsStore = db.objectStoreNames.contains(ASSETS_STORE);
      const stores = hasAssetsStore ? [STORE_NAME, ASSETS_STORE] : [STORE_NAME];

      const { saved, existingKeys } = await new Promise((resolve, reject) => {
        const tx = db.transaction(stores, "readonly");
        const stateStore = tx.objectStore(STORE_NAME);
        const stateReq = stateStore.get(STATE_KEY);
        const keysReq = hasAssetsStore ? tx.objectStore(ASSETS_STORE).getAllKeys() : null;
        let stateRes = null;
        let keysRes = [];
        stateReq.onsuccess = () => {
          stateRes = stateReq.result || null;
        };
        if (keysReq) {
          keysReq.onsuccess = () => {
            keysRes = Array.isArray(keysReq.result) ? keysReq.result : [];
          };
        }
        tx.oncomplete = () => resolve({ saved: stateRes, existingKeys: keysRes });
        tx.onerror = () => reject(tx.error || new Error("IndexedDB 讀取失敗"));
        tx.onabort = () => reject(tx.error || new Error("IndexedDB 讀取中止"));
      });

      persistedAssetKeys = new Set(existingKeys);
      knownRevision = Number.isFinite(Number(saved?.storageRevision)) ? Number(saved.storageRevision) : 0;
      knownWriteId = typeof saved?.storageWriteId === "string" ? saved.storageWriteId : "";
      if (!saved || !Array.isArray(saved.groups)) return saved;

      // 蒐集所有需要還原的獨立資產鍵值（去重後一次批次讀取）
      const neededKeys = new Set();
      for (const g of saved.groups) {
        for (const b of g.blots || []) {
          if (!b.dataUrl && b.imgAssetKey) neededKeys.add(b.imgAssetKey);
          if (!b.raw16 && b.raw16AssetKey) neededKeys.add(b.raw16AssetKey);
        }
      }

      if (neededKeys.size > 0 && hasAssetsStore) {
        const loadedAssets = await new Promise((resolve, reject) => {
          const tx = db.transaction(ASSETS_STORE, "readonly");
          const store = tx.objectStore(ASSETS_STORE);
          const map = new Map();
          for (const key of neededKeys) {
            const req = store.get(key);
            req.onsuccess = () => {
              if (req.result !== undefined) map.set(key, req.result);
            };
          }
          tx.oncomplete = () => resolve(map);
          tx.onerror = () => reject(tx.error || new Error("讀取圖片資產失敗"));
          tx.onabort = () => reject(tx.error || new Error("讀取圖片資產中止"));
        });

        // 將相同的 Blob 僅轉換為 DataURL 一次（支援跨圖組共用圖片）
        const dataUrlCache = new Map();
        for (const [key, val] of loadedAssets.entries()) {
          if (val instanceof Blob) {
            dataUrlCache.set(key, await blobToDataUrl(val));
          } else if (typeof val === "string") {
            dataUrlCache.set(key, val);
          }
        }

        for (const g of saved.groups) {
          for (const b of g.blots || []) {
            if (!b.dataUrl && b.imgAssetKey) {
              if (dataUrlCache.has(b.imgAssetKey)) {
                b.dataUrl = dataUrlCache.get(b.imgAssetKey);
              } else {
                lastMissingAssetCount += 1;
              }
            }
            if (!b.raw16 && b.raw16AssetKey) {
              if (loadedAssets.has(b.raw16AssetKey)) {
                const rawVal = loadedAssets.get(b.raw16AssetKey);
                if (rawVal instanceof Uint16Array) {
                  b.raw16 = rawVal;
                } else if (rawVal instanceof ArrayBuffer) {
                  b.raw16 = new Uint16Array(rawVal);
                } else if (rawVal && rawVal.buffer instanceof ArrayBuffer) {
                  b.raw16 = new Uint16Array(rawVal.buffer, rawVal.byteOffset || 0, Math.floor((rawVal.byteLength || 0) / 2));
                } else {
                  lastMissingRaw16Count += 1;
                }
              } else {
                lastMissingRaw16Count += 1;
              }
            }
          }
        }
      }

      return saved;
    } catch (err) {
      lastLoadError = err || new Error("IndexedDB 讀取失敗");
      console.warn("IndexedDB 讀取失敗（已鎖定自動覆寫以保護舊資料）：", err);
      return null;
    }
  }

  /**
   * 剝離大圖與暫存剖面曲線，僅增量寫入新增的圖片 Blob / raw16，並自動回收已刪除的孤兒資產
   */
  function dehydrateStateForStorage(data) {
    const activeKeys = new Set();
    const newAssets = new Map();
    const dataUrlToKey = new Map();
    const raw16ToKey = new Map();

    // 先蒐集已存在且已經持久化的鍵值，供同圖去重
    for (const g of data.groups || []) {
      for (const b of g.blots || []) {
        if (b.dataUrl && b.imgAssetKey && persistedAssetKeys.has(b.imgAssetKey)) {
          dataUrlToKey.set(b.dataUrl, b.imgAssetKey);
        }
        if (b.raw16 && b.raw16.length && b.raw16AssetKey && persistedAssetKeys.has(b.raw16AssetKey)) {
          raw16ToKey.set(b.raw16, b.raw16AssetKey);
        }
      }
    }

    const lightGroups = (data.groups || []).map((g) => ({
      ...g,
      blots: (g.blots || []).map((b) => {
        const copy = { ...b };
        // 輪廓曲線陣列可由原圖即時重算，不寫入資料庫以維持輕量
        if (Array.isArray(copy.quant)) {
          copy.quant = copy.quant.map((q) => {
            if (!q || !q.profile) return q;
            const { profile, ...rest } = q;
            return rest;
          });
        }

        if (b.dataUrl) {
          let imgKey = b.imgAssetKey;
          if (!imgKey || !persistedAssetKeys.has(imgKey)) {
            const reused = dataUrlToKey.get(b.dataUrl);
            if (reused) {
              imgKey = reused;
            } else {
              imgKey = imgKey || makeAssetKey("img");
              dataUrlToKey.set(b.dataUrl, imgKey);
              const blob = dataUrlToBlob(b.dataUrl);
              newAssets.set(imgKey, blob || b.dataUrl);
            }
            b.imgAssetKey = imgKey;
          }
          copy.imgAssetKey = imgKey;
          activeKeys.add(imgKey);
          delete copy.dataUrl;
        } else {
          delete copy.imgAssetKey;
        }

        if (b.raw16 && b.raw16.length) {
          let rawKey = b.raw16AssetKey;
          if (!rawKey || !persistedAssetKeys.has(rawKey)) {
            const reusedRaw = raw16ToKey.get(b.raw16);
            if (reusedRaw) {
              rawKey = reusedRaw;
            } else {
              rawKey = rawKey || makeAssetKey("raw16");
              raw16ToKey.set(b.raw16, rawKey);
              const u16 = b.raw16 instanceof Uint16Array ? b.raw16 : Uint16Array.from(Object.values(b.raw16));
              newAssets.set(rawKey, u16);
            }
            b.raw16AssetKey = rawKey;
          }
          copy.raw16AssetKey = rawKey;
          activeKeys.add(rawKey);
          delete copy.raw16;
        } else {
          delete copy.raw16;
          delete copy.raw16AssetKey;
        }

        return copy;
      }),
    }));

    const orphanKeys = [];
    for (const k of persistedAssetKeys) {
      if (!activeKeys.has(k)) orphanKeys.push(k);
    }

    return {
      lightState: {
        ...data,
        storageSchema: 2,
        groups: lightGroups,
      },
      newAssets,
      orphanKeys,
    };
  }

  async function saveWorkspace(data, force = false) {
    return enqueueWrite(async () => {
      if (isAutoSaveLocked() && !force) {
        console.warn("資料庫處於保護鎖定狀態（讀取異常、資產遺失或多分頁衝突），已中止自動寫入以免覆蓋資料。");
        return false;
      }
      try {
        const db = await openDB();
        // 在單一 readwrite 交易內先檢核 storageRevision + storageWriteId 樂觀鎖與目前資產鍵，
        // 即使另一分頁清空並重建（版號重設）且漏接 BroadcastChannel，仍能確實攔截以免互相覆寫或誤刪圖片。
        let wroteRevision = knownRevision;
        let wroteWriteId = knownWriteId;
        let writtenNewKeys = [];
        let deletedOrphanKeys = [];
        let abortedByConflict = false;

        await new Promise((resolve, reject) => {
          const tx = db.transaction([STORE_NAME, ASSETS_STORE], "readwrite");
          const stateStore = tx.objectStore(STORE_NAME);
          const assetsStore = tx.objectStore(ASSETS_STORE);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error("IndexedDB 寫入失敗"));
          tx.onabort = () => {
            if (abortedByConflict) resolve();
            else reject(tx.error || new Error("IndexedDB 寫入中止"));
          };

          const stateReq = stateStore.get(STATE_KEY);
          const keysReq = assetsStore.getAllKeys();
          let stateReady = false;
          let keysReady = false;
          let storedState = null;
          let storedKeys = [];

          const proceed = () => {
            if (!stateReady || !keysReady) return;
            const dbRevision = Number.isFinite(Number(storedState?.storageRevision))
              ? Number(storedState.storageRevision)
              : 0;
            const dbWriteId = typeof storedState?.storageWriteId === "string" ? storedState.storageWriteId : "";
            const hasRemoteMutation = storedState
              ? dbRevision !== knownRevision || (dbWriteId !== "" && dbWriteId !== knownWriteId)
              : knownRevision > 0 || knownWriteId !== "";
            if (!force && hasRemoteMutation) {
              abortedByConflict = true;
              conflictDetected = true;
              try {
                tx.abort();
              } catch {}
              return;
            }
            persistedAssetKeys = new Set(storedKeys);
            const { lightState, newAssets, orphanKeys } = dehydrateStateForStorage(data);
            wroteRevision = Math.max(knownRevision, dbRevision) + 1;
            wroteWriteId = makeWriteId();
            lightState.storageRevision = wroteRevision;
            lightState.storageWriteId = wroteWriteId;
            writtenNewKeys = [...newAssets.keys()];
            deletedOrphanKeys = orphanKeys.slice();

            for (const [key, val] of newAssets.entries()) {
              assetsStore.put(val, key);
            }
            for (const oldKey of orphanKeys) {
              assetsStore.delete(oldKey);
            }
            stateStore.put(lightState, STATE_KEY);
          };

          stateReq.onsuccess = () => {
            storedState = stateReq.result || null;
            stateReady = true;
            proceed();
          };
          keysReq.onsuccess = () => {
            storedKeys = Array.isArray(keysReq.result) ? keysReq.result : [];
            keysReady = true;
            proceed();
          };
        });

        if (abortedByConflict) {
          console.warn("偵測到其他分頁已異動本機工作區（storageRevision/storageWriteId 衝突），已中止寫入以防資料遺失。");
          if (typeof conflictListener === "function") {
            conflictListener({ type: "write_conflict", localRevision: knownRevision });
          }
          return false;
        }

        knownRevision = wroteRevision;
        knownWriteId = wroteWriteId;
        for (const key of writtenNewKeys) persistedAssetKeys.add(key);
        for (const oldKey of deletedOrphanKeys) persistedAssetKeys.delete(oldKey);
        if (force) {
          lastLoadError = null;
          lastMissingAssetCount = 0;
          lastMissingRaw16Count = 0;
          conflictDetected = false;
        }
        broadcastSync({ type: "saved", revision: knownRevision, writeId: knownWriteId });
        return true;
      } catch (err) {
        console.warn("IndexedDB 寫入失敗：", err);
        return false;
      }
    });
  }

  async function clearWorkspace() {
    return enqueueWrite(async () => {
      lastLoadError = null;
      lastMissingAssetCount = 0;
      lastMissingRaw16Count = 0;
      conflictDetected = false;
      knownRevision = 0;
      knownWriteId = "";
      try {
        const db = await openDB();
        const stores = db.objectStoreNames.contains(ASSETS_STORE)
          ? [STORE_NAME, ASSETS_STORE]
          : [STORE_NAME];
        await new Promise((resolve, reject) => {
          const tx = db.transaction(stores, "readwrite");
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error("IndexedDB 清除失敗"));
          tx.onabort = () => reject(tx.error || new Error("IndexedDB 清除中止"));
          tx.objectStore(STORE_NAME).delete(STATE_KEY);
          if (db.objectStoreNames.contains(ASSETS_STORE)) {
            tx.objectStore(ASSETS_STORE).clear();
          }
        });
        persistedAssetKeys.clear();
      } catch (err) {
        console.warn("IndexedDB 清除失敗：", err);
      }
      try {
        global.localStorage.removeItem(STATE_KEY);
      } catch {}
      broadcastSync({ type: "cleared" });
      return true;
    });
  }

  global.BlotDB = {
    loadWorkspace,
    saveWorkspace,
    clearWorkspace,
    hasLoadError: () => Boolean(lastLoadError),
    getMissingAssetCount: () => lastMissingAssetCount,
    getMissingRaw16Count: () => lastMissingRaw16Count,
    hasConflict: () => Boolean(conflictDetected),
    isAutoSaveLocked,
    onConflict: (fn) => {
      conflictListener = typeof fn === "function" ? fn : null;
    },
    clearConflict: () => {
      conflictDetected = false;
    },
    unlockAutoSave: () => {
      lastLoadError = null;
      lastMissingAssetCount = 0;
      lastMissingRaw16Count = 0;
      conflictDetected = false;
    },
    clearLoadError: () => {
      lastLoadError = null;
    },
    getPersistedAssetCount: () => persistedAssetKeys.size,
  };
})(window);
