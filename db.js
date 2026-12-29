/**
 * 本地持久化存储（优先 IndexedDB，大容量支持上百张参考图；自动降级 localStorage）
 */
(function (global) {
  const DB_NAME = 'XieCheHuiCheDB';
  const DB_VERSION = 1;
  const STORE_NAME = 'state';
  const STATE_KEY = 'app_state_v1';
  const SYNC_CFG_KEY = 'xieche_cloud_sync_cfg_v1';

  const SUPABASE_SETUP_SQL = `create table if not exists public.studio_sync (
  room_id text primary key,
  payload jsonb not null,
  updated_at bigint not null
);

alter table public.studio_sync enable row level security;

drop policy if exists "studio_sync_all" on public.studio_sync;
create policy "studio_sync_all" on public.studio_sync
  for all using (true) with check (true);`;

  const DEFAULT_GIST_ID = '';

  function getSyncConfig() {
    try {
      const raw = localStorage.getItem(SYNC_CFG_KEY);
      if (!raw) return null;
      const cfg = JSON.parse(raw);
      if (cfg && cfg.provider === 'gist' && cfg.gistId && cfg.token) return cfg;
      if (cfg && cfg.url && cfg.key && cfg.room) return { ...cfg, provider: 'supabase' };
    } catch (_) {}
    return null;
  }

  function saveSyncConfig(cfg) {
    if (!cfg) {
      localStorage.removeItem(SYNC_CFG_KEY);
      return;
    }
    if (cfg.provider === 'gist') {
      localStorage.setItem(
        SYNC_CFG_KEY,
        JSON.stringify({
          provider: 'gist',
          gistId: String(cfg.gistId || '').trim(),
          token: String(cfg.token || '').trim()
        })
      );
      return;
    }
    const clean = {
      provider: 'supabase',
      url: String(cfg.url || '').trim().replace(/\/+$/, ''),
      key: String(cfg.key || '').trim(),
      room: String(cfg.room || '').trim()
    };
    localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(clean));
  }

  function encodePairingHash(cfg) {
    const json = JSON.stringify(cfg);
    return '#sync=' + encodeURIComponent(btoa(unescape(encodeURIComponent(json))));
  }

  function tryImportPairingHash() {
    try {
      const hash = window.location.hash || '';
      if (!hash.startsWith('#sync=')) return null;
      const b64 = decodeURIComponent(hash.slice(6));
      const json = decodeURIComponent(escape(atob(b64)));
      const cfg = JSON.parse(json);
      if ((cfg && cfg.provider === 'gist' && cfg.gistId && cfg.token) || (cfg && cfg.url && cfg.key && cfg.room)) {
        saveSyncConfig(cfg);
        history.replaceState(null, '', window.location.pathname + window.location.search);
        return cfg;
      }
    } catch (_) {}
    return null;
  }

  async function cloudPull(cfg) {
    if (cfg.provider === 'gist') {
      const resp = await fetch(`https://api.github.com/gists/${encodeURIComponent(cfg.gistId)}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: 'application/vnd.github+json'
        },
        cache: 'no-store'
      });
      if (!resp.ok) {
        throw new Error(`云端拉取失败 (${resp.status})，请检查专用口令是否勾选了 gist 权限`);
      }
      const data = await resp.json();
      const file = data.files && data.files['xieche_sync_data.json'];
      if (!file) return null;
      let rawText = file.content || '';
      if (file.truncated && file.raw_url) {
        const rawResp = await fetch(file.raw_url, { cache: 'no-store' });
        if (rawResp.ok) rawText = await rawResp.text();
      }
      if (!rawText || !rawText.trim()) return null;
      const parsed = JSON.parse(rawText);
      return { payload: parsed, updated_at: Number(parsed.updatedAt || 0) };
    }

    const endpoint = `${cfg.url}/rest/v1/studio_sync?room_id=eq.${encodeURIComponent(cfg.room)}&select=room_id,payload,updated_at`;
    const resp = await fetch(endpoint, {
      method: 'GET',
      headers: {
        apikey: cfg.key,
        Authorization: `Bearer ${cfg.key}`
      }
    });
    if (!resp.ok) {
      const txt = await resp.text();
      throw new Error(`云端拉取失败 (${resp.status}): ${txt.slice(0, 120)}`);
    }
    const rows = await resp.json();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return rows[0];
  }

  async function cloudPush(cfg, stateObj) {
    if (cfg.provider === 'gist') {
      const resp = await fetch(`https://api.github.com/gists/${encodeURIComponent(cfg.gistId)}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          files: {
            'xieche_sync_data.json': {
              content: JSON.stringify(stateObj)
            }
          }
        })
      });
      if (!resp.ok) {
        throw new Error(`云端推送失败 (${resp.status})，请检查专用口令是否勾选了 gist 权限`);
      }
      return true;
    }

    const endpoint = `${cfg.url}/rest/v1/studio_sync`;
    const body = {
      room_id: cfg.room,
      payload: stateObj,
      updated_at: stateObj.updatedAt || Date.now()
    };
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        apikey: cfg.key,
        Authorization: `Bearer ${cfg.key}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify(body)
    });
    if (!resp.ok) {
      const txt = await resp.text();
      throw new Error(`云端推送失败 (${resp.status}): ${txt.slice(0, 120)}`);
    }
    return true;
  }

  function uid(prefix) {
    return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function createSeedState() {
    const s2027Id = 'sess_2027_foshan';
    const s2026Id = 'sess_2026_demo';

    return {
      currentSessionId: s2027Id,
      sessions: [
        {
          id: s2027Id,
          name: '2027元旦佛山画车',
          partners: {
            p1Name: 'xxl',
            p1Ratio: 70,
            p2Name: 'cct',
            p2Ratio: 30
          },
          bookings: [
            {
              id: uid('bk'),
              date: '2027-01-01',
              time: '',
              channel: '微信',
              customer: '烧卖',
              requirement: '换羊角',
              price: '328或368',
              qty: 1,
              note: '',
              status: '已预约',
              images: []
            },
            {
              id: uid('bk'),
              date: '2027-01-01',
              time: '',
              channel: '微信',
              customer: '烧卖',
              requirement: '',
              price: '',
              qty: 1,
              note: '她爹',
              status: '已预约',
              images: []
            },
            {
              id: uid('bk'),
              date: '2027-01-02',
              time: '待确定',
              channel: '微信',
              customer: '天空没有极限',
              requirement: '+吉他',
              price: '228.00',
              qty: 1,
              note: '',
              status: '待确定',
              images: []
            }
          ],
          incomes: [
            { id: uid('inc'), date: '2027-01-01', summary: '元旦首日营收', orders: 6, amount: 1860, collector: '公账', settled: false }
          ],
          expenses: [
            { id: uid('exp'), date: '2027-01-01', payer: 'xxl', category: '材料耗材', item: '金粉', amount: 119.85, status: '未结算' },
            { id: uid('exp'), date: '2027-01-01', payer: 'cct', category: '材料耗材', item: '雪糕筒', amount: 70, status: '已结算' },
            { id: uid('exp'), date: '2027-01-01', payer: 'xxl', category: '材料耗材', item: '材料毛笔手套', amount: 50.26, status: '未结算' }
          ]
        },
        {
          id: s2026Id,
          name: '2026写车总账（原表对照示范）',
          partners: {
            p1Name: 'xxl',
            p1Ratio: 70,
            p2Name: 'cct',
            p2Ratio: 30
          },
          bookings: [],
          incomes: [
            { id: uid('inc'), date: '2026-01-17', summary: '试营业（已单结）', orders: 7, amount: 1752, collector: '公账', settled: true },
            { id: uid('inc'), date: '2026-01-18', summary: '试营业（已单结）', orders: 16, amount: 2672, collector: '公账', settled: true },
            { id: uid('inc'), date: '2026-01-27', summary: '现金（1.27起）', orders: 0, amount: 586, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-01-27', summary: '正式营业', orders: 0, amount: 920, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-01-28', summary: '正式营业', orders: 0, amount: 3518, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-01-29', summary: '正式营业', orders: 0, amount: 2128, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-01-30', summary: '正式营业', orders: 0, amount: 2568, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-01-31', summary: '正式营业', orders: 0, amount: 3972, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-01', summary: '正式营业', orders: 0, amount: 4885, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-02', summary: '正式营业', orders: 0, amount: 3184, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-03', summary: '正式营业', orders: 0, amount: 4306, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-04', summary: '正式营业', orders: 0, amount: 4606, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-05', summary: '正式营业', orders: 0, amount: 4693, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-06', summary: '正式营业', orders: 0, amount: 2325.13, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-07', summary: '正式营业', orders: 0, amount: 5846, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-08', summary: '正式营业', orders: 0, amount: 5188, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-09', summary: '正式营业', orders: 0, amount: 5474, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-10', summary: '正式营业', orders: 0, amount: 5786, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-11', summary: '正式营业', orders: 0, amount: 4622, collector: '公账', settled: false },
            { id: uid('inc'), date: '2026-02-12', summary: '正式营业', orders: 0, amount: 6020, collector: '公账', settled: false }
          ],
          expenses: [
            { id: uid('exp'), date: '2026-01-17', payer: 'xxl', category: '材料耗材', item: '金粉', amount: 119.85, status: '未结算' },
            { id: uid('exp'), date: '2026-01-17', payer: 'cct', category: '材料耗材', item: '雪糕筒', amount: 70, status: '已结算' },
            { id: uid('exp'), date: '2026-01-17', payer: 'xxl', category: '材料耗材', item: '材料毛笔手套', amount: 50.26, status: '未结算' },
            { id: uid('exp'), date: '2026-01-17', payer: 'xxl', category: '材料耗材', item: '毛笔', amount: 25.8, status: '未结算' },
            { id: uid('exp'), date: '2026-01-17', payer: 'cct', category: '其他', item: '烟', amount: 68, status: '未结算' },
            { id: uid('exp'), date: '2026-01-17', payer: 'xxl', category: '助理人工', item: 'zyt助理', amount: 188, status: '未结算' },
            { id: uid('exp'), date: '2026-01-27', payer: 'cct', category: '住宿酒店', item: '酒店11晚', amount: 2260, status: '已结算' },
            { id: uid('exp'), date: '2026-01-27', payer: 'xxl', category: '餐饮宵夜', item: '酒店早餐', amount: 88.67, status: '未结算' },
            { id: uid('exp'), date: '2026-01-27', payer: 'xxl', category: '餐饮宵夜', item: '零食+烧烤+会员', amount: 96.16, status: '未结算' },
            { id: uid('exp'), date: '2026-01-27', payer: 'cct', category: '交通打车', item: '打车与晚餐汇总（1月）', amount: 677.82, status: '未结算' },
            { id: uid('exp'), date: '2026-01-31', payer: 'xxl', category: '餐饮宵夜', item: '1月其余零碎垫付汇总', amount: 2786.10, status: '未结算' },
            { id: uid('exp'), date: '2026-02-05', payer: 'xxl', category: '停车费', item: '2月停车费合计（8次）', amount: 48, status: '未结算' },
            { id: uid('exp'), date: '2026-02-08', payer: 'cct', category: '交通打车', item: '2月餐饮打车与退款汇总', amount: 678.50, status: '未结算' },
            { id: uid('exp'), date: '2026-02-12', payer: 'xxl', category: '餐饮宵夜', item: '2月美宜佳与南记粥汇总', amount: 553.48, status: '未结算' },
            { id: uid('exp'), date: '2026-02-14', payer: 'xxl', category: '其他平台', item: '其他平台（咖啡/打印/打车等）', amount: 347.01, status: '未结算' }
          ]
        }
      ]
    };
  }

  function openDB() {
    return new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadState() {
    try {
      const db = await openDB();
      const data = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(STATE_KEY);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      if (data && Array.isArray(data.sessions) && data.sessions.length > 0) {
        return data;
      }
    } catch (_) {
      try {
        const raw = localStorage.getItem(STATE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.sessions) && parsed.sessions.length > 0) {
            return parsed;
          }
        }
      } catch (__) {}
    }
    const seed = createSeedState();
    await saveState(seed);
    return seed;
  }

  async function saveState(state) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(state, STATE_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      try {
        localStorage.setItem(STATE_KEY, JSON.stringify(state));
      } catch (__) {}
    }
  }

  /**
   * 压缩上传/粘贴的参考图（保持高清可读且体积控制在 ~60KB）
   */
  function compressImage(fileOrBlob, maxDim = 960, quality = 0.82) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reject;
      reader.onload = () => {
        const img = new Image();
        img.onerror = reject;
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) {
              h = Math.round((h * maxDim) / w);
              w = maxDim;
            } else {
              w = Math.round((w * maxDim) / h);
              h = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', quality));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(fileOrBlob);
    });
  }

  global.AppDB = {
    uid,
    loadState,
    saveState,
    compressImage,
    DEFAULT_GIST_ID,
    SUPABASE_SETUP_SQL,
    getSyncConfig,
    saveSyncConfig,
    encodePairingHash,
    tryImportPairingHash,
    cloudPull,
    cloudPush
  };
})(window);
