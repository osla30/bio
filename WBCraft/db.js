/**
 * WBCraft IndexedDB Persistence Layer
 * 純前端瀏覽器本機儲存，可存放大量高解析 Western Blot 圖片與專案資料，
 * 不受 localStorage 5MB 上限限制。
 */
(function (global) {
  "use strict";

  const DB_NAME = "WBCraftStudioDB";
  const DB_VERSION = 1;
  const STORE_NAME = "state";
  const STATE_KEY = "workspace_v1";

  function openDB() {
    return new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error("瀏覽器不支援 IndexedDB"));
        return;
      }
      const req = global.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadWorkspace() {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(STATE_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (err) {
      console.warn("IndexedDB 讀取失敗，改用 localStorage：", err);
      try {
        const raw = global.localStorage.getItem(STATE_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    }
  }

  async function saveWorkspace(data) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const req = store.put(data, STATE_KEY);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
      return true;
    } catch (err) {
      console.warn("IndexedDB 寫入失敗：", err);
      return false;
    }
  }

  async function clearWorkspace() {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const req = store.delete(STATE_KEY);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } catch (err) {
      console.warn("IndexedDB 清除失敗：", err);
    }
    try {
      global.localStorage.removeItem(STATE_KEY);
    } catch {}
    return true;
  }

  global.BlotDB = {
    loadWorkspace,
    saveWorkspace,
    clearWorkspace,
  };
})(window);
