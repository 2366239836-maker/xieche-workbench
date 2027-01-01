(function () {
  let state = null;
  let draftBookingImages = [];
  let activeChannel = '微信';
  let activeTab = 'bookings';
  let onlyUnsettledInAccounting = true;
  let showTimeGaps = true;
  const COLLAPSED_KEY = 'xieche_collapsed_dates_v1';

  function loadCollapsedDates() {
    try {
      const raw = localStorage.getItem(COLLAPSED_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr : []);
    } catch (_) {
      return new Set();
    }
  }

  let collapsedDates = loadCollapsedDates();

  function saveCollapsedDates() {
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(Array.from(collapsedDates)));
    } catch (_) {}
  }

  function collapseKeyFor(dateKey) {
    const sess = getSession();
    return `${sess ? sess.id : 'default'}::${dateKey}`;
  }

  // ==================== 工具函数 ====================
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function fmtMoney(n) {
    const num = Number(n) || 0;
    return num.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtDateCN(isoDate) {
    if (!isoDate || isoDate === '__TBD__') return '待确定日期（意向预约）';
    const parts = isoDate.split('-');
    if (parts.length !== 3) return isoDate;
    const m = parseInt(parts[1], 10);
    const d = parseInt(parts[2], 10);
    const dt = new Date(Number(parts[0]), m - 1, d);
    const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return `${m}月${d}日 ${weekdays[dt.getDay()] || ''}`;
  }

  function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  /**
   * 从价格文本中提取数值（支持 "228.00" 或 "328或368" 取最小值用于保守估算，同时返回是否区间）
   */
  function parsePriceEstimate(text) {
    if (!text) return 0;
    const matches = String(text).match(/\d+(\.\d+)?/g);
    if (!matches || matches.length === 0) return 0;
    const nums = matches.map(Number).filter((v) => !isNaN(v));
    if (nums.length === 0) return 0;
    if (nums.length === 1) return nums[0];
    return nums.reduce((a, b) => a + b, 0) / nums.length;
  }

  function escHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  function getSession() {
    return state.sessions.find((s) => s.id === state.currentSessionId) || state.sessions[0];
  }

  /**
   * 将中文/24小时制时间解析为从早到晚的排序权重（分钟数）
   * 有具体时间的排在前面，仅有“上午/下午/晚上”的按时段排，“待确定”/空白排到当天末尾
   */
  function parseTimeSortKey(timeStr) {
    const s = String(timeStr || '').trim();
    if (!s) return 9999;

    const isPending = /待确定|待定|未定/.test(s);
    const hasMorning = /凌晨|早上|清晨|早|上午/.test(s);
    const hasNoon = /中午/.test(s);
    const hasAfternoon = /下午/.test(s);
    const hasEvening = /傍晚|晚上|晚/.test(s);

    // 匹配具体时间，如 10:00、9:30、14点30、下午2点半、10点
    const mColon = s.match(/(\d{1,2})\s*[:：]\s*(\d{1,2})/);
    const mCN = s.match(/(\d{1,2})\s*点(?:\s*(半)|(\d{1,2})\s*分?)?/);

    let hour = null;
    let minute = 0;

    if (mColon) {
      hour = parseInt(mColon[1], 10);
      minute = parseInt(mColon[2], 10) || 0;
    } else if (mCN) {
      hour = parseInt(mCN[1], 10);
      if (mCN[2] === '半') minute = 30;
      else if (mCN[3]) minute = parseInt(mCN[3], 10) || 0;
    }

    if (hour !== null && !isNaN(hour)) {
      if ((hasAfternoon || hasEvening) && hour < 12) hour += 12;
      if (hasNoon && hour < 11) hour += 12;
      // 如果带“待确定”，放在同一时刻之后一点点
      return hour * 60 + minute + (isPending ? 0.5 : 0);
    }

    // 只有时段没有具体几点
    if (/凌晨/.test(s)) return isPending ? 359 : 300;
    if (/早上|清晨|早/.test(s)) return isPending ? 539 : 510;
    if (/上午/.test(s)) return isPending ? 719 : 600.5;
    if (hasNoon) return isPending ? 779 : 750;
    if (hasAfternoon) return isPending ? 1079 : 960;
    if (/傍晚/.test(s)) return isPending ? 1139 : 1080;
    if (hasEvening) return isPending ? 1380 : 1200;

    if (isPending) return 9000;
    return 8500;
  }

  /**
   * 解析预约时间段（返回 { start, end } 分钟数；无具体时刻如“待确定”返回 null）
   * 支持：上午 10:00-10:30、上午11：30-12:30、下午2:00-2:15、下午1:00、14:00 等
   */
  function parseTimeRange(timeStr) {
    const s = String(timeStr || '').trim();
    if (!s) return null;

    const hasAfternoon = /下午/.test(s);
    const hasEvening = /傍晚|晚上|晚/.test(s);
    const hasNoon = /中午/.test(s);

    // 匹配区间，如 10:00-10:30 / 11：30~12:30 / 2点-3点半
    const tokenRe = /(\d{1,2})\s*(?:[:：]\s*(\d{1,2})|点(?:\s*(半)|(\d{1,2})\s*分?)?)/g;
    const matches = [];
    let m;
    while ((m = tokenRe.exec(s)) !== null) {
      let h = parseInt(m[1], 10);
      let min = 0;
      if (m[2] !== undefined) min = parseInt(m[2], 10) || 0;
      else if (m[3] === '半') min = 30;
      else if (m[4] !== undefined) min = parseInt(m[4], 10) || 0;
      if (!isNaN(h) && h >= 0 && h <= 24) {
        matches.push({ h, min });
      }
    }
    if (matches.length === 0) return null;

    let sh = matches[0].h;
    const sm = matches[0].min;
    if ((hasAfternoon || hasEvening) && sh < 12) sh += 12;
    if (hasNoon && sh < 11) sh += 12;
    const start = sh * 60 + sm;

    let end = start + 30; // 单时刻默认占半小时
    if (matches.length >= 2) {
      let eh = matches[1].h;
      const em = matches[1].min;
      if ((hasAfternoon || hasEvening) && eh < 12) eh += 12;
      if (eh * 60 + em <= start && eh < 12) eh += 12;
      if (eh * 60 + em > start) end = eh * 60 + em;
    }
    return { start, end };
  }

  function fmtSlotLabel(startMin, endMin) {
    const sh = Math.floor(startMin / 60);
    const sm = startMin % 60;
    const eh = Math.floor(endMin / 60);
    const em = endMin % 60;
    let period = '上午';
    if (sh >= 12 && sh < 13) period = '中午';
    else if (sh >= 13 && sh < 18) period = '下午';
    else if (sh >= 18) period = '晚上';
    const p2 = (n) => String(n).padStart(2, '0');
    return `${period} ${p2(sh)}:${p2(sm)}-${p2(eh)}:${p2(em)}`;
  }

  /**
   * 将同一天的预约列表按每 30 分钟补齐空档行（方便一眼看空档与打印后现场手写加单）
   */
  function buildDayRowsWithGaps(items, includeGaps) {
    if (!includeGaps) {
      return items.map((b) => ({ type: 'booking', booking: b }));
    }

    const timed = [];
    const untimed = [];
    items.forEach((b) => {
      const range = b.status === '已取消' ? null : parseTimeRange(b.time);
      if (range) timed.push({ booking: b, start: range.start, end: range.end, emitted: false });
      else untimed.push(b);
    });

    if (timed.length === 0) {
      return items.map((b) => ({ type: 'booking', booking: b }));
    }

    // 确定当天时间轴起止（默认覆盖 10:00 ~ 18:00，若预约更早或更晚则自动扩展）
    const minStart = Math.min(...timed.map((t) => t.start));
    const maxEnd = Math.max(...timed.map((t) => t.end));
    const gridStart = Math.min(10 * 60, Math.floor(minStart / 30) * 30);
    const gridEnd = Math.max(18 * 60, Math.ceil(maxEnd / 30) * 30);

    const rows = [];
    for (let slot = gridStart; slot < gridEnd; slot += 30) {
      const slotEnd = slot + 30;

      // 先放出开始时间落在本半小时（或更早未放出）的预约
      timed.forEach((t) => {
        if (!t.emitted && t.start < slotEnd) {
          rows.push({ type: 'booking', booking: t.booking });
          t.emitted = true;
        }
      });

      // 若本半小时没有被任何有效预约占用，则插入空档行
      const occupied = timed.some((t) => t.start < slotEnd && t.end > slot);
      if (!occupied) {
        rows.push({
          type: 'gap',
          start: slot,
          end: slotEnd,
          label: fmtSlotLabel(slot, slotEnd)
        });
      }
    }

    // 放出可能剩余的预约与无具体时刻（待确定/空白）的预约
    timed.forEach((t) => {
      if (!t.emitted) rows.push({ type: 'booking', booking: t.booking });
    });
    untimed.forEach((b) => {
      rows.push({ type: 'booking', booking: b });
    });

    return rows;
  }

  /**
   * 聊天记录智能识别：从粘贴的微信/小红书/抖音聊天记录中自动提取预约字段
   */
  function parseChatToBooking(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;

    const sessName = getSession() ? getSession().name : '';
    const yearMatch = sessName.match(/20\d{2}/);
    const defaultYear = yearMatch ? parseInt(yearMatch[0], 10) : new Date().getFullYear();

    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    // 1. 联系渠道
    let channel = '';
    if (/小红书|xhs|薯条/i.test(text)) channel = '小红书';
    else if (/抖音|douyin|\bdy\b/i.test(text)) channel = '抖音';
    else if (/现场/.test(text)) channel = '现场';
    else if (/微信|vx|wx/i.test(text)) channel = '微信';

    // 2. 联系人（优先提取微信复制头 "昵称 2026-12-29 14:20" 或 "昵称 14:20" 或 "昵称："）
    let customer = '';
    const ignoreNames = /^(我|自己|客服|老板|画师|助理|日期|时间|渠道|车型|颜色|需求|金额|定金|备注|数量)$/;
    const explicitName = text.match(/(?:客户|联系人|昵称|微信名|小红书名|抖音名)\s*[:：]\s*([^\s,，。;；\n]+)/);
    if (explicitName) {
      customer = explicitName[1].trim();
    } else {
      for (const line of lines) {
        // 微信桌面端复制格式：昵称 2026-12-29 14:20 或 昵称 14:20
        const wxHeader = line.match(/^([^\d\s:：]{1,18})\s+(?:20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\s+)?\d{1,2}:\d{2}(?::\d{2})?$/);
        if (wxHeader && !ignoreNames.test(wxHeader[1])) {
          customer = wxHeader[1].trim();
          break;
        }
        // "昵称:" 或 "昵称：" 开头
        const colonHeader = line.match(/^([^\s:：]{1,16})\s*[:：]/);
        if (colonHeader && !ignoreNames.test(colonHeader[1]) && !/^\d/.test(colonHeader[1])) {
          customer = colonHeader[1].trim();
          break;
        }
      }
      // 如果是一行式，如 "小红书 暴躁小薯条 1月1日上午10点 188"
      if (!customer && lines.length >= 1) {
        const afterChannel = lines[0].match(/(?:微信|小红书|抖音|现场)\s+([^\s\d,，。;；]{1,16})/);
        if (afterChannel && !/^(上午|下午|晚上|中午|待确定|待定|明天|后天|今天|元旦|白色|黑色|红色|蓝色|银色|灰色)/.test(afterChannel[1])) {
          customer = afterChannel[1].trim();
        }
      }
    }

    // 3. 日期识别（如果明确说“不确定1号还是2号”/“日期未定”，则保持空归入待确定日期）
    let date = '';
    const isDateUncertain = /(?:不确定|还没定|未定|待定).{0,6}(?:哪天|几号|号|日)|\d{1,2}\s*[号日]?\s*(?:还是|或者|或)\s*\d{1,2}\s*[号日]/.test(text);
    if (!isDateUncertain) {
      const isoMatch = text.match(/(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})/);
      const cnDateMatch = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
      const dotDateMatch = text.match(/(?:^|[\s,，])(\d{1,2})\.(\d{1,2})(?=[\s,，上下中晚待]|$)/);
      if (isoMatch) {
        date = `${isoMatch[1]}-${String(isoMatch[2]).padStart(2, '0')}-${String(isoMatch[3]).padStart(2, '0')}`;
      } else if (cnDateMatch) {
        const m = parseInt(cnDateMatch[1], 10);
        const d = parseInt(cnDateMatch[2], 10);
        if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
          date = `${defaultYear}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        }
      } else if (dotDateMatch) {
        const m = parseInt(dotDateMatch[1], 10);
        const d = parseInt(dotDateMatch[2], 10);
        if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
          date = `${defaultYear}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        }
      } else if (/元旦/.test(text)) {
        date = `${defaultYear}-01-01`;
      } else if (/今天/.test(text)) {
        date = todayISO();
      } else if (/明天/.test(text)) {
        const dt = new Date();
        dt.setDate(dt.getDate() + 1);
        date = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      } else if (/后天/.test(text)) {
        const dt = new Date();
        dt.setDate(dt.getDate() + 2);
        date = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
      }
    }

    // 4. 时间识别（忽略聊天头部的时间戳行）
    const bodyText = lines
      .filter((l) => !/^[^\s:：]{1,18}\s+(?:20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\s+)?\d{1,2}:\d{2}(?::\d{2})?$/.test(l))
      .join(' ');
    const scanText = bodyText || text;

    let time = '';
    const isTimePending = /时间待定|待确定|待定|未定/.test(scanText);
    const fullTimeMatch = scanText.match(/(凌晨|早上|清晨|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2})\s*(?:[:：]\s*(\d{1,2})|点(?:\s*(半)|(\d{1,2})\s*分?)?)/);
    if (fullTimeMatch) {
      let period = fullTimeMatch[1] || '';
      let h = parseInt(fullTimeMatch[2], 10);
      let m = 0;
      if (fullTimeMatch[3] !== undefined) m = parseInt(fullTimeMatch[3], 10) || 0;
      else if (fullTimeMatch[4] === '半') m = 30;
      else if (fullTimeMatch[5] !== undefined) m = parseInt(fullTimeMatch[5], 10) || 0;

      if (h >= 0 && h <= 24) {
        if ((period === '下午' || period === '傍晚' || period === '晚上') && h < 12) h += 12;
        if (!period) {
          if (h < 12) period = '上午';
          else if (h === 12) period = '中午';
          else if (h < 18) period = '下午';
          else period = '晚上';
        }
        time = `${period} ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
      }
    } else {
      const periodOnly = scanText.match(/(上午|中午|下午|傍晚|晚上|早上)/);
      if (periodOnly && isTimePending) time = `待确定 ${periodOnly[1]}`;
      else if (periodOnly) time = periodOnly[1];
      else if (isTimePending) time = '待确定';
    }

    // 5. 金额
    let price = '';
    const rangePrice = scanText.match(/(\d{2,4}\s*(?:或|或者|~|-|到)\s*\d{2,4})/);
    if (rangePrice) {
      price = rangePrice[1].replace(/\s+/g, '');
    } else {
      const cleanedForPrice = scanText
        .replace(/20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}/g, ' ')
        .replace(/\d{1,2}\s*月\s*\d{1,2}\s*[日号]?/g, ' ')
        .replace(/\d{1,2}\s*[:：]\s*\d{1,2}/g, ' ')
        .replace(/\d{1,2}\s*点(?:\s*\d{1,2}\s*分?|半)?/g, ' ');
      const explicitPrice = cleanedForPrice.match(/(?:金额|总价|价格|套餐|预算|一共|合计|[¥￥])\s*(\d{2,5}(?:\.\d+)?)/);
      if (explicitPrice) {
        price = explicitPrice[1];
      } else {
        const yuanPrice = cleanedForPrice.match(/(\d{2,5}(?:\.\d+)?)\s*(?:元|块|米)/);
        if (yuanPrice) {
          price = yuanPrice[1];
        } else {
          const standalone = cleanedForPrice.match(/(?:^|[\s,，])(\d{3,4}(?:\.\d{1,2})?)(?=[\s,，。]|$)/);
          if (standalone) price = standalone[1];
        }
      }
    }

    // 6. 数量
    let qty = 1;
    const qtyMatch = scanText.match(/(\d+|两|二|三|四|五)\s*(?:辆|台|部)/);
    if (qtyMatch) {
      const cnNum = { 两: 2, 二: 2, 三: 3, 四: 4, 五: 5 };
      qty = cnNum[qtyMatch[1]] || parseInt(qtyMatch[1], 10) || 1;
    }

    // 7. 备注
    let note = '';
    const noteMatch = scanText.match(/(?:备注|注)\s*[:：]?\s*([^\n,，。;；]+)/);
    if (noteMatch) {
      note = noteMatch[1].trim();
    } else {
      const posNotes = scanText.match(/(?:车头|车尾|机盖|引擎盖|后备箱|左边|右边|左侧|右侧|她爹|加字的话\d+|\+字的话\d+)/g);
      if (posNotes) note = Array.from(new Set(posNotes)).join(' ');
    }

    // 8. 需求内容
    let requirement = '';
    const reqExplicit = scanText.match(/(?:需求|内容|想画|要画|画个|画一只|画一个|画|换|写)\s*[:：]?\s*([^,，。;；\n]{1,36})/);
    if (reqExplicit) {
      requirement = reqExplicit[0]
        .replace(/^(?:需求|内容)\s*[:：]?\s*/, '')
        .replace(/\s*(?:金额|总价|预算|备注|注).*$/g, '')
        .replace(/\s*[¥￥]?\d{2,5}(?:\.\d+)?(?:元|块|米)?\s*$/g, '')
        .trim();
    } else {
      const plusMatch = scanText.match(/\+[^\s,，。;；]+/);
      if (plusMatch) requirement = plusMatch[0];
    }

    const status = !date || isTimePending ? '待确定' : '已预约';

    return {
      date,
      time,
      channel: channel || activeChannel || '微信',
      customer,
      requirement,
      price,
      qty,
      note,
      status
    };
  }

  /**
   * 截图 OCR 识别：优先调用本机苹果 Vision 原生识图（0.3秒高精度），未启动时自动回退浏览器 Tesseract.js
   */
  let tesseractLoaded = false;
  function loadTesseractScript() {
    if (tesseractLoaded || window.Tesseract) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
      s.onload = () => {
        tesseractLoaded = true;
        resolve();
      };
      s.onerror = () => reject(new Error('无法加载在线识图引擎，请双击「启动工作台（支持截图识图）.command」使用苹果原生离线识图'));
      document.head.appendChild(s);
    });
  }

  async function recognizeChatScreenshot(fileOrBlob) {
    const statusEl = $('#chatOcrStatus');
    const thumbEl = $('#chatShotThumb');
    const dataUrl = await AppDB.compressImage(fileOrBlob, 1600, 0.92);
    thumbEl.src = dataUrl;
    thumbEl.hidden = false;
    statusEl.textContent = '⏳ 正在识别聊天截图里的文字...';

    // 1. 优先尝试本机苹果原生 Vision OCR
    try {
      const resp = await fetch('http://127.0.0.1:18429/api/ocr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl })
      });
      if (resp.ok) {
        const json = await resp.json();
        if (json.ok && json.text !== undefined) {
          statusEl.textContent = '✅ 识别完成（苹果原生高精度离线识图）';
          return json.text;
        }
      }
    } catch (_) {
      // 本地服务未启动，自动回退浏览器识图
    }

    // 2. 自动回退浏览器端 Tesseract.js（首次会下载中文语言包）
    try {
      statusEl.textContent = '⏳ 正在使用浏览器内置中文识图（首次需几秒加载语言包）...';
      await loadTesseractScript();
      const result = await window.Tesseract.recognize(dataUrl, 'chi_sim+eng', {
        logger: (m) => {
          if (m.status === 'recognizing text' && typeof m.progress === 'number') {
            statusEl.textContent = `⏳ 正在识别文字 ${Math.round(m.progress * 100)}%...`;
          }
        }
      });
      statusEl.textContent = '✅ 识别完成（浏览器识图，双击启动脚本可用苹果原生极速识图）';
      return (result.data && result.data.text ? result.data.text : '').trim();
    } catch (err) {
      statusEl.textContent = '❌ 识图失败：' + (err.message || '请重试');
      throw err;
    }
  }

  function updateSaveIndicator(saving) {
    const el = $('#saveIndicator');
    if (!el) return;
    if (saving) {
      el.textContent = '● 正在保存...';
      el.classList.add('saving');
    } else {
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, '0');
      const mm = String(now.getMinutes()).padStart(2, '0');
      const ss = String(now.getSeconds()).padStart(2, '0');
      el.textContent = `● 已自动保存 ${hh}:${mm}:${ss}`;
      el.classList.remove('saving');
    }
  }

  const DRAFT_KEY = 'xieche_booking_draft_v1';
  function saveBookingDraft() {
    // 正在编辑已有记录时不覆盖新建草稿
    if ($('#bfId').value) return;
    try {
      const draft = {
        date: $('#bfDate').value,
        time: $('#bfTime').value,
        channel: activeChannel,
        customer: $('#bfCustomer').value,
        requirement: $('#bfRequirement').value,
        price: $('#bfPrice').value,
        qty: $('#bfQty').value,
        note: $('#bfNote').value,
        status: $('#bfStatus').value
      };
      localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      updateSaveIndicator(false);
    } catch (_) {}
  }

  function syncDateTBDButton() {
    const btn = $('#btnDateTBD');
    if (btn) btn.classList.toggle('active', !$('#bfDate').value);
  }

  function restoreBookingDraft() {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (!d) return;
      if (d.date !== undefined) $('#bfDate').value = d.date;
      syncDateTBDButton();
      if (d.time) $('#bfTime').value = d.time;
      if (d.channel) {
        activeChannel = d.channel;
        $$('#bfChannelPills .pill').forEach((p) => p.classList.toggle('active', p.dataset.channel === activeChannel));
      }
      if (d.customer) $('#bfCustomer').value = d.customer;
      if (d.requirement) $('#bfRequirement').value = d.requirement;
      if (d.price) $('#bfPrice').value = d.price;
      if (d.qty) $('#bfQty').value = d.qty;
      if (d.note) $('#bfNote').value = d.note;
      if (d.status) $('#bfStatus').value = d.status;
    } catch (_) {}
  }

  function clearBookingDraft() {
    try {
      localStorage.removeItem(DRAFT_KEY);
    } catch (_) {}
  }

  let cloudPushTimer = null;
  let isSyncingCloud = false;

  function updateCloudPill(statusText, connected) {
    const pill = $('#btnOpenSyncModal');
    if (!pill) return;
    pill.textContent = statusText;
    pill.classList.toggle('connected', !!connected);
  }

  async function pushToCloudNow(showFeedback = false) {
    const cfg = AppDB.getSyncConfig();
    if (!cfg) return false;
    if (isSyncingCloud) return false;
    isSyncingCloud = true;
    updateCloudPill('☁️ 上传中...', true);
    try {
      state.updatedAt = Date.now();
      await AppDB.saveState(state);
      await AppDB.cloudPush(cfg, state);
      const now = new Date();
      const t = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      updateCloudPill(`☁️ 云端已同步 ${t}`, true);
      if (showFeedback) {
        const bkCount = getSession() ? getSession().bookings.length : 0;
        showToast(`✅ 已上传到云端（当前场次 ${bkCount} 条预约）`);
      }
      return true;
    } catch (err) {
      updateCloudPill('☁️ 同步失败', false);
      if (showFeedback) showToast(err.message || '上传云端失败，请检查口令');
      console.warn('Cloud push error:', err);
      return false;
    } finally {
      isSyncingCloud = false;
    }
  }

  async function pullFromCloud(silent = true, forcePull = false) {
    const cfg = AppDB.getSyncConfig();
    if (!cfg || isSyncingCloud) return false;
    isSyncingCloud = true;
    if (!silent) updateCloudPill('☁️ 拉取中...', true);
    try {
      const remote = await AppDB.cloudPull(cfg);
      const hasRemoteData =
        remote &&
        remote.payload &&
        Array.isArray(remote.payload.sessions) &&
        remote.payload.sessions.length > 0;
      const remoteTs = hasRemoteData ? Number(remote.updated_at || remote.payload.updatedAt || 0) : 0;
      const localTs = Number(state.updatedAt || 0);

      if (hasRemoteData && (forcePull || remoteTs > localTs)) {
        state = remote.payload;
        state.updatedAt = remoteTs || Date.now();
        await AppDB.saveState(state);
        renderAll();
        if (!silent) showToast('✅ 已从云端拉取最新数据！');
      } else if (!hasRemoteData || localTs > remoteTs || (remoteTs === 0 && !forcePull)) {
        // 云端为空、或本机更新、或首次初始化（两端时间戳都是0）→ 主动把本机数据推到云端
        state.updatedAt = Date.now();
        await AppDB.saveState(state);
        await AppDB.cloudPush(cfg, state);
        if (!silent) showToast('✅ 已将本机数据上传到云端！');
      } else if (!silent) {
        showToast('✅ 本机与云端已是最新一致');
      }

      const now = new Date();
      const t = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
      updateCloudPill(`☁️ 云端已同步 ${t}`, true);
      return true;
    } catch (err) {
      updateCloudPill('☁️ 云端连接异常', false);
      if (!silent) showToast(err.message || '云端同步失败，请检查配置');
      return false;
    } finally {
      isSyncingCloud = false;
    }
  }

  async function persist() {
    updateSaveIndicator(true);
    state.updatedAt = Date.now();
    await AppDB.saveState(state);
    updateSaveIndicator(false);

    if (AppDB.getSyncConfig()) {
      clearTimeout(cloudPushTimer);
      cloudPushTimer = setTimeout(() => {
        pushToCloudNow();
      }, 650);
    }
  }

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function csvCell(val) {
    const s = String(val == null ? '' : val).replace(/"/g, '""');
    return `"${s}"`;
  }

  // ==================== 导航与场次管理 ====================
  function renderSessionSelect() {
    const sel = $('#sessionSelect');
    sel.innerHTML = state.sessions
      .map((s) => `<option value="${escHtml(s.id)}" ${s.id === state.currentSessionId ? 'selected' : ''}>${escHtml(s.name)}</option>`)
      .join('');
  }

  function switchTab(tabName) {
    activeTab = tabName;
    $$('.nav-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tabName));
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
  }

  function renderAll() {
    renderSessionSelect();
    populatePartnerSelects();
    renderBookings();
    renderAccounting();
    renderExpenses();
    updateNavBadges();
  }

  function updateNavBadges() {
    const sess = getSession();
    $('#navBadgeBookings').textContent = sess.bookings.filter((b) => b.status !== '已取消').length;
    $('#navBadgeExpenses').textContent = sess.expenses.length;
  }

  function populatePartnerSelects() {
    const { p1Name, p2Name } = getSession().partners;

    const collectorSel = $('#ifCollector');
    const prevCollector = collectorSel.value;
    collectorSel.innerHTML = `
      <option value="公账">公账</option>
      <option value="${escHtml(p1Name)}">${escHtml(p1Name)}代收</option>
      <option value="${escHtml(p2Name)}">${escHtml(p2Name)}代收</option>
    `;
    if (prevCollector && Array.from(collectorSel.options).some((o) => o.value === prevCollector)) {
      collectorSel.value = prevCollector;
    }

    const payerSel = $('#efPayer');
    const prevPayer = payerSel.value;
    payerSel.innerHTML = `
      <option value="${escHtml(p1Name)}">${escHtml(p1Name)}垫付</option>
      <option value="${escHtml(p2Name)}">${escHtml(p2Name)}垫付</option>
      <option value="公账">公账支出</option>
    `;
    if (prevPayer && Array.from(payerSel.options).some((o) => o.value === prevPayer)) {
      payerSel.value = prevPayer;
    }

    const filterPayerSel = $('#expenseFilterPayer');
    const prevFP = filterPayerSel.value;
    filterPayerSel.innerHTML = `
      <option value="">全部垫付人</option>
      <option value="${escHtml(p1Name)}">${escHtml(p1Name)}垫付</option>
      <option value="${escHtml(p2Name)}">${escHtml(p2Name)}垫付</option>
      <option value="公账">公账支出</option>
    `;
    filterPayerSel.value = prevFP;
  }

  // ==================== 版面一：预约登记 ====================
  function renderDraftThumbs() {
    const box = $('#bfThumbs');
    if (draftBookingImages.length === 0) {
      box.innerHTML = '';
      return;
    }
    box.innerHTML = draftBookingImages
      .map(
        (src, idx) => `
        <div class="thumb-wrap">
          <img src="${src}" alt="参考图" data-lightbox="${idx}" />
          <button type="button" class="thumb-del" data-del-draft-img="${idx}" title="移除">✕</button>
        </div>`
      )
      .join('');
  }

  async function addFilesToDraft(files) {
    let added = 0;
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      const dataUrl = await AppDB.compressImage(file);
      draftBookingImages.push(dataUrl);
      added++;
    }
    if (added > 0) {
      renderDraftThumbs();
      showToast(`已添加 ${added} 张参考图`);
    }
  }

  function resetBookingForm() {
    $('#bfId').value = '';
    $('#bfCustomer').value = '';
    $('#bfRequirement').value = '';
    $('#bfPrice').value = '';
    $('#bfQty').value = '1';
    $('#bfNote').value = '';
    $('#bfTime').value = '';
    $('#bfStatus').value = '已预约';
    draftBookingImages = [];
    renderDraftThumbs();
    syncDateTBDButton();
    $('#bookingFormTitle').textContent = '⚡ 快速登记新预约';
    $('#btnSubmitBooking').textContent = '+ 添加到预约表';
    $('#btnCancelEditBooking').style.display = 'none';
  }

  function channelTagHtml(ch) {
    const map = {
      微信: 'tag-wechat',
      抖音: 'tag-douyin',
      小红书: 'tag-xhs',
      现场: 'tag-onsite'
    };
    return `<span class="tag ${map[ch] || 'tag-wechat'}">${escHtml(ch || '微信')}</span>`;
  }

  function statusClass(st) {
    if (st === '已完成') return 'status-done';
    if (st === '待确定') return 'status-pending';
    if (st === '已取消') return 'status-cancel';
    return 'status-booked';
  }

  function renderBookings() {
    const sess = getSession();
    const allBookings = sess.bookings;

    // 刷新日期筛选下拉框（含「待确定日期」意向分组）
    const uniqueDates = Array.from(new Set(allBookings.map((b) => b.date).filter(Boolean))).sort();
    const hasTBD = allBookings.some((b) => !b.date);
    const dateSel = $('#bookingFilterDate');
    const prevDateFilter = dateSel.value;
    dateSel.innerHTML =
      '<option value="">全部日期</option>' +
      uniqueDates.map((d) => `<option value="${escHtml(d)}">${escHtml(fmtDateCN(d))}</option>`).join('') +
      (hasTBD ? '<option value="__TBD__">⏳ 待确定日期（意向预约）</option>' : '');
    if (uniqueDates.includes(prevDateFilter) || (prevDateFilter === '__TBD__' && hasTBD)) {
      dateSel.value = prevDateFilter;
    }

    // 统计条（排除已取消；区分「实际营收（已完成）」与「预计营收」）
    const activeList = allBookings.filter((b) => b.status !== '已取消');
    const totalCars = activeList.reduce((s, b) => s + (Number(b.qty) || 1), 0);
    const doneList = activeList.filter((b) => b.status === '已完成');
    const doneCount = doneList.length;
    const tbdDateCount = activeList.filter((b) => !b.date).length;
    const actualRevenue = doneList.reduce((s, b) => s + parsePriceEstimate(b.price) * (Number(b.qty) || 1), 0);
    const estRevenue = activeList.reduce((s, b) => s + parsePriceEstimate(b.price) * (Number(b.qty) || 1), 0);

    $('#bookingStatsBar').innerHTML = `
      <div class="mini-stat"><span class="mini-stat-label">有效预约</span><span class="mini-stat-val">${activeList.length} 组</span></div>
      <div class="mini-stat"><span class="mini-stat-label">总辆数</span><span class="mini-stat-val">${totalCars} 辆</span></div>
      ${tbdDateCount > 0 ? `<div class="mini-stat"><span class="mini-stat-label">待定日期意向</span><span class="mini-stat-val" style="color:var(--warning);">${tbdDateCount} 组</span></div>` : ''}
      <div class="mini-stat"><span class="mini-stat-label">已完成</span><span class="mini-stat-val green">${doneCount} 组</span></div>
      <div class="mini-stat" style="border-color:var(--primary-border);background:var(--primary-soft);"><span class="mini-stat-label" style="color:var(--primary);">实际营收（已完成）</span><span class="mini-stat-val green">¥${fmtMoney(actualRevenue)}</span></div>
      <div class="mini-stat"><span class="mini-stat-label">预计营收</span><span class="mini-stat-val">¥${fmtMoney(estRevenue)}</span></div>
    `;

    // 过滤
    const kw = ($('#bookingSearch').value || '').trim().toLowerCase();
    const fDate = $('#bookingFilterDate').value;
    const fChannel = $('#bookingFilterChannel').value;
    const fStatus = $('#bookingFilterStatus').value;

    const filtered = allBookings.filter((b) => {
      if (fDate === '__TBD__' && b.date) return false;
      if (fDate && fDate !== '__TBD__' && b.date !== fDate) return false;
      if (fChannel && b.channel !== fChannel) return false;
      if (fStatus && b.status !== fStatus) return false;
      if (kw) {
        const hay = `${b.customer} ${b.requirement} ${b.note} ${b.price} ${b.channel}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });

    const container = $('#bookingGroupsContainer');
    if (filtered.length === 0) {
      container.innerHTML = `<div class="empty-state">当前没有符合条件的预约记录，在上方快速登记一条吧 ✨</div>`;
      return;
    }

    // 按日期分组：确定日期按从早到晚，待确定日期（意向预约）排在最后；同一天内按时间从早到晚
    const groups = new Map();
    filtered
      .slice()
      .sort((a, b) => {
        const da = a.date || '9999-99-99';
        const db = b.date || '9999-99-99';
        return da.localeCompare(db) || parseTimeSortKey(a.time) - parseTimeSortKey(b.time);
      })
      .forEach((b) => {
        const key = b.date || '__TBD__';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(b);
      });

    let html = '';
    for (const [dateKey, items] of groups.entries()) {
      const isTBDGroup = dateKey === '__TBD__';
      const validItems = items.filter((i) => i.status !== '已取消');
      const dayCars = validItems.reduce((s, i) => s + (Number(i.qty) || 1), 0);
      const dayDoneItems = validItems.filter((i) => i.status === '已完成');
      const dayActualMoney = dayDoneItems.reduce((s, i) => s + parsePriceEstimate(i.price) * (Number(i.qty) || 1), 0);
      const dayMoney = validItems.reduce((s, i) => s + parsePriceEstimate(i.price) * (Number(i.qty) || 1), 0);
      const isCollapsed = collapsedDates.has(collapseKeyFor(dateKey));

      const displayRows = isTBDGroup
        ? items.map((b) => ({ type: 'booking', booking: b }))
        : buildDayRowsWithGaps(items, showTimeGaps);

      html += `
        <div class="date-group ${isTBDGroup ? 'is-tbd' : ''} ${isCollapsed ? 'collapsed' : ''}" data-date-group="${escHtml(dateKey)}">
          <div class="date-group-header">
            <div class="date-group-title">${isTBDGroup ? '⏳' : '📅'} ${escHtml(fmtDateCN(dateKey))}</div>
            <div class="date-group-stats">
              <span>共 ${validItems.length} 组 · ${dayCars} 辆<span class="no-print">${dayActualMoney > 0 ? ` · 实收 ¥${fmtMoney(dayActualMoney)}` : ''} · 预计 ¥${fmtMoney(dayMoney)}</span></span>
              <button type="button" class="date-toggle-btn no-print" data-toggle-date="${escHtml(dateKey)}">${isCollapsed ? '▸ 展开' : '▾ 收起'}</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th style="width:${isTBDGroup ? '125px' : '116px'};">${isTBDGroup ? '确定日期 / 时间' : '时间'}</th>
                  <th style="width:155px;">联系人 / 渠道</th>
                  <th>需求内容</th>
                  <th style="width:200px;">参考图</th>
                  <th class="col-price num" style="width:105px;">金额</th>
                  <th class="num" style="width:52px;">数量</th>
                  <th class="col-note" style="width:120px;">备注</th>
                  <th style="width:94px;">状态</th>
                  <th class="no-print" style="width:100px;">操作</th>
                </tr>
              </thead>
              <tbody>
                ${displayRows
                  .map((row) => {
                    if (row.type === 'gap') {
                      return `
                  <tr class="row-gap">
                    <td><span class="gap-time-label">${escHtml(row.label)}</span></td>
                    <td><button type="button" class="gap-book-btn no-print" data-fill-gap-date="${escHtml(dateKey)}" data-fill-gap-time="${escHtml(row.label)}">+ 空档预约</button></td>
                    <td></td>
                    <td></td>
                    <td class="col-price num"></td>
                    <td class="num"></td>
                    <td class="col-note"></td>
                    <td></td>
                    <td class="no-print"></td>
                  </tr>`;
                    }
                    const b = row.booking;
                    return `
                  <tr class="${b.status === '已取消' ? 'row-cancelled' : ''}">
                    <td>
                      ${
                        isTBDGroup
                          ? `<input type="date" class="quick-assign-date no-print" data-quick-date="${escHtml(b.id)}" title="客户定好哪天来时，点这里直接归档到对应日期" />`
                          : ''
                      }
                      <div class="inline-edit" contenteditable="true" data-inline-id="${escHtml(b.id)}" data-inline-field="time" title="点击直接修改时间，失焦自动保存并按早晚排序"><strong>${escHtml(b.time || '—')}</strong></div>
                    </td>
                    <td>
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        ${channelTagHtml(b.channel)}
                        <strong>${escHtml(b.customer)}</strong>
                      </div>
                    </td>
                    <td><div class="inline-edit" contenteditable="true" data-inline-id="${escHtml(b.id)}" data-inline-field="requirement" title="点击直接修改，失焦自动保存">${escHtml(b.requirement || '—')}</div></td>
                    <td>
                      <div class="cell-imgs">
                        ${(b.images || [])
                          .map((src) => `<img class="cell-img" src="${src}" alt="参考图" data-zoom-src />`)
                          .join('')}
                        <button type="button" class="add-img-mini no-print" data-add-row-img="${escHtml(b.id)}" title="为这一行追加参考图">+</button>
                      </div>
                    </td>
                    <td class="col-price num"><div class="inline-edit" contenteditable="true" data-inline-id="${escHtml(b.id)}" data-inline-field="price" title="点击直接修改金额，失焦自动保存"><strong>${escHtml(b.price || '—')}</strong></div></td>
                    <td class="num">${escHtml(b.qty || 1)}</td>
                    <td class="col-note"><div class="inline-edit" contenteditable="true" data-inline-id="${escHtml(b.id)}" data-inline-field="note" title="点击直接修改，失焦自动保存">${escHtml(b.note || '')}</div></td>
                    <td>
                      <select class="status-select ${statusClass(b.status)} no-print" data-booking-status="${escHtml(b.id)}">
                        <option value="已预约" ${b.status === '已预约' ? 'selected' : ''}>已预约</option>
                        <option value="待确定" ${b.status === '待确定' ? 'selected' : ''}>待确定</option>
                        <option value="已完成" ${b.status === '已完成' ? 'selected' : ''}>已完成</option>
                        <option value="已取消" ${b.status === '已取消' ? 'selected' : ''}>已取消</option>
                      </select>
                      <span class="print-status-text">${escHtml(b.status)}</span>
                    </td>
                    <td class="no-print">
                      <div class="row-actions">
                        <button type="button" class="btn btn-ghost btn-sm" data-edit-booking="${escHtml(b.id)}">编辑</button>
                        <button type="button" class="btn btn-danger-ghost btn-sm" data-del-booking="${escHtml(b.id)}">删</button>
                      </div>
                    </td>
                  </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }
    container.innerHTML = html;
  }

  // ==================== 版面二：记账与合伙算账 ====================
  function computeFinancials() {
    const sess = getSession();
    const { p1Name, p1Ratio, p2Name, p2Ratio } = sess.partners;

    const scopedIncomes = onlyUnsettledInAccounting
      ? sess.incomes.filter((i) => !i.settled)
      : sess.incomes;

    const totalRevenue = scopedIncomes.reduce((s, i) => s + (Number(i.amount) || 0), 0);
    const totalOrders = scopedIncomes.reduce((s, i) => s + (Number(i.orders) || 0), 0);
    const totalExpense = sess.expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const netProfit = totalRevenue - totalExpense;
    const avgOrderVal = totalOrders > 0 ? totalRevenue / totalOrders : 0;

    const p1Share = netProfit * (p1Ratio / 100);
    const p2Share = netProfit * (p2Ratio / 100);

    const p1TotalAdv = sess.expenses.filter((e) => e.payer === p1Name).reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const p2TotalAdv = sess.expenses.filter((e) => e.payer === p2Name).reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const poolExpense = sess.expenses.filter((e) => e.payer === '公账').reduce((s, e) => s + (Number(e.amount) || 0), 0);

    const p1UnsettledAdv = sess.expenses
      .filter((e) => e.payer === p1Name && e.status === '未结算')
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const p2UnsettledAdv = sess.expenses
      .filter((e) => e.payer === p2Name && e.status === '未结算')
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);

    const p1Collected = scopedIncomes.filter((i) => i.collector === p1Name).reduce((s, i) => s + (Number(i.amount) || 0), 0);
    const p2Collected = scopedIncomes.filter((i) => i.collector === p2Name).reduce((s, i) => s + (Number(i.amount) || 0), 0);
    const poolCollected = scopedIncomes.filter((i) => i.collector === '公账' || !i.collector).reduce((s, i) => s + (Number(i.amount) || 0), 0);

    const p1Entitled = p1Share + p1UnsettledAdv;
    const p2Entitled = p2Share + p2UnsettledAdv;

    const p1NetDue = p1Entitled - p1Collected;
    const p2NetDue = p2Entitled - p2Collected;

    return {
      p1Name,
      p1Ratio,
      p2Name,
      p2Ratio,
      totalRevenue,
      totalOrders,
      totalExpense,
      netProfit,
      avgOrderVal,
      p1Share,
      p2Share,
      p1TotalAdv,
      p2TotalAdv,
      poolExpense,
      p1UnsettledAdv,
      p2UnsettledAdv,
      p1Collected,
      p2Collected,
      poolCollected,
      p1Entitled,
      p2Entitled,
      p1NetDue,
      p2NetDue
    };
  }

  function renderAccounting() {
    const sess = getSession();
    const f = computeFinancials();
    const margin = f.totalRevenue > 0 ? ((f.netProfit / f.totalRevenue) * 100).toFixed(1) : '0.0';

    // 1. 顶部 KPI
    $('#accountingKpis').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">总收入金额</div>
        <div class="kpi-value green">¥${fmtMoney(f.totalRevenue)}</div>
        <div class="kpi-sub">已记单量 ${f.totalOrders} 单 ${f.avgOrderVal > 0 ? `· 均单 ¥${fmtMoney(f.avgOrderVal)}` : ''}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">总支出 / 垫付成本</div>
        <div class="kpi-value red">¥${fmtMoney(f.totalExpense)}</div>
        <div class="kpi-sub">${escHtml(f.p1Name)} ¥${fmtMoney(f.p1TotalAdv)} · ${escHtml(f.p2Name)} ¥${fmtMoney(f.p2TotalAdv)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">结余（净利润）</div>
        <div class="kpi-value ${f.netProfit >= 0 ? 'green' : 'red'}">¥${fmtMoney(f.netProfit)}</div>
        <div class="kpi-sub">净利润率 ${margin}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">待报销未结垫付</div>
        <div class="kpi-value">¥${fmtMoney(f.p1UnsettledAdv + f.p2UnsettledAdv)}</div>
        <div class="kpi-sub">${escHtml(f.p1Name)} ¥${fmtMoney(f.p1UnsettledAdv)} · ${escHtml(f.p2Name)} ¥${fmtMoney(f.p2UnsettledAdv)}</div>
      </div>
    `;

    // 2. 合伙人结算看板
    let transferHtml = '';
    if (f.poolCollected > 0) {
      transferHtml = `
        <div class="transfer-banner">
          <div>💡 公账平账指引（当前公账收款 ¥${fmtMoney(f.poolCollected)}）：</div>
          <div class="transfer-amount">
            给 ${escHtml(f.p1Name)} 结 ¥${fmtMoney(f.p1NetDue)} ｜ 给 ${escHtml(f.p2Name)} 结 ¥${fmtMoney(f.p2NetDue)}
          </div>
        </div>`;
    } else if (f.p1NetDue < -0.01 && f.p2NetDue > 0.01) {
      transferHtml = `
        <div class="transfer-banner">
          <div>💡 最终平账转账建议：</div>
          <div class="transfer-amount">${escHtml(f.p1Name)} 需转给 ${escHtml(f.p2Name)} ¥${fmtMoney(f.p2NetDue)}</div>
        </div>`;
    } else if (f.p2NetDue < -0.01 && f.p1NetDue > 0.01) {
      transferHtml = `
        <div class="transfer-banner">
          <div>💡 最终平账转账建议：</div>
          <div class="transfer-amount">${escHtml(f.p2Name)} 需转给 ${escHtml(f.p1Name)} ¥${fmtMoney(f.p1NetDue)}</div>
        </div>`;
    } else {
      transferHtml = `
        <div class="transfer-banner">
          <div>💡 结算参考（利润分成 + 未结垫付）：</div>
          <div class="transfer-amount">${escHtml(f.p1Name)} 应得 ¥${fmtMoney(f.p1Entitled)} ｜ ${escHtml(f.p2Name)} 应得 ¥${fmtMoney(f.p2Entitled)}</div>
        </div>`;
    }

    $('#settlementBoard').innerHTML = `
      <div class="card-header-row">
        <h2 class="card-title">🤝 合伙人分成与垫付平账看板</h2>
        <label class="checkbox-row" style="font-size:12px;color:var(--text-muted);">
          <input type="checkbox" id="chkOnlyUnsettled" ${onlyUnsettledInAccounting ? 'checked' : ''} />
          <span>仅统计未结算营收（排除已打 ✓ 单结场次）</span>
        </label>
      </div>
      <div class="settlement-grid">
        <div class="partner-box">
          <div class="partner-box-head">
            <span class="partner-name">${escHtml(f.p1Name)}</span>
            <span class="partner-ratio">分成 ${f.p1Ratio}%</span>
          </div>
          <div class="partner-line"><span>净利润分成 (${f.p1Ratio}%)</span><strong>¥${fmtMoney(f.p1Share)}</strong></div>
          <div class="partner-line"><span>+ 未结个人垫付报销</span><strong>¥${fmtMoney(f.p1UnsettledAdv)}</strong></div>
          <div class="partner-line"><span>- 已个人代收营业款</span><strong>¥${fmtMoney(f.p1Collected)}</strong></div>
          <div class="partner-total">
            <span>最终实结应付</span>
            <span class="big-num">¥${fmtMoney(f.p1NetDue)}</span>
          </div>
        </div>

        <div class="partner-box">
          <div class="partner-box-head">
            <span class="partner-name">${escHtml(f.p2Name)}</span>
            <span class="partner-ratio">分成 ${f.p2Ratio}%</span>
          </div>
          <div class="partner-line"><span>净利润分成 (${f.p2Ratio}%)</span><strong>¥${fmtMoney(f.p2Share)}</strong></div>
          <div class="partner-line"><span>+ 未结个人垫付报销</span><strong>¥${fmtMoney(f.p2UnsettledAdv)}</strong></div>
          <div class="partner-line"><span>- 已个人代收营业款</span><strong>¥${fmtMoney(f.p2Collected)}</strong></div>
          <div class="partner-total">
            <span>最终实结应付</span>
            <span class="big-num">¥${fmtMoney(f.p2NetDue)}</span>
          </div>
        </div>
      </div>
      ${transferHtml}
    `;

    // 3. 营收趋势柱状图
    renderRevenueChart(sess.incomes);

    // 4. 营收明细表
    const sorted = sess.incomes.slice().sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const tbody = $('#incomeTableBody');
    if (sorted.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--text-muted);padding:24px;">暂无营收记录，在上方登记第一笔收入吧</td></tr>`;
      $('#incomeTableFoot').innerHTML = '';
      return;
    }

    tbody.innerHTML = sorted
      .map((inc) => {
        const avg = inc.orders > 0 ? inc.amount / inc.orders : 0;
        return `
        <tr>
          <td><strong>${escHtml(inc.date)}</strong></td>
          <td>${escHtml(inc.summary || '—')}</td>
          <td class="num">${inc.orders ? inc.orders : '—'}</td>
          <td class="num"><strong>¥${fmtMoney(inc.amount)}</strong></td>
          <td class="num">${avg > 0 ? '¥' + fmtMoney(avg) : '—'}</td>
          <td><span class="tag tag-onsite">${escHtml(inc.collector || '公账')}</span></td>
          <td>
            <button type="button" class="btn btn-sm ${inc.settled ? 'status-done' : 'status-pending'}" data-toggle-income-settled="${escHtml(inc.id)}">
              ${inc.settled ? '✓ 已结算' : '未结算'}
            </button>
          </td>
          <td class="no-print">
            <div class="row-actions">
              <button type="button" class="btn btn-ghost btn-sm" data-edit-income="${escHtml(inc.id)}">编辑</button>
              <button type="button" class="btn btn-danger-ghost btn-sm" data-del-income="${escHtml(inc.id)}">删</button>
            </div>
          </td>
        </tr>`;
      })
      .join('');

    $('#incomeTableFoot').innerHTML = `
      <tr>
        <td colspan="2">合计（${sorted.length} 笔）</td>
        <td class="num">${f.totalOrders || '—'}</td>
        <td class="num">¥${fmtMoney(f.totalRevenue)}</td>
        <td class="num">${f.avgOrderVal > 0 ? '¥' + fmtMoney(f.avgOrderVal) : '—'}</td>
        <td colspan="3">扣除总成本 ¥${fmtMoney(f.totalExpense)} 后，结余 ¥${fmtMoney(f.netProfit)}</td>
      </tr>
    `;
  }

  function renderRevenueChart(incomes) {
    const container = $('#revenueChart');
    const hint = $('#chartSummaryHint');
    if (!incomes || incomes.length === 0) {
      container.innerHTML = `<div class="hint-text" style="padding:16px 0;">录入营收后自动生成每日趋势图</div>`;
      hint.textContent = '';
      return;
    }

    // 按日期聚合
    const byDate = new Map();
    incomes.forEach((i) => {
      const d = i.date || '未知';
      byDate.set(d, (byDate.get(d) || 0) + (Number(i.amount) || 0));
    });
    const entries = Array.from(byDate.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    const maxVal = Math.max(...entries.map((e) => e[1]), 1);
    const best = entries.reduce((a, b) => (b[1] > a[1] ? b : a), entries[0]);
    hint.textContent = `共 ${entries.length} 个营业日 · 最高单日 ${best[0].slice(5)}（¥${fmtMoney(best[1])}）`;

    const barW = 36;
    const gap = 16;
    const padL = 16;
    const padT = 26;
    const chartH = 120;
    const svgW = Math.max(520, padL * 2 + entries.length * (barW + gap));
    const svgH = padT + chartH + 28;

    const bars = entries
      .map(([date, val], idx) => {
        const h = Math.max(4, Math.round((val / maxVal) * chartH));
        const x = padL + idx * (barW + gap);
        const y = padT + (chartH - h);
        const isBest = date === best[0];
        const shortDate = date.length >= 10 ? date.slice(5) : date;
        return `
          <g>
            <rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="5" fill="${isBest ? '#1d4ed8' : '#93c5fd'}" />
            <text x="${x + barW / 2}" y="${y - 6}" text-anchor="middle" font-size="10" font-weight="700" fill="#0f172a">${Math.round(val)}</text>
            <text x="${x + barW / 2}" y="${padT + chartH + 16}" text-anchor="middle" font-size="10" fill="#64748b">${escHtml(shortDate)}</text>
          </g>`;
      })
      .join('');

    container.innerHTML = `<svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" style="display:block;">${bars}</svg>`;
  }

  // ==================== 版面三：垫付成本明细 ====================
  function renderExpenses() {
    const sess = getSession();
    const { p1Name, p2Name } = sess.partners;
    const all = sess.expenses;

    // 刷新月份筛选
    const months = Array.from(new Set(all.map((e) => (e.date || '').slice(0, 7)).filter(Boolean))).sort();
    const mSel = $('#expenseFilterMonth');
    const prevM = mSel.value;
    mSel.innerHTML =
      '<option value="">全部月份</option>' +
      months.map((m) => `<option value="${escHtml(m)}">${escHtml(m)}</option>`).join('');
    if (months.includes(prevM)) mSel.value = prevM;

    // 1. 汇总矩阵（按垫付人拆分月份 & 特殊分类，呼应原图 3 的汇总卡片）
    const payers = [p1Name, p2Name, '公账'];
    const summaryHtml = payers
      .map((payer) => {
        const rows = all.filter((e) => e.payer === payer);
        if (payer === '公账' && rows.length === 0) return '';
        const total = rows.reduce((s, e) => s + (Number(e.amount) || 0), 0);
        const unsettled = rows.filter((e) => e.status === '未结算').reduce((s, e) => s + (Number(e.amount) || 0), 0);

        // 按月份汇总
        const byMonth = new Map();
        rows.forEach((r) => {
          const mk = (r.date || '').slice(0, 7) || '未定月份';
          byMonth.set(mk, (byMonth.get(mk) || 0) + (Number(r.amount) || 0));
        });

        // 停车费 & 其他平台单独提示
        const parking = rows.filter((r) => r.category === '停车费').reduce((s, e) => s + (Number(e.amount) || 0), 0);
        const otherPlat = rows.filter((r) => r.category === '其他平台').reduce((s, e) => s + (Number(e.amount) || 0), 0);

        return `
          <div class="summary-box">
            <div class="summary-box-title">
              <span>${escHtml(payer)}${payer === '公账' ? '支出' : '垫付合计'}</span>
              <span class="summary-box-total">¥${fmtMoney(total)}</span>
            </div>
            <div class="summary-rows">
              ${Array.from(byMonth.entries())
                .sort((a, b) => a[0].localeCompare(b[0]))
                .map(([mk, val]) => `<div class="summary-row"><span>${escHtml(mk)}</span><span>¥${fmtMoney(val)}</span></div>`)
                .join('')}
              ${parking > 0 ? `<div class="summary-row"><span>其中：停车费</span><span>¥${fmtMoney(parking)}</span></div>` : ''}
              ${otherPlat > 0 ? `<div class="summary-row"><span>其中：其他平台</span><span>¥${fmtMoney(otherPlat)}</span></div>` : ''}
              <div class="summary-row" style="border-top:1px dashed var(--border);padding-top:6px;margin-top:2px;">
                <span>未结算待报销</span>
                <span style="color:var(--warning);">¥${fmtMoney(unsettled)}</span>
              </div>
            </div>
          </div>`;
      })
      .join('');
    $('#expenseSummaryGrid').innerHTML = summaryHtml;

    // 2. 筛选明细表
    const kw = ($('#expenseSearch').value || '').trim().toLowerCase();
    const fPayer = $('#expenseFilterPayer').value;
    const fCat = $('#expenseFilterCategory').value;
    const fMonth = $('#expenseFilterMonth').value;
    const fStatus = $('#expenseFilterStatus').value;

    const filtered = all.filter((e) => {
      if (fPayer && e.payer !== fPayer) return false;
      if (fCat && e.category !== fCat) return false;
      if (fMonth && !(e.date || '').startsWith(fMonth)) return false;
      if (fStatus && e.status !== fStatus) return false;
      if (kw && !`${e.item} ${e.category} ${e.payer}`.toLowerCase().includes(kw)) return false;
      return true;
    });

    const filteredSum = filtered.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    $('#expenseFilterTotal').textContent = `当前筛选共 ${filtered.length} 笔，合计 ¥${fmtMoney(filteredSum)}`;

    const tbody = $('#expenseTableBody');
    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:24px;">暂无符合条件的垫付支出记录</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .slice()
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
      .map(
        (e) => `
        <tr>
          <td>${escHtml(e.date)}</td>
          <td><span class="tag ${e.payer === p1Name ? 'tag-wechat' : e.payer === p2Name ? 'tag-douyin' : 'tag-onsite'}">${escHtml(e.payer)}</span></td>
          <td>${escHtml(e.category)}</td>
          <td><strong>${escHtml(e.item)}</strong></td>
          <td class="num"><strong>¥${fmtMoney(e.amount)}</strong></td>
          <td>
            <select class="status-select ${e.status === '未结算' ? 'status-pending' : 'status-done'}" data-expense-status="${escHtml(e.id)}">
              <option value="未结算" ${e.status === '未结算' ? 'selected' : ''}>未结算</option>
              <option value="已结算" ${e.status === '已结算' ? 'selected' : ''}>已结算</option>
              <option value="已结算进分成" ${e.status === '已结算进分成' ? 'selected' : ''}>已结算进分成</option>
            </select>
          </td>
          <td>
            <div class="row-actions">
              <button type="button" class="btn btn-ghost btn-sm" data-edit-expense="${escHtml(e.id)}">编辑</button>
              <button type="button" class="btn btn-danger-ghost btn-sm" data-del-expense="${escHtml(e.id)}">删</button>
            </div>
          </td>
        </tr>`
      )
      .join('');
  }

  // ==================== 事件绑定 ====================
  function bindEvents() {
    // Tab 切换
    $$('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // 场次切换 / 新建 / 重命名
    $('#sessionSelect').addEventListener('change', async (e) => {
      state.currentSessionId = e.target.value;
      await persist();
      resetBookingForm();
      renderAll();
      showToast(`已切换到「${getSession().name}」`);
    });

    $('#btnNewSession').addEventListener('click', async () => {
      const name = prompt('请输入新场次名称（例如：2027春节佛山画车）：');
      if (!name || !name.trim()) return;
      const prevPartners = { ...getSession().partners };
      const newSess = {
        id: AppDB.uid('sess'),
        name: name.trim(),
        partners: prevPartners,
        bookings: [],
        incomes: [],
        expenses: []
      };
      state.sessions.unshift(newSess);
      state.currentSessionId = newSess.id;
      await persist();
      resetBookingForm();
      renderAll();
      showToast(`已创建新场次「${newSess.name}」`);
    });

    $('#btnRenameSession').addEventListener('click', async () => {
      const sess = getSession();
      const name = prompt('修改当前场次名称：', sess.name);
      if (!name || !name.trim()) return;
      sess.name = name.trim();
      await persist();
      renderSessionSelect();
      showToast('已更新场次名称');
    });

    // 渠道胶囊
    $$('#bfChannelPills .pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        activeChannel = pill.dataset.channel;
        $$('#bfChannelPills .pill').forEach((p) => p.classList.toggle('active', p === pill));
        saveBookingDraft();
      });
    });

    // 日期「待确定」快捷按钮
    $('#btnDateTBD').addEventListener('click', () => {
      $('#bfDate').value = '';
      $('#bfStatus').value = '待确定';
      syncDateTBDButton();
      saveBookingDraft();
    });
    $('#bfDate').addEventListener('change', () => {
      syncDateTBDButton();
      if ($('#bfDate').value && $('#bfStatus').value === '待确定') {
        $('#bfStatus').value = '已预约';
      }
      saveBookingDraft();
    });

    // 预约表单输入实时自动保存草稿
    $('#bookingForm').addEventListener('input', saveBookingDraft);
    $('#bookingForm').addEventListener('change', saveBookingDraft);

    // 聊天记录智能识别面板（含聊天截图 OCR）
    $('#btnToggleChatParser').addEventListener('click', () => {
      const box = $('#chatParserBox');
      box.hidden = !box.hidden;
      if (!box.hidden) $('#chatShotZone').focus();
    });

    async function handleChatScreenshotFile(file) {
      if (!file || !file.type.startsWith('image/')) return;
      try {
        const text = await recognizeChatScreenshot(file);
        if (text) {
          $('#chatParserInput').value = text;
          renderChatPreview();
          showToast('聊天截图识别成功，已提取预约信息！');
        } else {
          showToast('未从截图中识别到文字，请确认截图清晰');
        }
      } catch (_) {}
    }

    const chatShotZone = $('#chatShotZone');
    $('#btnPickChatShot').addEventListener('click', (e) => {
      e.stopPropagation();
      $('#chatShotInput').click();
    });
    chatShotZone.addEventListener('click', () => chatShotZone.focus());
    $('#chatShotThumb').addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target.src) openLightbox(e.target.src);
    });
    $('#chatShotInput').addEventListener('change', async (e) => {
      if (e.target.files && e.target.files[0]) {
        await handleChatScreenshotFile(e.target.files[0]);
      }
      e.target.value = '';
    });
    chatShotZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      chatShotZone.classList.add('dragover');
    });
    chatShotZone.addEventListener('dragleave', () => chatShotZone.classList.remove('dragover'));
    chatShotZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      chatShotZone.classList.remove('dragover');
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        await handleChatScreenshotFile(e.dataTransfer.files[0]);
      }
    });

    function renderChatPreview() {
      const raw = $('#chatParserInput').value.trim();
      const box = $('#chatParserPreview');
      if (!raw) {
        box.hidden = true;
        box.innerHTML = '';
        return;
      }
      const parsed = parseChatToBooking(raw);
      if (!parsed) return;
      const items = [
        parsed.date
          ? `<span>📅 日期：<strong>${escHtml(parsed.date)}</strong></span>`
          : '<span style="color:var(--warning);">⏳ 日期：<strong>待确定（意向）</strong></span>',
        parsed.time ? `<span>⏰ 时间：<strong>${escHtml(parsed.time)}</strong></span>` : '',
        parsed.channel ? `<span>📱 渠道：<strong>${escHtml(parsed.channel)}</strong></span>` : '',
        parsed.customer ? `<span>👤 客户：<strong>${escHtml(parsed.customer)}</strong></span>` : '<span style="color:var(--warning);">👤 客户：未识别（请补充）</span>',
        parsed.requirement ? `<span>🎨 需求：<strong>${escHtml(parsed.requirement)}</strong></span>` : '',
        parsed.price ? `<span>💰 金额：<strong>${escHtml(parsed.price)}</strong></span>` : '',
        parsed.qty > 1 ? `<span>🔢 数量：<strong>${parsed.qty}</strong></span>` : '',
        parsed.note ? `<span>📝 备注：<strong>${escHtml(parsed.note)}</strong></span>` : ''
      ].filter(Boolean);
      box.innerHTML = items.join('');
      box.hidden = false;
    }

    $('#chatParserInput').addEventListener('input', renderChatPreview);
    $('#chatParserInput').addEventListener('paste', () => setTimeout(renderChatPreview, 20));

    $('#btnClearChatParser').addEventListener('click', () => {
      $('#chatParserInput').value = '';
      $('#chatShotThumb').hidden = true;
      $('#chatOcrStatus').textContent = '会自动识别截图里的聊天文字，并提取日期、时间、客户、需求、金额';
      renderChatPreview();
    });

    function fillFormFromParsed(p) {
      $('#bfDate').value = p.date || '';
      syncDateTBDButton();
      $('#bfTime').value = p.time || '';
      if (p.channel) {
        activeChannel = p.channel;
        $$('#bfChannelPills .pill').forEach((pill) => pill.classList.toggle('active', pill.dataset.channel === activeChannel));
      }
      $('#bfCustomer').value = p.customer || '';
      $('#bfRequirement').value = p.requirement || '';
      $('#bfPrice').value = p.price || '';
      $('#bfQty').value = p.qty || 1;
      $('#bfNote').value = p.note || '';
      $('#bfStatus').value = p.status || '已预约';
      saveBookingDraft();
    }

    $('#btnParseToForm').addEventListener('click', () => {
      const raw = $('#chatParserInput').value.trim();
      if (!raw) {
        showToast('请先粘贴聊天截图或文字');
        return;
      }
      const parsed = parseChatToBooking(raw);
      if (!parsed) return;
      fillFormFromParsed(parsed);
      showToast('已识别并填入下方表单，核对后可贴图提交');
      if (!parsed.customer) $('#bfCustomer').focus();
    });

    $('#btnParseAndAdd').addEventListener('click', async () => {
      const raw = $('#chatParserInput').value.trim();
      if (!raw) {
        showToast('请先粘贴聊天截图或文字');
        return;
      }
      const parsed = parseChatToBooking(raw);
      if (!parsed) return;
      if (!parsed.customer) {
        fillFormFromParsed(parsed);
        showToast('未识别到客户昵称，已填入表单请补一下名字');
        $('#bfCustomer').focus();
        return;
      }
      const sess = getSession();
      sess.bookings.push({
        id: AppDB.uid('bk'),
        date: parsed.date || '',
        time: parsed.time || '',
        channel: parsed.channel || '微信',
        customer: parsed.customer,
        requirement: parsed.requirement || '',
        price: parsed.price || '',
        qty: parsed.qty || 1,
        note: parsed.note || '',
        status: parsed.status || (!parsed.date ? '待确定' : '已预约'),
        images: draftBookingImages.slice()
      });
      await persist();
      $('#chatParserInput').value = '';
      $('#chatShotThumb').hidden = true;
      renderChatPreview();
      draftBookingImages = [];
      renderDraftThumbs();
      renderBookings();
      updateNavBadges();
      showToast(`已自动识别并录入：${parsed.customer}`);
    });

    // 参考图上传 / 拖拽 / 粘贴
    const dropzone = $('#bfDropzone');
    $('#btnPickBookingImgs').addEventListener('click', (e) => {
      e.stopPropagation();
      $('#bfImageInput').click();
    });
    dropzone.addEventListener('click', () => dropzone.focus());
    $('#bfImageInput').addEventListener('change', async (e) => {
      await addFilesToDraft(e.target.files);
      e.target.value = '';
    });
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', async (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      await addFilesToDraft(e.dataTransfer.files);
    });

    // 全局监听粘贴：如果焦点在聊天识别区则走「聊天截图识图」，否则收进「参考图」
    document.addEventListener('paste', async (e) => {
      if (activeTab !== 'bookings') return;
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      const imgFiles = [];
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imgFiles.push(f);
        }
      }
      if (imgFiles.length === 0) return;

      const chatBox = $('#chatParserBox');
      const inChatZone = chatBox && !chatBox.hidden && (chatBox.contains(document.activeElement) || chatBox.contains(e.target));
      e.preventDefault();
      if (inChatZone) {
        await handleChatScreenshotFile(imgFiles[0]);
      } else {
        await addFilesToDraft(imgFiles);
      }
    });

    // 草稿缩略图点击放大或删除
    $('#bfThumbs').addEventListener('click', (e) => {
      const delIdx = e.target.dataset.delDraftImg;
      if (delIdx !== undefined) {
        draftBookingImages.splice(Number(delIdx), 1);
        renderDraftThumbs();
        return;
      }
      if (e.target.tagName === 'IMG') {
        openLightbox(e.target.src);
      }
    });

    // 提交预约表单
    $('#bookingForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const sess = getSession();
      const id = $('#bfId').value;
      const record = {
        id: id || AppDB.uid('bk'),
        date: $('#bfDate').value || '',
        time: $('#bfTime').value.trim(),
        channel: activeChannel,
        customer: $('#bfCustomer').value.trim(),
        requirement: $('#bfRequirement').value.trim(),
        price: $('#bfPrice').value.trim(),
        qty: Math.max(1, parseInt($('#bfQty').value, 10) || 1),
        note: $('#bfNote').value.trim(),
        status: $('#bfStatus').value,
        images: draftBookingImages.slice()
      };
      if (!record.customer) return;

      if (id) {
        const idx = sess.bookings.findIndex((b) => b.id === id);
        if (idx >= 0) sess.bookings[idx] = record;
        showToast('预约已更新');
      } else {
        sess.bookings.push(record);
        showToast(`已登记：${record.customer}`);
      }
      await persist();
      clearBookingDraft();
      const keepDate = record.date;
      resetBookingForm();
      $('#bfDate').value = keepDate;
      renderBookings();
      updateNavBadges();
    });

    $('#btnCancelEditBooking').addEventListener('click', resetBookingForm);

    // 预约筛选 + 半小时空档开关
    ['bookingSearch', 'bookingFilterDate', 'bookingFilterChannel', 'bookingFilterStatus'].forEach((id) => {
      $('#' + id).addEventListener('input', renderBookings);
      $('#' + id).addEventListener('change', renderBookings);
    });
    if ($('#chkShowTimeGaps')) {
      $('#chkShowTimeGaps').addEventListener('change', (e) => {
        showTimeGaps = e.target.checked;
        renderBookings();
      });
    }

    // 预约表格内操作（改状态、编辑、删除、补图、点击放大图）
    const rowImgPicker = document.createElement('input');
    rowImgPicker.type = 'file';
    rowImgPicker.accept = 'image/*';
    rowImgPicker.multiple = true;
    rowImgPicker.hidden = true;
    document.body.appendChild(rowImgPicker);
    let pendingRowImgId = null;

    rowImgPicker.addEventListener('change', async (e) => {
      if (!pendingRowImgId) return;
      const sess = getSession();
      const target = sess.bookings.find((b) => b.id === pendingRowImgId);
      if (target) {
        target.images = target.images || [];
        for (const f of e.target.files) {
          if (f.type.startsWith('image/')) {
            target.images.push(await AppDB.compressImage(f));
          }
        }
        await persist();
        renderBookings();
        showToast('参考图已追加');
      }
      pendingRowImgId = null;
      rowImgPicker.value = '';
    });

    $('#bookingGroupsContainer').addEventListener('click', async (e) => {
      const target = e.target;
      if (target.dataset.toggleDate) {
        const key = collapseKeyFor(target.dataset.toggleDate);
        if (collapsedDates.has(key)) collapsedDates.delete(key);
        else collapsedDates.add(key);
        saveCollapsedDates();
        renderBookings();
        return;
      }
      if (target.dataset.fillGapDate) {
        $('#bfId').value = '';
        $('#bfDate').value = target.dataset.fillGapDate;
        syncDateTBDButton();
        $('#bfTime').value = target.dataset.fillGapTime || '';
        $('#bfStatus').value = '已预约';
        saveBookingDraft();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        $('#bfCustomer').focus();
        showToast(`已填入空档 ${target.dataset.fillGapTime}，直接填客户名即可`);
        return;
      }
      if (target.matches('[data-zoom-src]')) {
        openLightbox(target.src);
        return;
      }
      if (target.dataset.addRowImg) {
        pendingRowImgId = target.dataset.addRowImg;
        rowImgPicker.click();
        return;
      }
      if (target.dataset.editBooking) {
        const b = getSession().bookings.find((x) => x.id === target.dataset.editBooking);
        if (!b) return;
        $('#bfId').value = b.id;
        $('#bfDate').value = b.date || '';
        syncDateTBDButton();
        $('#bfTime').value = b.time || '';
        activeChannel = b.channel || '微信';
        $$('#bfChannelPills .pill').forEach((p) => p.classList.toggle('active', p.dataset.channel === activeChannel));
        $('#bfCustomer').value = b.customer || '';
        $('#bfRequirement').value = b.requirement || '';
        $('#bfPrice').value = b.price || '';
        $('#bfQty').value = b.qty || 1;
        $('#bfNote').value = b.note || '';
        $('#bfStatus').value = b.status || '已预约';
        draftBookingImages = (b.images || []).slice();
        renderDraftThumbs();
        $('#bookingFormTitle').textContent = `✏️ 正在编辑预约：${b.customer}`;
        $('#btnSubmitBooking').textContent = '保存修改';
        $('#btnCancelEditBooking').style.display = 'inline-flex';
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      if (target.dataset.delBooking) {
        if (!confirm('确定删除这条预约记录吗？')) return;
        const sess = getSession();
        sess.bookings = sess.bookings.filter((x) => x.id !== target.dataset.delBooking);
        await persist();
        renderBookings();
        updateNavBadges();
        showToast('已删除预约');
      }
    });

    $('#bookingGroupsContainer').addEventListener('change', async (e) => {
      if (e.target.dataset.quickDate) {
        const b = getSession().bookings.find((x) => x.id === e.target.dataset.quickDate);
        if (!b || !e.target.value) return;
        b.date = e.target.value;
        if (b.status === '待确定') b.status = '已预约';
        await persist();
        renderBookings();
        updateNavBadges();
        showToast(`已将「${b.customer}」排入 ${fmtDateCN(b.date)}`);
        return;
      }
      const id = e.target.dataset.bookingStatus;
      if (!id) return;
      const b = getSession().bookings.find((x) => x.id === id);
      if (!b) return;
      b.status = e.target.value;
      await persist();
      renderBookings();
      updateNavBadges();
      showToast(`状态已更新为「${b.status}」`);
    });

    // 表格单元格内直接编辑：点击即改、失焦或回车自动保存
    $('#bookingGroupsContainer').addEventListener('focusin', (e) => {
      if (e.target.matches('.inline-edit') && e.target.textContent.trim() === '—') {
        e.target.textContent = '';
      }
    });

    $('#bookingGroupsContainer').addEventListener('keydown', (e) => {
      if (e.target.matches('.inline-edit') && e.key === 'Enter') {
        e.preventDefault();
        e.target.blur();
      }
    });

    $('#bookingGroupsContainer').addEventListener('focusout', async (e) => {
      if (!e.target.matches('.inline-edit')) return;
      const id = e.target.dataset.inlineId;
      const field = e.target.dataset.inlineField;
      const b = getSession().bookings.find((x) => x.id === id);
      if (!b || !field) return;
      const newVal = e.target.textContent.trim();
      const cleaned = newVal === '—' ? '' : newVal;
      if ((b[field] || '') !== cleaned) {
        b[field] = cleaned;
        await persist();
        if (field === 'time') {
          renderBookings();
          showToast('时间已自动保存并按早晚重新排序');
        } else if (field === 'price') {
          renderBookings();
          showToast('金额已自动保存');
        } else {
          if (!cleaned && field !== 'note') e.target.textContent = '—';
          showToast('已自动保存');
        }
      } else if (!cleaned && field !== 'note') {
        e.target.textContent = '—';
      }
    });

    // 同步已完成预约到营收表
    $('#btnSyncCompletedToIncome').addEventListener('click', async () => {
      const sess = getSession();
      const doneList = sess.bookings.filter((b) => b.status === '已完成');
      if (doneList.length === 0) {
        showToast('当前没有标记为「已完成」的预约');
        return;
      }
      const byDate = new Map();
      doneList.forEach((b) => {
        const d = b.date || todayISO();
        const cur = byDate.get(d) || { orders: 0, amount: 0 };
        cur.orders += Number(b.qty) || 1;
        cur.amount += parsePriceEstimate(b.price) * (Number(b.qty) || 1);
        byDate.set(d, cur);
      });
      if (!confirm(`将把 ${byDate.size} 天的「已完成」预约汇总写入记账营收表，继续吗？`)) return;
      for (const [d, info] of byDate.entries()) {
        sess.incomes.push({
          id: AppDB.uid('inc'),
          date: d,
          summary: '预约表同步营收',
          orders: info.orders,
          amount: Math.round(info.amount * 100) / 100,
          collector: '公账',
          settled: false
        });
      }
      await persist();
      renderAccounting();
      switchTab('accounting');
      showToast('已同步到记账营收表');
    });

    // 打印弹窗
    $('#btnOpenPrintModal').addEventListener('click', () => {
      const sess = getSession();
      $('#pmTitle').value = `${sess.name} · 预约排期单`;
      const dates = Array.from(new Set(sess.bookings.map((b) => b.date).filter(Boolean))).sort();
      const hasTBD = sess.bookings.some((b) => !b.date);
      $('#pmDateScope').innerHTML =
        '<option value="all">全部日期（含待确定意向）</option>' +
        dates.map((d) => `<option value="${escHtml(d)}">仅打印 ${escHtml(fmtDateCN(d))}</option>`).join('') +
        (hasTBD ? '<option value="__TBD__">仅打印 待确定日期（意向预约）</option>' : '');
      $('#printModal').hidden = false;
    });

    $('#btnConfirmPrint').addEventListener('click', () => {
      const scope = $('#pmDateScope').value;
      const prevDateFilter = $('#bookingFilterDate').value;
      if (scope !== 'all') {
        $('#bookingFilterDate').value = scope;
        renderBookings();
      } else {
        $('#bookingFilterDate').value = '';
        renderBookings();
      }

      $('#printSheetTitle').textContent = $('#pmTitle').value.trim() || getSession().name;
      $('#printSheetMeta').textContent = `打印时间：${new Date().toLocaleString('zh-CN')} ｜ 范围：${
        scope === 'all' ? '全部日期' : fmtDateCN(scope)
      }`;

      document.body.classList.toggle('print-hide-price', !$('#pmShowPrice').checked);
      document.body.classList.toggle('print-hide-note', !$('#pmShowNote').checked);
      document.body.classList.toggle('print-exclude-cancelled', $('#pmExcludeCancelled').checked);
      document.body.classList.toggle('print-large-img', $('#pmLargeImg').checked);

      const prevShowGaps = showTimeGaps;
      const wantPrintGaps = $('#pmShowTimeGaps') ? $('#pmShowTimeGaps').checked : true;
      if (wantPrintGaps !== showTimeGaps) {
        showTimeGaps = wantPrintGaps;
        renderBookings();
      }
      document.body.classList.toggle('print-hide-gaps', !wantPrintGaps);

      $('#printModal').hidden = true;
      setTimeout(() => {
        window.print();
        // 打印后恢复原筛选与空档显示设置
        showTimeGaps = prevShowGaps;
        $('#bookingFilterDate').value = prevDateFilter;
        renderBookings();
      }, 80);
    });

    // 导出预约 CSV
    $('#btnExportBookingCSV').addEventListener('click', () => {
      const sess = getSession();
      const header = ['日期', '时间', '渠道', '联系人', '需求内容', '金额', '数量', '备注', '状态', '参考图数量'];
      const rows = sess.bookings
        .slice()
        .sort((a, b) => (a.date || '9999-99-99').localeCompare(b.date || '9999-99-99') || parseTimeSortKey(a.time) - parseTimeSortKey(b.time))
        .map((b) => [b.date || '待确定', b.time, b.channel, b.customer, b.requirement, b.price, b.qty, b.note, b.status, (b.images || []).length]);
      const csv = '\uFEFF' + [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
      downloadFile(`${sess.name}_预约表.csv`, csv, 'text/csv;charset=utf-8');
      showToast('已导出预约 CSV 表格');
    });

    // ==================== 记账与合伙人设置事件 ====================
    $('#settlementBoard').addEventListener('change', (e) => {
      if (e.target.id === 'chkOnlyUnsettled') {
        onlyUnsettledInAccounting = e.target.checked;
        renderAccounting();
      }
    });

    $('#btnConfigPartners').addEventListener('click', () => {
      const p = getSession().partners;
      $('#cfgP1Name').value = p.p1Name;
      $('#cfgP1Ratio').value = p.p1Ratio;
      $('#cfgP2Name').value = p.p2Name;
      $('#cfgP2Ratio').value = p.p2Ratio;
      $('#partnerModal').hidden = false;
    });

    $('#cfgP1Ratio').addEventListener('input', () => {
      const v = Math.max(0, Math.min(100, Number($('#cfgP1Ratio').value) || 0));
      $('#cfgP2Ratio').value = 100 - v;
    });

    $('#btnSavePartners').addEventListener('click', async () => {
      const sess = getSession();
      const oldP1 = sess.partners.p1Name;
      const oldP2 = sess.partners.p2Name;
      const newP1 = $('#cfgP1Name').value.trim() || '合伙人A';
      const newP2 = $('#cfgP2Name').value.trim() || '合伙人B';
      const r1 = Math.max(0, Math.min(100, Number($('#cfgP1Ratio').value) || 0));
      const r2 = Math.max(0, Math.min(100, Number($('#cfgP2Ratio').value) || 0));

      // 同步更新历史记录中的名字
      sess.expenses.forEach((e) => {
        if (e.payer === oldP1) e.payer = newP1;
        else if (e.payer === oldP2) e.payer = newP2;
      });
      sess.incomes.forEach((i) => {
        if (i.collector === oldP1) i.collector = newP1;
        else if (i.collector === oldP2) i.collector = newP2;
      });

      sess.partners = { p1Name: newP1, p1Ratio: r1, p2Name: newP2, p2Ratio: r2 };
      await persist();
      $('#partnerModal').hidden = true;
      renderAll();
      showToast('合伙人分成比例已更新');
    });

    // 营收表单提交
    $('#incomeForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const sess = getSession();
      const id = $('#ifId').value;
      const rec = {
        id: id || AppDB.uid('inc'),
        date: $('#ifDate').value,
        summary: $('#ifSummary').value.trim(),
        orders: parseInt($('#ifOrders').value, 10) || 0,
        amount: parseFloat($('#ifAmount').value) || 0,
        collector: $('#ifCollector').value || '公账',
        settled: $('#ifSettled').value === 'settled'
      };
      if (id) {
        const idx = sess.incomes.findIndex((i) => i.id === id);
        if (idx >= 0) sess.incomes[idx] = rec;
        showToast('营收记录已更新');
      } else {
        sess.incomes.push(rec);
        showToast(`已记入营收 ¥${fmtMoney(rec.amount)}`);
      }
      await persist();
      resetIncomeForm();
      renderAccounting();
    });

    function resetIncomeForm() {
      $('#ifId').value = '';
      $('#ifSummary').value = '';
      $('#ifOrders').value = '';
      $('#ifAmount').value = '';
      $('#ifSettled').value = 'unsettled';
      $('#incomeFormTitle').textContent = '➕ 登记每日营收';
      $('#btnSubmitIncome').textContent = '添加营收';
      $('#btnCancelEditIncome').style.display = 'none';
    }
    $('#btnCancelEditIncome').addEventListener('click', resetIncomeForm);

    $('#incomeTableBody').addEventListener('click', async (e) => {
      const t = e.target;
      const sess = getSession();
      if (t.dataset.toggleIncomeSettled) {
        const item = sess.incomes.find((i) => i.id === t.dataset.toggleIncomeSettled);
        if (item) {
          item.settled = !item.settled;
          await persist();
          renderAccounting();
        }
        return;
      }
      if (t.dataset.editIncome) {
        const item = sess.incomes.find((i) => i.id === t.dataset.editIncome);
        if (!item) return;
        $('#ifId').value = item.id;
        $('#ifDate').value = item.date;
        $('#ifSummary').value = item.summary || '';
        $('#ifOrders').value = item.orders || '';
        $('#ifAmount').value = item.amount;
        $('#ifCollector').value = item.collector || '公账';
        $('#ifSettled').value = item.settled ? 'settled' : 'unsettled';
        $('#incomeFormTitle').textContent = `✏️ 编辑营收：${item.date}`;
        $('#btnSubmitIncome').textContent = '保存';
        $('#btnCancelEditIncome').style.display = 'inline-flex';
        return;
      }
      if (t.dataset.delIncome) {
        if (!confirm('确定删除这笔营收记录吗？')) return;
        sess.incomes = sess.incomes.filter((i) => i.id !== t.dataset.delIncome);
        await persist();
        renderAccounting();
        showToast('已删除营收记录');
      }
    });

    $('#btnExportAccountingCSV').addEventListener('click', () => {
      const sess = getSession();
      const f = computeFinancials();
      const header = ['日期', '业务摘要', '单量', '收入金额', '平均客单价', '收款账户', '状态'];
      const rows = sess.incomes.map((i) => [
        i.date,
        i.summary,
        i.orders || '',
        i.amount,
        i.orders > 0 ? (i.amount / i.orders).toFixed(2) : '',
        i.collector || '公账',
        i.settled ? '已结算' : '未结算'
      ]);
      rows.push([]);
      rows.push(['总收入', f.totalRevenue.toFixed(2), '总成本', f.totalExpense.toFixed(2), '结余净利润', f.netProfit.toFixed(2), '']);
      rows.push([`${f.p1Name}分成(${f.p1Ratio}%)`, f.p1Share.toFixed(2), `${f.p1Name}未结垫付`, f.p1UnsettledAdv.toFixed(2), `${f.p1Name}最终实结`, f.p1NetDue.toFixed(2), '']);
      rows.push([`${f.p2Name}分成(${f.p2Ratio}%)`, f.p2Share.toFixed(2), `${f.p2Name}未结垫付`, f.p2UnsettledAdv.toFixed(2), `${f.p2Name}最终实结`, f.p2NetDue.toFixed(2), '']);
      const csv = '\uFEFF' + [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
      downloadFile(`${sess.name}_记账报表.csv`, csv, 'text/csv;charset=utf-8');
      showToast('已导出财务报表 CSV');
    });

    // ==================== 垫付明细事件 ====================
    $('#expenseForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const sess = getSession();
      const id = $('#efId').value;
      const rec = {
        id: id || AppDB.uid('exp'),
        date: $('#efDate').value,
        payer: $('#efPayer').value,
        category: $('#efCategory').value,
        item: $('#efItem').value.trim(),
        amount: parseFloat($('#efAmount').value) || 0,
        status: $('#efStatus').value
      };
      if (!rec.item) return;
      if (id) {
        const idx = sess.expenses.findIndex((x) => x.id === id);
        if (idx >= 0) sess.expenses[idx] = rec;
        showToast('支出记录已更新');
      } else {
        sess.expenses.push(rec);
        showToast(`已记账：${rec.item} ¥${fmtMoney(rec.amount)}`);
      }
      await persist();
      resetExpenseForm();
      renderExpenses();
      renderAccounting();
      updateNavBadges();
    });

    function resetExpenseForm() {
      $('#efId').value = '';
      $('#efItem').value = '';
      $('#efAmount').value = '';
      $('#expenseFormTitle').textContent = '➕ 记一笔垫付 / 支出';
      $('#btnSubmitExpense').textContent = '添加支出';
      $('#btnCancelEditExpense').style.display = 'none';
    }
    $('#btnCancelEditExpense').addEventListener('click', resetExpenseForm);

    ['expenseSearch', 'expenseFilterPayer', 'expenseFilterCategory', 'expenseFilterMonth', 'expenseFilterStatus'].forEach((id) => {
      $('#' + id).addEventListener('input', renderExpenses);
      $('#' + id).addEventListener('change', renderExpenses);
    });

    $('#expenseTableBody').addEventListener('change', async (e) => {
      const id = e.target.dataset.expenseStatus;
      if (!id) return;
      const item = getSession().expenses.find((x) => x.id === id);
      if (!item) return;
      item.status = e.target.value;
      await persist();
      renderExpenses();
      renderAccounting();
    });

    $('#expenseTableBody').addEventListener('click', async (e) => {
      const t = e.target;
      const sess = getSession();
      if (t.dataset.editExpense) {
        const item = sess.expenses.find((x) => x.id === t.dataset.editExpense);
        if (!item) return;
        $('#efId').value = item.id;
        $('#efDate').value = item.date;
        $('#efPayer').value = item.payer;
        $('#efCategory').value = item.category;
        $('#efItem').value = item.item;
        $('#efAmount').value = item.amount;
        $('#efStatus').value = item.status;
        $('#expenseFormTitle').textContent = `✏️ 编辑支出：${item.item}`;
        $('#btnSubmitExpense').textContent = '保存';
        $('#btnCancelEditExpense').style.display = 'inline-flex';
        return;
      }
      if (t.dataset.delExpense) {
        if (!confirm('确定删除这笔垫付明细吗？')) return;
        sess.expenses = sess.expenses.filter((x) => x.id !== t.dataset.delExpense);
        await persist();
        renderExpenses();
        renderAccounting();
        updateNavBadges();
        showToast('已删除支出记录');
      }
    });

    $('#btnBatchMarkSettled').addEventListener('click', async () => {
      const sess = getSession();
      const fPayer = $('#expenseFilterPayer').value;
      const fMonth = $('#expenseFilterMonth').value;
      const targets = sess.expenses.filter(
        (e) => e.status === '未结算' && (!fPayer || e.payer === fPayer) && (!fMonth || (e.date || '').startsWith(fMonth))
      );
      if (targets.length === 0) {
        showToast('当前筛选下没有「未结算」记录');
        return;
      }
      if (!confirm(`确定将当前筛选的 ${targets.length} 笔未结算垫付全部标记为「已结算」吗？`)) return;
      targets.forEach((t) => (t.status = '已结算'));
      await persist();
      renderExpenses();
      renderAccounting();
      showToast(`已批量结清 ${targets.length} 笔垫付`);
    });

    $('#btnExportExpenseCSV').addEventListener('click', () => {
      const sess = getSession();
      const header = ['日期', '垫付人', '分类', '项目', '金额', '结算状态'];
      const rows = sess.expenses
        .slice()
        .sort((a, b) => (a.date || '').localeCompare(b.date || ''))
        .map((e) => [e.date, e.payer, e.category, e.item, e.amount, e.status]);
      const csv = '\uFEFF' + [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
      downloadFile(`${sess.name}_垫付明细.csv`, csv, 'text/csv;charset=utf-8');
      showToast('已导出垫付明细 CSV');
    });

    // ==================== 云端同步设置弹窗 ====================
    function toggleSyncProviderFields() {
      const provEl = $('#syncProvider');
      if (!provEl) return;
      const prov = provEl.value;
      if ($('#syncGistFields')) $('#syncGistFields').style.display = prov === 'gist' ? 'flex' : 'none';
      if ($('#syncSupabaseFields')) $('#syncSupabaseFields').style.display = prov === 'supabase' ? 'flex' : 'none';
    }
    if ($('#syncProvider')) $('#syncProvider').addEventListener('change', toggleSyncProviderFields);

    function refreshSyncModalUI() {
      const cfg = AppDB.getSyncConfig();
      const defaultGist = AppDB.DEFAULT_GIST_ID && !AppDB.DEFAULT_GIST_ID.startsWith('__') ? AppDB.DEFAULT_GIST_ID : '';
      if ($('#syncProvider')) $('#syncProvider').value = cfg && cfg.provider === 'supabase' ? 'supabase' : 'gist';
      toggleSyncProviderFields();

      if ($('#syncGistId')) $('#syncGistId').value = cfg && cfg.provider === 'gist' ? cfg.gistId : defaultGist;
      if ($('#syncGistToken')) $('#syncGistToken').value = cfg && cfg.provider === 'gist' ? cfg.token : '';
      if ($('#syncUrl')) $('#syncUrl').value = cfg && cfg.provider === 'supabase' ? cfg.url : '';
      if ($('#syncKey')) $('#syncKey').value = cfg && cfg.provider === 'supabase' ? cfg.key : '';
      if ($('#syncRoom')) $('#syncRoom').value = cfg && cfg.provider === 'supabase' ? cfg.room : 'xieche-2027';

      if ($('#btnDisconnectSync')) $('#btnDisconnectSync').style.display = cfg ? 'inline-flex' : 'none';
      if ($('#btnForcePush')) $('#btnForcePush').style.display = cfg ? 'inline-flex' : 'none';
      if ($('#btnForcePull')) $('#btnForcePull').style.display = cfg ? 'inline-flex' : 'none';
      if ($('#btnCopyPairLink')) $('#btnCopyPairLink').style.display = cfg ? 'inline-flex' : 'none';
      if ($('#syncStatusDetail')) {
        $('#syncStatusDetail').textContent = cfg
          ? `当前已连接云端（${cfg.provider === 'gist' ? 'GitHub 私密账本' : 'Supabase 房间 ' + cfg.room}），电脑/手机/平板联网自动实时同步`
          : '当前状态：仅本地保存（未连接云端）';
      }
    }

    if ($('#btnOpenSyncModal')) {
      $('#btnOpenSyncModal').addEventListener('click', () => {
        refreshSyncModalUI();
        $('#syncModal').hidden = false;
      });
    }

    if ($('#btnCopySyncSQL')) {
      $('#btnCopySyncSQL').addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(AppDB.SUPABASE_SETUP_SQL);
          showToast('已复制建表 SQL，去 Supabase SQL Editor 粘贴运行即可');
        } catch (_) {
          prompt('请复制以下 SQL：', AppDB.SUPABASE_SETUP_SQL);
        }
      });
    }

    if ($('#btnSaveSyncConfig')) {
      $('#btnSaveSyncConfig').addEventListener('click', async () => {
        const prov = $('#syncProvider') ? $('#syncProvider').value : 'gist';
        if (prov === 'gist') {
          const gistId = $('#syncGistId').value.trim();
          const token = $('#syncGistToken').value.trim();
          if (!gistId || !token) {
            showToast('请填入云端账本 ID 和同步专用口令');
            return;
          }
          AppDB.saveSyncConfig({ provider: 'gist', gistId, token });
        } else {
          const url = $('#syncUrl').value.trim();
          const key = $('#syncKey').value.trim();
          const room = $('#syncRoom').value.trim();
          if (!url || !key || !room) {
            showToast('请填完整 URL、Anon Key 和房间号');
            return;
          }
          AppDB.saveSyncConfig({ provider: 'supabase', url, key, room });
        }
        const ok = await pullFromCloud(false);
        refreshSyncModalUI();
        if (ok) {
          showToast('☁️ 云端同步已开启！点「📱 复制手机一键配对链接」发到手机即可同步');
        }
      });
    }

    if ($('#btnForcePush')) {
      $('#btnForcePush').addEventListener('click', async () => {
        await pushToCloudNow(true);
      });
    }

    if ($('#btnForcePull')) {
      $('#btnForcePull').addEventListener('click', async () => {
        await pullFromCloud(false, true);
      });
    }

    if ($('#btnCopyPairLink')) {
      $('#btnCopyPairLink').addEventListener('click', async () => {
        const cfg = AppDB.getSyncConfig();
        if (!cfg) return;
        const isLocal =
          window.location.protocol === 'file:' ||
          window.location.hostname === '127.0.0.1' ||
          window.location.hostname === 'localhost';
        const base = isLocal
          ? 'https://2366239836-maker.github.io/xieche-workbench/'
          : window.location.origin + window.location.pathname;
        const pairUrl = base + AppDB.encodePairingHash(cfg);
        try {
          await navigator.clipboard.writeText(pairUrl);
          showToast('已复制公网配对链接！发到微信/Safari打开即可同步');
        } catch (_) {
          prompt('复制此链接发到手机或平板打开：', pairUrl);
        }
      });
    }

    if ($('#btnDisconnectSync')) {
      $('#btnDisconnectSync').addEventListener('click', () => {
        if (!confirm('断开后将仅在本地浏览器保存，云端数据不会被删除。确定断开吗？')) return;
        AppDB.saveSyncConfig(null);
        updateCloudPill('☁️ 云端同步', false);
        refreshSyncModalUI();
        showToast('已断开云端同步');
      });
    }

    // ==================== 备份与恢复 ====================
    $('#btnExportBackup').addEventListener('click', () => {
      const json = JSON.stringify(state, null, 2);
      downloadFile(`写车绘车工作台备份_${todayISO()}.json`, json, 'application/json');
      showToast('已导出完整数据备份（含图片）');
    });

    $('#btnImportBackup').addEventListener('click', () => $('#importBackupInput').click());
    $('#importBackupInput').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!parsed || !Array.isArray(parsed.sessions)) throw new Error('格式无效');
        if (!confirm('导入备份将覆盖当前全部场次数据，确定继续吗？')) return;
        state = parsed;
        state.updatedAt = Date.now();
        await AppDB.saveState(state);
        renderAll();
        if (AppDB.getSyncConfig()) {
          await pushToCloudNow(true);
        } else {
          showToast('备份已恢复到本机（如需同步手机，请先点右上角连接云端同步）');
        }
      } catch (_) {
        alert('备份文件格式不正确，请选择本工作台导出的 JSON 文件。');
      }
      e.target.value = '';
    });

    // ==================== 通用弹窗关闭 ====================
    $$('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.close;
        $('#' + id).hidden = true;
      });
    });

    $$('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) bd.hidden = true;
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        $$('.modal-backdrop').forEach((bd) => (bd.hidden = true));
      }
    });
  }

  function openLightbox(src) {
    $('#lightboxImg').src = src;
    $('#lightboxModal').hidden = false;
  }

  // ==================== 启动 ====================
  async function init() {
    const importedCfg = AppDB.tryImportPairingHash();
    state = await AppDB.loadState();
    $('#bfDate').value = todayISO();
    $('#ifDate').value = todayISO();
    $('#efDate').value = todayISO();
    restoreBookingDraft();
    bindEvents();
    renderAll();
    updateSaveIndicator(false);

    if (AppDB.getSyncConfig()) {
      updateCloudPill('☁️ 连接中...', true);
      // 如果是通过配对链接首次打开，强制从云端拉取最新数据
      await pullFromCloud(!importedCfg, !!importedCfg);
      if (importedCfg) {
        showToast('📱 已自动配对云端账本并完成同步！');
      }
    }

    // 每 15 秒自动静默拉取其他设备的新改动；切回前台时立即同步
    setInterval(() => {
      if (!document.hidden && AppDB.getSyncConfig()) {
        pullFromCloud(true);
      }
    }, 15000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && AppDB.getSyncConfig()) {
        pullFromCloud(true);
      }
    });
  }

  init();
})();
