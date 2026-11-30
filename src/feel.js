// 写作手感：中西文显示间距、选区查找的纯计算、表格多格粘贴。
// 间距只存在于编辑区 DOM。取值前先摘掉，源码里不出现空隙字符。
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof root !== 'undefined') root.Feel = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const CJK = /[\u3400-\u9fff\u3040-\u30ff\uf900-\ufaff]/;
  const LATIN = /[A-Za-z0-9]/;

  function isCjk(ch) { return !!ch && CJK.test(ch); }
  function isLatin(ch) { return !!ch && LATIN.test(ch); }

  // 返回需要插入空隙的下标（插在该字符前面）。已有空白则不加。
  function gapPositions(text) {
    const pos = [];
    if (!text) return pos;
    for (let i = 1; i < text.length; i++) {
      const a = text[i - 1];
      const b = text[i];
      if ((isCjk(a) && isLatin(b)) || (isLatin(a) && isCjk(b))) pos.push(i);
    }
    return pos;
  }

  function normalizeGrid(rows) {
    if (!rows || !rows.length) return null;
    const cleaned = rows.filter((row, i) => {
      if (!row || !row.length) return false;
      if (i === rows.length - 1 && row.every(cell => cell === '')) return false;
      return true;
    });
    if (!cleaned.length) return null;
    const width = cleaned.reduce((m, row) => Math.max(m, row.length), 0);
    if (width < 1) return null;
    if (cleaned.length === 1 && width === 1) return null;
    return cleaned;
  }

  // 电子表格的纯文本。没有制表符就不当成格子（普通换行仍走编辑器自己的粘贴）。
  function parseTsvGrid(text) {
    if (!text || text.indexOf('\t') === -1) return null;
    let t = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (t.charAt(t.length - 1) === '\n') t = t.slice(0, -1);
    return normalizeGrid(t.split('\n').map(line => line.split('\t')));
  }

  function parseHtmlGrid(html) {
    if (!html || html.toLowerCase().indexOf('<table') === -1) return null;
    if (typeof DOMParser === 'undefined') return null;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const table = doc.querySelector('table');
    if (!table || !table.rows) return null;
    const rows = [];
    for (let r = 0; r < table.rows.length; r++) {
      const cells = [];
      const row = table.rows[r];
      for (let c = 0; c < row.cells.length; c++) {
        cells.push((row.cells[c].innerText || '').replace(/\u00a0/g, ' ').replace(/\r?\n/g, ' '));
      }
      rows.push(cells);
    }
    return normalizeGrid(rows);
  }

  function parsePasteGrid(html, text) {
    return parseHtmlGrid(html) || parseTsvGrid(text);
  }

  // 在 text[from, to) 里找 queryLower，返回原文中的 [start, end)。
  function clipMatches(text, from, to, queryLower) {
    if (!text || !queryLower) return [];
    const start = Math.max(0, from || 0);
    const end = Math.min(text.length, to == null ? text.length : to);
    if (end <= start) return [];
    const slice = text.slice(start, end).toLowerCase();
    const out = [];
    let i = 0;
    let idx;
    while ((idx = slice.indexOf(queryLower, i)) !== -1) {
      out.push([start + idx, start + idx + queryLower.length]);
      i = idx + queryLower.length;
    }
    return out;
  }

  function selectionQualifies(range) {
    if (!range || range.collapsed) return false;
    const text = range.toString();
    if (text.length >= 40) return true;
    if (text.indexOf('\n') !== -1) return true;
    const blockOf = (node) => {
      const el = node && (node.nodeType === 1 ? node : node.parentElement);
      return el && el.closest ? el.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, table, div') : null;
    };
    const a = blockOf(range.startContainer);
    const b = blockOf(range.endContainer);
    return !!(a && b && a !== b);
  }

  const SKIP_SELECTOR = 'pre, code, .vditor-wysiwyg__preview, .vditor-ir__preview, mjx-container, .katex, .mp-cjk-gap';

  function skipped(node, root) {
    let p = node.parentElement;
    while (p && p !== root) {
      if (p.matches && p.matches(SKIP_SELECTOR)) return true;
      p = p.parentElement;
    }
    return false;
  }

  function removeGaps(rootEl) {
    if (!rootEl || !rootEl.querySelectorAll) return;
    rootEl.querySelectorAll('.mp-cjk-gap').forEach(g => g.remove());
  }

  function applyGaps(rootEl) {
    if (!rootEl || typeof document === 'undefined') return;
    const nodes = [];
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.nodeValue || skipped(n, rootEl)) return NodeFilter.FILTER_REJECT;
        return gapPositions(n.nodeValue).length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    let n;
    while ((n = walker.nextNode())) nodes.push(n);
    const sel = document.getSelection && document.getSelection();
    nodes.forEach(tn => {
      const text = tn.nodeValue;
      const pos = gapPositions(text);
      if (!pos.length || !tn.parentNode) return;
      const caretHere = !!(sel && sel.rangeCount && sel.isCollapsed && sel.anchorNode === tn);
      const caretOff = caretHere ? sel.anchorOffset : -1;
      const parts = [];
      const frag = document.createDocumentFragment();
      let cur = 0;
      const pushText = (value) => {
        if (!value) return;
        const node = document.createTextNode(value);
        parts.push(node);
        frag.appendChild(node);
      };
      pos.forEach(i => {
        pushText(text.slice(cur, i));
        const gap = document.createElement('span');
        gap.className = 'mp-cjk-gap';
        gap.setAttribute('contenteditable', 'false');
        gap.setAttribute('aria-hidden', 'true');
        frag.appendChild(gap);
        cur = i;
      });
      pushText(text.slice(cur));
      tn.parentNode.replaceChild(frag, tn);
      if (!caretHere || !sel) return;
      let left = caretOff;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (left <= part.nodeValue.length) {
          const range = document.createRange();
          range.setStart(part, left);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          break;
        }
        left -= part.nodeValue.length;
      }
    });
  }

  // 停手之后再合并文本、补空隙，避免按键过程中把光标拆乱。
  const gapTimers = new WeakMap();
  let composing = false;

  function scheduleGaps(rootEl) {
    if (!rootEl) return;
    const prev = gapTimers.get(rootEl);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      gapTimers.delete(rootEl);
      if (composing) return;
      // 空文本节点会被 normalize 删掉，不能拿它当光标锚点。
      // 先合并被空隙拆开的文字，浏览器会自己把光标挪到合并后的位置，再按这个位置切开。
      removeGaps(rootEl);
      if (rootEl.normalize) rootEl.normalize();
      applyGaps(rootEl);
    }, 900);
    gapTimers.set(rootEl, timer);
  }

  function withGapsRemoved(rootEl, fn) {
    if (!rootEl) return fn();
    const gaps = Array.prototype.slice.call(rootEl.querySelectorAll('.mp-cjk-gap'));
    const saved = gaps.map(g => {
      const anchor = document.createTextNode('');
      if (g.parentNode) g.parentNode.replaceChild(anchor, g);
      return { anchor, gap: g };
    });
    try {
      return fn();
    } finally {
      saved.forEach(({ anchor, gap }) => {
        if (anchor.parentNode) anchor.parentNode.replaceChild(gap, anchor);
      });
    }
  }

  function measureSelection(rootEl, range, acceptNode) {
    if (!rootEl || !range || typeof document === 'undefined') return null;
    let acc = 0;
    let start = null;
    let end = null;
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, { acceptNode });
    let n;
    while ((n = walker.nextNode())) {
      const text = n.nodeValue || '';
      const nodeRange = document.createRange();
      try {
        nodeRange.setStart(n, 0);
        nodeRange.setEnd(n, text.length);
      } catch (err) {
        acc += text.length;
        continue;
      }
      const endsBefore = range.compareBoundaryPoints(Range.END_TO_START, nodeRange) <= 0;
      const startsAfter = range.compareBoundaryPoints(Range.START_TO_END, nodeRange) >= 0;
      if (!endsBefore && !startsAfter) {
        let ls = 0;
        let le = text.length;
        if (range.startContainer === n) ls = Math.max(0, Math.min(range.startOffset, text.length));
        if (range.endContainer === n) le = Math.max(0, Math.min(range.endOffset, text.length));
        if (le < ls) le = ls;
        if (start == null) start = acc + ls;
        end = acc + le;
      }
      acc += text.length;
    }
    if (start == null || end == null || end <= start) return null;
    return { start, end };
  }

  function setCellText(cell, text) {
    const value = String(text || '').replace(/\r?\n/g, ' ');
    cell.textContent = value.length ? value : ' ';
  }

  function ensureTableSize(table, rowsNeeded, colsNeeded) {
    const firstRow = table.rows[0];
    if (!firstRow) return;
    let body = table.tBodies && table.tBodies[0];
    while (table.rows.length < rowsNeeded) {
      if (!body) {
        body = document.createElement('tbody');
        table.appendChild(body);
      }
      const sample = table.rows[table.rows.length - 1];
      const tr = document.createElement('tr');
      for (let i = 0; i < sample.cells.length; i++) {
        const td = document.createElement('td');
        const align = sample.cells[i].getAttribute('align');
        if (align) td.setAttribute('align', align);
        td.textContent = ' ';
        tr.appendChild(td);
      }
      body.appendChild(tr);
    }
    for (let r = 0; r < table.rows.length; r++) {
      const row = table.rows[r];
      const tag = (row.cells[0] && row.cells[0].tagName === 'TH') ? 'th' : 'td';
      const align = row.cells[row.cells.length - 1] && row.cells[row.cells.length - 1].getAttribute('align');
      while (row.cells.length < colsNeeded) {
        const cell = document.createElement(tag);
        if (align) cell.setAttribute('align', align);
        cell.textContent = ' ';
        row.appendChild(cell);
      }
    }
  }

  function handleTablePaste(event, rootEl, hooks) {
    const sel = document.getSelection();
    if (!sel || !sel.rangeCount) return false;
    const node = sel.anchorNode;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    const cell = el && el.closest ? el.closest('td, th') : null;
    if (!cell || !rootEl.contains(cell)) return false;
    const data = event.clipboardData;
    if (!data) return false;
    if (data.files && data.files.length) return false;
    const grid = parsePasteGrid(data.getData('text/html'), data.getData('text/plain'));
    if (!grid) return false;
    const table = cell.closest('table');
    if (!table) return false;
    const startRow = cell.parentElement.rowIndex;
    const startCol = cell.cellIndex;
    const width = grid.reduce((m, row) => Math.max(m, row.length), 0);
    removeGaps(rootEl);
    ensureTableSize(table, startRow + grid.length, startCol + width);
    let last = cell;
    for (let r = 0; r < grid.length; r++) {
      for (let c = 0; c < grid[r].length; c++) {
        const target = table.rows[startRow + r] && table.rows[startRow + r].cells[startCol + c];
        if (!target) continue;
        setCellText(target, grid[r][c]);
        last = target;
      }
    }
    const range = document.createRange();
    range.selectNodeContents(last);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    if (hooks && hooks.onUserChange) hooks.onUserChange();
    rootEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
    scheduleGaps(rootEl);
    return true;
  }

  function installEditor(rootEl, hooks) {
    if (!rootEl || rootEl.dataset.feelInstalled === '1') return;
    rootEl.dataset.feelInstalled = '1';
    const stripSoon = (e) => {
      if (composing || (e && (e.isComposing || (e.inputType || '').indexOf('Composition') !== -1))) return;
      removeGaps(rootEl);
      scheduleGaps(rootEl);
    };
    rootEl.addEventListener('keydown', stripSoon, true);
    rootEl.addEventListener('beforeinput', stripSoon, true);
    rootEl.addEventListener('compositionstart', () => { composing = true; }, true);
    rootEl.addEventListener('compositionend', () => { composing = false; scheduleGaps(rootEl); }, true);
    rootEl.addEventListener('paste', (e) => {
      if (handleTablePaste(e, rootEl, hooks || {})) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);
    rootEl.addEventListener('copy', () => {
      // 复制发生在捕获阶段之后，先摘掉空隙，复制到的才是正文。停一会儿再画回去。
      removeGaps(rootEl);
      scheduleGaps(rootEl);
    }, true);
    rootEl.addEventListener('cut', () => { removeGaps(rootEl); scheduleGaps(rootEl); }, true);
    installLinkPreview();
  }

  function describeLink(href, doc) {
    if (!href || /^\s*javascript:/i.test(href)) return null;
    if (/^mailto:/i.test(href)) {
      const addr = href.replace(/^mailto:/i, '');
      return { kind: '邮件', title: addr, detail: href };
    }
    if (href.charAt(0) === '#') {
      const id = decodeURIComponent(href.slice(1));
      let title = id;
      if (doc && doc.getElementById) {
        const el = doc.getElementById(id);
        if (el && el.textContent) title = el.textContent.trim() || id;
      }
      return { kind: '标题', title: title, detail: '这篇文档里的标题' };
    }
    const isImg = /\.(png|jpe?g|gif|webp|svg|bmp|avif)(\?|#|$)/i.test(href);
    const isMd = /\.(md|markdown)(\?|#|$)/i.test(href);
    if (/^https?:\/\//i.test(href)) {
      let host = href;
      try { host = new URL(href).host || href; } catch (err) { /* 非法地址就原样显示 */ }
      return { kind: isImg ? '图片' : '网页', title: host, detail: href };
    }
    const name = decodeURIComponent((href.split('?')[0].split('#')[0].split('/').pop()) || href);
    const kind = isImg ? '图片' : isMd ? 'Markdown' : (/\/$/.test(href) ? '文件夹' : '文件');
    return { kind, title: name, detail: href };
  }

  let previewTimer = null;
  let previewEl = null;
  let previewInstalled = false;

  function hideLinkPreview() {
    if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
    if (previewEl) previewEl.classList.add('hidden');
  }

  function placePreview(anchor, info) {
    if (!previewEl) {
      previewEl = document.createElement('div');
      previewEl.id = 'mp-link-preview';
      previewEl.className = 'hidden';
      previewEl.setAttribute('aria-hidden', 'true');
      document.body.appendChild(previewEl);
    }
    previewEl.innerHTML = '<div class="mp-link-kind"></div><div class="mp-link-title"></div><div class="mp-link-detail"></div>';
    previewEl.querySelector('.mp-link-kind').textContent = info.kind;
    previewEl.querySelector('.mp-link-title').textContent = info.title;
    previewEl.querySelector('.mp-link-detail').textContent = info.detail;
    previewEl.classList.remove('hidden');
    const rect = anchor.getBoundingClientRect();
    const card = previewEl.getBoundingClientRect();
    let left = rect.left;
    let top = rect.bottom + 6;
    if (left + card.width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - card.width - 8);
    if (top + card.height > window.innerHeight - 8) top = Math.max(8, rect.top - card.height - 6);
    previewEl.style.left = left + 'px';
    previewEl.style.top = top + 'px';
  }

  function installLinkPreview() {
    if (previewInstalled || typeof document === 'undefined') return;
    previewInstalled = true;
    document.addEventListener('mouseover', (e) => {
      const anchor = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      const editor = anchor && anchor.closest('.vditor-wysiwyg, .vditor-ir');
      if (!anchor || !editor || anchor.closest('.vditor-toolbar')) {
        hideLinkPreview();
        return;
      }
      const info = describeLink(anchor.getAttribute('href'), document);
      if (!info) { hideLinkPreview(); return; }
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = setTimeout(() => {
        previewTimer = null;
        if (!anchor.isConnected) return;
        placePreview(anchor, info);
      }, 280);
    });
    document.addEventListener('mouseout', (e) => {
      const anchor = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!anchor) return;
      hideLinkPreview();
    });
    document.addEventListener('scroll', hideLinkPreview, true);
    window.addEventListener('blur', hideLinkPreview);
  }


  // ── JSON 报错翻译成大白话（纯函数，Node 下也能 require 测试）──
  // V8 各版本的 JSON.parse 报错写法不同（有的带 "at position N"，有的带 "(line L column C)"，
  // 新版甚至只给一小段原文片段），这里统一反算出行列，并按报错类型给出人话原因。
  function jsonPosToLineCol(raw, pos) {
    pos = Math.max(0, Math.min(pos, raw.length));
    let line = 1, lastNL = -1;
    for (let i = 0; i < pos; i++) if (raw.charCodeAt(i) === 10) { line++; lastNL = i; }
    return { pos, line, col: pos - lastNL };
  }
  function prevNonSpaceIndex(raw, pos) {
    let i = Math.min(pos, raw.length) - 1;
    while (i >= 0 && /\s/.test(raw[i])) i--;
    return i;
  }
  // 从报错信息里找出错位置（字符偏移，0 起）。找不到返回 -1。
  function locateJsonErrorPos(raw, message) {
    let m = /position (\d+)/.exec(message);
    if (m) return parseInt(m[1], 10);
    m = /line (\d+) column (\d+)/.exec(message);
    if (m) {
      const L = parseInt(m[1], 10), C = parseInt(m[2], 10);
      let idx = 0, line = 1;
      while (line < L) { const nl = raw.indexOf('\n', idx); if (nl < 0) return -1; idx = nl + 1; line++; }
      return Math.min(raw.length, idx + C - 1);
    }
    if (/Unexpected end of JSON input/i.test(message)) return raw.length;
    // 新版 V8：Unexpected token 'X', ..."片段" is not valid JSON —— 用片段反查位置
    m = /Unexpected token '([\s\S])',\s*(\.\.\.)?"([\s\S]*?)"(\.\.\.)?\s+is not valid JSON/.exec(message);
    if (m) {
      const token = m[1], truncated = !!m[2], snippet = m[3];
      const at = raw.indexOf(snippet);
      if (at >= 0) {
        // 片段取的是出错位置前 10 个字符起，所以被截断过的片段里，出错字符在第 10 位
        let off = truncated ? Math.min(10, snippet.length - 1) : snippet.indexOf(token);
        if (off < 0 || snippet[off] !== token) off = snippet.indexOf(token);
        if (off >= 0) return at + off;
        return at;
      }
    }
    return -1;
  }
  function explainJsonError(raw, message) {
    raw = String(raw == null ? '' : raw);
    message = String(message == null ? '' : message);
    const hintAll = '常见原因：最后一项后面多了逗号、两项之间少了逗号、文字少了引号、括号没有成对、内容没写完。';
    let pos = locateJsonErrorPos(raw, message);
    const tokenM = /Unexpected token '?([^'\s,]|')'?/.exec(message) || /Unexpected token (\S)/.exec(message);
    const token = tokenM ? tokenM[1] : '';
    let reason = '', kind = 'unknown', known = true;
    const at = pos >= 0 ? raw[pos] : '';
    const prevIdx = pos >= 0 ? prevNonSpaceIndex(raw, pos) : -1;
    const prevCh = prevIdx >= 0 ? raw[prevIdx] : '';

    if (/Unexpected end of JSON input/i.test(message) || (pos >= raw.length && pos >= 0 && /after property value|after array element/.test(message))) {
      kind = 'incomplete';
      reason = raw.trim() ? '内容没写完，结尾可能少了 } 或 ]' : '文件里还没有内容';
      if (raw.trim()) pos = raw.length;
    } else if (/Expected double-quoted property name/.test(message)) {
      if (at === '}' || at === ',' || prevCh === ',') {
        kind = 'trailing-comma';
        reason = '这里多了一个逗号：最后一项后面不需要逗号';
        if (prevCh === ',') pos = prevIdx;
      } else if (at === "'") {
        kind = 'single-quote'; reason = '属性名要用英文双引号 " 包起来，不能用单引号';
      } else {
        kind = 'quote'; reason = '属性名需要用英文双引号包起来，比如 "name"';
      }
    } else if (/Expected property name or '\}'/.test(message)) {
      kind = at === "'" ? 'single-quote' : 'quote';
      reason = at === "'" ? '属性名要用英文双引号 " 包起来，不能用单引号' : '属性名需要用英文双引号包起来，比如 "name"';
    } else if (/Expected ',' or '[\]\}]' after (property value|array element)/.test(message)) {
      kind = 'missing-comma';
      reason = '上一项的末尾少了英文逗号 ,（或括号没有成对）';
      if (prevIdx >= 0) pos = prevIdx + 1;
    } else if (/Expected ':' after property name/.test(message)) {
      kind = 'missing-colon'; reason = '属性名后面少了英文冒号 :';
    } else if (/Unterminated string/.test(message)) {
      kind = 'quote'; reason = '有一段文字少了结尾的英文双引号 "';
    } else if (/Unexpected non-whitespace character after JSON/.test(message)) {
      kind = 'extra'; reason = '前面已经是完整的内容了，后面多出一段，请删掉（常见：多写了一个 } 或 ]）';
    } else if (/Bad control character|Bad escaped character/.test(message)) {
      kind = 'control'; reason = '文字里有没处理好的换行或特殊符号，请改成 \\n 或删掉';
    } else if (/Unexpected number/.test(message)) {
      kind = 'number'; reason = '数字写法不对（比如以 0 开头，或数字之间缺了逗号）';
    } else if (/Unexpected string/.test(message)) {
      kind = 'missing-comma'; reason = '这里少了逗号，或多了一段文字';
      if (prevIdx >= 0 && /[}\]"\d el]/.test(prevCh)) pos = prevIdx + 1;
    } else if (/Unexpected token/.test(message) || /is not valid JSON/.test(message)) {
      if (token === "'") { kind = 'single-quote'; reason = '文字要用英文双引号 " 包起来，不能用单引号'; }
      else if ((token === ']' || token === '}') && prevCh === ',') {
        kind = 'trailing-comma'; reason = '这里多了一个逗号：最后一项后面不需要逗号'; pos = prevIdx;
      } else if (token === ']' || token === '}') { kind = 'bracket'; reason = '括号位置不对，可能多了一个 ' + token + ' 或少了一个与之配对的括号'; }
      else if (token && token.charCodeAt(0) > 127) { kind = 'fullwidth'; reason = '这里有中文标点或全角符号「' + token + '」，请换成英文的'; }
      else if (token) { kind = 'token'; reason = '这里出现了不该有的字符「' + token + '」，可能是少了引号，或内容本身不是 JSON'; }
      else { kind = 'notjson'; reason = '内容不是有效的 JSON，请检查开头和结尾的括号'; }
    } else {
      known = false; kind = 'unknown'; reason = '请检查括号、逗号和引号是否写对';
    }

    let lc = pos >= 0 ? jsonPosToLineCol(raw, pos) : { pos: -1, line: -1, col: -1 };
    const summary = lc.line > 0
      ? '第 ' + lc.line + ' 行附近格式不对：' + reason
      : '格式不对：' + reason;
    return { pos: lc.pos, line: lc.line, col: lc.col, kind, known, reason, summary, hint: hintAll, original: message };
  }

  return {
    gapPositions,
    parseTsvGrid,
    parseHtmlGrid,
    parsePasteGrid,
    clipMatches,
    selectionQualifies,
    measureSelection,
    removeGaps,
    applyGaps,
    scheduleGaps,
    withGapsRemoved,
    installEditor,
    describeLink,
    installLinkPreview,
    ensureTableSize,
    setCellText,
    explainJsonError,
  };
});
