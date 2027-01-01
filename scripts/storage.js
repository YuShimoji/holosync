/**
 * Storage abstraction layer for HoloSync
 * Provides fallback from chrome.storage to localStorage to URL parameters
 */

class StorageAdapter {
  constructor() {
    this.storageTypes = ['chrome', 'indexeddb', 'local', 'url'];
    this.currentStorage = this.detectStorage();
    this.dbName = 'HoloSyncDB';
    this.dbVersion = 1;
  }

  detectStorage() {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      return 'chrome';
    }
    if (this.isIndexedDBSupported()) {
      return 'indexeddb';
    }
    return 'local';
  }

  isIndexedDBSupported() {
    try {
      return !!(
        window.indexedDB ||
        window.mozIndexedDB ||
        window.webkitIndexedDB ||
        window.msIndexedDB
      );
    } catch (e) {
      return false;
    }
  }

  async setItem(key, value) {
    const data = { value, timestamp: Date.now() };
    try {
      switch (this.currentStorage) {
        case 'chrome':
          await this.setChromeStorage(key, data);
          break;
        case 'indexeddb':
          await this.setIndexedDB(key, data);
          break;
        case 'local':
          this.setLocalStorage(key, data);
          break;
        case 'url':
          this.setUrlParameter(key, value);
          break;
      }
    } catch (error) {
      console.warn(`Storage set failed for ${key}:`, error);
      // Fallback to next storage type
      await this.fallbackSet(key, value);
    }
  }

  async getItem(key) {
    try {
      switch (this.currentStorage) {
        case 'chrome':
          return await this.getChromeStorage(key);
        case 'indexeddb':
          return await this.getIndexedDB(key);
        case 'local':
          return this.getLocalStorage(key);
        case 'url':
          return this.getUrlParameter(key);
      }
    } catch (error) {
      console.warn(`Storage get failed for ${key}:`, error);
      return this.fallbackGet(key);
    }
  }

  async getChromeStorage(key) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.get([key], (result) => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
        } else {
          resolve(result[key]?.value ?? null);
        }
      });
    });
  }

  async setChromeStorage(key, data) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ [key]: data }, () => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
        } else {
          resolve();
        }
      });
    });
  }

  async openDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.dbVersion);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains('keyValueStore')) {
          db.createObjectStore('keyValueStore');
        }
      };
    });
  }

  async setIndexedDB(key, data) {
    const db = await this.openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(['keyValueStore'], 'readwrite');
      const store = transaction.objectStore('keyValueStore');
      const request = store.put(data, key);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve();
    });
  }

  async getIndexedDB(key) {
    const db = await this.openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(['keyValueStore'], 'readonly');
      const store = transaction.objectStore('keyValueStore');
      const request = store.get(key);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const data = request.result;
        resolve(data ? data.value : null);
      };
    });
  }

  setLocalStorage(key, data) {
    try {
      localStorage.setItem(key, JSON.stringify(data));
    } catch (error) {
      throw new Error(`localStorage set failed: ${error.message}`);
    }
  }

  getLocalStorage(key) {
    try {
      const item = localStorage.getItem(key);
      if (!item) {
        return null;
      }
      const data = JSON.parse(item);
      return data.value;
    } catch (error) {
      throw new Error(`localStorage get failed: ${error.message}`);
    }
  }

  setUrlParameter(key, value) {
    // Encode various data types in URL parameters
    const url = new URL(window.location);
    if (key === 'videos') {
      // Array of video IDs (Legacy)
      url.searchParams.set('videos', value.join(','));
    } else if (key === 'volume') {
      // Volume number
      url.searchParams.set('volume', value.toString());
    } else if (key === 'preset') {
      // For preset sharing, encode video IDs
      url.searchParams.set('preset', value.join(','));
    }
    window.history.replaceState(null, '', url.toString());
  }

  /**
   * Generate a shareable URL with full session state
   * @param {Object} state - Full session state
   * @returns {string} - Complete URL
   */
  generateShareUrl(state) {
    try {
      // Minify keys to save space
      const minified = {
        v: state.videos.map((v) => ({
          i: v.id,
          g: v.syncGroupId || undefined, // undefined keys are stripped by JSON.stringify
          o: v.offsetMs || undefined,
          t: v.currentTime || undefined,
          r: v.cellRow || undefined,
          c: v.cellCol || undefined,
          w: v.tileWidth || undefined,
          h: v.tileHeight || undefined,
          q: v.queue || undefined,
          qi: v.queue ? v.queueIndex : undefined,
        })),
        s: {
          // settings
          l: state.layout,
          v: state.volume,
          r: state.speed,
          g: state.gap,
        },
        e: {
          // embed settings
          c: state.embedSettings?.controls ?? 1,
          m: state.embedSettings?.modestbranding ?? 1,
          r: state.embedSettings?.rel ?? 0,
          p: state.embedSettings?.playsinline ?? 1,
          n: state.embedSettings?.noCookie ?? 0,
        },
      };

      const json = JSON.stringify(minified);
      const encoded = btoa(encodeURIComponent(json)); // handle UTF-8 chars if any

      const url = new URL(window.location);
      // Clear legacy params to avoid confusion
      url.searchParams.delete('videos');
      url.searchParams.delete('volume');
      url.searchParams.delete('preset');

      url.searchParams.set('session', encoded);
      return url.toString();
    } catch (e) {
      console.error('Failed to generate share URL:', e);
      return window.location.href;
    }
  }

  /**
   * Parse session state from URL
   * @returns {Object|null} - Restored state or null
   */
  parseShareUrl() {
    const url = new URL(window.location);
    const session = url.searchParams.get('session');

    if (!session) {
      return null;
    }

    try {
      const json = decodeURIComponent(atob(session));
      const minified = JSON.parse(json);

      // Expand keys back to full names
      return {
        videos: (minified.v || []).map((v) => ({
          id: v.i,
          syncGroupId: v.g || null,
          offsetMs: v.o || 0,
          currentTime: v.t || null,
          cellRow: v.r || null,
          cellCol: v.c || null,
          tileWidth: v.w || null,
          tileHeight: v.h || null,
          queue: v.q || null,
          queueIndex: v.qi || 0,
        })),
        layout: minified.s?.l || 'auto',
        volume: minified.s?.v ?? 50,
        speed: minified.s?.r ?? 1.0,
        gap: minified.s?.g ?? 8,
        embedSettings: {
          controls: minified.e?.c ?? 1,
          modestbranding: minified.e?.m ?? 1,
          rel: minified.e?.r ?? 0,
          playsinline: minified.e?.p ?? 1,
          noCookie: minified.e?.n ?? 0,
        },
      };
    } catch (e) {
      console.warn('Failed to parse session param:', e);
      return null;
    }
  }

  getUrlParameter(key) {
    const url = new URL(window.location);
    const param = url.searchParams.get(key);
    if (!param) {
      return null;
    }

    if (key === 'videos' || key === 'preset') {
      return param.split(',').filter((id) => id.length === 11); // Filter valid YouTube IDs
    } else if (key === 'volume') {
      const vol = parseInt(param, 10);
      return Number.isFinite(vol) ? vol : null;
    }
    return param;
  }

  async fallbackSet(key, value) {
    // Try next storage type
    const nextIndex = this.storageTypes.indexOf(this.currentStorage) + 1;
    if (nextIndex < this.storageTypes.length) {
      const original = this.currentStorage;
      this.currentStorage = this.storageTypes[nextIndex];
      try {
        await this.setItem(key, value);
        console.log(`Fallback storage: ${original} -> ${this.currentStorage}`);
      } catch (error) {
        console.error(`All storage fallbacks failed for ${key}`);
      }
      this.currentStorage = original;
    }
  }

  async fallbackGet(key) {
    // Try next storage type
    const nextIndex = this.storageTypes.indexOf(this.currentStorage) + 1;
    if (nextIndex < this.storageTypes.length) {
      const original = this.currentStorage;
      this.currentStorage = this.storageTypes[nextIndex];
      try {
        const value = await this.getItem(key);
        console.log(`Fallback storage: ${original} -> ${this.currentStorage}`);
        this.currentStorage = original;
        return value;
      } catch (error) {
        this.currentStorage = original;
        console.error(`All storage fallbacks failed for ${key}`);
        return null;
      }
    }
    return null;
  }

  async getSearchHistory() {
    const stored = await this.getItem('searchHistory');
    if (!Array.isArray(stored)) {
      return [];
    }
    return [
      ...new Set(
        stored
          .map((item) =>
            typeof item === 'string'
              ? item.trim()
              : typeof item?.query === 'string'
                ? item.query.trim()
                : ''
          )
          .filter(Boolean)
      ),
    ].slice(0, 5);
  }

  async saveSearchHistory(query) {
    if (Array.isArray(query)) {
      const history = [
        ...new Set(
          query
            .filter((item) => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean)
        ),
      ].slice(0, 5);
      await this.setItem('searchHistory', history);
      return;
    }
    if (typeof query !== 'string' || !query.trim()) {
      return;
    }
    const term = query.trim();
    const history = await this.getSearchHistory();
    await this.setItem(
      'searchHistory',
      [term, ...history.filter((item) => item !== term)].slice(0, 5)
    );
  }

  // Preset-specific methods
  async savePreset(name, videoEntries) {
    const entries = videoEntries.map((entry) =>
      typeof entry === 'string'
        ? { id: entry }
        : {
            id: entry.id,
            queue: entry.queue ? [...entry.queue] : null,
            queueIndex: entry.queue ? entry.queueIndex : 0,
            syncGroupId: entry.syncGroupId ?? null,
            offsetMs: Number.isFinite(entry.offsetMs) ? entry.offsetMs : 0,
          }
    );
    const presets = (await this.getItem('presets')) || [];
    const existingIndex = presets.findIndex((p) => p.name === name);
    const preset = {
      id: crypto.randomUUID(),
      name,
      videoIds: entries.map((entry) => entry.id),
      videos: entries,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    if (existingIndex >= 0) {
      preset.createdAt = presets[existingIndex].createdAt;
      presets[existingIndex] = preset;
    } else {
      presets.push(preset);
      // Keep only last 10 presets
      if (presets.length > 10) {
        presets.shift();
      }
    }

    await this.setItem('presets', presets);
    return preset;
  }

  async loadPresets() {
    return (await this.getItem('presets')) || [];
  }

  async loadPreset(name) {
    const presets = await this.loadPresets();
    return presets.find((p) => p.name === name) || null;
  }

  // Channel preset methods
  async saveChannelPreset(name, channels) {
    const presets = (await this.getItem('channelPresets')) || [];
    const existingIndex = presets.findIndex((p) => p.name === name);
    const preset = {
      id: crypto.randomUUID(),
      name,
      channels,
      createdAt: Date.now(),
    };

    if (existingIndex >= 0) {
      preset.createdAt = presets[existingIndex].createdAt;
      presets[existingIndex] = preset;
    } else {
      presets.push(preset);
      if (presets.length > 10) {
        presets.shift();
      }
    }

    await this.setItem('channelPresets', presets);
    return preset;
  }

  async loadChannelPresets() {
    return (await this.getItem('channelPresets')) || [];
  }

  async deleteChannelPreset(name) {
    const presets = (await this.getItem('channelPresets')) || [];
    const filtered = presets.filter((p) => p.name !== name);
    await this.setItem('channelPresets', filtered);
  }
}

export const storageAdapter = new StorageAdapter();
