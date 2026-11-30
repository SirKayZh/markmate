// MarkMate 渲染进程逻辑
let vditor = null;

// ---- 平台适配 ----
const isMac = window.markmate.platform === 'darwin';
const isLinux = window.markmate.platform === 'linux';
document.body.setAttribute('data-platform', window.markmate.platform);
document.documentElement.spellcheck = false;
document.body.spellcheck = false;
// Mac 写成 ⌘F。Windows / Linux 必须是 Ctrl+F，只换成 Ctrl 会黏成 CtrlF。
const modKey = () => isMac ? '⌘' : 'Ctrl+';
// XFCE 等桌面把 Alt+Ctrl+L 用来锁屏，这个组合到不了程序里。Linux 改用 Ctrl+Shift+L。
const formatShortcut = () => isMac ? '⌥⌘L' : (isLinux ? 'Ctrl+Shift+L' : 'Alt+Ctrl+L');
const modLabel = (shortcut) => shortcut.replace(/⌘/g, modKey());
// 带 Shift 的组合键：Mac 写 ⇧⌘P，Windows / Linux 写 Ctrl+Shift+P
const modShiftKey = (k) => isMac ? '⇧⌘' + k : 'Ctrl+Shift+' + k;

// ---- 路径工具（跨平台）----
// 主进程给的是 Node 原生路径，Windows 下是 C:\Users\x\note.md。
// 此前全文件 22 处 split('/') / lastIndexOf('/') 在 Windows 上全部失效：
// tab 标题显示完整绝对路径、「当前文件夹」永久为空（lastIndexOf 返回 -1 → substring(0,-1) = ''）、
// 目录缓存永不失效。统一走这两个函数，同时认 / 和 \。
// 用 function 声明而不是 const 箭头函数：保证在文件任何位置（包括更靠前的顶层代码）都可调用。
function baseName(p) {
  return String(p == null ? '' : p).split(/[\\/]/).pop();
}
function dirName(p) {
  const s = String(p == null ? '' : p);
  const cut = s.replace(/[\\/][^\\/]*$/, '');
  // C:\笔记.md 截完只剩 C:。Windows 上 C: 是「这个盘的当前目录」，不是盘符根。
  if (/^[a-zA-Z]:$/.test(cut)) return cut + '\\';
  // /笔记.md 截完是空串，目录其实是根。
  if (!cut && s.charAt(0) === '/') return '/';
  return cut;
}
// 本地绝对路径 → file:// URL（浏览器端实现，与主进程 pathToFileURL 行为对齐）
function localPathToFileUrl(p) {
  let posix = String(p).replace(/\\/g, '/');
  if (!posix.startsWith('/')) posix = '/' + posix;
  return 'file://' + posix.split('/').map((seg) =>
    // 盘符段的冒号必须保留原样：file:///C%3A/ 不会被识别成 Windows 盘符
    /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)
  ).join('/');
}
// mpmedia:// URL → 本地路径（与主进程 urlToLocalPath 对齐）
function mpmediaUrlToLocalPath(url) {
  let p = String(url).replace(/^mpmedia:\/\//i, '');
  try { p = decodeURIComponent(p); } catch { /* 保持原样 */ }
  if (/^\/[a-zA-Z]:[\/\\]/.test(p)) p = p.slice(1);
  return p;
}

// 初始化：改写所有静态 ⌘ tooltip 为平台对应符号
function rewriteShortcutLabels() {
  document.querySelectorAll('[title]').forEach(el => {
    const t = el.getAttribute('title');
    if (t && t.includes('⌘')) el.setAttribute('title', modLabel(t));
  });
  document.querySelectorAll('[aria-label]').forEach(el => {
    const a = el.getAttribute('aria-label');
    if (a && a.includes('⌘')) el.setAttribute('aria-label', modLabel(a));
  });
}
rewriteShortcutLabels();

// 右键菜单"在 Finder 中显示"/"在文件夹中显示"平台适配
(function () {
  const revealBtn = document.getElementById('tab-ctx-reveal');
  if (revealBtn) revealBtn.textContent = isMac ? '在 Finder 中显示' : '在文件夹中显示';
  const openFolderBtn = document.getElementById('file-ctx-open-folder');
  if (openFolderBtn) openFolderBtn.textContent = isMac ? '在 Finder 中打开' : '在文件夹中打开';
})();

let vditorReady = false;
let pendingValue = null;
// 窗口落到后台之后拆掉所见即所得。内容留在 tab 上，切回来再装。
let editorSuspended = false;
let suspendGen = 0;
// 从后台恢复时 loadContent 会把脏标记清掉。这一次要留着。
let preserveDirtyOnce = false;
let bootFallbackTimer = null;
let isDirty = false;
let outlineVisible = true;
let sourceVisible = false;
let focusMode = false;
let typewriterMode = false;
let styleTheme = localStorage.getItem('markmate-style-theme') || 'default';
let syncingFromVditor = false;
let syncingFromSource = false;
let sourceSyncTimer = null;
let themeMode = localStorage.getItem('markmate-theme') || 'system';
let darkMode = false;
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

function computeDark() {
  return themeMode === 'dark' || (themeMode === 'system' && systemDark.matches);
}

let currentFilePath = null;
let currentCodeMode = null;

const statusFile = document.getElementById('status-file');
const statusWords = document.getElementById('status-words');
const statusCursor = document.getElementById('status-cursor');
const outlineEl = document.getElementById('outline');
const sourceEl = document.getElementById('source-pane');
const sourceEditor = document.getElementById('source-editor');
const codeEditor = document.getElementById('code-editor');

// ── JSON 结构化查看器 ──
let currentJsonView = 'tree';             // 'tree' | 'chat' | 'raw'
let jsonlEntries = [];                    // JSONL 已解析条目
let jsonlFormat = 'generic';              // 'alpaca' | 'sharegpt' | 'generic'
let jsonlPage = 0;
let jsonlTotalLines = 0;
let jsonlCachedLines = null;              // 缓存全部分行，避免大文件重复 split
let jsonlStatsCache = null;               // 全量统计缓存 { lines, entries }，避免每页重新解析全文
let jsonRawTooBig = false;                // 普通 JSON 超大时不缓存全文到 raw（避免 textarea 冻结）
let jsonParsedObj = null;                 // 普通 JSON 已解析对象缓存（树视图重渲染用，避免依赖 codeEditor 全文）
let jsonlFilterLines = null;              // 筛选后命中的行数组（null=未筛选，显示全部）
let jsonlFilter = null;                   // 当前筛选条件 { field, op, value }
const JSONL_PAGE_SIZE = 50;
// ── 对话视图标注编辑 ──
// chatEdits: Map<cachedLineIndex, 修改后的条目对象>。以 jsonlCachedLines 的行下标为键，
// 保证翻页/重渲染不丢编辑，保存时按行下标精确回写整文件（避免分页覆盖类历史 bug）。
let chatEdits = new Map();
let jsonlFilterIdx = null;     // 与 jsonlFilterLines 平行：命中行在 jsonlCachedLines 中的下标数组
let jsonlEntryCacheIdx = [];   // 与 jsonlEntries 平行：当前页每条在 jsonlCachedLines 中的下标

// ── 异步 JSON 解析（Worker）──
// 大文件 JSON.parse 在主线程会冻 UI。小文件没必要起 Worker（开销反而更大），
// 故仅 >ASYNC_PARSE_THRESHOLD 走 Worker；其余同步快路径。
const ASYNC_PARSE_THRESHOLD = 512 * 1024;  // 512KB 以上才异步
let jsonWorker = null;
let jsonWorkerSeq = 0;                       // 请求序号，丢弃过期回包（快速切 tab 时）
const jsonWorkerPending = new Map();         // seq -> { resolve }
function getJsonWorker() {
  if (jsonWorker) return jsonWorker;
  try {
    jsonWorker = new Worker('json-worker.js');
    jsonWorker.onmessage = (e) => {
      const { seq } = e.data || {};
      const p = jsonWorkerPending.get(seq);
      if (p) { jsonWorkerPending.delete(seq); p.resolve(e.data); }
    };
    jsonWorker.onerror = () => {
      // Worker 整体异常：回退到同步路径
      jsonWorkerPending.forEach(p => p.resolve(null));
      jsonWorkerPending.clear();
      try { jsonWorker.terminate(); } catch (err) { console.warn('[MarkMate:renderer]', err); }
      jsonWorker = null;
    };
  } catch (err) { console.warn('[MarkMate:json-worker]', err); jsonWorker = null; }
  return jsonWorker;
}
// 由 JSON 报错信息推算出错位置（1-based 行/列）。与 json-worker.js 的逻辑保持一致：
// V8 的 JSON.parse 报错有多种格式，逐一兜底。
function jsonErrorPosition(raw, message) {
  message = message || '';
  const posToLC = (pos) => {
    pos = Math.max(0, Math.min(pos, raw.length));
    let line = 1, lastNL = -1;
    for (let i = 0; i < pos; i++) if (raw.charCodeAt(i) === 10) { line++; lastNL = i; }
    return { pos, line, col: pos - lastNL };
  };
  let m = /position (\d+)/.exec(message);
  if (m) return posToLC(parseInt(m[1], 10));
  m = /line (\d+) column (\d+)/.exec(message);
  if (m) return { pos: -1, line: parseInt(m[1], 10), col: parseInt(m[2], 10) };
  m = /"([\s\S]*?)"\s+is not valid JSON/.exec(message);
  if (m && m[1]) { const idx = raw.indexOf(m[1]); if (idx >= 0) return posToLC(idx); }
  return { pos: -1, line: -1, col: -1 };
}
// 解析 JSON，返回 { ok, data } 或 { ok:false, error, line, col }。
// 大文件用 Worker（不阻塞 UI），小文件/Worker 不可用时同步。
function parseJsonMaybeAsync(raw) {
  const text = raw || 'null';
  const w = text.length >= ASYNC_PARSE_THRESHOLD ? getJsonWorker() : null;
  if (!w) {
    try { return Promise.resolve({ ok: true, data: JSON.parse(text) }); }
    catch (err) {
      const p = jsonErrorPosition(text, err.message);
      return Promise.resolve({ ok: false, error: err.message, pos: p.pos, line: p.line, col: p.col });
    }
  }
  const seq = ++jsonWorkerSeq;
  return new Promise((resolve) => {
    jsonWorkerPending.set(seq, { resolve });
    w.postMessage({ raw: text, seq });
  });
}

const WELCOME = `# 欢迎使用 MarkMate

写文章、记笔记，写完一键发给别人。**不用学任何语法**，跟着下面 3 步做就行。

## 3 步上手

1. **直接打字。** 想要大标题：在一行开头输入 \`#\`，再按一下空格，这一行就变成标题了。
2. **按 ${modKey()}S 保存。** 选好位置存一次，之后每次修改都会自动保存。改错了也不怕：点窗口底部状态栏里的“已保存”，就能找回之前的内容。
3. **写完点右上角【导出】。** 可以导出成 PDF 或 Word，直接发给同事、朋友。

除了文章，还能打开 JSON、JSONL、YAML 这类数据文件：点菜单【文件】→【打开】，选中文件就行。

## 常用格式

**粗体**（选中文字，按 ${modKey()}B）、*斜体*（${modKey()}I）、~~删除线~~

- 项目列表：在行首输入 \`-\` 再按空格
- 再来一项

1. 编号列表：在行首输入 \`1.\` 再按空格
2. 再来一项

任务清单（可以点方框打勾）：

- [x] 已完成的事
- [ ] 还没做的事

表格（点上方工具栏里的表格按钮，也能自己插入）：

| 功能 | 快捷键 | 说明 |
| --- | --- | --- |
| 新建 | ${modKey()}N | 新建一个空白文档 |
| 打开 | ${modKey()}O | 打开已有的文件 |
| 保存 | ${modKey()}S | 保存当前文档 |
| 导出 PDF | ${modShiftKey('P')} | 导出成 PDF 文件 |
| 查找 | ${modKey()}F | 在本文中查找文字 |
| 侧栏 | ${modKey()}\\\\ | 显示或隐藏左侧栏 |

## 进阶（可先不看）

插入图片：直接拖一张图到这里，或者粘贴截图。

公式：行内写 $E = mc^2$，单独一段公式这样写：

$$
\\int_{-\\infty}^{\\infty} e^{-x^2} dx = \\sqrt{\\pi}
$$

代码：

\`\`\`python
def greet(name):
    return f"你好, {name}!"

print(greet("MarkMate"))
\`\`\`

---

准备好了就新建一个文档，开始写吧 ✍️
`;

// ============ 多 Tab 管理 ============
// ── Tab 状态模型（单一事实来源）──
// 每个 Tab 的完整状态由 makeTab() 定义。全局镜像变量（currentFilePath / isDirty /
// currentCodeMode / currentJsonView / jsonlPage / chatEdits）始终指向「当前激活 Tab」的状态；
// 切换 Tab 时通过 captureTabState()（活动态 → tab 对象）与 restoreTabState()（tab 对象 → 活动态）
// 做双向同步。
//
// 加一个新的 per-tab 状态字段时，只需改两处：
//   1. makeTab() 里加默认值（新字段的初始状态）
//   2. captureTabState() / restoreTabState() 里加一行同步（若该字段有对应全局镜像）
// 不再需要在散落的对象字面量里逐个补齐——这是本次 P1 重构消除的「改 4 处」痛点。
let tabs = [];
let activeTabId = null;
let tabIdCounter = 0;

function generateTabId() {
  return 'tab-' + (++tabIdCounter) + '-' + Date.now();
}

// Tab 工厂：定义完整字段 schema。所有 Tab 都必须经此创建，禁止在别处写对象字面量。
function makeTab({ filePath = null, content = '', codeMode = null } = {}) {
  return {
    id: generateTabId(),
    filePath: filePath || null,
    displayName: filePath ? baseName(filePath) : '未命名',
    content: content || '',
    codeMode: codeMode || null,
    dirty: false,
    savedAt: 0,            // 最近一次成功保存的时间戳（状态栏显示「已保存 22:10」）
    // 编辑器视口
    scrollTop: 0,
    cursorPos: 0,
    // JSON/JSONL 查看器
    jsonView: 'tree',      // 'tree' | 'chat' | 'raw'
    jsonlPage: 0,
    _chatEdits: new Map(), // JSONL 对话标注编辑缓存（按 tab 隔离，跨文件切换不丢）
  };
}

function getTabById(id) {
  return tabs.find(t => t.id === id);
}

function getTabByFilePath(fp) {
  return fp ? (tabs.find(t => t.filePath === fp) || null) : null;
}

function getActiveTab() {
  return activeTabId ? getTabById(activeTabId) : null;
}

// 给用户看的 tab 名称（关闭确认等对话框用）
function tabLabel(tab) {
  if (!tab) return '未命名';
  return tab.displayName || (tab.filePath ? baseName(tab.filePath) : '未命名');
}

// 捕获「活动态全局镜像」→ 写回 tab 对象。切走当前 tab 前调用。
function captureTabState(tab) {
  if (!tab) return;
  // 内容回写规则（踩过坑，别改回去）：
  // 1) 不能用 isDirty 做条件。保存成功后 markDirty(false) 会把 isDirty 置 false，
  //    此时切走就不回写，tab.content 还是打开时的旧内容；切回来 loadContent(tab.content)
  //    把编辑器打回旧版，用户接着编辑就把旧内容写回磁盘 → 本次编辑永久丢失。
  // 2) JSONL 分页视图下 codeEditor 只含当前页（50 行），必须用全量缓存构建整文件，
  //    否则 tab.content 变成「仅当前页」，切回后 ⌘S 会把整个文件截断成一页。
  // 3) 超大 JSON（jsonRawTooBig）时 codeEditor 是空的，绝不能用空串覆盖已有内容。
  if (currentCodeMode && currentCodeMode.lang === 'jsonl' && jsonlCachedLines) {
    commitRawPageToCache();   // 先把原始视图当前页的改动并回缓存，否则切走就丢了
    tab.content = buildJsonlContentFromEdits();
  } else if (currentCodeMode && jsonRawTooBig) {
    // 保留原 tab.content，不动
  } else {
    tab.content = getContentForSave();
  }
  tab.dirty = isDirty;
  tab.codeMode = currentCodeMode;
  tab.filePath = currentFilePath;
  tab.displayName = currentFilePath ? baseName(currentFilePath) : '未命名';
  tab.jsonView = currentJsonView;
  tab.jsonlPage = jsonlPage;
  if (chatEdits instanceof Map) tab._chatEdits = new Map(chatEdits);
  // 视口位置：按当前模式取不同滚动容器
  if (currentCodeMode && codeEditor) {
    tab.scrollTop = codeEditor.scrollTop;
    tab.cursorPos = codeEditor.selectionStart;
  } else if (!currentCodeMode) {
    const scroller = document.querySelector('.vditor-ir pre.vditor-reset, .vditor-wysiwyg pre.vditor-reset');
    tab.scrollTop = scroller ? scroller.scrollTop : 0;
    tab.cursorPos = 0;
  } else {
    tab.scrollTop = 0;
    tab.cursorPos = 0;
  }
}

// 恢复 tab 对象 → 活动态全局镜像（不含视图重建，视图重建在 switchToTab 内按模式编排）。
function restoreTabState(tab) {
  if (!tab) return;
  currentFilePath = tab.filePath;
  currentCodeMode = tab.codeMode;
  isDirty = tab.dirty;
  currentJsonView = tab.jsonView || 'tree';
  jsonlPage = tab.jsonlPage || 0;
  chatEdits = tab._chatEdits instanceof Map ? new Map(tab._chatEdits) : new Map();
}

// 兼容旧调用名：保存当前 tab 的编辑器状态到 tab 对象
function saveCurrentTabState() {
  captureTabState(getActiveTab());
}

// 创建新 tab 并切换过去
function createTab(filePath, content, codeMode, options = {}) {
  // 如果该文件已经在某个 tab 打开了，直接切换
  if (filePath) {
    const existing = getTabByFilePath(filePath);
    if (existing) {
      switchToTab(existing.id);
      return existing;
    }
  }
  const tab = makeTab({ filePath, content, codeMode });
  tabs.push(tab);
  renderTabBar();
  if (options.noSwitch) return tab;
  switchToTab(tab.id);
  return tab;
}

// 切换到指定 tab
async function switchToTab(tabId) {
  if (tabId === activeTabId) {
    renderTabBar();
    return;
  }
  // 切走前先废掉上一个 tab 排的自动保存定时器。
  // 它若在切换后才触发，会把上一个 tab 的编辑器内容写进新 tab 的文件路径。
  if (autoSaveTimer) { clearTimeout(autoSaveTimer); autoSaveTimer = null; }
  // 切走前：当前 tab 在对话视图有未保存标注 → 三态确认（保存/放弃/取消）
  if (chatEdits && chatEdits.size > 0) {
    const action = await window.markmate.askChatEditsConfirm(chatEdits.size);
    if (action === 'cancel') { renderTabBar(); return; }   // 留在当前 tab
    if (action === 'save') {
      await saveChatEdits();
      // 保存若有失败条目残留，取消切换，留在当前 tab 让用户处理
      if (chatEdits.size > 0) { renderTabBar(); return; }
    } else {
      // discard：丢弃未保存标注，继续切换
      chatEdits = new Map();
    }
  }
  // 保存当前 tab 状态
  captureTabState(getActiveTab());
  activeTabId = tabId;
  const tab = getTabById(tabId);
  if (!tab) return;

  // 恢复 tab 状态（全局镜像）
  restoreTabState(tab);

  applyCodeMode(tab.codeMode);
  syncSidebarForTab(tab);
  if (tab.codeMode) {
    // 恢复 JSON viewer 状态（仅对 json/jsonl 生效）
    if (tab.codeMode.lang === 'jsonl') {
      // JSONL：始终走分页初始化，避免把 20MB 全文塞进 textarea 卡死。
      // 先以 tree/chat 重建分页缓存，若之前停在 raw 再切到 raw（只显示当前页）。
      const restoreView = currentJsonView;
      initJsonView(tab.content, restoreView === 'raw' ? 'tree' : restoreView);
      if (restoreView === 'raw') {
        switchJsonView('raw');
      }
    } else if (tab.codeMode.lang === 'json') {
      if (currentJsonView === 'raw') {
        switchToRawView(tab.content);
        refreshJsonDiagnostics(tab.content);   // 项数 / 报错条按这个文件重算，不沿用上一个文件的
      } else {
        initJsonView(tab.content, currentJsonView);
      }
    } else {
      loadCodeContent(tab.content);
    }
    if (codeEditor) {
      codeEditor.scrollTop = tab.scrollTop || 0;
      codeEditor.selectionStart = codeEditor.selectionEnd = tab.cursorPos || 0;
    }
  } else {
    loadContent(tab.content);
    // 恢复 md 模式滚动位置（vditor 异步渲染完成后执行）
    if (tab.scrollTop) {
      setTimeout(() => {
        const scroller = document.querySelector('.vditor-ir pre.vditor-reset, .vditor-wysiwyg pre.vditor-reset');
        if (scroller) scroller.scrollTop = tab.scrollTop;
      }, 60);
    }
  }

  // 静默设置脏状态（不触发 renderTabBar，末尾统一渲染）
  isDirty = tab.dirty;
  window.markmate.setDirty(tab.dirty);
  statusFile.textContent = tab.displayName;
  updateFavoriteBtn();
  // 切 Tab 后字数、「行 列」、保存状态都按新文件重算，不沿用上一个文件的
  updateStats();
  refreshSaveStatus();
  // 文件列表用防抖刷新，快速切换 tab 时不反复 IPC
  debouncedRefreshFileList();
  scheduleOutlineRefresh();

  // 通知主进程
  window.markmate.tabActivated({ filePath: tab.filePath, codeMode: tab.codeMode, dirty: tab.dirty });

  renderTabBar();
}

// 关闭指定 tab
async function closeTab(tabId) {
  const tab = getTabById(tabId);
  if (!tab) return;

  // 脏文件确认（显式告诉主进程是哪个文件——关的可能是后台 tab，不是当前激活的那个）
  if (tab.dirty) {
    const action = await window.markmate.askCloseConfirm({ names: [tabLabel(tab)] });
    if (action === 'cancel') return;
    if (action === 'save') {
      // 先切到该 tab 保存（必须 await，否则 getEditorContent 可能读到旧 tab 的内容）
      if (activeTabId !== tabId) await switchToTab(tabId);
      // JSONL 有全量缓存时用全量内容整文件回写，避免多页只存当前页覆盖丢数据
      const isJsonlWithCache = !!(currentCodeMode && currentCodeMode.lang === 'jsonl' && jsonlCachedLines);
      const content = (isChatViewMode() || isJsonlWithCache) ? buildJsonlContentFromEdits() : getContentForSave();
      const res = await window.markmate.saveContent(content, false);
      if (!res.saved) return;
      markDirty(false);
      if ((isChatViewMode() || isJsonlWithCache) && chatEdits.size > 0) chatEdits = new Map();  // 关闭保存后清空编辑缓存
      if (res.path) {
        currentFilePath = res.path;
        tab.filePath = res.path;
        tab.displayName = baseName(res.path);
        tab.content = content;
        tab.dirty = false;
      }
    }
    // discard: 直接关
  }

  const idx = tabs.findIndex(t => t.id === tabId);
  tabs.splice(idx, 1);

  if (tabId === activeTabId) {
    if (tabs.length === 0) {
      // 没有其他 tab 了，创建一个新的空 tab
      createTab(null, '', null);
      return;
    }
    const newIdx = Math.min(idx, tabs.length - 1);
    switchToTab(tabs[newIdx].id);
  }
  renderTabBar();
}

// 关闭其他 tab
function closeOtherTabs(keepTabId) {
  const toClose = tabs.filter(t => t.id !== keepTabId && !t.dirty);
  const skipped = tabs.filter(t => t.id !== keepTabId && t.dirty);
  toClose.forEach(t => {
    const idx = tabs.indexOf(t);
    tabs.splice(idx, 1);
  });
  if (activeTabId !== keepTabId) switchToTab(keepTabId);
  renderTabBar();
  if (skipped.length > 0) showQuickToast(`${skipped.length} 个 Tab 因未保存被保留`);
}

// 关闭右侧 tab
function closeRightTabs(tabId) {
  const idx = tabs.findIndex(t => t.id === tabId);
  // idx 为 -1 时 slice(0) 会取到全部 tab，把当前 tab 自己也关掉
  if (idx < 0) return;
  const right = tabs.slice(idx + 1);
  const toClose = right.filter(t => !t.dirty);
  const skipped = right.filter(t => t.dirty);
  // 关之前先判断激活的 tab 是否在待关列表里——漏了这步，activeTabId 会指向一个已被
  // splice 掉的 tab：getActiveTab() 恒为 undefined，之后编辑内容不写进任何 tab（静默丢弃）、
  // ⌘W 关不掉标签也没反馈，但打字仍会自动保存进那个界面上已经"关掉"的文件。
  const activeWillClose = toClose.some(t => t.id === activeTabId);
  toClose.forEach(t => {
    const i = tabs.indexOf(t);
    if (i >= 0) tabs.splice(i, 1);
  });
  if (activeWillClose) switchToTab(tabId);   // 落回右键时的锚点 tab
  renderTabBar();
  if (skipped.length > 0) showQuickToast(`${skipped.length} 个右侧 Tab 因未保存被保留`);
}

// 渲染 Tab 栏
function renderTabBar() {
  const container = document.getElementById('tab-bar-content');
  if (!container) return;
  container.innerHTML = tabs.map(tab => {
    const active = tab.id === activeTabId;
    const dirty = tab.dirty;
    const icon = tab.codeMode ? fileIconForCode(tab.codeMode.lang) : '📝';
    return `<div class="tab-item ${active ? 'active' : ''} ${dirty ? 'dirty' : ''}"
                 draggable="true"
                 data-tab-id="${escapeAttr(tab.id)}"
                 title="${escapeAttr(tab.filePath || '未命名')}">
      <span class="tab-icon">${icon}</span>
      <span class="tab-name">${escapeHtml(tab.displayName)}</span>
      <span class="tab-close" draggable="false" data-action="close" title="${dirty ? '未保存' : '关闭'}">×</span>
    </div>`;
  }).join('');
}

function fileIconForCode(lang) {
  const map = { json: '📊', jsonl: '📊', xml: '📋', yaml: '⚙️', yml: '⚙️' };
  return map[lang] || '📄';
}

// Tab 栏事件
// 标签拖动只改数组顺序，不切换当前文档。
let draggingTabId = null;
let tabDragMoved = false;
let suppressTabClick = false;
let tabPointerDownEl = null;

function clearTabDropMarkers() {
  const bar = document.getElementById('tab-bar-content');
  if (!bar) return;
  bar.querySelectorAll('.tab-item.drop-before, .tab-item.drop-after').forEach((el) => {
    el.classList.remove('drop-before', 'drop-after');
  });
}

function clearTabDragVisuals() {
  const bar = document.getElementById('tab-bar-content');
  if (!bar) return;
  bar.querySelectorAll('.tab-item.dragging, .tab-item.drop-before, .tab-item.drop-after').forEach((el) => {
    el.classList.remove('dragging', 'drop-before', 'drop-after');
  });
}

function armSuppressTabClick() {
  suppressTabClick = true;
  setTimeout(() => { suppressTabClick = false; }, 50);
}

// 源 tab 在目标左边时，先摘掉再插，插入下标要减 1。
function reorderDraggedTab(targetEl, clientX) {
  const from = tabs.findIndex(t => t.id === draggingTabId);
  const to = targetEl ? tabs.findIndex(t => t.id === targetEl.dataset.tabId) : -1;
  if (from < 0 || to < 0) return false;
  const rect = targetEl.getBoundingClientRect();
  const after = clientX >= rect.left + rect.width / 2;
  let insertAt = after ? to + 1 : to;
  if (from < insertAt) insertAt -= 1;
  if (insertAt === from) return false;
  const [tab] = tabs.splice(from, 1);
  tabs.splice(insertAt, 0, tab);
  return true;
}

const tabBarContent = document.getElementById('tab-bar-content');

tabBarContent.addEventListener('click', (e) => {
  // 拖完松手会补一次 click，不能当成切换
  if (suppressTabClick) {
    suppressTabClick = false;
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  // 关闭按钮
  const closeBtn = e.target.closest('[data-action="close"]');
  if (closeBtn) {
    e.stopPropagation();
    const tabEl = closeBtn.closest('.tab-item');
    if (tabEl) closeTab(tabEl.dataset.tabId);
    return;
  }
  // 切换 tab
  const tabEl = e.target.closest('.tab-item');
  if (tabEl) {
    switchToTab(tabEl.dataset.tabId);
  }
});

// Tab 中键关闭
tabBarContent.addEventListener('mousedown', (e) => {
  tabPointerDownEl = e.target;
  if (e.button !== 1) return; // 中键
  const tabEl = e.target.closest('.tab-item');
  if (tabEl) {
    e.preventDefault();
    closeTab(tabEl.dataset.tabId);
  }
});

tabBarContent.addEventListener('dragstart', (e) => {
  const tabEl = e.target.closest('.tab-item');
  if (!tabEl) return;
  const origin = (tabPointerDownEl && tabPointerDownEl.closest && tabPointerDownEl.closest('.tab-close'))
    ? tabPointerDownEl
    : document.elementFromPoint(e.clientX, e.clientY);
  if (origin && origin.closest && origin.closest('.tab-close')) {
    e.preventDefault();
    return;
  }
  const tabId = tabEl.dataset.tabId;
  if (!tabId) return;
  draggingTabId = tabId;
  tabDragMoved = false;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/markmate-tab', tabId);
  e.dataTransfer.setData('text/plain', tabId);
  tabEl.classList.add('dragging');
});

tabBarContent.addEventListener('dragover', (e) => {
  if (!draggingTabId) return;
  const tabEl = e.target.closest('.tab-item');
  if (!tabEl || tabEl.dataset.tabId === draggingTabId) {
    clearTabDropMarkers();
    return;
  }
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const rect = tabEl.getBoundingClientRect();
  const after = e.clientX >= rect.left + rect.width / 2;
  clearTabDropMarkers();
  tabEl.classList.add(after ? 'drop-after' : 'drop-before');
});

tabBarContent.addEventListener('drop', (e) => {
  if (!draggingTabId) return;
  e.preventDefault();
  e.stopPropagation();
  const tabEl = e.target.closest('.tab-item');
  const moved = !!(tabEl && tabEl.dataset.tabId !== draggingTabId && reorderDraggedTab(tabEl, e.clientX));
  if (moved) tabDragMoved = true;
  clearTabDragVisuals();
  draggingTabId = null;
  if (moved) renderTabBar();
  if (tabDragMoved) armSuppressTabClick();
});

tabBarContent.addEventListener('dragend', () => {
  const moved = tabDragMoved;
  clearTabDragVisuals();
  draggingTabId = null;
  tabDragMoved = false;
  tabPointerDownEl = null;
  if (moved) armSuppressTabClick();
});

// 拖出标签栏时取消默认投放，避免 text/plain 的 tab id 写进编辑器。不处理 Files。
document.addEventListener('dragover', (e) => {
  if (!draggingTabId || isFileDrag(e)) return;
  if (e.target.closest && e.target.closest('#tab-bar-content')) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
}, true);
document.addEventListener('drop', (e) => {
  if (!draggingTabId || isFileDrag(e)) return;
  if (e.target.closest && e.target.closest('#tab-bar-content')) return;
  e.preventDefault();
  e.stopPropagation();
}, true);

// 新建 tab 按钮
document.getElementById('tab-new-btn').addEventListener('click', () => {
  createTab(null, '', null);
});

// Tab 右键菜单
let tabContextMenuTarget = null;
const tabContextMenu = document.getElementById('tab-context-menu');

document.getElementById('tab-bar-content').addEventListener('contextmenu', (e) => {
  const tabEl = e.target.closest('.tab-item');
  if (!tabEl) return;
  e.preventDefault();
  tabContextMenuTarget = tabEl.dataset.tabId;

  // 在文件夹中显示：仅对已保存文件可用
  const tab = getTabById(tabContextMenuTarget);
  const revealBtn = document.getElementById('tab-ctx-reveal');
  if (revealBtn) revealBtn.style.display = (tab && tab.filePath) ? '' : 'none';
  const versionsBtn = document.getElementById('tab-ctx-versions');
  if (versionsBtn) versionsBtn.style.display = (tab && tab.filePath) ? '' : 'none';

  tabContextMenu.classList.remove('hidden');
  tabContextMenu.style.left = e.clientX + 'px';
  tabContextMenu.style.top = e.clientY + 'px';
  // 边界修正
  const rect = tabContextMenu.getBoundingClientRect();
  if (rect.right > window.innerWidth) tabContextMenu.style.left = (window.innerWidth - rect.width - 4) + 'px';
  if (rect.bottom > window.innerHeight) tabContextMenu.style.top = (window.innerHeight - rect.height - 4) + 'px';
});

document.addEventListener('click', (e) => {
  if (!tabContextMenu.classList.contains('hidden') && !tabContextMenu.contains(e.target)) {
    tabContextMenu.classList.add('hidden');
  }
});

tabContextMenu.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn || !tabContextMenuTarget) return;
  const action = btn.dataset.action;
  const tab = getTabById(tabContextMenuTarget);
  tabContextMenu.classList.add('hidden');

  if (action === 'close' && tab) closeTab(tabContextMenuTarget);
  if (action === 'close-others' && tab) closeOtherTabs(tabContextMenuTarget);
  if (action === 'close-right') closeRightTabs(tabContextMenuTarget);
  if (action === 'detach' && tab) detachTabToNewWindow(tab);
  if (action === 'reveal' && tab && tab.filePath) window.markmate.revealFileInFinder(tab.filePath);
  if (action === 'versions' && tab && tab.filePath) {
    const tid = tab.id;
    (async () => { if (activeTabId !== tid) await switchToTab(tid); if (activeTabId === tid) showVersions(); })();
  }
  tabContextMenuTarget = null;
});

// 移到新窗口
function detachTabToNewWindow(tab) {
  // 保存当前编辑内容（走 getContentForSave，否则查找高亮的 == 会被带进新窗口并落盘）
  if (tab.id === activeTabId) {
    if (currentCodeMode && currentCodeMode.lang === 'jsonl' && jsonlCachedLines) {
      tab.content = buildJsonlContentFromEdits();     // 分页视图不能只传当前页
    } else if (!(currentCodeMode && jsonRawTooBig)) {
      tab.content = getContentForSave();              // 超大 JSON 时保留原内容，不传空串
    }
  }
  window.markmate.openInNewWindow({
    filePath: tab.filePath,
    content: tab.content,
    codeMode: tab.codeMode,
    dirty: tab.dirty,
  });
  // 从当前窗口移除
  const idx = tabs.findIndex(t => t.id === tab.id);
  tabs.splice(idx, 1);
  if (tab.id === activeTabId) {
    if (tabs.length === 0) {
      createTab(null, '', null);
    } else {
      const newIdx = Math.min(idx, tabs.length - 1);
      switchToTab(tabs[newIdx].id);
    }
  }
  renderTabBar();
}

// Tab 快捷键：⌘T/Ctrl+T 新建, ⌘W/Ctrl+W 关闭
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === 'n' || e.key === 'N')) {
    e.preventDefault();
    e.stopPropagation();
    createTab(null, '', null);
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 't' && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    createTab(null, '', null);
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'w' && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    if (activeTabId) closeTab(activeTabId);
  }
  // 关窗口用 Shift，避免和关标签的 Ctrl+W 抢同一个键
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'w' || e.key === 'W')) {
    e.preventDefault();
    e.stopPropagation();
    window.close();
  }
}, true);

// ⌘1~9 切换 tab
window.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey)) return;
  const num = parseInt(e.key);
  if (num >= 1 && num <= 9) {
    e.preventDefault();
    e.stopPropagation();
    if (num === 9) {
      // Cmd+9 → 最后一个 tab
      if (tabs.length) switchToTab(tabs[tabs.length - 1].id);
    } else if (num <= tabs.length) {
      switchToTab(tabs[num - 1].id);
    }
  }
}, true);


// ============ Vditor 初始化 ============

// 大文件加载阈值：超过此大小显示 loading 遮罩，避免白屏
const LARGE_CONTENT_THRESHOLD = 200 * 1024;  // 200KB

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-mm-src="' + src + '"]');
    if (existing && existing.dataset.loaded === '1') { resolve(); return; }
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(src)), { once: true });
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.dataset.mmSrc = src;
    s.onload = () => { s.dataset.loaded = '1'; resolve(); };
    s.onerror = () => reject(new Error(src));
    document.body.appendChild(s);
  });
}
let vditorScriptPromise = null;
function ensureVditorScript() {
  if (typeof Vditor !== 'undefined') return Promise.resolve();
  if (!vditorScriptPromise) vditorScriptPromise = loadScript('../node_modules/vditor/dist/index.min.js');
  return vditorScriptPromise;
}
let prismPromise = null;
function ensurePrism() {
  if (typeof Prism !== 'undefined') { Prism.manual = true; return Promise.resolve(); }
  if (!prismPromise) {
    prismPromise = (async () => {
      await loadScript('../node_modules/prismjs/prism.js');
      await loadScript('../node_modules/prismjs/components/prism-json.min.js');
      await loadScript('../node_modules/prismjs/components/prism-yaml.min.js');
      await loadScript('../node_modules/prismjs/components/prism-markup.min.js');
      if (typeof Prism !== 'undefined') Prism.manual = true;
    })();
  }
  return prismPromise;
}
let htmlDocxPromise = null;
function ensureHtmlDocx() {
  if (typeof htmlDocx !== 'undefined' && htmlDocx.asBlob) return Promise.resolve();
  if (!htmlDocxPromise) htmlDocxPromise = loadScript('../node_modules/html-docx-js/dist/html-docx.js');
  return htmlDocxPromise;
}

function loadContent(value) {
  if (editorSuspended) {
    pendingValue = value || '';
    const tab = getActiveTab();
    if (tab && !currentCodeMode) tab.content = pendingValue;
    return;
  }
  if (vditor && vditorReady) {
    const content = value || '';
    syncingFromSource = true;
    if (content.length > LARGE_CONTENT_THRESHOLD) {
      // 大文件：先显示 loading 遮罩，再异步调度 setValue，避免白屏
      const overlay = document.getElementById('loading-overlay');
      if (overlay) overlay.classList.add('show');
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!vditor || !vditorReady) { preserveDirtyOnce = false; if (overlay) overlay.classList.remove('show'); return; }
          vditor.setValue(content);
          syncingFromSource = false;
          if (preserveDirtyOnce) preserveDirtyOnce = false;
          else markDirty(false);
          updateStats();
          syncSourceFromVditor(true);
          if (overlay) overlay.classList.remove('show');
        });
      });
      return;
    }
    if (!vditor || !vditorReady) { preserveDirtyOnce = false; return; }  // vditor 可能在异步等待中被销毁（快速切 tab）
    vditor.setValue(content);
    syncingFromSource = false;
    if (preserveDirtyOnce) preserveDirtyOnce = false;
    else markDirty(false);
    updateStats();
    syncSourceFromVditor(true);
    return;
  }
  pendingValue = value || '';
  if (!vditor) initVditor(pendingValue);
}

let vditorNeedsRebuild = false;

function initVditor(value) {
  if (editorSuspended) {
    pendingValue = value || '';
    return;
  }
  if (typeof Vditor === 'undefined') {
    pendingValue = value || '';
    ensureVditorScript().then(() => {
      if (editorSuspended || vditor) return;
      initVditor(pendingValue == null ? '' : pendingValue);
    }).catch((err) => console.error('[MarkMate] 编辑器脚本加载失败', err));
    return;
  }
  if (vditor) {
    vditor.destroy();
    document.getElementById('vditor').innerHTML = '';
  }
  // 大文件：构造前显示 loading，after 回调中隐藏
  if ((value || '').length > LARGE_CONTENT_THRESHOLD) {
    const overlay = document.getElementById('loading-overlay');
    if (overlay) overlay.classList.add('show');
  }
  vditorReady = false;
  vditor = new Vditor('vditor', {
    mode: 'wysiwyg',
    value: value || '',
    theme: darkMode ? 'dark' : 'classic',
    cache: { enable: false },
    // 使用本地 vditor 资源（lute/图标等），避免走 unpkg CDN。
    // 此前默认走 https://unpkg.com/vditor@x/dist/js/lute/lute.min.js，
    // 在 CSP 收紧 / 离线场景下加载失败导致 vditor 部分功能不可用。
    cdn: '../node_modules/vditor',
    i18n: {
      alignCenter: '居中', alignLeft: '居左', alignRight: '居右',
      alternateText: '替代文本', bold: '粗体', both: '编辑 & 预览',
      cancelUpload: '取消上传', check: '任务列表', close: '关闭',
      code: '代码块', column: '列', comment: '评论', confirm: '确定',
      copied: '已复制', copy: '复制', 'delete-column': '删除列',
      'delete-row': '删除行', down: '下', downloadTip: '该浏览器不支持下载功能',
      edit: '编辑', 'edit-mode': '切换编辑模式', emoji: '表情',
      export: '导出', fileTypeError: '只能插入图片文件',
      footnoteRef: '脚注标识', fullscreen: '全屏切换',
      generate: '生成中', headings: '标题', heading1: '一级标题',
      heading2: '二级标题', heading3: '三级标题', heading4: '四级标题',
      heading5: '五级标题', heading6: '六级标题', help: '帮助',
      imageURL: '图片地址', indent: '列表缩进', info: '关于',
      'inline-code': '行内代码', 'insert-after': '末尾插入行',
      'insert-before': '起始插入行', insertColumnLeft: '在左边插入一列',
      insertColumnRight: '在右边插入一列', insertRowAbove: '在上方插入一行',
      insertRowBelow: '在下方插入一行', italic: '斜体', language: '语言',
      line: '分隔线', link: '链接', linkRef: '引用标识',
      list: '无序列表', more: '更多', 'ordered-list': '有序列表',
      outdent: '列表反向缩进', outline: '大纲', over: '超过',
      preview: '预览', quote: '引用', redo: '重做', remove: '删除',
      row: '行', spin: '旋转', strike: '删除线', table: '表格',
      textIsNotEmpty: '文本（不能为空）', title: '标题',
      tooltipText: '提示文本', undo: '撤销', up: '上', update: '更新',
      upload: '插入图片', uploadError: '图片没能插入',
      uploading: '正在插入图片…', wysiwyg: '所见即所得',
    },
    toolbar: [
      'headings', 'bold', 'italic',
      // 删除线、有序列表的默认提示写着 ⌘D / ⌘O，但这两个快捷键在本软件里分别是「收藏」「打开文件」，提示会误导，所以不显示
      { name: 'strike', hotkey: '' }, '|',
      'list', { name: 'ordered-list', hotkey: '' }, 'check', 'quote', 'line',
      { name: 'code', tip: '代码块（多行代码）' },
      { name: 'inline-code', tip: '行内代码（一小段代码）' }, '|',
      {
        name: 'insert-link',
        tip: '插入链接',
        tipPosition: 'n',
        icon: '<svg><use xlink:href="#vditor-icon-link"></use></svg>',
        click() { handleInsertLink(); }
      },
      'table',
      {
        name: 'insert-image',
        tip: '插入图片',
        tipPosition: 'n',
        // vditor 自带图标里没有「图片」，这里画一个，避免云朵图标被误会成「传到网上」
        icon: '<svg viewBox="0 0 24 24"><path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/></svg>',
        async click() { await handleImageUploadFromDialog(); }
      },
      {
        name: 'insert-formula',
        tip: '插入公式（如 E = mc²）',
        tipPosition: 'n',
        icon: '<span class="mm-tool-formula">∑</span>',
        click() { handleInsertFormula(); }
      },
      '|',
      'undo', 'redo',
    ],
    counter: { enable: false },
    markdown: {
      mark: true, toc: true, footnotes: true,
      // 中西文间距只画在画面上。Lute 的 autoSpace 会把空格写进源码，所以关掉。
      autoSpace: false, fixTermTypo: true,
    },
    preview: {
      theme: { current: darkMode ? 'dark' : 'light' },
      hljs: { style: darkMode ? 'native' : 'github', lineNumber: true },
      math: { engine: 'KaTeX' }
    },
    upload: {
      max: 10 * 1024 * 1024,
      accept: 'image/*',
      handler(files) { return handleImageUpload(files); }
    },
    // 图片粘贴/拖拽仍走 Vditor 原生 upload handler
    outline: { enable: false },
    placeholder: '开始输入…',
    input: () => {
      if (!syncingFromSource) {
        // 全角语法符号纠正（＊｀＃＿ → *`#_），用户没输全角字符时零开销
        AutoCorrect.correctSelectionTextNode();
        if (findSelectionOffsets) {
          findSelectionOffsets = null;
          updateFindSelectionUI();
        }
        Feel.scheduleGaps(document.querySelector('.vditor-wysiwyg'));
        markDirty(true);
        scheduleUpdateStats();
        scheduleSyncSourceFromVditor();
        scheduleOutlineRefresh();
      }
    },
    after: () => {
      vditorReady = true;
      if (pendingValue !== null) {
        syncingFromSource = true;
        vditor.setValue(pendingValue);
        syncingFromSource = false;
        pendingValue = null;
        if (preserveDirtyOnce) preserveDirtyOnce = false;
        else markDirty(false);
      }
      updateStats();
      applyEditorTheme();
      syncSourceFromVditor(true);
      scheduleOutlineRefresh();
      initScrollSync();
      const wys = document.querySelector('.vditor-wysiwyg, .vditor-ir');
      if (wys) { wys.spellcheck = false; wys.setAttribute('spellcheck', 'false'); }
      Feel.installEditor(document.querySelector('.vditor-wysiwyg'), {
        onUserChange() {
          markDirty(true);
          scheduleUpdateStats();
          scheduleSyncSourceFromVditor();
          scheduleOutlineRefresh();
        }
      });
      Feel.scheduleGaps(document.querySelector('.vditor-wysiwyg'));
      // 隐藏大文件加载遮罩
      const overlay = document.getElementById('loading-overlay');
      if (overlay) overlay.classList.remove('show');
    }
  });
}

// ========= 插入链接 =========
// Electron 禁用了 window.prompt()（调用会抛 "prompt() is and will not be supported."），
// 因此用自定义弹窗收集 URL / 文字。若有选中文字，预填为链接文字。
function handleInsertLink() {
  try {
    let selected = '';
    if (vditor && typeof vditor.getSelection === 'function') {
      selected = (vditor.getSelection() || '').trim();
    }
    openLinkDialog(selected, (text, url) => {
      const md = `[${text || url}](${url})`;
      if (vditor && typeof vditor.insertValue === 'function') {
        vditor.insertValue(md);
        markDirty(true);
        scheduleUpdateStats();
        scheduleSyncSourceFromVditor();
      }
    });
  } catch (err) {
    console.error('[MarkMate] 插入链接失败:', err);
  }
}

// 自定义链接弹窗：textInit 预填链接文字，onConfirm(text, url) 回调
function openLinkDialog(textInit, onConfirm) {
  const overlay = document.getElementById('link-dialog-overlay');
  const textInput = document.getElementById('link-dialog-text');
  const urlInput = document.getElementById('link-dialog-url');
  const okBtn = document.getElementById('link-dialog-ok');
  const cancelBtn = document.getElementById('link-dialog-cancel');
  if (!overlay || !textInput || !urlInput) return;

  textInput.value = textInit || '';
  urlInput.value = '';
  overlay.classList.remove('hidden');
  // 有选中文字则聚焦 URL（文字已填好），否则先填文字
  (textInit ? urlInput : textInput).focus();

  const close = () => {
    overlay.classList.add('hidden');
    okBtn.removeEventListener('click', onOk);
    cancelBtn.removeEventListener('click', close);
    overlay.removeEventListener('mousedown', onBackdrop);
    document.removeEventListener('keydown', onKey, true);
  };
  const onOk = () => {
    const url = urlInput.value.trim();
    if (!url) { urlInput.focus(); return; }
    const text = textInput.value.trim();
    close();
    onConfirm(text, url);
  };
  const onBackdrop = (e) => { if (e.target === overlay) close(); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter') { e.preventDefault(); onOk(); }
  };
  okBtn.addEventListener('click', onOk);
  cancelBtn.addEventListener('click', close);
  overlay.addEventListener('mousedown', onBackdrop);
  document.addEventListener('keydown', onKey, true);
}

// ========= 图片上传 =========
// 文档还没保存成文件时插图：提醒一次（图片会先放在临时位置）
function maybeWarnImageUnsaved() {
  if (currentFilePath) return;
  let seen = false;
  try { seen = localStorage.getItem('markmate.hint.imageUnsaved') === '1'; } catch (err) { seen = false; }
  if (seen) return;
  try { localStorage.setItem('markmate.hint.imageUnsaved', '1'); } catch (err) { /* ignore */ }
  showToast(`提示：这篇文档还没保存，图片先放在临时位置。建议先按 ${modKey()}S 把文档保存下来`, { duration: 7000, error: false });
}
function imageFailReason(r) {
  return (r && r.error) ? String(r.error) : '图片没能保存（文件可能被移动了，或所在文件夹没有写入权限）';
}
// 工具栏按钮点击：调用 Electron 原生文件对话框选择图片
async function handleImageUploadFromDialog() {
  try {
    const result = await window.markmate.openImageDialog();
    if (!result || result.canceled || !result.files || !result.files.length) return;
    const fragments = [];
    let skipped = 0, failedReason = '';
    for (const f of result.files) {
      const label = f.name || f.path || '';
      if (f.type && !f.type.startsWith('image/')) { skipped++; continue; }
      if (!f.type && !/\.(png|jpe?g|gif|bmp|webp|svg|tiff|ico|avif)$/i.test(label)) { skipped++; continue; }
      const saveResult = f.path
        ? await window.markmate.saveImageFromPath(f.path, f.name)
        : await window.markmate.saveImageFromBuffer(f.name, f.type, f.size, f.buffer);
      if (!saveResult || !saveResult.url) { failedReason = imageFailReason(saveResult); continue; }
      const alt = (f.name ? f.name.replace(/\.[^.]+$/, '') : '图片').replace(/[\[\]]/g, '');
      fragments.push(`![${alt}](${saveResult.url})`);
    }
    if (!fragments.length) {
      if (failedReason) showToast('图片没能插入：' + failedReason);
      else if (skipped) showToast('图片没能插入：只能插入图片文件（png、jpg、gif 等）');
      return;
    }
    if (failedReason || skipped) showToast(`有 ${(failedReason ? 1 : 0) + skipped} 张图片没能插入：${failedReason || '不是图片文件'}`);
    maybeWarnImageUnsaved();
    const md = fragments.join('\n\n');
    if (vditor && typeof vditor.insertValue === 'function') {
      vditor.insertValue(md, true);
      markDirty(true);
      scheduleUpdateStats();
      scheduleSyncSourceFromVditor();
    }
  } catch (err) {
    console.error('[MarkMate] 图片上传失败:', err);
    showToast('图片没能插入：' + (err && err.message || err));
  }
}

async function handleImageUpload(files) {
  if (!files || !files.length) return null;
  try {
    const fragments = [];
    let failedReason = '';
    for (const file of files) {
      if (file && file.type && !file.type.startsWith('image/')) continue;
      const result = await window.markmate.saveUploadedImage(file);
      if (!result || !result.url) { failedReason = imageFailReason(result); continue; }
      const alt = (file && file.name ? file.name.replace(/\.[^.]+$/, '') : '图片').replace(/[\[\]]/g, '');
      fragments.push(`![${alt}](${result.url})`);
    }
    if (!fragments.length) {
      if (failedReason) showToast('图片没能插入：' + failedReason);
      return null;
    }
    maybeWarnImageUnsaved();
    const md = fragments.join('\n\n');
    if (vditor && typeof vditor.insertValue === 'function') {
      vditor.insertValue(md, true);
      markDirty(true);
      scheduleUpdateStats();
      scheduleSyncSourceFromVditor();
    }
    return null;
  } catch (err) {
    console.error('[MarkMate] 图片上传失败:', err);
    return `图片没能插入：${err && err.message || err}`;
  }
}

// ========= 插入公式 =========
function handleInsertFormula() {
  try {
    if (vditor && typeof vditor.insertValue === 'function') {
      vditor.insertValue('$$\n在这里写公式，例如 E = mc^2\n$$\n', true);
      markDirty(true);
      scheduleUpdateStats();
      scheduleSyncSourceFromVditor();
    }
  } catch (err) {
    console.error('[MarkMate] 插入公式失败:', err);
    showToast('公式没能插入，请再试一次');
  }
}

// ========= 大纲 =========
const outlineCollapseKey = 'markmate-outline-collapsed';
function getCollapsed() {
  try { return new Set(JSON.parse(localStorage.getItem(outlineCollapseKey) || '[]')); }
  catch (err) { console.warn('[MarkMate:outline]', err); return new Set(); }
}
function saveCollapsed(set) {
  localStorage.setItem(outlineCollapseKey, JSON.stringify([...set]));
}

function buildHeadingTree() {
  const editArea = document.querySelector('.vditor-ir, .vditor-wysiwyg');
  if (!editArea) return [];
  const headings = editArea.querySelectorAll('h1[data-block], h2[data-block], h3[data-block], h4[data-block], h5[data-block], h6[data-block]');
  const flat = [];
  headings.forEach((h, i) => {
    if (!h.id) h.id = 'mp-h-' + i;
    const lv = parseInt(h.tagName.substring(1));
    const span = h.querySelector('[data-render="1"]') || h;
    const text = (span.innerText || h.innerText || '').replace(/^#+\s*/, '').trim() || '(无标题)';
    flat.push({ id: h.id, level: lv, text, el: h });
  });
  const root = { level: 0, children: [] };
  const stack = [root];
  flat.forEach(node => {
    node.children = [];
    while (stack.length > 1 && stack[stack.length - 1].level >= node.level) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  });
  return root.children;
}

function renderOutlineTree() {
  const tree = document.getElementById('outline-tree');
  const empty = document.getElementById('outline-empty');
  if (!tree) return;
  if (currentCodeMode) {
    tree.innerHTML = '';
    if (empty) { empty.style.display = 'block'; empty.textContent = '这类文件没有大纲'; }
    return;
  } else if (empty) {
    empty.textContent = '还没有标题。在文中输入 # 加空格再写标题，这里就会出现大纲';
  }
  const headings = buildHeadingTree();
  if (!headings.length) {
    tree.innerHTML = '';
    if (empty) empty.style.display = 'block';
    return;
  }
  if (empty) empty.style.display = 'none';
  const collapsed = getCollapsed();

  function nodeHtml(n, depth) {
    const hasKids = n.children && n.children.length > 0;
    const key = n.id;
    const isCollapsed = collapsed.has(key);
    const chevron = hasKids
      ? `<span class="ol-chevron ${isCollapsed ? 'collapsed' : ''}" data-toggle="${escapeAttr(key)}">▾</span>`
      : `<span class="ol-chevron ol-leaf"></span>`;
    let html = `<div class="ol-item ol-lv-${n.level}" data-id="${escapeAttr(n.id)}" style="padding-left:${depth * 14 + 6}px" title="${escapeAttr(n.text)}">
      ${chevron}<span class="ol-text">${escapeHtml(n.text)}</span>
    </div>`;
    if (hasKids && !isCollapsed) {
      html += `<div class="ol-children">${n.children.map(c => nodeHtml(c, depth + 1)).join('')}</div>`;
    }
    return html;
  }
  tree.innerHTML = headings.map(n => nodeHtml(n, 0)).join('');
}

let outlineRefreshTimer = null;
function scheduleOutlineRefresh() {
  if (outlineRefreshTimer) clearTimeout(outlineRefreshTimer);
  outlineRefreshTimer = setTimeout(() => {
    outlineRefreshTimer = null;
    // rAF 确保 Vditor 内部 DOM 操作（如 ### 转换为 h3[data-block]）已完成
    requestAnimationFrame(() => renderOutlineTree());
  }, 200);
}

// keyup 备用触发：Vditor 快捷转换（### / > / ``` 等）可能在 input 回调之后
// 才完成 DOM 创建，用 keyup 兜底确保目录不遗漏
document.addEventListener('keyup', (e) => {
  if (currentCodeMode || !vditorReady) return;
  const vditorEl = document.getElementById('vditor');
  if (vditorEl && vditorEl.contains(e.target)) {
    scheduleOutlineRefresh();
  }
});

document.getElementById('outline-content').addEventListener('click', (e) => {
  const chev = e.target.closest('[data-toggle]');
  if (chev) {
    e.preventDefault(); e.stopPropagation();
    const id = chev.getAttribute('data-toggle');
    const c = getCollapsed();
    if (c.has(id)) c.delete(id); else c.add(id);
    saveCollapsed(c);
    renderOutlineTree();
    return;
  }
  const item = e.target.closest('.ol-item');
  if (!item) return;
  e.preventDefault(); e.stopPropagation();
  const targetId = item.dataset.id;
  const heading = document.getElementById(targetId);
  if (!heading) return;
  try { heading.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'auto' }); } catch (err) { console.warn('[MarkMate:renderer]', err); }
  // 同步源码面板滚动到对应位置
  if (sourceVisible) {
    const editorScroll = getEditorScrollEl();
    if (editorScroll) syncScrollRatio(editorScroll, sourceEditor);
  }
  showJumpToast({ textContent: item.querySelector('.ol-text')?.textContent || '' });
  flashHeading(heading);
  document.querySelectorAll('#outline-tree .ol-item').forEach(el => el.classList.remove('active'));
  item.classList.add('active');
}, true);

let jumpToastEl = null;
let jumpToastTimer = null;
function showJumpToast(span) {
  const txt = (span.textContent || '').trim().slice(0, 40);
  showToast('已跳转到：' + txt, { duration: 1800, error: false });
}
// 提示条。普通提示停留 2.5 秒，出错类至少 4.5 秒；可带一个动作按钮（如「在文件夹中显示」）。
function ensureToastEl() {
  if (!jumpToastEl) { jumpToastEl = document.createElement('div'); jumpToastEl.id = 'mp-jump-toast'; document.body.appendChild(jumpToastEl); }
  return jumpToastEl;
}
function hideToast() {
  clearTimeout(jumpToastTimer);
  if (jumpToastEl) { jumpToastEl.classList.remove('show'); jumpToastEl.classList.remove('has-action'); }
}
function showToast(msg, opts) {
  opts = opts || {};
  if (!msg) { hideToast(); return; }
  const el = ensureToastEl();
  const isError = opts.error != null ? !!opts.error : /^(❌|⚠)|失败|出错|无法|不能|没有权限/.test(msg);
  el.textContent = '';
  const span = document.createElement('span');
  span.className = 'mp-toast-msg';
  span.textContent = msg;
  el.appendChild(span);
  el.classList.toggle('error', isError);
  el.classList.toggle('has-action', !!opts.actionText);
  if (opts.actionText && typeof opts.onAction === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mp-toast-action';
    btn.textContent = opts.actionText;
    btn.addEventListener('click', () => { hideToast(); try { opts.onAction(); } catch (err) { console.warn('[MarkMate:toast]', err); } });
    el.appendChild(btn);
  }
  el.classList.remove('show'); void el.offsetWidth; el.classList.add('show');
  clearTimeout(jumpToastTimer);
  const dur = opts.duration || (isError ? 4500 : 2500);
  jumpToastTimer = setTimeout(() => { jumpToastEl && jumpToastEl.classList.remove('show'); jumpToastEl && jumpToastEl.classList.remove('has-action'); }, dur);
}
function showQuickToast(msg, opts) { showToast(msg, opts); }
function flashHeading(el) {
  if (!el) return;
  el.classList.remove('mp-heading-flash'); void el.offsetWidth; el.classList.add('mp-heading-flash');
  setTimeout(() => el.classList.remove('mp-heading-flash'), 1700);
}

function moveVditorOutline() {
  const container = document.getElementById('outline-content');
  if (!container) return;
  if (container.querySelector('.vditor-outline')) return;
  const vdOutline = document.querySelector('.vditor-outline');
  if (!vdOutline) return;
  container.innerHTML = '';
  container.appendChild(vdOutline);
  const titleEl = vdOutline.querySelector('.vditor-outline__title');
  if (titleEl) titleEl.style.display = 'none';
}

function toggleOutline() {
  outlineVisible = !outlineVisible;
  outlineEl.classList.toggle('hidden', !outlineVisible);
  if (outlineVisible) {
    const w = outlineEl.dataset.userWidth || '240';
    outlineEl.style.width = w + 'px';
    moveVditorOutline();
  } else {
    outlineEl.style.width = '';
  }
}
document.getElementById('outline-toggle').addEventListener('click', (e) => { e.preventDefault(); toggleOutline(); });

// ========= 侧栏 Tab 切换 =========
const RECENT_KEY = 'markmate-recent-files';
const FAV_KEY = 'markmate-favorites';
const MAX_RECENT = 10;
let sidebarTab = 'outline';
const outlineContent = document.getElementById('outline-content');
const filesContent = document.getElementById('files-content');

function switchSidebarTab(tab) {
  sidebarTab = tab;
  document.querySelectorAll('.outline-tab').forEach(b => { b.classList.toggle('active', b.dataset.tab === tab); });
  if (outlineContent) { outlineContent.classList.toggle('hidden', tab !== 'outline'); outlineContent.style.display = tab === 'outline' ? '' : 'none'; }
  if (filesContent) { filesContent.classList.toggle('hidden', tab !== 'files'); filesContent.style.display = tab === 'files' ? '' : 'none'; }
  if (tab === 'outline') renderOutlineTree();
  if (tab === 'files') refreshFileList();
}
// 打开 JSON / YAML 等数据文件时，侧栏自动切到「文件」页签（这类文件没有大纲）；回到文档时再切回去
let sidebarTabBeforeCode = null;
function syncSidebarForTab(tab) {
  if (tab && tab.codeMode) {
    if (sidebarTab === 'outline') { sidebarTabBeforeCode = 'outline'; switchSidebarTab('files'); }
  } else if (sidebarTabBeforeCode) {
    const back = sidebarTabBeforeCode;
    sidebarTabBeforeCode = null;
    switchSidebarTab(back);
  }
}
document.querySelectorAll('.outline-tab').forEach(btn => { btn.addEventListener('click', () => { sidebarTabBeforeCode = null; switchSidebarTab(btn.dataset.tab); }); });

// ========= 文件管理 =========
const FILES_COLLAPSE_KEY = 'markmate-files-collapsed-sections';
const FILES_COLLAPSE_INIT_KEY = 'markmate-files-collapsed-initialized';
let filesSearchQuery = '';

// 文件列表防抖刷新（快速切 tab 时不会反复 IPC 读目录）
let _fileListTimer = null;
function debouncedRefreshFileList() {
  if (sidebarTab !== 'files') return;
  if (_fileListTimer) clearTimeout(_fileListTimer);
  _fileListTimer = setTimeout(() => { _fileListTimer = null; refreshFileList(); }, 150);
}

// 用户在侧栏「打开文件夹…」里选的文件夹：优先于「当前文件所在目录」，直到打开了这个文件夹之外的文件
let userFolderPath = null;
function isPathInside(child, parent) {
  const norm = (x) => String(x).replace(/\\/g, '/').replace(/\/+$/, '');
  const c = norm(child), p = norm(parent);
  return c === p || c.startsWith(p + '/');
}
function applyPickedFolder(dirPath) {
  userFolderPath = dirPath;
  _dirCache = { dir: null, entries: null, time: 0 };
  const c = getCollapsedSections();
  if (c.has('folder')) { c.delete('folder'); saveCollapsedSections(c); }
  if (!outlineVisible) toggleOutline();
  sidebarTabBeforeCode = null;
  switchSidebarTab('files');
}
async function pickFolderDialog() {
  if (!window.markmate.pickFolder) { showToast('当前版本还不能在这里选文件夹，请先打开其中一个文件'); return; }
  try {
    const r = await window.markmate.pickFolder();
    if (r && r.ok && r.dirPath) applyPickedFolder(r.dirPath);
  } catch (err) { console.warn('[MarkMate:folder]', err); showToast('没能打开文件夹，请再试一次'); }
}
// 菜单「文件 › 打开文件夹…」选好后，主进程通知过来
if (window.markmate.onFolderPicked) {
  window.markmate.onFolderPicked((payload) => { if (payload && payload.dirPath) applyPickedFolder(payload.dirPath); });
}

// 目录缓存（同一目录不重复 IPC）
let _dirCache = { dir: null, entries: null, time: 0 };
function getCachedDirectory(dir) {
  const now = Date.now();
  if (_dirCache.dir === dir && (now - _dirCache.time) < 2000) return _dirCache.entries;
  return null;
}
function setCachedDirectory(dir, entries) {
  _dirCache = { dir, entries, time: Date.now() };
}

function getCollapsedSections() {
  try {
    if (!localStorage.getItem(FILES_COLLAPSE_INIT_KEY)) {
      localStorage.setItem(FILES_COLLAPSE_INIT_KEY, '1');
      localStorage.setItem(FILES_COLLAPSE_KEY, JSON.stringify([]));
      return new Set();
    }
    return new Set(JSON.parse(localStorage.getItem(FILES_COLLAPSE_KEY) || '[]'));
  } catch (err) { console.warn('[MarkMate:outline]', err); return new Set(); }
}
function saveCollapsedSections(set) { localStorage.setItem(FILES_COLLAPSE_KEY, JSON.stringify([...set])); }
function isSectionCollapsed(name) { return getCollapsedSections().has(name); }
function toggleSection(name) {
  const c = getCollapsedSections(); const wasCollapsed = c.has(name);
  if (wasCollapsed) c.delete(name); else c.add(name);
  saveCollapsedSections(c); applySectionCollapsed();
  if (name === 'folder' && wasCollapsed && currentFilePath) refreshFileList();
}
function applySectionCollapsed() {
  document.querySelectorAll('#files-content .files-section').forEach(sec => {
    const name = sec.dataset.section; const collapsed = isSectionCollapsed(name);
    sec.classList.toggle('collapsed', collapsed);
    const chev = sec.querySelector('.fs-chevron');
    if (chev) chev.textContent = collapsed ? '▸' : '▾';
  });
}
document.addEventListener('click', (e) => { const t = e.target.closest('[data-toggle]'); if (!t || !t.classList.contains('files-section-title')) return; toggleSection(t.dataset.toggle); }, false);
document.addEventListener('input', (e) => { if (e.target && e.target.id === 'files-search-input') { filesSearchQuery = e.target.value.trim().toLowerCase(); refreshFileList(); } });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && e.target && e.target.id === 'files-search-input') { e.target.value = ''; filesSearchQuery = ''; refreshFileList(); } });

// ============ 编辑区锚点链接拦截（[toc] 目录 / #anchor 跳转）============
// Vditor wysiwyg 模式下 .vditor-toc a[href="#xxx"] 和其他锚点链接默认会触发
// Electron 异常导航（打开空白页/新窗口）。这里拦截并转为文档内 scrollIntoView。
document.addEventListener('click', (e) => {
  const anchorLink = e.target.closest('a[href^="#"]');
  if (!anchorLink) return;
  const href = anchorLink.getAttribute('href');
  if (!href || href === '#') return;
  // 只处理指向同页内 id 的锚点链接
  const targetId = href.slice(1);
  if (!targetId) return;
  e.preventDefault();
  e.stopPropagation();
  // 在编辑器区域内查找目标元素
  let targetEl;
  try {
    targetEl = document.getElementById(targetId);
    if (!targetEl) {
      // fallback: 通过 name 属性查找
      targetEl = document.querySelector('[name="' + CSS.escape(targetId) + '"]');
    }
  } catch (err) { console.warn('[MarkMate:renderer]', err); }
  // fallback 2: Vditor wysiwyg 的 heading id 与 toc href 不一致（slugify 规则不同或无 id）
  // 改用链接文本匹配编辑区内的 <h> 元素
  if (!targetEl) {
    const linkText = (anchorLink.textContent || '').trim();
    if (linkText) {
      const editArea = document.querySelector('.vditor-ir, .vditor-wysiwyg');
      if (editArea) {
        const headings = editArea.querySelectorAll('h1[data-block], h2[data-block], h3[data-block], h4[data-block], h5[data-block], h6[data-block]');
        for (const h of headings) {
          // 取 heading 的纯文本内容（去掉子元素如语法标记）
          const span = h.querySelector('[data-render="1"]') || h;
          const ht = (span.innerText || h.innerText || '').replace(/^#+\s*/, '').trim();
          if (ht === linkText || ht.includes(linkText) || linkText.includes(ht)) {
            targetEl = h; break;
          }
        }
      }
    }
  }
  if (!targetEl) {
    showQuickToast('未找到目标章节：' + targetId);
    return;
  }
  try { targetEl.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'auto' }); } catch (err) { console.warn('[MarkMate:renderer]', err); }
  const linkText = (anchorLink.textContent || '').trim().slice(0, 40);
  showJumpToast({ textContent: linkText || targetId });
  flashHeading(targetEl);
}, true);

function matchQuery(file) {
  if (!filesSearchQuery) return true;
  const q = filesSearchQuery;
  return (file.name || '').toLowerCase().includes(q) || (file.path || '').toLowerCase().includes(q);
}

async function refreshFileList() {
  const favs = getFavorites().filter(matchQuery);
  renderFileSection('fav-list', favs.map(f => ({ ...f, isFav: true })), true);
  const favCountEl = document.getElementById('fav-count');
  if (favCountEl) favCountEl.textContent = favs.length ? favs.length : '';
  const recent = getRecentFiles().filter(matchQuery);
  renderFileSection('recent-list', recent.map(f => ({ ...f, isFav: isFavorited(f.path) })), false);
  const recentCountEl = document.getElementById('recent-count');
  if (recentCountEl) recentCountEl.textContent = recent.length ? recent.length : '';
  const folderEl = document.getElementById('folder-list');
  const folderCountEl = document.getElementById('folder-count');
  const dir = userFolderPath || (currentFilePath ? dirName(currentFilePath) : null);
  const pickRow = window.markmate.pickFolder
    ? '<div class="file-item folder-pick" data-action="pick-folder" title="选择一个文件夹，把里面的文件列在这里">📂 打开其它文件夹…</div>' : '';
  if (!dir) {
    folderEl.innerHTML = '<div class="folder-empty"><div class="folder-empty-text">还没选择文件夹</div>'
      + (window.markmate.pickFolder
        ? '<button type="button" class="folder-empty-btn" data-action="pick-folder">打开文件夹…</button>'
        : '<div class="folder-empty-sub">打开一个文件后，这里会列出它所在文件夹里的文件</div>')
      + '</div>';
    if (folderCountEl) folderCountEl.textContent = '';
  } else if (isSectionCollapsed('folder')) {
    folderEl.innerHTML = '<div class="file-item file-empty">展开后加载这个文件夹里的文件…</div>';
    if (folderCountEl) folderCountEl.textContent = '';
  } else {
    try {
      // 优先用缓存，避免每次切 tab 都 IPC 读目录
      let entries = getCachedDirectory(dir);
      if (!entries) {
        entries = await window.markmate.listDirectory(dir);
        setCachedDirectory(dir, entries);
      }
      const allEntries = entries.filter(matchQuery);
      if (folderCountEl) folderCountEl.textContent = allEntries.length ? allEntries.length : '';
      if (!allEntries.length) {
        folderEl.innerHTML = `<div class="file-item file-empty">${filesSearchQuery ? '没有匹配的文件' : '这个文件夹里没有可打开的文件'}</div>`;
      } else {
        renderFileSection('folder-list', allEntries.map(f => ({ ...f, isFav: isFavorited(f.path) })), false);
      }
      folderEl.insertAdjacentHTML('afterbegin', `<div class="folder-path" title="${escapeAttr(dir)}">${escapeHtml(baseName(dir) || dir)}</div>`);
      folderEl.insertAdjacentHTML('beforeend', pickRow);
    } catch (err) {
      folderEl.innerHTML = '<div class="file-item file-empty">无法读取这个文件夹</div>' + pickRow;
      if (folderCountEl) folderCountEl.textContent = '';
    }
  }
  updateFavoriteBtn();
  applySectionCollapsed();
}

function fileIconFor(file) {
  if (file.isDir) return '📁';
  const ext = (file.name || '').split('.').pop().toLowerCase();
  if (ext === 'md') return '📝';
  if (ext === 'json' || ext === 'jsonl') return '📊';
  if (ext === 'xml') return '📋';
  if (ext === 'yml' || ext === 'yaml') return '⚙️';
  return '📄';
}

function renderFileSection(containerId, files, isFavSection) {
  const container = document.getElementById(containerId);
  if (!files.length) {
    container.innerHTML = `<div class="file-item file-empty">${isFavSection ? '还没有收藏，点文件右边的 ☆ 就能收藏' : '还没有打开过文件'}</div>`;
    return;
  }
  container.innerHTML = files.map(f => {
    const isDir = f.isDir;
    const starOn = f.isFav;
    const isCur = currentFilePath && f.path === currentFilePath;
    const star = starOn ? '★' : '☆';
    const starTitle = starOn ? '取消收藏' : '加入收藏';
    const dirAttr = isDir ? ' data-is-dir="1"' : '';
    return `<div class="file-item ${isCur ? 'current' : ''}" data-path="${escapeAttr(f.path)}"${dirAttr} title="${escapeAttr(f.path)}">
      <span class="fi-icon">${fileIconFor(f)}</span>
      <span class="fi-name">${escapeHtml(f.name)}</span>
      ${isDir ? '' : `<span class="fi-star ${starOn ? 'favorited' : ''}" data-action="fav" title="${starTitle}">${star}</span>`}
    </div>`;
  }).join('');
  // 事件委托已在 files-content 上统一绑定，不再逐元素加监听器
}

// HTML 属性值转义（值始终包在双引号内）。此前是直接删除特殊字符，
// 会破坏含 & " ' < > 的真实文件路径（如 "A&B/note.md" → "AB/note.md" 打不开）。
// 改为标准 HTML 实体转义，既安全又保真。
function escapeAttr(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
}

// 文件列表事件委托（不再逐元素绑监听器，大幅减少 DOM 操作）
document.getElementById('files-content').addEventListener('click', (e) => {
  if (e.target.closest('[data-action="pick-folder"]')) { e.stopPropagation(); pickFolderDialog(); return; }
  const favStar = e.target.closest('[data-action="fav"]');
  if (favStar) {
    e.stopPropagation();
    const fileItem = favStar.closest('.file-item');
    if (!fileItem) return;
    const fp = fileItem.dataset.path;
    const name = fileItem.querySelector('.fi-name')?.textContent || baseName(fp);
    if (!fp) return;
    const nowFav = toggleFavorite(fp, name);
    showQuickToast(nowFav ? '已加入左侧收藏夹' : '已取消收藏');
    refreshFileList();
    return;
  }
  const fileItem = e.target.closest('.file-item');
  if (fileItem && fileItem.dataset.path) {
    if (fileItem.dataset.isDir) {
      // 点击文件夹：在 Finder 中打开
      window.markmate.openFolder(fileItem.dataset.path);
    } else {
      window.markmate.openFileByPath(fileItem.dataset.path);
    }
  }
});

// 文件列表右键菜单
let fileContextMenuTarget = null;
const fileContextMenu = document.getElementById('file-context-menu');

function showFileContextMenu(fileItem, x, y) {
  fileContextMenuTarget = fileItem.dataset.path;
  fileContextMenu.classList.remove('hidden');
  fileContextMenu.style.left = x + 'px';
  fileContextMenu.style.top = y + 'px';
  // 边界修正
  const rect = fileContextMenu.getBoundingClientRect();
  if (rect.right > window.innerWidth) fileContextMenu.style.left = (window.innerWidth - rect.width - 4) + 'px';
  if (rect.bottom > window.innerHeight) fileContextMenu.style.top = (window.innerHeight - rect.height - 4) + 'px';
}

function _handleFileListRightClick(e) {
  const fileItem = e.target.closest('.file-item');
  if (!fileItem) return;
  // 右键菜单目前仅对文件夹条目提供「在 Finder/文件夹中打开」
  if (fileItem.dataset.isDir) {
    e.preventDefault();
    showFileContextMenu(fileItem, e.clientX, e.clientY);
  }
}

// contextmenu 事件（鼠标右键 / Ctrl+点击）
document.getElementById('files-content').addEventListener('contextmenu', (e) => {
  _handleFileListRightClick(e);
});

// mouseup 事件兜底（macOS 触控板双指点按）
document.getElementById('files-content').addEventListener('mouseup', (e) => {
  if (e.button !== 2) return;
  _handleFileListRightClick(e);
});

// 隐藏文件列表右键菜单（复用全局 click 监听器）
document.addEventListener('click', (e) => {
  if (!fileContextMenu.classList.contains('hidden') && !fileContextMenu.contains(e.target)) {
    fileContextMenu.classList.add('hidden');
  }
});

// 文件列表右键菜单点击处理
fileContextMenu.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn || !fileContextMenuTarget) return;
  const action = btn.dataset.action;
  fileContextMenu.classList.add('hidden');
  if (action === 'open-folder') window.markmate.openFolder(fileContextMenuTarget);
  fileContextMenuTarget = null;
});

function updateFavoriteBtn() {
  const btn = document.getElementById('favorite-toggle');
  if (!btn) return;
  const fav = currentFilePath && isFavorited(currentFilePath);
  btn.classList.toggle('favorited', !!fav);
  btn.title = !currentFilePath ? '文档保存成文件后才能收藏' : (fav ? `取消收藏（${modKey()}D）` : `收藏当前文件（${modKey()}D）`);
}

switchSidebarTab('outline');
// 启动时先从主进程 JSON 恢复数据（如果 localStorage 为空），再刷新列表
restoreAppDataIfNeeded().then(() => refreshFileList());

// ========= 拖拽分隔条 =========
function initResizers() {
  const outlineResizer = document.getElementById('outline-resizer');
  const sourceResizer = document.getElementById('source-resizer');
  const sourcePane = document.getElementById('source-pane');
  let dragging = null; let startX = 0; let startW = 0;

  function onDown(e, which) {
    dragging = which; startX = e.clientX;
    const target = which === 'outline' ? outlineEl : sourcePane;
    startW = target.getBoundingClientRect().width;
    const resizer = which === 'outline' ? outlineResizer : sourceResizer;
    resizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none';
    e.preventDefault();
  }
  function onMove(e) {
    if (!dragging) return;
    const delta = e.clientX - startX;
    const newW = dragging === 'outline' ? startW + delta : startW - delta;
    const clamped = Math.max(120, Math.min(520, newW));
    const target = dragging === 'outline' ? outlineEl : sourcePane;
    const num = Math.round(clamped);
    target.style.width = num + 'px';
    target.dataset.userWidth = num;
  }
  function onUp() {
    if (!dragging) return;
    const resizer = dragging === 'outline' ? outlineResizer : sourceResizer;
    resizer.classList.remove('dragging');
    document.body.style.cursor = ''; document.body.style.userSelect = '';
    dragging = null;
  }
  outlineResizer.addEventListener('mousedown', (e) => onDown(e, 'outline'));
  outlineResizer.addEventListener('click', (e) => { if (outlineEl.classList.contains('hidden')) toggleOutline(); });
  sourceResizer.addEventListener('mousedown', (e) => onDown(e, 'source'));
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
}
initResizers();

// ========= 源码面板双向同步 =========
function markDirty(dirty) {
  const prevDirty = isDirty;
  isDirty = dirty;
  window.markmate.setDirty(dirty);
  if (dirty) scheduleAutoSave();
  // 仅脏状态变化时才更新 tab 栏（避免频繁 innerHTML）
  const tab = getActiveTab();
  if (tab) {
    tab.dirty = dirty;
    if (prevDirty !== dirty) renderTabBar();
  }
  refreshSaveStatus();
}

const AUTO_SAVE_DEBOUNCE = 1500;
let autoSaveTimer = null;
let lastSavedContent = null;
function scheduleAutoSave() {
  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  // 定时器必须记住是哪个 tab 排的。否则在 A 里打字后 1.5 秒内切到 B，
  // 这个定时器会在 B 的上下文里触发：读到 B 的编辑器内容、写进 B 的文件路径。
  // 若 B 是超大 JSON（codeEditor 为空），等于把 B 整个文件清成 0 字节。
  const ownerTabId = activeTabId;
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    if (ownerTabId !== activeTabId) return;   // 已切走 → 这次自动保存作废
    doAutoSave();
  }, AUTO_SAVE_DEBOUNCE);
}
function getEditorContent() {
  if (editorSuspended && !currentCodeMode) {
    const tab = getActiveTab();
    if (tab && typeof tab.content === 'string') return tab.content;
  }
  if (currentCodeMode) return codeEditor ? codeEditor.value : '';
  if (vditor && vditorReady) {
    return Feel.withGapsRemoved(document.querySelector('.vditor-wysiwyg'), () => vditor.getValue() || '');
  }
  return '';
}

// 取「用于落盘」的内容——所有会写入磁盘或写入 tab.content 的地方都必须用这个，不要直接用 getEditorContent()。
//
// 原因：查找高亮是真实插入编辑器 contenteditable 的 <mark> 元素，而 vditor 开了 markdown.mark，
// getValue() 会把 <mark> 反序列化成 Markdown 的 ==text==。⌘F 搜一次再保存，文件里所有命中词
// 就被永久包上 ==，且每次搜不同词还会叠加。所以取值前必须先还原 DOM。
// 取完按需重建高亮，不打断用户正在进行的搜索（保留命中项索引，仅不重新滚动）。
//
// 注意不要把这段逻辑塞进 getEditorContent()：那个函数被 updateStats 以 300ms 防抖高频调用，
// 在里面反复拆建 DOM 会导致高亮闪烁并拖慢输入。
function getContentForSave() {
  let hadMarks = false;
  // findHighlightMarks 等查找状态用 let 声明在文件后部，早期调用会命中 TDZ，用 try 兜住
  try { hadMarks = !currentCodeMode && findHighlightMarks.length > 0; } catch (err) { hadMarks = false; }
  if (!hadMarks) return getEditorContent();

  const q = findInput ? findInput.value : '';
  const keepIndex = findIndex;
  clearFindHighlights();
  const content = getEditorContent();
  // 重建高亮，让查找栏保持可用
  if (findActive && q) {
    findMatches = highlightInCurrentView(q);
    if (findMatches.length) {
      findIndex = Math.min(Math.max(keepIndex, 0), findMatches.length - 1);
      findMatches[findIndex].classList.add('mp-find-current');
    }
  }
  return content;
}

// 当前是否为"分页局部视图"：JSONL 多页时 codeEditor 仅含当前页，
// 此时直接保存会用当前页覆盖整个文件，必须拦截。
function isPagedPartialView() {
  return !!(currentCodeMode
    && currentCodeMode.lang === 'jsonl'
    && jsonlTotalLines > JSONL_PAGE_SIZE);
}

// 判断当前是否处于 JSONL 对话视图（不是 tree/code 视图）
function isChatViewMode() {
  return !!(currentCodeMode && currentCodeMode.lang === 'jsonl' && currentJsonView === 'chat');
}

// JSONL「原始」视图下把当前页的文本回写进 jsonlCachedLines 的对应区间。
// 必须在任何取整文件内容（buildJsonlContentFromEdits）之前调用一次，否则：
// buildJsonlContentFromEdits 只合并 chatEdits、完全不看 codeEditor.value，
// 用户在原始视图里改的字会被 ⌘S 静默丢弃 —— 提示"保存成功"，写回去的却是原内容。
// 返回 false 表示无法安全回写（行数被改动），调用方应放弃本次保存。
function commitRawPageToCache() {
  if (!(currentCodeMode && currentCodeMode.lang === 'jsonl')) return true;
  if (currentJsonView !== 'raw') return true;
  if (!jsonlCachedLines || !codeEditor) return true;

  const pageLines = (codeEditor.value || '').split('\n').filter(l => l.trim());
  const lines = jsonlActiveLines();
  // 筛选生效时，页内第 i 行对应的是 jsonlCachedLines 里的 jsonlFilterIdx[i]，不是 i
  const idxMap = jsonlFilterLines ? (jsonlFilterIdx || []) : null;
  const start = jsonlPage * JSONL_PAGE_SIZE;
  const end = Math.min(start + JSONL_PAGE_SIZE, lines.length);
  const expected = end - start;

  if (pageLines.length !== expected) {
    // 行数变了就无法一一对应回原下标，强行写会错位覆盖掉别的条目
    showQuickToast(`「编辑文本」里的行数由 ${expected} 变成了 ${pageLines.length}，没法放回原来的位置；请恢复行数，或用「另存筛选结果」另存`);
    return false;
  }
  for (let i = 0; i < expected; i++) {
    const cachedIdx = idxMap ? idxMap[start + i] : (start + i);
    if (cachedIdx == null || cachedIdx < 0 || cachedIdx >= jsonlCachedLines.length) continue;
    jsonlCachedLines[cachedIdx] = pageLines[i];
  }
  return true;
}

// 将 chatEdits 合并到 jsonlCachedLines 后构建完整文件内容
// 供保存/关闭等需要整文件回写的场景使用（与 saveChatEdits 共用合并逻辑）
function buildJsonlContentFromEdits() {
  if (!jsonlCachedLines) return getEditorContent();
  const merged = jsonlCachedLines.slice();
  for (const [cachedIdx, entry] of chatEdits.entries()) {
    if (cachedIdx < 0 || cachedIdx >= merged.length) continue;
    try { merged[cachedIdx] = JSON.stringify(entry); } catch (err) { console.warn('[MarkMate:renderer]', err); }
  }
  return merged.join('\n') + '\n';
}

async function doAutoSave() {
  autoSaveTimer = null;
  if (editorSuspended && !currentCodeMode) return;
  if (!currentCodeMode && (!vditor || !vditorReady)) return;
  // 分页视图下 codeEditor 只含当前页，自动保存会用当前页覆盖整个文件 → 禁止
  if (isPagedPartialView()) {
    setAutoSaveStatus('多页文件不会自动保存（现在只显示了当前页）· 按 ' + modKey() + 'S 保存', 'warn');
    return;
  }
  // 超大 JSON 走的是「不把全文塞进 textarea」的分支，codeEditor 是空的 → 绝不能自动保存
  if (jsonRawTooBig) {
    setAutoSaveStatus('文件太大，仅供查看，不会自动保存', 'warn');
    return;
  }
  // 结构化视图（tree/chat）下 codeEditor 的内容不代表整个文件
  if (currentCodeMode && (currentCodeMode.lang === 'json' || currentCodeMode.lang === 'jsonl')
      && currentJsonView && currentJsonView !== 'raw' && !jsonlCachedLines) {
    return;
  }
  const content = getContentForSave();
  // 最后一道保险：用空内容覆盖一个已有文件，在这个产品里永远不是合法操作
  if (!content && currentFilePath) {
    // 内部保险：不打扰用户，只留日志
    console.warn('[MarkMate:autosave] 已跳过一次异常的空内容保存');
    return;
  }
  if (content === lastSavedContent) return;
  try {
    const res = await window.markmate.autoSave(content);
    if (res && res.saved) {
      lastSavedContent = content;
      markDirty(false);
      // 落盘成功后同步回 tab.content：markDirty(false) 之后 captureTabState 不再依赖 isDirty，
      // 但这里显式回写可以保证「磁盘内容 == tab.content」这个不变量始终成立
      const t = getActiveTab();
      if (t) { t.content = content; t.dirty = false; }
      markSaved();
    } else if (res && res.conflict) {
      setAutoSaveStatus('这个文件被其它程序改过，已暂停自动保存 · 点这里处理', 'conflict');
    } else if (res && res.draft) {
      // 没有文件路径：内容只暂存在草稿里，提醒用户存成文件
      refreshSaveStatus();
    } else if (res && res.error) {
      setAutoSaveStatus('自动保存失败（可能没有写入权限）· 可按 ' + modShiftKey('S') + ' 另存为', 'error');
    }
  } catch (err) {
    setAutoSaveStatus('自动保存失败（可能没有写入权限）· 可按 ' + modShiftKey('S') + ' 另存为', 'error');
  }
}
function nowHM() { const d = new Date(); return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0') + ':' + String(d.getSeconds()).padStart(2,'0'); }
function fmtHM(ts) { const d = new Date(ts); return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0'); }

// ── 保存状态（状态栏常驻）──
// 三种常见状态：✓ 已保存 22:10 / ● 有未保存的修改 / 还没存成文件 · 按 ⌘S 选择保存位置。
// setAutoSaveStatus(text, kind) 用来临时覆盖（出错、冲突等），下一次状态刷新时恢复。
let saveStatusKind = '';
function setAutoSaveStatus(text, kind) {
  const el = document.getElementById('status-autosave');
  if (!el) return;
  saveStatusKind = kind || 'info';
  el.textContent = text || '';
  el.className = 'save-' + saveStatusKind;
  updateSaveStatusAffordance(el);
}
function updateSaveStatusAffordance(el) {
  el = el || document.getElementById('status-autosave');
  if (!el) return;
  const clickable = saveStatusKind === 'conflict' || ((saveStatusKind === 'ok') && !!currentFilePath);
  el.classList.toggle('clickable', clickable);
  if (saveStatusKind === 'conflict') el.title = '点击选择：用我的版本覆盖，或先取消再另存为';
  else if (saveStatusKind === 'ok' && currentFilePath) el.title = '点击查看历史版本，可找回之前的内容';
  else el.removeAttribute('title');
}
function refreshSaveStatus() {
  const tab = getActiveTab();
  const dirty = isDirty || !!(chatEdits && chatEdits.size > 0);
  let text = '', kind = '';
  if (!currentFilePath) {
    if (dirty) { text = '还没存成文件 · 按 ' + modKey() + 'S 选择保存位置'; kind = 'warn'; }
  } else if (dirty) {
    text = '● 有未保存的修改'; kind = 'dirty';
  } else {
    text = tab && tab.savedAt ? '✓ 已保存 ' + fmtHM(tab.savedAt) : '✓ 已保存'; kind = 'ok';
  }
  const el = document.getElementById('status-autosave');
  if (!el) return;
  if (el.textContent === text && saveStatusKind === (kind || 'none')) return;
  saveStatusKind = kind || 'none';
  el.textContent = text;
  el.className = 'save-' + saveStatusKind;
  updateSaveStatusAffordance(el);
}
// 一次保存成功后调用：记下时间并刷新状态
function markSaved() {
  const t = getActiveTab();
  if (t) t.savedAt = Date.now();
  saveStatusKind = '';
  refreshSaveStatus();
}

// 字数：中文按字、英文按词（Markdown 与代码文件统一显示成「N 字」）
function countWordsInText(text) {
  const cn = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const en = (text.match(/[a-zA-Z]+/g) || []).length;
  return cn + en;
}
// 「行 列」只在能直接敲字的纯文本视图里有意义；Markdown 所见即所得、JSON 树形 / 对话视图下隐藏
function updateCursorVisibility() {
  if (!statusCursor) return false;
  const lang = currentCodeMode && currentCodeMode.lang;
  const structured = lang === 'json' || lang === 'jsonl';
  const show = !!currentCodeMode && (!structured || currentJsonView === 'raw');
  statusCursor.style.display = show ? '' : 'none';
  return show;
}
function updateStats() {
  if (currentCodeMode) { updateStatsForCode(); return; }
  // 编辑器还没就绪（刚切 Tab / 刚重建）时，用当前 Tab 的内容算，避免沿用上一个文件的数字
  let text;
  if (vditor && vditorReady && !editorSuspended) text = getEditorContent();
  else { const tab = getActiveTab(); text = tab && typeof tab.content === 'string' ? tab.content : (pendingValue || ''); }
  statusWords.textContent = `${countWordsInText(text)} 字`;
  updateCursorVisibility();
}

// 字数统计无需实时，按键时 debounce，避免每个字符跑两次全文正则
let statsDebounceTimer = null;
function scheduleUpdateStats() {
  if (statsDebounceTimer) clearTimeout(statsDebounceTimer);
  statsDebounceTimer = setTimeout(() => { statsDebounceTimer = null; updateStats(); }, 300);
}

function syncSourceFromVditor(immediate) {
  if (!vditor || !vditorReady) return;
  if (syncingFromSource) return;
  // 源码面板没显示时，没必要序列化全文同步（切到源码面板时会补一次 immediate）
  if (!sourceVisible && !immediate) return;
  if (sourceEditor.matches(':focus')) return;
  // 必须用 getContentForSave：否则查找高亮的 <mark> 会以 ==text== 形式显示在源码面板里，
  // 用户一旦在源码面板里编辑，这些 == 会被反向 setValue 回 vditor，不保存就已经污染了文档。
  const val = getContentForSave();
  if (sourceEditor.value === val) return;
  syncingFromVditor = true;
  sourceEditor.value = val;
  syncingFromVditor = false;
}
let syncSourceDebounceTimer = null;
function scheduleSyncSourceFromVditor() {
  if (!sourceVisible) return; // 面板隐藏时彻底跳过
  if (syncSourceDebounceTimer) clearTimeout(syncSourceDebounceTimer);
  syncSourceDebounceTimer = setTimeout(() => { syncSourceDebounceTimer = null; syncSourceFromVditor(); }, 300);
}
function syncVditorFromSource() {
  if (!vditor || !vditorReady) return;
  if (syncingFromVditor) return;
  const val = sourceEditor.value;
  if (getEditorContent() === val) return;
  syncingFromSource = true;
  vditor.setValue(val);
  syncingFromSource = false;
  markDirty(true);
  updateStats();
  // Vditor setValue 不会触发 input 回调，手动刷新大纲
  scheduleOutlineRefresh();
}
sourceEditor.addEventListener('input', () => {
  if (syncingFromVditor) return;
  AutoCorrect.correctTextareaLine(sourceEditor); // 全角语法符号纠正（行首规则在此场景生效）
  markDirty(true);
  clearTimeout(sourceSyncTimer);
  sourceSyncTimer = setTimeout(() => { syncVditorFromSource(); }, 220);
  // 源码面板输入也要刷新大纲（Vditor setValue 不会触发 input 回调，这里提前触发）
  scheduleOutlineRefresh();
});
sourceEditor.addEventListener('blur', () => { clearTimeout(sourceSyncTimer); syncVditorFromSource(); });
// 源码面板点击某行 → 编辑器滚动到对应位置
sourceEditor.addEventListener('click', () => {
  if (!sourceVisible) return;
  const ed = getEditorScrollEl();
  if (!ed) return;
  const srcMax = sourceEditor.scrollHeight - sourceEditor.clientHeight;
  if (srcMax <= 0) return;
  const ratio = sourceEditor.scrollTop / srcMax;
  const edMax = ed.scrollHeight - ed.clientHeight;
  if (edMax <= 0) return;
  _scrollSyncActive = true;
  ed.scrollTop = Math.max(0, Math.min(ratio * edMax, edMax));
  requestAnimationFrame(() => { _scrollSyncActive = false; });
});

// ========= 双窗格滚动同步 =========
// 编辑器（Vditor）和源码面板（textarea）之间的按比例滚动同步
let _scrollSyncActive = false;

function getEditorScrollEl() {
  // Vditor wysiwyg 模式：滚动容器是 pre.vditor-reset（overflow:auto）
  const reset = document.querySelector('.vditor-reset');
  if (reset && reset.scrollHeight > reset.clientHeight) return reset;
  // Fallback：从 .vditor-reset 向上找第一个可滚动的祖先
  if (!reset) return null;
  let el = reset.parentElement;
  while (el && el !== document.body) {
    if (el.scrollHeight > el.clientHeight) {
      const style = window.getComputedStyle(el);
      if (style.overflowY === 'auto' || style.overflowY === 'scroll') return el;
    }
    el = el.parentElement;
  }
  return reset; // 兜底
}

function syncScrollRatio(from, to) {
  if (_scrollSyncActive) return;
  const fromMax = from.scrollHeight - from.clientHeight;
  if (fromMax <= 0) return;
  const ratio = from.scrollTop / fromMax;
  const toMax = to.scrollHeight - to.clientHeight;
  if (toMax <= 0) return;
  _scrollSyncActive = true;
  to.scrollTop = Math.max(0, Math.min(ratio * toMax, toMax));
  requestAnimationFrame(() => { _scrollSyncActive = false; });
}

let _scrollSyncInitDone = false;

function updateOutlineActiveOnScroll() {
  const tree = document.getElementById('outline-tree');
  if (!tree) return;
  const editorScroll = getEditorScrollEl();
  if (!editorScroll) return;
  const headings = editorScroll.querySelectorAll('h1[data-block], h2[data-block], h3[data-block], h4[data-block], h5[data-block], h6[data-block]');
  if (!headings.length) return;
  const scrollTop = editorScroll.scrollTop;
  const contRect = editorScroll.getBoundingClientRect();
  let current = null;
  for (const h of headings) {
    const hTop = h.getBoundingClientRect().top - contRect.top + scrollTop;
    if (hTop <= scrollTop + 24) current = h;
    else break;
  }
  if (!current) current = headings[0];
  const activeId = current.id;
  const items = tree.querySelectorAll('.ol-item');
  let activeItem = null;
  items.forEach(item => {
    const isActive = item.dataset.id === activeId;
    item.classList.toggle('active', isActive);
    if (isActive && !activeItem) activeItem = item;
  });
  if (activeItem) {
    activeItem.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
  }
}

function syncCaretToSource() {
  if (!sourceVisible) return;
  const ed = getEditorScrollEl();
  const src = sourceEditor;
  if (!ed || !src) return;
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  if (!rect.height && !rect.width) return; // 没有有效选区
  const edRect = ed.getBoundingClientRect();
  const caretTopInDoc = rect.top - edRect.top + ed.scrollTop;
  // 比例基准统一用可滚动距离 (scrollHeight - clientHeight)，与 syncScrollRatio 一致，
  // 避免光标同步源码面板时定位系统性偏移。
  const edMax = ed.scrollHeight - ed.clientHeight;
  if (edMax <= 0) return;
  const ratio = caretTopInDoc / edMax;
  const srcMax = src.scrollHeight - src.clientHeight;
  if (srcMax <= 0) return;
  src.scrollTop = Math.max(0, Math.min(ratio * srcMax, srcMax));
}

function initScrollSync() {
  // 源码面板 textarea 是固定 DOM，只绑定一次
  if (!_scrollSyncInitDone) {
    sourceEditor.addEventListener('scroll', () => {
      if (!sourceVisible) return;
      const ed = getEditorScrollEl();
      if (ed) syncScrollRatio(sourceEditor, ed);
    }, { passive: true });

    // 编辑器光标变化/点击 → 同步源码面板滚动
    let _selectionSyncTimer = null;
    const syncIfInEditor = () => {
      if (!vditorReady || currentCodeMode || !sourceVisible) return;
      const vditorEl = document.getElementById('vditor');
      if (!vditorEl || !vditorEl.contains(document.activeElement)) return;
      clearTimeout(_selectionSyncTimer);
      _selectionSyncTimer = setTimeout(() => {
        if (sourceVisible) syncCaretToSource();
      }, 60);
    };
    document.addEventListener('selectionchange', syncIfInEditor);
    document.addEventListener('click', (e) => {
      const vditorEl = document.getElementById('vditor');
      if (vditorEl && vditorEl.contains(e.target)) syncIfInEditor();
    }, true);

    _scrollSyncInitDone = true;
  }

  // 编辑器滚动容器随 Vditor 重建而变化，每次重新查找绑定
  // （旧 DOM 已销毁，不会累积监听器）
  const editorScroll = getEditorScrollEl();
  if (!editorScroll) return;
  let _outlineScrollActive = false;
  editorScroll.addEventListener('scroll', () => {
    if (sourceVisible) syncScrollRatio(editorScroll, sourceEditor);
    if (!_outlineScrollActive) {
      _outlineScrollActive = true;
      requestAnimationFrame(() => { _outlineScrollActive = false; updateOutlineActiveOnScroll(); });
    }
  }, { passive: true });
}

// ========= 主题 =========
function applyEditorTheme() {
  document.body.classList.toggle('dark', darkMode);
  document.body.setAttribute('data-theme-mode', themeMode);
  if (typeof updateThemeBtnTitle === 'function') updateThemeBtnTitle();
}
function applyThemeMode(persist = true) {
  darkMode = computeDark();
  applyEditorTheme();
  if (vditor && vditorReady) { vditor.setTheme(darkMode ? 'dark' : 'classic', darkMode ? 'dark' : 'light', darkMode ? 'native' : 'github'); }
  window.markmate.setNativeTheme(themeMode);
  if (persist) localStorage.setItem('markmate-theme', themeMode);
  notifyThemeState();
}
// 把「明暗模式 / 排版风格」同步给主进程，让菜单里的勾选和界面一致
function notifyThemeState() {
  if (window.markmate.sendThemeState) { try { window.markmate.sendThemeState({ mode: themeMode, style: styleTheme }); } catch (err) { console.warn('[MarkMate:theme]', err); } }
}
const THEME_MODE_NAMES = { light: '浅色', dark: '深色', system: '跟随系统' };
function setTheme(mode) {
  if (!['light', 'dark', 'system'].includes(mode)) return;
  themeMode = mode;
  applyThemeMode();
  showToast('当前：' + THEME_MODE_NAMES[mode], { error: false });
}
function toggleTheme() {
  const order = ['light', 'dark', 'system'];
  const next = order[(order.indexOf(themeMode) + 1) % order.length];
  // 先把排版风格复位再切明暗，避免风格自带的深浅色把这次切换盖掉
  if (styleTheme !== 'default') { styleTheme = 'default'; document.body.removeAttribute('data-style-theme'); localStorage.setItem('markmate-style-theme', 'default'); }
  setTheme(next);
}
systemDark.addEventListener('change', () => { if (themeMode === 'system') applyThemeMode(false); });
window.markmate.onNativeThemeUpdated((shouldDark) => {
  if (themeMode !== 'system') return;
  darkMode = !!shouldDark;
  applyEditorTheme();
  if (vditor && vditorReady) vditor.setTheme(darkMode ? 'dark' : 'classic', darkMode ? 'dark' : 'light', darkMode ? 'native' : 'github');
});

function toggleSource() {
  if (currentCodeMode) return;
  sourceVisible = !sourceVisible;
  sourceEl.classList.toggle('hidden', !sourceVisible);
  document.getElementById('source-resizer').classList.toggle('hidden', !sourceVisible);
  const btn = document.getElementById('source-toggle');
  if (btn) btn.classList.toggle('active', sourceVisible);
  if (sourceVisible) {
    syncSourceFromVditor(true);
    // 初始同步滚动位置：让源码面板的滚动位置与编辑器一致
    const ed = getEditorScrollEl();
    if (ed) syncScrollRatio(ed, sourceEditor);
  }
}

// ========= 专注模式 =========
function notifyModeState() {
  if (window.markmate.sendModeState) { try { window.markmate.sendModeState({ focus: focusMode, typewriter: typewriterMode }); } catch (err) { console.warn('[MarkMate:mode]', err); } }
}
function toggleFocusMode() {
  focusMode = !focusMode;
  document.body.classList.toggle('focus-mode', focusMode);
  if (focusMode) updateFocusActive();
  else document.querySelectorAll('.focus-active').forEach(el => el.classList.remove('focus-active'));
  showToast(focusMode ? `已进入专注模式（只突出当前段落），再按 ${modShiftKey('F')} 退出` : '已退出专注模式', { error: false });
  notifyModeState();
}
function updateFocusActive() {
  if (!focusMode) return;
  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  const node = sel.getRangeAt(0).startContainer;
  const block = node.closest
    ? (node.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, table, .vditor-ir__node, .vditor-wysiwyg__block') || (node.nodeType === 3 ? node.parentElement : node))
    : (node.nodeType === 3 ? node.parentElement : node);
  if (!block) return;
  document.querySelectorAll('.focus-active').forEach(el => el.classList.remove('focus-active'));
  block.classList.add('focus-active');
  const parentBlock = block.closest('li, blockquote');
  if (parentBlock) parentBlock.classList.add('focus-active');
}

// ========= 打字机模式 =========
let twTimer = null;
function toggleTypewriterMode() {
  typewriterMode = !typewriterMode;
  if (typewriterMode) typewriterScroll();
  showToast(typewriterMode ? `已开启打字机模式（正在写的那一行始终保持在中间），再按 ${modShiftKey('T')} 关闭` : '已关闭打字机模式', { error: false });
  notifyModeState();
}
function typewriterScroll() {
  if (!typewriterMode || !vditorReady) return;
  const scroller = document.querySelector('.vditor-ir pre.vditor-reset, .vditor-wysiwyg pre.vditor-reset');
  if (!scroller) return;
  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  if (!range.collapsed) return;
  const rect = range.getClientRects()[0];
  if (!rect) return;
  const scrollerRect = scroller.getBoundingClientRect();
  const targetRatio = 0.45;
  const currentPos = rect.top - scrollerRect.top + scroller.scrollTop;
  const targetPos = currentPos - scrollerRect.height * targetRatio;
  if (Math.abs(scroller.scrollTop - targetPos) > 30) scroller.scrollTop = Math.max(0, targetPos);
}

document.addEventListener('selectionchange', () => {
  if (focusMode) {
    if (!focusMode._pending) { focusMode._pending = true; requestAnimationFrame(() => { focusMode._pending = false; updateFocusActive(); }); }
  }
  if (typewriterMode) { clearTimeout(twTimer); twTimer = setTimeout(typewriterScroll, 60); }
});

// ========= 样式主题 =========
const STYLE_THEMES = {
  default: { name: '默认' },
  github:  { name: 'GitHub', base: 'light' },
  night:   { name: '夜间', base: 'dark' },
  sepia:   { name: '护眼米黄', base: 'light' },
  slate:   { name: '石板', base: 'dark' },
};
function setStyleTheme(name) {
  if (!STYLE_THEMES[name]) return;
  styleTheme = name;
  document.body.setAttribute('data-style-theme', name);
  const preset = STYLE_THEMES[name];
  if (preset.base && themeMode !== preset.base) { themeMode = preset.base; darkMode = preset.base === 'dark'; applyThemeMode(true); }
  localStorage.setItem('markmate-style-theme', name);
  showToast('排版风格：' + preset.name, { error: false });
  notifyThemeState();
}
function nextStyleTheme() { const keys = Object.keys(STYLE_THEMES); const idx = keys.indexOf(styleTheme); setStyleTheme(keys[(idx + 1) % keys.length]); }

// ============ IPC 事件绑定 ============

// 文件打开：创建新 tab（而非替换当前内容）
window.markmate.onFileOpened(({ path, content, codeMode, recoverNote }) => {
  if (bootFallbackTimer) { clearTimeout(bootFallbackTimer); bootFallbackTimer = null; }
  // 切换到新目录时需要失效缓存
  if (currentFilePath) {
    const oldDir = dirName(currentFilePath);
    const newDir = dirName(path);
    if (oldDir !== newDir) _dirCache = { dir: null, entries: null, time: 0 };
  }
  // 1.5MB、几千段的 Markdown 交给所见即所得，主线程会忙几分钟，窗口点不动。
  // 这种文件改用纯文本，打开和滚动都还能用。
  let openMode = codeMode;
  let note = recoverNote || '';
  if (!openMode && typeof content === 'string' && content.length > 512 * 1024) {
    openMode = { lang: 'text' };
    note = (note ? note + '。' : '') + '文件较大，已用纯文本打开';
  }
  if (userFolderPath && !isPathInside(path, userFolderPath)) userFolderPath = null;
  createTab(path, content, openMode);
  if (openMode) {
    const overlay = document.getElementById('loading-overlay');
    if (overlay) overlay.classList.remove('show');
  }
  // switchToTab 内已触发 debouncedRefreshFileList + scheduleOutlineRefresh
  addRecentFile(path);
  updateFavoriteBtn();
  // 强制立即刷新一次文件列表（打开新文件需要立刻反映在列表中）
  refreshFileList();
  // 编码降级恢复提示（主进程 readTextSmart 的 lossy 分支），状态栏展示不打断编辑
  if (note) showToast(note.indexOf('文件较大') === 0 ? note : '⚠ ' + note, { duration: 6000, error: false });
});

window.markmate.onFileNew(() => {
  createTab(null, '', null);
});

// ========= 全角符号自动纠正开关（菜单 checkbox ↔ localStorage 双向同步）=========
window.markmate.onToggleAutocorrect(() => {
  const v = AutoCorrect.toggle();
  window.markmate.sendAutocorrectState(v);
  showToast(v ? '已开启：输入中文标点时自动换成 Markdown 符号' : '已关闭：中文标点不再自动替换');
});
// 启动时把 localStorage 里的状态同步给主进程菜单（菜单默认 unchecked）
window.markmate.sendAutocorrectState(AutoCorrect.isEnabled());

function applyCodeMode(mode) {
  const wasCodeMode = !!currentCodeMode;
  currentCodeMode = mode;
  const isCode = !!mode;
  const isJsonLike = isCode && mode && (mode.lang === 'json' || mode.lang === 'jsonl');

  document.body.classList.toggle('code-mode', isCode);
  if (isCode) document.body.setAttribute('data-code-lang', mode.lang);
  else document.body.removeAttribute('data-code-lang');
  const tag = document.getElementById('status-codelang');
  if (tag) { tag.textContent = isCode ? mode.lang.toUpperCase() : ''; tag.style.display = isCode ? '' : 'none'; }
  // 「整理缩进」只对 JSON / YAML / XML 等数据文件有用：Markdown 下直接隐藏，不再置灰
  const fmtBtn = document.getElementById('format-code-btn');
  if (fmtBtn) { fmtBtn.style.display = isCode ? '' : 'none'; fmtBtn.disabled = false; fmtBtn.title = `把内容排整齐，不改数据（快捷键 ${formatShortcut()}）`; }
  // 「导出」「显示/隐藏 Markdown 原文」只属于 Markdown 文档
  const exportWrap = document.getElementById('export-wrap');
  if (exportWrap) exportWrap.style.display = isCode ? 'none' : '';
  const srcBtn = document.getElementById('source-toggle');
  if (srcBtn) { srcBtn.style.display = isCode ? 'none' : ''; srcBtn.title = `显示/隐藏 Markdown 原文（${modKey()}E）`; }

  // JSON/JSONL: 优先显示结构化查看器
  const jsonViewer = document.getElementById('json-viewer-wrap');
  const codeWrap = document.getElementById('code-editor-wrap');
  if (isJsonLike && jsonViewer) {
    // 隐藏纯代码编辑器（但保留内容以便切回 raw 视图）
    if (codeWrap) codeWrap.style.display = 'none';
    jsonViewer.style.display = '';
    updateJsonViewButtons(currentJsonView);
  } else if (jsonViewer) {
    jsonViewer.style.display = 'none';
    if (codeEditor) codeEditor.value = '';
    currentJsonView = 'tree';
    jsonlEntries = [];
    jsonlPage = 0;
    jsonlCachedLines = null;  // 清除缓存
    jsonlStatsCache = null;
    jsonParsedObj = null;
    jsonRawTooBig = false;
    jsonNodeTotal = null;
    jsonParseFailed = false;
    clearJsonError();
  }

  if (codeWrap && !isJsonLike) {
    codeWrap.style.display = isCode ? '' : 'none';
    if (!isCode && codeEditor) codeEditor.value = '';
  }
  if (isCode) vditorNeedsRebuild = true;
  if (wasCodeMode && !isCode && vditorNeedsRebuild) {
    const vditorEl = document.getElementById('vditor');
    vditorEl.style.display = '';
    vditorEl.offsetHeight;
    if (vditor) { try { vditor.destroy(); } catch (err) { console.warn('[MarkMate:renderer]', err); } vditor = null; vditorReady = false; }
    vditorEl.innerHTML = '';
    vditorNeedsRebuild = false;
  }
  try { renderOutlineTree(); } catch (err) { console.warn('[MarkMate:renderer]', err); }
  updateCursorVisibility();
  updateSaveStatusAffordance();
}

// ── JSON Viewer 初始化 ──
async function initJsonView(rawContent, viewMode) {
  const lang = currentCodeMode && currentCodeMode.lang;
  const viewer = document.getElementById('json-viewer-wrap');
  if (!viewer) return;

  // 剥掉 UTF-8 BOM。U+FEFF 不属于 JSON 语法空白，带 BOM 的第一行 JSON.parse 必然抛错，
  // 而解析失败是被静默 catch 掉的 → 用户的第一条数据凭空消失，行数统计还是按全量算。
  // Windows 侧工具（Excel 导出 / PowerShell Out-File / Python utf-8-sig）导出的 jsonl 默认带 BOM，很常见。
  // 注意 String.trim() 按 ES 规范是包含 U+FEFF 的，所以格式检测一直正常 —— 这恰好掩盖了问题。
  if (typeof rawContent === 'string' && rawContent.charCodeAt(0) === 0xFEFF) {
    rawContent = rawContent.slice(1);
  }

  // 重置上次文件的缓存
  jsonParsedObj = null;
  jsonRawTooBig = false;
  jsonNodeTotal = null;
  jsonParseFailed = false;
  jsonlFilterLines = null;
  jsonlFilter = null;
  jsonlFilterIdx = null;
  chatEdits = new Map();
  updateChatSaveBar();
  resetJsonFilterUI();
  clearJsonError();

  // 确保查看器可见
  viewer.style.display = '';
  document.getElementById('code-editor-wrap').style.display = 'none';

  currentJsonView = viewMode || 'tree';
  updateJsonViewButtons(currentJsonView);

  if (lang === 'jsonl') {
    // JSONL: 按行解析。大文件不把全文塞进 codeEditor（20MB textarea 会冻 UI），
    // raw 视图只展示当前页，全文行缓存在 jsonlCachedLines
    const lines = (rawContent || '').split('\n').filter(l => l.trim());
    jsonlCachedLines = lines;
    jsonlStatsCache = null;  // 新文件，失效全量统计缓存
    jsonlTotalLines = lines.length;
    jsonlPage = 0;

    // 采样检测格式
    const sampleLines = lines.slice(0, 10);
    jsonlFormat = LLMDataset.detectFormat(sampleLines);

    // 根据格式决定默认视图：LLM 数据集默认用对话视图
    if (jsonlFormat !== 'generic' && viewMode === 'tree') {
      currentJsonView = 'chat';
    }
    if (jsonlFormat === 'generic' && viewMode === 'chat') {
      currentJsonView = 'tree';  // generic JSONL 不适合聊天气泡
    }
    updateJsonViewButtons(currentJsonView);

    // 加载第一页
    loadJsonlPage(0, lines);

    // 填充筛选字段下拉 + 显示导出按钮
    populateJsonFilterFields();
    const exportBtn = document.getElementById('jsonl-export-btn');
    if (exportBtn) exportBtn.style.display = '';

    // 切换到目标视图（switchJsonViewContent 会自动处理 stats 显示）
    switchJsonViewContent(currentJsonView);
    updateJsonlPager();
    updateStatsForCode();
  } else {
    // 普通 JSON。大文件（>2MB）的 raw 视图全文塞 textarea 会冻 UI，
    // 仅在文件不太大时缓存原文供 raw 视图；超大文件 raw 视图按需提示。
    const RAW_CACHE_LIMIT = 2 * 1024 * 1024;
    jsonRawTooBig = (rawContent || '').length > RAW_CACHE_LIMIT;
    codeEditor.value = jsonRawTooBig ? '' : (rawContent || '');
    updateStatsForCode();   // 立刻按这个文件刷新字数，不再沿用上一个文件的数字
    updateJsonViewButtons(currentJsonView);
    // 普通 JSON 无分页/筛选/导出概念
    const exportBtn = document.getElementById('jsonl-export-btn');
    if (exportBtn) exportBtn.style.display = 'none';
    const filterBar = document.getElementById('json-filter-bar');
    if (filterBar) filterBar.style.display = 'none';
    clearJsonError();
    // 大文件异步解析（Worker），避免主线程冻结；小文件同步快路径。
    // 记录发起时的 tab，避免解析返回时用户已切走导致错误覆盖
    const reqTabId = activeTabId;
    const showSpinner = (rawContent || '').length >= ASYNC_PARSE_THRESHOLD;
    if (showSpinner) {
      const treeContainer = document.getElementById('json-tree-container');
      if (treeContainer) treeContainer.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-muted)">解析中…</div>';
      switchJsonViewContent('tree');
    }
    const res = await parseJsonMaybeAsync(rawContent);
    if (reqTabId !== activeTabId) return;  // 已切走，丢弃结果
    if (res && res.ok) {
      jsonParsedObj = res.data;  // 缓存供树视图重渲染（不依赖 codeEditor 全文）
      const treeContainer = document.getElementById('json-tree-container');
      JSONTree.render(treeContainer, res.data);
      jsonNodeTotal = countJsonItems(res.data);
      jsonParseFailed = false;
      updateJsonNodeCount();
      hideJsonStats();
      document.getElementById('json-viewer-wrap').style.display = '';
      switchJsonViewContent('tree');
      currentJsonView = 'tree';
      updateJsonViewButtons('tree');
    } else {
      // JSON 解析失败：显示错误行号/原因，并回退到 raw 视图（小文件才塞全文）
      jsonParseFailed = true;
      jsonNodeTotal = null;
      showJsonError(res, rawContent);
      switchToRawView(jsonRawTooBig ? '' : rawContent);
      updateJsonNodeCount();
    }
  }
}

// ── JSONL 分页加载 ──
// 当前生效的行集合：筛选时用命中行，否则用全部缓存行
function jsonlActiveLines() {
  return jsonlFilterLines || jsonlCachedLines || [];
}

function loadJsonlPage(pageNum, allLines) {
  // 缓存行数组，避免大文件每次翻页都重新 split
  if (allLines) {
    jsonlCachedLines = allLines;
  } else if (!jsonlCachedLines) {
    jsonlCachedLines = (codeEditor.value || '').split('\n').filter(l => l.trim());
  }
  const lines = jsonlActiveLines();
  // 与 lines 平行的「在 jsonlCachedLines 中的下标」数组：筛选时用 jsonlFilterIdx，否则恒等
  const idxMap = jsonlFilterLines ? (jsonlFilterIdx || []) : null;
  jsonlTotalLines = lines.length;
  const start = pageNum * JSONL_PAGE_SIZE;
  const end = Math.min(start + JSONL_PAGE_SIZE, lines.length);
  jsonlEntries = [];
  jsonlEntryCacheIdx = [];
  for (let i = start; i < end; i++) {
    const cachedIdx = idxMap ? idxMap[i] : i;
    // 已编辑的条目优先用编辑后的对象，保证翻页回来仍显示改动
    if (chatEdits.has(cachedIdx)) {
      jsonlEntries.push(chatEdits.get(cachedIdx));
      jsonlEntryCacheIdx.push(cachedIdx);
      continue;
    }
    try {
      jsonlEntries.push(JSON.parse(lines[i]));
      jsonlEntryCacheIdx.push(cachedIdx);
    } catch (_) { /* 跳过无效行（JSONL 逐行容错，量大不刷日志） */ }
  }
  jsonlPage = pageNum;
  updateJsonlPager();
}

// ── 分页控件 ──
function updateJsonlPager() {
  const pager = document.getElementById('jsonl-pager');
  if (!pager) return;
  const totalPages = Math.ceil(jsonlTotalLines / JSONL_PAGE_SIZE);
  const filtered = !!jsonlFilterLines;
  if (jsonlTotalLines <= JSONL_PAGE_SIZE) {
    // 单页：若有筛选仍显示一行计数，否则隐藏
    if (filtered) {
      pager.style.display = '';
      const prev = document.getElementById('jsonl-prev');
      const next = document.getElementById('jsonl-next');
      if (prev) prev.disabled = true;
      if (next) next.disabled = true;
      document.getElementById('jsonl-page-info').textContent =
        `筛选结果 ${jsonlTotalLines} 条（共 1 页）`;
    } else {
      pager.style.display = 'none';
    }
  } else {
    pager.style.display = '';
    document.getElementById('jsonl-prev').disabled = jsonlPage <= 0;
    document.getElementById('jsonl-next').disabled = jsonlPage >= totalPages - 1;
    document.getElementById('jsonl-page-info').textContent =
      `第 ${jsonlPage + 1} 页 / 共 ${totalPages} 页  (${filtered ? '筛选 ' : ''}${jsonlTotalLines} 条)`;
  }
  // 跳页输入框上界
  const jumpInput = document.getElementById('jsonl-jump-input');
  if (jumpInput) jumpInput.max = String(Math.max(1, totalPages));
}

// ── 视图内容切换 ──
function switchJsonViewContent(view) {
  const treeEl = document.getElementById('json-tree-container');
  const chatEl = document.getElementById('json-chat-container');
  const rawWrap = document.getElementById('code-editor-wrap');
  const viewer = document.getElementById('json-viewer-wrap');

  if (view === 'raw') {
    if (treeEl) treeEl.style.display = 'none';
    if (chatEl) chatEl.style.display = 'none';
    // 保留工具栏可见，不隐藏整个 viewer；只隐藏内容区
    if (viewer) { viewer.style.display = ''; viewer.classList.add('raw-mode'); }
    if (rawWrap) rawWrap.style.display = '';
    document.body.removeAttribute('data-code-lang');
  } else {
    if (viewer) { viewer.style.display = ''; viewer.classList.remove('raw-mode'); }
    if (rawWrap) rawWrap.style.display = 'none';
    if (currentCodeMode && currentCodeMode.lang) {
      document.body.setAttribute('data-code-lang', currentCodeMode.lang);
    }
    if (view === 'tree') {
      if (treeEl) treeEl.style.display = '';
      if (chatEl) chatEl.style.display = 'none';
      // 重新渲染树
      renderJsonTreeForCurrentData();
    } else if (view === 'chat') {
      if (treeEl) treeEl.style.display = 'none';
      if (chatEl) chatEl.style.display = '';
      // 渲染对话视图（可编辑标注）
      const chatContainer = document.getElementById('json-chat-container');
      LLMDataset.renderChatView(chatContainer, jsonlEntries, jsonlFormat, {
        editable: true,
        editedSet: chatEditedCacheIdxSet(),
        cachedIndexOf: (i) => jsonlEntryCacheIdx[i],
        onEdit: onChatEntryEdit,
      });
      if (jsonlEntries.length > 0) {
        showJsonStats(jsonlEntries, jsonlFormat);
      }
      updateChatSaveBar();
    }
  }
  updateJsonNodeCount();
  syncJsonToolbar();
  updateStatsForCode();
  // 非对话视图时隐藏保存条
  if (view !== 'chat') updateChatSaveBar();
  requestAnimationFrame(layoutRawEditorTop);
}

// ── 树形视图字符串预览阈值：随内容区可用宽度自适应（不写死）──
// 思路：阈值 ≈ 一行能放下的字符数。窗口宽多放、窄少放，避免预览过长需横向滚动、或过短频繁点展开。
// .json-view-content.clientWidth 已排除左右边栏（#app flex 布局，中间区 flex:1）
// 注意：这只是一个"展开按钮何时出现"的 UX 调参；真正的防横向溢出由 .json-value 的
// CSS text-overflow:ellipsis 兜底（无论阈值算多准，值都不会超出容器宽度）。
function computeTreeStringLimit() {
  const c = document.getElementById('json-tree-container');
  const W = (c && c.clientWidth) || 800;
  // 非 value 行内开销：缩进(depth*18≈90) + toggle(16) + 冒号+空格 + type-tag(~38) + 展开按钮(~90)
  // key 宽度差异大（短如 "id"，长如 "recommendations[0].content"），取动态平均值避免两者都估不准
  let avgKeyWidth = 60;
  if (c) {
    const keys = c.querySelectorAll('.json-key');
    if (keys.length > 0) {
      let sum = 0, count = 0;
      const sampleN = Math.min(30, keys.length);
      for (let i = 0; i < sampleN; i++) { sum += keys[i].offsetWidth; count++; }
      avgKeyWidth = Math.round(sum / count);
    }
  }
  const overhead = 90 + 16 + avgKeyWidth + 5 + 38 + 90;  // indent+toggle+key+colon+tag+expandBtn
  const charPx = 13;
  const n = Math.floor((W - overhead) / charPx);
  return Math.max(40, Math.min(400, n));
}

// 窗口 resize 时 debounce 更新字符串预览阈值（仅当前在 tree 视图）
// 不重渲染整棵树——避免用户已展开的 .json-str-full 全文、滚动位置被清空。
// .json-value 的 CSS ellipsis 会把任何长度的预览截断到容器宽度，故阈值变化无视觉破坏；
// 新展开的节点 formatValue 会读到新阈值。切视图/翻页时才走完整 render。
let _treeResizeTimer = null;
let _treeLastWidth = 0;
function setupTreeResizeWatcher() {
  window.addEventListener('resize', () => {
    const c = document.getElementById('json-tree-container');
    if (!c) return;
    const W = c.clientWidth;
    // 宽度变化超过 40px 才处理，避免像素级抖动
    if (Math.abs(W - _treeLastWidth) < 40) return;
    _treeLastWidth = W;
    clearTimeout(_treeResizeTimer);
    _treeResizeTimer = setTimeout(() => {
      // 仅当前是 jsonl/json 的树形视图时更新阈值
      if (currentJsonView === 'tree'
          && currentCodeMode && (currentCodeMode.lang === 'jsonl' || currentCodeMode.lang === 'json')) {
        JSONTree.setStringPreviewLimit(computeTreeStringLimit());
      }
    }, 300);
  });
}

function renderJsonTreeForCurrentData() {
  const treeContainer = document.getElementById('json-tree-container');
  if (!treeContainer) return;
  JSONTree.clear(treeContainer);  if (currentCodeMode && currentCodeMode.lang === 'jsonl') {
    // JSONL: 将当前页条目合并为一个数组统一渲染（避免逐个 render 互相覆盖）
    if (jsonlEntries.length === 0) {
      treeContainer.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-muted)">无数据</div>';
      return;
    }
    // 在每条前插入索引标记
    const items = jsonlEntries.map((entry, i) => {
      const globalIdx = jsonlPage * JSONL_PAGE_SIZE + i + 1;
      return { [`[${globalIdx}]`]: entry };
    });
    // 合并所有条目为一个顶层对象，一次性渲染
    // 深展开：让 [N]→messages→消息→content 默认可见（否则 content 藏在 depth4 看不到）
    // 字符串预览阈值随内容区可用宽度自适应（不写死），窗口宽多放、窄少放
    const merged = {};
    items.forEach(item => Object.assign(merged, item));
    JSONTree.render(treeContainer, merged, { expandDepth: 5, stringPreviewLimit: computeTreeStringLimit() });
  } else {
    // 普通 JSON: 优先用缓存的已解析对象（大文件 codeEditor 可能不含全文）
    try {
      const obj = jsonParsedObj !== null ? jsonParsedObj : JSON.parse(codeEditor.value || 'null');
      // expandDepth 保持默认 2（普通 JSON 浅展开防性能）；字符串阈值同样自适应窗口宽度
      JSONTree.render(treeContainer, obj, { stringPreviewLimit: computeTreeStringLimit() });
    } catch (err) {
      console.warn('[MarkMate:json-tree]', err);
      treeContainer.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-muted)">JSON 解析失败</div>';
    }
  }
}

// ── JSON 解析错误提示（校验）──
function clearJsonError() {
  const el = document.getElementById('json-error-bar');
  if (el) { el.style.display = 'none'; el.textContent = ''; }
  layoutRawEditorTop();
}
function showJsonError(res, rawContent) {
  const el = document.getElementById('json-error-bar');
  if (!el) return;
  const raw = typeof rawContent === 'string' ? rawContent : '';
  // 把 V8 的英文报错翻译成大白话（纯函数在 feel.js，已有单元测试）
  const info = Feel.explainJsonError(raw, res && res.error);
  let pos = info.pos;
  let line = info.line;
  if (pos < 0 && res && res.pos >= 0) { pos = res.pos; line = res.line; }
  el.innerHTML = '';
  const msg = document.createElement('div');
  msg.className = 'json-error-msg';
  const main = document.createElement('div');
  main.className = 'json-error-main';
  main.textContent = '⚠️ ' + (line > 0 && info.summary.indexOf('第 ') !== 0 ? `第 ${line} 行附近格式不对：${info.reason}` : info.summary);
  msg.appendChild(main);
  const sub = document.createElement('div');
  sub.className = 'json-error-sub';
  sub.textContent = info.known ? '改好后会自动保存。' : info.hint;
  msg.appendChild(sub);
  msg.title = (res && res.error) || '';
  el.appendChild(msg);
  // 始终提供「定位」：位置未知就跳到第一行
  const btn = document.createElement('button');
  btn.className = 'json-error-jump';
  btn.textContent = '定位';
  btn.title = line > 0 ? `跳到第 ${line} 行出错的地方` : '位置不确定，先跳到第一行';
  btn.addEventListener('click', () => {
    if (jsonRawTooBig) { showToast(line > 0 ? `文件太大，编辑区没有加载全文。请用其它软件打开，检查第 ${line} 行附近` : '文件太大，编辑区没有加载全文，请用其它软件打开检查'); return; }
    jumpCodeEditorTo(pos >= 0 ? pos : 0);
  });
  el.appendChild(btn);
  el.style.display = '';
  layoutRawEditorTop();
  requestAnimationFrame(layoutRawEditorTop);
}
// 将 code-editor 光标移到字符偏移 pos 并滚动到可见（instant，避免 smooth 在小距离看不出）
function jumpCodeEditorTo(pos) {
  if (!codeEditor || pos < 0) return;
  codeEditor.focus();
  const p = Math.min(pos, codeEditor.value.length);
  codeEditor.setSelectionRange(p, p);
  // 估算行号 → 按行高滚动
  const before = codeEditor.value.slice(0, p);
  const line = before.split('\n').length - 1;
  const lh = parseFloat(getComputedStyle(codeEditor).lineHeight) || 20;
  codeEditor.scrollTop = Math.max(0, line * lh - codeEditor.clientHeight / 2);
  highlightCode();
  updateStatsForCode();
}

// ── 切换到 Raw 视图 ──
function switchToRawView(content) {
  currentJsonView = 'raw';
  updateJsonViewButtons('raw');
  switchJsonViewContent('raw');
  if (content != null) {
    codeEditor.value = content;
  }
  loadCodeContent(codeEditor.value);
}

// ── JSON 视图切换（tree/chat/raw） ──
function switchJsonView(view) {
  // 防止重复切换同一视图
  if (view === currentJsonView) return;

  if (view === 'raw') {
    if (currentCodeMode && currentCodeMode.lang === 'jsonl') {
      // JSONL raw 视图：只展示当前页（避免 20MB 全文塞进 textarea 冻 UI）
      const pageLines = jsonlEntries.map(e => JSON.stringify(e));
      codeEditor.value = pageLines.join('\n');
      updateJsonlPager();
    } else if (currentCodeMode && currentCodeMode.lang === 'json' && jsonRawTooBig) {
      // 超大普通 JSON：raw 视图不塞全文，给提示
      codeEditor.value = '// 文件太大（超过 2MB），为避免卡顿，这里不显示全文。\n// 请用「树形」视图浏览，或用其它软件打开修改。';
    }
    switchToRawView(codeEditor.value || '');
  } else {
    // 从「编辑文本」切回树形时，树要按刚改过的文字重建；文字还有格式错误就先别切
    if (currentJsonView === 'raw' && currentCodeMode && currentCodeMode.lang === 'json' && !jsonRawTooBig) {
      try { jsonParsedObj = JSON.parse(codeEditor.value || 'null'); jsonNodeTotal = countJsonItems(jsonParsedObj); jsonParseFailed = false; clearJsonError(); }
      catch (err) { showToast('内容还有格式错误，请先改好再切换到树形（红色提示条里有位置）'); return; }
    }
    // 从 raw 切回 tree/chat 时，先确保 raw-mode 和 data-code-lang 正确
    if (currentJsonView === 'raw') {
      document.getElementById('json-viewer-wrap')?.classList.remove('raw-mode');
      if (currentCodeMode?.lang) {
        document.body.setAttribute('data-code-lang', currentCodeMode.lang);
      }
    }
    currentJsonView = view;
    updateJsonViewButtons(view);
    switchJsonViewContent(view);
  }
}

function updateJsonViewButtons(activeView) {
  document.querySelectorAll('.json-view-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === activeView);
  });
  syncJsonToolbar();
  updateCursorVisibility();
}

// 重新检查当前（普通 JSON）文本是否合法：刷新「共 N 项」/「无法解析」和红色报错条。
// 编辑文本视图里改字时也会（防抖后）调用，改对了报错条会自己消失。
let jsonDiagTimer = null;
async function refreshJsonDiagnostics(content) {
  const reqTab = activeTabId;
  jsonNodeTotal = null; jsonParseFailed = false;
  clearJsonError();
  updateJsonNodeCount();
  if (content == null || !String(content).trim()) return;
  const res = await parseJsonMaybeAsync(content);
  if (reqTab !== activeTabId || !(currentCodeMode && currentCodeMode.lang === 'json')) return;
  if (res && res.ok) {
    jsonNodeTotal = countJsonItems(res.data);
    jsonParseFailed = false;
    if (!jsonRawTooBig) jsonParsedObj = res.data;
    clearJsonError();
  } else {
    jsonParseFailed = true;
    showJsonError(res, String(content));
  }
  updateJsonNodeCount();
  syncJsonToolbar();
}
function scheduleJsonDiagnostics() {
  if (!(currentCodeMode && currentCodeMode.lang === 'json') || currentJsonView !== 'raw' || jsonRawTooBig) return;
  if (jsonDiagTimer) clearTimeout(jsonDiagTimer);
  jsonDiagTimer = setTimeout(() => {
    jsonDiagTimer = null;
    if (!(currentCodeMode && currentCodeMode.lang === 'json') || currentJsonView !== 'raw') return;
    if (codeEditor.value.length >= ASYNC_PARSE_THRESHOLD) return;
    refreshJsonDiagnostics(codeEditor.value);
  }, 700);
}

// 普通 JSON 的总项数（每个键值 / 数组元素算一项），不随树的展开折叠变化
let jsonNodeTotal = null;
let jsonParseFailed = false;
function countJsonItems(data) {
  let n = 0;
  const stack = [data];
  while (stack.length) {
    const v = stack.pop();
    if (v && typeof v === 'object') {
      const vals = Array.isArray(v) ? v : Object.values(v);
      n += vals.length;
      for (const x of vals) if (x && typeof x === 'object') stack.push(x);
    }
  }
  return n;
}

function updateJsonNodeCount() {
  const el = document.getElementById('json-node-count');
  if (!el) return;
  const lang = currentCodeMode && currentCodeMode.lang;
  if (lang === 'jsonl') {
    if (jsonlFilterLines) {
      el.textContent = `显示 ${jsonlEntries.length} 条，筛选出 ${jsonlTotalLines} 条（全部 ${jsonlCachedLines ? jsonlCachedLines.length : jsonlTotalLines} 条）`;
    } else {
      el.textContent = `显示 ${jsonlEntries.length} 条，共 ${jsonlTotalLines} 条`;
    }
  } else if (lang === 'json') {
    if (jsonParseFailed) el.textContent = '无法解析';
    else el.textContent = jsonNodeTotal != null ? `共 ${jsonNodeTotal} 项` : '';
  } else {
    el.textContent = '';
  }
}

// ── 工具栏按钮的显示规则 + 「想修改内容」提示条 ──
const JSON_EDIT_HINT_KEY = 'markmate.hint.jsonEdit';
function syncJsonToolbar() {
  const lang = currentCodeMode && currentCodeMode.lang;
  const isJsonl = lang === 'jsonl';
  // 统计 / 筛选只对 JSONL 有意义；普通 JSON 隐藏
  ['json-stats-toggle', 'json-filter-toggle', 'json-sep-stats'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = isJsonl ? '' : 'none';
  });
  // 对话视图只在内容能被识别为对话时出现
  const chatBtn = document.querySelector('.json-view-btn[data-view="chat"]');
  if (chatBtn) chatBtn.style.display = (isJsonl && jsonlFormat !== 'generic') ? '' : 'none';
  // 提示条：树形视图 + 没点过 × 才出现
  const hint = document.getElementById('json-edit-hint');
  if (hint) {
    let dismissed = false;
    try { dismissed = localStorage.getItem(JSON_EDIT_HINT_KEY) === '1'; } catch (err) { dismissed = false; }
    const show = !dismissed && currentJsonView === 'tree' && (lang === 'json' || lang === 'jsonl') && !jsonParseFailed;
    hint.style.display = show ? '' : 'none';
  }
  layoutRawEditorTop();
}
// 原始（编辑文本）视图里，编辑区要让出「工具栏 + 报错条」的高度，否则报错条会盖住第 1 行
function layoutRawEditorTop() {
  const wrap = document.getElementById('code-editor-wrap');
  const viewer = document.getElementById('json-viewer-wrap');
  if (!wrap) return;
  if (!viewer || viewer.style.display === 'none' || !viewer.classList.contains('raw-mode')) { wrap.style.top = ''; return; }
  const tb = document.getElementById('json-viewer-toolbar');
  const err = document.getElementById('json-error-bar');
  let top = tb ? tb.offsetHeight : 36;
  if (err && err.style.display !== 'none') top += err.offsetHeight;
  wrap.style.top = top + 'px';
}
window.addEventListener('resize', () => { layoutRawEditorTop(); });

function showJsonStats(entries, format) {
  const panel = document.getElementById('json-stats-panel');
  if (!panel) return;
  // 筛选生效时，统计基于筛选结果
  if (jsonlFilterLines) { refreshFilteredStats(); panel.style.display = ''; return; }
  // JSONL 多页时统计应覆盖整个文件，而非当前页。
  // 用缓存的全部行解析一次（结果缓存到 jsonlStatsCache，避免每页重算）。
  let statsEntries = entries;
  let scopeAll = false;
  if (currentCodeMode && currentCodeMode.lang === 'jsonl' && jsonlCachedLines && jsonlCachedLines.length > jsonlEntries.length) {
    if (jsonlStatsCache && jsonlStatsCache.lines === jsonlCachedLines) {
      statsEntries = jsonlStatsCache.entries;
    } else {
      statsEntries = [];
      for (const line of jsonlCachedLines) {
        try { statsEntries.push(JSON.parse(line)); } catch (err) { console.warn('[MarkMate:renderer]', err); }
      }
      jsonlStatsCache = { lines: jsonlCachedLines, entries: statsEntries };
    }
    scopeAll = true;
  }
  const stats = LLMDataset.computeStats(statsEntries, format);
  stats.scopeAll = scopeAll;
  LLMDataset.renderStatsPanel(panel, stats);
  panel.style.display = '';
}

function hideJsonStats() {
  const panel = document.getElementById('json-stats-panel');
  if (panel) panel.style.display = 'none';
}

// ── 折叠/展开（根据当前视图分派到 tree 或 chat） ──
function jsonCollapseAll() {
  if (currentJsonView === 'chat') {
    document.querySelectorAll('.json-chat-entry').forEach(e => {
      e.classList.add('collapsed');
      const c = e.querySelector('.json-chat-caret');
      if (c) c.textContent = '▶';
    });
  } else {
    JSONTree.collapseAll(document.getElementById('json-tree-container'));
  }
}

function jsonExpandAll() {
  if (currentJsonView === 'chat') {
    document.querySelectorAll('.json-chat-entry').forEach(e => {
      e.classList.remove('collapsed');
      const c = e.querySelector('.json-chat-caret');
      if (c) c.textContent = '▼';
    });
  } else {
    JSONTree.expandAll(document.getElementById('json-tree-container'));
  }
}

// ── JSON Viewer 事件绑定（init 时调用一次） ──
function bindJsonViewerEvents() {
  // 视图切换（去内联 onclick，便于 CSP 收紧）
  document.querySelectorAll('.json-view-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const view = btn.getAttribute('data-view');
      if (view) switchJsonView(view);
    });
  });
  // 全部折叠 / 展开
  const collapseAllBtn = document.getElementById('json-collapse-all');
  if (collapseAllBtn) collapseAllBtn.addEventListener('click', jsonCollapseAll);
  const expandAllBtn = document.getElementById('json-expand-all');
  if (expandAllBtn) expandAllBtn.addEventListener('click', jsonExpandAll);
  // 分页：上一页 / 下一页 / 跳页 Go
  const prevBtn = document.getElementById('jsonl-prev');
  if (prevBtn) prevBtn.addEventListener('click', () => changeJsonlPage(-1));
  const nextBtn = document.getElementById('jsonl-next');
  if (nextBtn) nextBtn.addEventListener('click', () => changeJsonlPage(1));
  const jumpBtn = document.getElementById('jsonl-jump-btn');
  if (jumpBtn) jumpBtn.addEventListener('click', jumpToJsonlPage);

  // 统计面板切换（需要访问 DOM，不适合 inline onclick）
  const statsToggle = document.getElementById('json-stats-toggle');
  if (statsToggle) statsToggle.addEventListener('click', () => {
    const panel = document.getElementById('json-stats-panel');
    if (panel) panel.style.display = panel.style.display === 'none' ? '' : 'none';
  });

  // 筛选栏开关
  const filterToggle = document.getElementById('json-filter-toggle');
  if (filterToggle) filterToggle.addEventListener('click', () => {
    const bar = document.getElementById('json-filter-bar');
    if (!bar) return;
    const show = bar.style.display === 'none' || !bar.style.display;
    bar.style.display = show ? 'flex' : 'none';
    filterToggle.classList.toggle('active', show);
    if (show) { populateJsonFilterFields(); document.getElementById('json-filter-value')?.focus(); }
  });

  const applyBtn = document.getElementById('json-filter-apply');
  if (applyBtn) applyBtn.addEventListener('click', applyJsonFilter);
  const clearBtn = document.getElementById('json-filter-clear');
  if (clearBtn) clearBtn.addEventListener('click', clearJsonFilter);
  const filterValue = document.getElementById('json-filter-value');
  if (filterValue) filterValue.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyJsonFilter(); });
  const filterOp = document.getElementById('json-filter-op');
  if (filterOp) filterOp.addEventListener('change', () => {
    // empty / not_empty 不需要值输入框
    const op = filterOp.value;
    const vi = document.getElementById('json-filter-value');
    if (vi) vi.style.display = (op === 'empty' || op === 'not_empty') ? 'none' : '';
  });

  // 导出当前结果
  const exportBtn = document.getElementById('jsonl-export-btn');
  if (exportBtn) exportBtn.addEventListener('click', exportJsonlResult);

  // 对话视图标注：批量保存 / 保存并下一页 / 放弃
  const chatSaveBtn = document.getElementById('chat-save-btn');
  if (chatSaveBtn) chatSaveBtn.addEventListener('click', () => saveChatEdits());
  const chatSaveNextBtn = document.getElementById('chat-save-next-btn');
  if (chatSaveNextBtn) chatSaveNextBtn.addEventListener('click', saveChatEditsAndNext);
  const chatDiscardBtn = document.getElementById('chat-discard-btn');
  if (chatDiscardBtn) chatDiscardBtn.addEventListener('click', discardChatEdits);

  // 跳页输入框回车
  const jumpInput = document.getElementById('jsonl-jump-input');
  if (jumpInput) jumpInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') jumpToJsonlPage(); });
}

// 渲染当前页（根据视图分派），changeJsonlPage / 跳页 / 筛选共用
function refreshJsonlCurrentPage() {
  if (currentJsonView === 'raw') {
    codeEditor.value = jsonlEntries.map(e => JSON.stringify(e)).join('\n');
    loadCodeContent(codeEditor.value);
  } else {
    switchJsonViewContent(currentJsonView);
  }
}

function changeJsonlPage(delta) {
  if (!currentCodeMode || currentCodeMode.lang !== 'jsonl') return;
  const totalPages = Math.ceil(jsonlTotalLines / JSONL_PAGE_SIZE);
  const newPage = jsonlPage + delta;
  if (newPage < 0 || newPage >= totalPages) return;
  loadJsonlPage(newPage);
  refreshJsonlCurrentPage();
}

// ── 功能 1：跳转到指定页 ──
function jumpToJsonlPage() {
  if (!currentCodeMode || currentCodeMode.lang !== 'jsonl') return;
  const input = document.getElementById('jsonl-jump-input');
  if (!input) return;
  const totalPages = Math.ceil(jsonlTotalLines / JSONL_PAGE_SIZE);
  let n = parseInt(input.value, 10);
  if (isNaN(n)) return;
  n = Math.max(1, Math.min(totalPages, n));   // 钳制到有效范围
  loadJsonlPage(n - 1);
  refreshJsonlCurrentPage();
  input.value = '';
}

// ── 功能 2：按字段筛选 ──
// 采样前若干行收集出现过的顶层字段名，填充下拉
function populateJsonFilterFields() {
  const sel = document.getElementById('json-filter-field');
  if (!sel || !jsonlCachedLines) return;
  const fields = new Set();
  const sampleN = Math.min(200, jsonlCachedLines.length);
  for (let i = 0; i < sampleN; i++) {
    try {
      const obj = JSON.parse(jsonlCachedLines[i]);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        Object.keys(obj).forEach(k => fields.add(k));
      }
    } catch (err) { console.warn('[MarkMate:renderer]', err); }
  }
  const prev = sel.value;
  sel.innerHTML = '';
  for (const f of fields) {
    const opt = document.createElement('option');
    opt.value = f; opt.textContent = f;
    sel.appendChild(opt);
  }
  if (prev && fields.has(prev)) sel.value = prev;
}

// 取对象在某字段的值（转字符串，便于比较）
function fieldValueStr(obj, field) {
  if (!obj || typeof obj !== 'object') return '';
  const v = obj[field];
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

function applyJsonFilter() {
  if (!currentCodeMode || currentCodeMode.lang !== 'jsonl' || !jsonlCachedLines) return;
  const field = document.getElementById('json-filter-field')?.value;
  const op = document.getElementById('json-filter-op')?.value;
  const rawVal = document.getElementById('json-filter-value')?.value || '';
  const val = rawVal.toLowerCase();
  const statusEl = document.getElementById('json-filter-status');
  if (!field) { if (statusEl) statusEl.textContent = '请选择字段'; return; }

  const matched = [];
  const matchedIdx = [];
  for (let li = 0; li < jsonlCachedLines.length; li++) {
    const line = jsonlCachedLines[li];
    let obj;
    // 已编辑的条目按编辑后的内容参与筛选
    if (chatEdits.has(li)) { obj = chatEdits.get(li); }
    else { try { obj = JSON.parse(line); } catch (_) { continue; } }  // 行级容错，量大不刷日志
    const fv = fieldValueStr(obj, field);
    const fvLower = fv.toLowerCase();
    let hit = false;
    switch (op) {
      case 'contains':     hit = fvLower.includes(val); break;
      case 'not_contains': hit = !fvLower.includes(val); break;
      case 'eq':           hit = fvLower === val; break;
      case 'empty':        hit = fv === ''; break;
      case 'not_empty':    hit = fv !== ''; break;
      default:             hit = true;
    }
    if (hit) { matched.push(line); matchedIdx.push(li); }
  }

  jsonlFilter = { field, op, value: rawVal };
  jsonlFilterLines = matched;
  jsonlFilterIdx = matchedIdx;
  jsonlPage = 0;
  loadJsonlPage(0);
  refreshJsonlCurrentPage();
  // 筛选后统计基于筛选结果
  if (jsonlFormat !== 'generic') refreshFilteredStats();
  if (statusEl) statusEl.textContent = `命中 ${matched.length} / ${jsonlCachedLines.length} 条`;
}

function clearJsonFilter() {
  jsonlFilter = null;
  jsonlFilterLines = null;
  jsonlFilterIdx = null;
  jsonlPage = 0;
  loadJsonlPage(0);
  refreshJsonlCurrentPage();
  if (jsonlFormat !== 'generic' && jsonlEntries.length > 0) showJsonStats(jsonlEntries, jsonlFormat);
  const statusEl = document.getElementById('json-filter-status');
  if (statusEl) statusEl.textContent = '';
  const vi = document.getElementById('json-filter-value');
  if (vi) vi.value = '';
}

function resetJsonFilterUI() {
  const bar = document.getElementById('json-filter-bar');
  if (bar) bar.style.display = 'none';
  const toggle = document.getElementById('json-filter-toggle');
  if (toggle) toggle.classList.remove('active');
  const statusEl = document.getElementById('json-filter-status');
  if (statusEl) statusEl.textContent = '';
  const vi = document.getElementById('json-filter-value');
  if (vi) vi.value = '';
}

// 筛选结果的统计（解析命中行）
function refreshFilteredStats() {
  const panel = document.getElementById('json-stats-panel');
  if (!panel || !jsonlFilterLines) return;
  const entries = [];
  for (const line of jsonlFilterLines) {
    try { entries.push(JSON.parse(line)); } catch (err) { console.warn('[MarkMate:renderer]', err); }
  }
  const stats = LLMDataset.computeStats(entries, jsonlFormat);
  stats.scopeAll = true;
  stats.filtered = true;
  LLMDataset.renderStatsPanel(panel, stats);
}

// ── 功能 4：导出当前结果（筛选结果 / 全部）为新 JSONL ──
async function exportJsonlResult() {
  if (!currentCodeMode || currentCodeMode.lang !== 'jsonl') return;
  const useFilter = !!jsonlFilterLines;
  const lines = jsonlActiveLines();
  if (!lines.length) return;
  // 合并未保存的对话标注编辑：导出"所见即所得"，避免导出旧内容。
  // 全部导出时 i 即 cachedIdx；筛选导出时用 jsonlFilterIdx 映射回 cachedIdx。
  const idxMap = useFilter ? (jsonlFilterIdx || []) : null;
  const out = lines.map((line, i) => {
    const cachedIdx = idxMap ? idxMap[i] : i;
    if (chatEdits.has(cachedIdx)) {
      try { return JSON.stringify(chatEdits.get(cachedIdx)); } catch (_) { return line; }  // 行级容错
    }
    return line;
  });
  const content = out.join('\n') + '\n';
  const base = (currentFilePath ? baseName(currentFilePath).replace(/\.jsonl$/i, '') : 'export');
  const suffix = useFilter ? '_filtered' : '_export';
  const res = await window.markmate.saveTextAs(content, base + suffix + '.jsonl', 'jsonl');
  const statusEl = document.getElementById('json-filter-status');
  if (res && res.saved) {
    showQuickToast(`已另存 ${lines.length} 条到 ${baseName(res.path)}`);
  }
}

// ══════════════════════════════════════════════════════════════
//  对话视图标注编辑 + 批量保存
//  设计要点：
//   - 编辑以 jsonlCachedLines 行下标为键存进 chatEdits，翻页/筛选不丢。
//   - 保存时按行下标精确回写整文件（不是当前页覆盖），从根上避开
//     历史「分页局部视图覆盖整文件」的数据丢失 bug。
//   - 不走 markDirty/scheduleAutoSave（那条链读 codeEditor.value，分页下是
//     当前页文本，会污染文件）；对话编辑用独立的 dirty 计数 + 手动批量保存。
// ══════════════════════════════════════════════════════════════

// 当前页已编辑条目对应的 cachedIndex 集合（供渲染时打"已改"标记）
function chatEditedCacheIdxSet() {
  return new Set(chatEdits.keys());
}

// 深设值：按 fieldPath 写入对象（路径不存在时按需创建）
function setByPath(obj, pathArr, value) {
  let cur = obj;
  for (let i = 0; i < pathArr.length - 1; i++) {
    const k = pathArr[i];
    if (cur[k] == null || typeof cur[k] !== 'object') {
      cur[k] = (typeof pathArr[i + 1] === 'number') ? [] : {};
    }
    cur = cur[k];
  }
  cur[pathArr[pathArr.length - 1]] = value;
}

// 某条对话条目被编辑：pageEntryIdx 是当前页内下标
function onChatEntryEdit(pageEntryIdx, fieldPath, newText) {
  const cachedIdx = jsonlEntryCacheIdx[pageEntryIdx];
  if (cachedIdx == null) return;
  // 取该条的工作副本：已在 chatEdits 里就复用，否则从缓存行 clone 一份
  let entry = chatEdits.get(cachedIdx);
  if (!entry) {
    try { entry = JSON.parse(jsonlCachedLines[cachedIdx]); }
    catch (_) { entry = {}; }  // 行级容错，解析失败时用空对象兜底
  }
  setByPath(entry, fieldPath, newText);
  chatEdits.set(cachedIdx, entry);
  // 同步当前页内存对象（保证翻页统计/再渲染一致）
  jsonlEntries[pageEntryIdx] = entry;
  updateChatSaveBar();
}

// 更新「保存 (N)」按钮与待保存计数
function updateChatSaveBar() {
  const btn = document.getElementById('chat-save-btn');
  const nextBtn = document.getElementById('chat-save-next-btn');
  const discardBtn = document.getElementById('chat-discard-btn');
  if (!btn) return;
  const n = chatEdits.size;
  const isChat = currentCodeMode && currentCodeMode.lang === 'jsonl' && currentJsonView === 'chat';
  btn.style.display = isChat ? '' : 'none';
  if (discardBtn) discardBtn.style.display = (isChat && n > 0) ? '' : 'none';
  btn.disabled = n === 0;
  btn.textContent = n > 0 ? `💾 保存 (${n})` : '💾 保存';
  btn.title = n > 0 ? `把 ${n} 条修改保存到原文件` : '没有待保存的修改';
  // 保存并下一页：仅多页时显示；有改动→保存并翻页，无改动→纯翻页
  if (nextBtn) {
    const totalPages = Math.ceil(jsonlTotalLines / JSONL_PAGE_SIZE);
    const multiPage = totalPages > 1;
    const hasNext = jsonlPage < totalPages - 1;
    nextBtn.style.display = (isChat && multiPage) ? '' : 'none';
    nextBtn.disabled = !hasNext && n === 0;   // 末页且无改动时禁用
    nextBtn.textContent = n > 0 ? `保存并下一页 ▶` : `下一页 ▶`;
    nextBtn.title = n > 0
      ? (hasNext ? `保存 ${n} 条并跳到下一页` : `保存 ${n} 条（已是最后一页）`)
      : (hasNext ? '跳到下一页继续修改' : '已是最后一页');
  }
  // 让主进程知道有未保存内容，关窗时会触发确认（不走 autosave 链，避免 codeEditor 污染）
  window.markmate.setDirty(n > 0 || isDirty);
  const tab = getActiveTab();
  if (tab) tab.dirty = (n > 0) || isDirty;
  refreshSaveStatus();
}

// 放弃所有对话视图未保存修改
function discardChatEdits() {
  if (chatEdits.size === 0) return;
  chatEdits = new Map();
  // 重新解析当前页（丢掉内存里的编辑覆盖）
  loadJsonlPage(jsonlPage);
  switchJsonViewContent('chat');
  updateChatSaveBar();
  showQuickToast('已放弃还没保存的修改');
}

// 保存并跳到下一页：标注流水线常见操作，标完一页存盘后直接进入下一页继续。
// 没有下一页时退化为普通保存并提示。
async function saveChatEditsAndNext() {
  const totalPages = Math.ceil(jsonlTotalLines / JSONL_PAGE_SIZE);
  const hasNext = jsonlPage < totalPages - 1;
  // 有改动就先存（saveChatEdits 内部会处理 advance 跳页）；无改动但有下一页则直接翻页。
  if (chatEdits.size > 0) {
    await saveChatEdits({ advance: hasNext });
  } else if (hasNext) {
    changeJsonlPage(1);
    showQuickToast(`已到第 ${jsonlPage + 1} / ${totalPages} 页`);
  } else {
    showQuickToast('已是最后一页');
  }
}

// 批量保存：用 chatEdits 覆盖 jsonlCachedLines 对应行，重建整文件写回原路径
// opts.advance=true 时，保存成功后自动跳到下一页（供"保存并下一页"使用）
let chatSaving = false;
// 返回 { saved: boolean, failed: number }，供调用方（如 onRequestSave / 关窗流程）
// 基于真实写盘结果判定，而非用 chatEdits.size 反推。
async function saveChatEdits(opts = {}) {
  if (chatSaving) return { saved: false, failed: chatEdits.size };
  if (!currentCodeMode || currentCodeMode.lang !== 'jsonl') return { saved: false, failed: 0 };
  if (chatEdits.size === 0) return { saved: true, failed: 0 };
  if (!currentFilePath) {
    showQuickToast('❌ 当前内容未关联文件，无法原地保存');
    return { saved: false, failed: chatEdits.size };
  }
  const advance = !!opts.advance;
  chatSaving = true;
  const btn = document.getElementById('chat-save-btn');
  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }

  const total = chatEdits.size;
  const failed = [];   // [{cachedIdx, err}]
  // 1) 逐条把编辑对象序列化，写回 cachedLines 的工作副本
  const newLines = jsonlCachedLines.slice();
  for (const [cachedIdx, entry] of chatEdits.entries()) {
    if (cachedIdx < 0 || cachedIdx >= newLines.length) { failed.push({ cachedIdx, err: '行越界' }); continue; }
    try {
      newLines[cachedIdx] = JSON.stringify(entry);
    } catch (err) {
      failed.push({ cachedIdx, err: String(err && err.message || err) });
    }
  }

  // 2) 整文件回写（保留原文件末尾换行习惯）
  const content = newLines.join('\n') + '\n';
  let res;
  try {
    res = await window.markmate.saveContent(content, false);
  } catch (err) {
    res = { saved: false, error: String(err) };
  }

  chatSaving = false;
  if (res && res.saved) {
    // 写盘成功：让 cachedLines 与磁盘一致，清空已成功的编辑
    jsonlCachedLines = newLines;
    jsonlStatsCache = null;  // 统计缓存失效
    const okCount = total - failed.length;
    // 清掉成功条目，保留失败条目继续提示
    const failedSet = new Set(failed.map(f => f.cachedIdx));
    const remain = new Map();
    for (const [idx, e] of chatEdits.entries()) if (failedSet.has(idx)) remain.set(idx, e);
    chatEdits = remain;
    if (remain.size === 0) { const st = getActiveTab(); if (st) st.savedAt = Date.now(); }
    // 如有筛选，命中行内容可能变了，重新跑一遍筛选保持一致
    if (jsonlFilterLines && jsonlFilter) { reapplyCurrentFilter(); }
    else { loadJsonlPage(jsonlPage); }
    switchJsonViewContent('chat');
    updateChatSaveBar();
    // advance 模式：保存成功且无失败时跳到下一页继续标注
    const totalPages = Math.ceil(jsonlTotalLines / JSONL_PAGE_SIZE);
    const canAdvance = advance && failed.length === 0 && jsonlPage < totalPages - 1;
    if (canAdvance) {
      changeJsonlPage(1);
      showQuickToast(`✅ 已保存 ${okCount} 条 · 已到第 ${jsonlPage + 1} / ${totalPages} 页`);
    } else if (failed.length === 0) {
      const tail = advance ? '（已是最后一页）' : '';
      showQuickToast(`✅ 已保存 ${okCount} 条修改${tail}`);
    } else {
      showQuickToast(`⚠️ 已保存 ${okCount} 条，${failed.length} 条失败（已高亮）`);
      highlightFailedChatEntries(failedSet);
    }
    // 写盘成功；failed>0 表示部分条目序列化失败仍残留在 chatEdits
    return { saved: true, failed: failed.length };
  } else {
    updateChatSaveBar();
    showQuickToast(`❌ 保存失败：${(res && res.error) || '未知错误'}`);
    return { saved: false, failed: chatEdits.size };
  }
}

// 失败条目高亮：滚动到当前页中第一条失败项并加红框
function highlightFailedChatEntries(failedSet) {
  const cards = document.querySelectorAll('#json-chat-container .json-chat-entry');
  let firstFail = null;
  cards.forEach((card, i) => {
    const cachedIdx = jsonlEntryCacheIdx[i];
    if (failedSet.has(cachedIdx)) {
      card.classList.add('save-failed');
      if (!firstFail) firstFail = card;
    }
  });
  if (firstFail) firstFail.scrollIntoView({ behavior: 'instant', block: 'center' });
}

// 重新套用当前筛选（保存后命中行内容可能已变）
function reapplyCurrentFilter() {
  if (!jsonlFilter) { loadJsonlPage(jsonlPage); return; }
  const f = jsonlFilter;
  document.getElementById('json-filter-field').value = f.field;
  document.getElementById('json-filter-op').value = f.op;
  document.getElementById('json-filter-value').value = f.value || '';
  applyJsonFilter();
}

function loadCodeContent(value) {
  if (!codeEditor) return;
  codeEditor.value = value == null ? '' : String(value);
  codeEditor.scrollTop = 0;
  codeEditor.selectionStart = codeEditor.selectionEnd = 0;
  markDirty(false);
  updateStatsForCode();
  highlightCode();
}

const PRISM_LANG_MAP = { json: 'json', jsonl: 'json', xml: 'markup', yaml: 'yaml', yml: 'yaml' };
const PRISM_MAX_SIZE = 150 * 1024;  // 超过 150KB 不做 Prism 高亮（避免大文件卡死主线程）

function highlightCode() {
  if (!currentCodeMode || !codeEditor) return;
  const highlight = document.getElementById('code-highlight');
  const codeEl = highlight && highlight.querySelector('code');
  if (!codeEl) return;
  const lang = PRISM_LANG_MAP[currentCodeMode.lang] || 'json';
  const raw = codeEditor.value;
  if (typeof Prism === 'undefined') {
    codeEl.className = '';
    codeEl.textContent = raw;
    ensurePrism().then(() => {
      if (currentCodeMode && codeEditor && codeEditor.value === raw) highlightCode();
    }).catch((err) => console.warn('[MarkMate:highlight]', err));
    return;
  }
  // 大文件跳过 Prism 高亮，直接纯文本（高亮对超大文件是 CPU 密集，会冻结 UI）
  if (raw.length > PRISM_MAX_SIZE) {
    codeEl.className = '';
    codeEl.textContent = raw;
    highlight.scrollTop = codeEditor.scrollTop;
    highlight.scrollLeft = codeEditor.scrollLeft;
    return;
  }
  try { const html = Prism.highlight(raw, Prism.languages[lang], lang); codeEl.className = 'language-' + lang; codeEl.innerHTML = html; }
  catch (err) { console.warn('[MarkMate:highlight]', err); codeEl.className = ''; codeEl.textContent = raw; }
  highlight.scrollTop = codeEditor.scrollTop;
  highlight.scrollLeft = codeEditor.scrollLeft;
}

// Prism.highlight 对大文件是 CPU 密集操作，打字时 debounce 避免每键全文重算
let highlightDebounceTimer = null;
function scheduleHighlightCode() {
  if (highlightDebounceTimer) clearTimeout(highlightDebounceTimer);
  highlightDebounceTimer = setTimeout(() => { highlightDebounceTimer = null; highlightCode(); }, 150);
}

if (codeEditor) {
  codeEditor.addEventListener('scroll', () => {
    if (!currentCodeMode) return;
    const highlight = document.getElementById('code-highlight');
    if (highlight) { highlight.scrollTop = codeEditor.scrollTop; highlight.scrollLeft = codeEditor.scrollLeft; }
  });
}

let jsonlCharCountCache = { lines: null, n: 0 };
function updateStatsForCode() {
  if (!codeEditor) return;
  const v = codeEditor.value || '';
  const lang = currentCodeMode && currentCodeMode.lang;
  let total = v.length;
  if (lang === 'jsonl' && jsonlCachedLines) {
    // JSONL 分页：编辑框里只有当前页，字数按整个文件算
    if (jsonlCharCountCache.lines !== jsonlCachedLines) {
      let n = 0;
      for (const l of jsonlCachedLines) n += l.length;
      jsonlCharCountCache = { lines: jsonlCachedLines, n };
    }
    total = jsonlCharCountCache.n;
  } else if (lang === 'json' && jsonRawTooBig) {
    const t = getActiveTab();
    total = t && typeof t.content === 'string' ? t.content.length : 0;
  }
  if (statusWords) statusWords.textContent = `${total} 字`;
  if (updateCursorVisibility() && statusCursor) {
    const upto = v.slice(0, codeEditor.selectionStart);
    const line = upto.split('\n').length;
    const col = upto.length - upto.lastIndexOf('\n');
    statusCursor.textContent = `第 ${line} 行，第 ${col} 列`;
  }
}

if (codeEditor) {
  codeEditor.addEventListener('input', () => {
    if (!currentCodeMode) return;
    AutoCorrect.correctTextareaLine(codeEditor); // 全角符号会直接破坏 JSON/YAML 语法，纠正价值最高
    markDirty(true);
    updateStatsForCode();
    scheduleHighlightCode();
    scheduleAutoSave();
    scheduleJsonDiagnostics();
  });
  codeEditor.addEventListener('keyup', () => { if (currentCodeMode) updateStatsForCode(); });
  codeEditor.addEventListener('click', () => { if (currentCodeMode) updateStatsForCode(); });
  codeEditor.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      const s = codeEditor.selectionStart, en = codeEditor.selectionEnd;
      const v = codeEditor.value;
      codeEditor.value = v.slice(0, s) + '  ' + v.slice(en);
      codeEditor.selectionStart = codeEditor.selectionEnd = s + 2;
      markDirty(true);
      scheduleHighlightCode();
      scheduleAutoSave();
    }
  });
}

// 保存（菜单 ⌘S / ⌘⇧S、状态栏「点这里处理」共用）
async function performSave({ saveAs } = {}) {
  // 对话视图（JSONL）：codeEditor.value 是过期的当前页/上次 raw 文本，
  // 绝不能用它覆盖文件。改走对话标注的整文件回写逻辑。
  if (!saveAs && currentCodeMode && currentCodeMode.lang === 'jsonl' && currentJsonView === 'chat') {
    if (chatEdits.size > 0) {
      const r = await saveChatEdits();
      // 真实写盘结果：全部成功才算 saved（failed>0 表示有条目残留未写入）
      return { saved: !!(r && r.saved && r.failed === 0) };
    }
    showToast('没有需要保存的修改');
    return { saved: true };
  }
  // JSONL（tree/raw 等非 chat 视图）：codeEditor 仅含当前页，用它保存/另存为都会丢失其余页。
  // 优先用全量缓存行（合并未保存编辑）整文件回写；仅当无缓存时才退回 codeEditor。
  const isJsonlWithCache = !!(currentCodeMode && currentCodeMode.lang === 'jsonl' && jsonlCachedLines);
  // 分页局部视图「保存」：会覆盖原文件，仍保留确认（另存为写到新文件不需要此确认）。
  if (isPagedPartialView() && !saveAs && !isJsonlWithCache) {
    const ok = await window.markmate.confirmOverwrite(
      `当前为多页 JSONL（共 ${jsonlTotalLines} 条），「编辑文本」里只显示了第 ${jsonlPage + 1} 页。\n` +
      `保存会用当前页内容覆盖整个文件，其余页数据将丢失。\n\n` +
      `如需编辑大文件，建议用「另存为」把这一页单独存成新文件，或用专业软件处理。`
    );
    if (!ok) {
      showToast('已取消保存');
      return { saved: false, canceled: true };
    }
  }
  // 原始视图里的改动要先回写进行缓存，否则下面的 buildJsonlContentFromEdits 会把它丢掉
  if (isJsonlWithCache && !commitRawPageToCache()) {
    showToast('已取消保存');
    return { saved: false, canceled: true };
  }
  // JSONL 用全量内容（含未保存编辑）；其余走编辑器当前内容（必须用 getContentForSave 去掉查找高亮）
  const content = isJsonlWithCache ? buildJsonlContentFromEdits() : getContentForSave();
  const res = await window.markmate.saveContent(content, saveAs);
  if (res.saved) {
    markDirty(false);
    // 同步回 tab.content，保证「磁盘内容 == tab.content」，否则切走再切回会被旧内容打回
    const savedTab = getActiveTab();
    if (savedTab) { savedTab.content = content; savedTab.dirty = false; }
    lastSavedContent = content;
    // JSONL 保存后内容已落盘：让缓存与磁盘一致并清空未保存编辑标记
    if (isJsonlWithCache && !saveAs) {
      jsonlCachedLines = (content.split('\n').filter(l => l.trim()));
      jsonlStatsCache = null;
      if (chatEdits.size > 0) { chatEdits = new Map(); updateChatSaveBar(); }
    }
    if (res.path) {
      currentFilePath = res.path;
      const tab = getActiveTab();
      if (tab) { tab.filePath = res.path; tab.displayName = baseName(res.path); renderTabBar(); }
      statusFile.textContent = baseName(res.path);
      addRecentFile(res.path);
      if (sidebarTab === 'files') refreshFileList();
    }
    markSaved();
  }
  return res;
}
window.markmate.onRequestSave((payload) => performSave(payload || {}));

window.markmate.onRequestExport(async (kind) => { await runExport(kind); });
window.markmate.onRevealAssetsDir(async () => { await window.markmate.revealAssetsDir(); });
window.markmate.onRequestPngHtml(() => { const html = vditor ? vditor.getHTML() : ''; window.markmate.sendPngHtml(html); });

// ========= 导出 =========
function getRenderedHtml() { if (!vditor) return ''; return vditor.getHTML(); }
function absolutizeImgsInHtml(html, baseDir) {
  return html.replace(/<img\b([^>]*?)\ssrc=(["'])([^"']+)\2/gi, (m, pre, q, src) => {
    if (/^mpmedia:\/\//i.test(src)) {
      return `<img${pre} src=${q}${localPathToFileUrl(mpmediaUrlToLocalPath(src))}${q}`;
    }
    if (/^(https?:|file:|data:)/i.test(src)) return m;
    if (!baseDir) return m;
    try {
      let rel = src;
      try { rel = decodeURIComponent(src); } catch { /* 保持原样 */ }
      if (rel.startsWith('./')) rel = rel.slice(2);
      // baseDir 在 Windows 上是反斜杠路径，统一用 / 拼接后交给 localPathToFileUrl 处理
      const base = String(baseDir).replace(/[\\/]+$/, '');
      return `<img${pre} src=${q}${localPathToFileUrl(base + '/' + rel)}${q}`;
    }
    catch (err) { console.warn('[MarkMate:export-img-rewrite]', err); return m; }
  });
}
function buildFullHtml(bodyHtml, vditorCss) {
  const baseCss = `body{margin:0;padding:40px;background:#fff;color:#24292e;font-family:-apple-system,"PingFang SC","Helvetica Neue","Microsoft YaHei",sans-serif;line-height:1.7;font-size:16px;-webkit-font-smoothing:antialiased;}.vditor-reset{max-width:820px;margin:0 auto;}.vditor-reset img{max-width:100%;height:auto;}.vditor-reset pre{background:#f6f8fa;padding:16px;border-radius:6px;overflow:auto;font-family:"SF Mono",Menlo,Consolas,monospace;font-size:14px;}.vditor-reset code{background:rgba(175,184,193,.2);padding:.2em .4em;border-radius:4px;font-family:"SF Mono",Menlo,Consolas,monospace;font-size:.9em;}.vditor-reset pre code{background:transparent;padding:0;}.vditor-reset table{border-collapse:collapse;margin:16px 0;}.vditor-reset table td,.vditor-reset table th{border:1px solid #d0d7de;padding:6px 12px;word-wrap:break-word;overflow-wrap:break-word;}.vditor-reset blockquote{border-left:4px solid #d0d7de;margin:16px 0;padding:0 16px;color:#57606a;}.vditor-reset h1,.vditor-reset h2{border-bottom:1px solid #eaecef;padding-bottom:.3em;}`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${vditorCss}\n${baseCss}</style></head><body><div class="vditor-reset">${bodyHtml}</div></body></html>`;
}

const EXPORT_LABELS = { pdf: 'PDF', docx: 'Word', png: '长图', html: '网页' };
// 导出结果统一处理：成功 → 「已导出到 …」+「在文件夹中显示」；取消 → 静默收起提示；失败 → 说明原因
function reportExportResult(r, kind) {
  const label = EXPORT_LABELS[kind] || kind;
  if (r && (r.saved || r.path) && !r.canceled) {
    if (r.path) {
      const shown = String(r.path).replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[a-zA-Z]:[\\/]Users[\\/][^\\/]+)/i, '~');
      showToast(`已导出到 ${shown}`, {
        actionText: isMac ? '在 Finder 中显示' : '在文件夹中显示',
        duration: 9000,
        error: false,
        onAction: () => { if (window.markmate.revealFileInFinder) window.markmate.revealFileInFinder(r.path); },
      });
    } else {
      showToast(`已导出${label}`);
    }
    return;
  }
  if (r && r.canceled) { hideToast(); return; }
  // 没保存也没写明取消：多半是用户在保存窗口点了取消；主进程出错时会自己弹窗说明
  hideToast();
}

async function runExport(kind) {
  if (currentCodeMode) { showToast('只有 Markdown 文档可以导出成 PDF / Word 等格式'); return; }
  if (!vditor) return;
  const label = EXPORT_LABELS[kind] || String(kind).toUpperCase();
  showToast(`正在导出${label}，请稍候…`, { duration: 30000, error: false });
  try {
    const html = getRenderedHtml();
    if (kind === 'pdf') { reportExportResult(await window.markmate.exportPdf(html), kind); return; }
    if (kind === 'html') { reportExportResult(await window.markmate.exportHtml(html), kind); return; }
    const res = await window.markmate.getExportResources();
    const baseDir = res.baseDir || '';
    const absoluteHtml = absolutizeImgsInHtml(html, baseDir);
    if (kind === 'docx') {
      try { await ensureHtmlDocx(); } catch (err) { console.warn('[MarkMate:docx]', err); showToast('Word 导出组件加载失败，请重启软件后再试'); return; }
      if (typeof htmlDocx === 'undefined' || !htmlDocx.asBlob) { showToast('Word 导出组件加载失败，请重启软件后再试'); return; }
      const full = buildFullHtml(absoluteHtml, res.vditorCss || '');
      const blob = htmlDocx.asBlob(full);
      reportExportResult(await window.markmate.exportDocx(blob), kind);
      return;
    }
    if (kind === 'png') { reportExportResult(await window.markmate.exportPng(2), kind); return; }
  } catch (err) { console.error('[export]', err); showToast(`导出失败：${err.message || err}`); }
}

// 顶栏「导出 ▾」下拉
(function setupExportMenu() {
  const btn = document.getElementById('export-btn');
  const menu = document.getElementById('export-menu');
  if (!btn || !menu) return;
  const close = () => { menu.classList.add('hidden'); btn.setAttribute('aria-expanded', 'false'); };
  const open = () => { menu.classList.remove('hidden'); btn.setAttribute('aria-expanded', 'true'); };
  btn.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    if (menu.classList.contains('hidden')) open(); else close();
  });
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('button[data-kind]');
    if (!item) return;
    close();
    runExport(item.dataset.kind);
  });
  document.addEventListener('click', (e) => { if (!menu.classList.contains('hidden') && !menu.contains(e.target) && e.target !== btn) close(); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.classList.contains('hidden')) close(); }, true);
  window.addEventListener('blur', close);
})();

window.markmate.onToggleOutline(() => toggleOutline());
window.markmate.onToggleSource(() => toggleSource());
window.markmate.onToggleTheme(() => toggleTheme());
window.markmate.onSetTheme((mode) => setTheme(mode));
window.markmate.onToggleFocusMode(() => toggleFocusMode());
window.markmate.onToggleTypewriterMode(() => toggleTypewriterMode());
window.markmate.onNextStyleTheme(() => nextStyleTheme());
window.markmate.onSetStyleTheme((name) => setStyleTheme(name));
window.markmate.onQuickOpen(() => showQuickOpen());
window.markmate.onToggleFavorite(() => {
  if (!currentFilePath) return;
  const nowFav = toggleFavorite(currentFilePath, baseName(currentFilePath));
  showQuickToast(nowFav ? '已加入左侧收藏夹' : '已取消收藏');
});

window.markmate.onConfirmClose(async () => {
  // 逐 tab 检查脏状态，有未保存则确认；对话视图标注编辑也算未保存
  const dirtyTabs = tabs.filter(t => t.dirty);
  const hasChatEdits = chatEdits && chatEdits.size > 0;
  if (!dirtyTabs.length && !hasChatEdits) {
    window.markmate.confirmCloseReply({ action: 'discard' });
    return;
  }
  // 把所有未保存的 tab 都列给用户看，而不是只显示当前激活的那一个
  const dirtyNames = dirtyTabs.map(tabLabel);
  if (hasChatEdits) {
    const act = getActiveTab();
    const label = act ? tabLabel(act) : '当前文件';
    if (!dirtyNames.includes(label)) dirtyNames.push(label + '（对话修改）');
  }
  const action = await window.markmate.askCloseConfirm({ names: dirtyNames });
  if (action === 'cancel') { window.markmate.confirmCloseReply({ action: 'cancel' }); return; }
  if (action === 'discard') { window.markmate.confirmCloseReply({ action: 'discard' }); return; }

  // save: 优先保存对话标注修改
  if (hasChatEdits) {
    await saveChatEdits();
    if (chatEdits.size > 0) { window.markmate.confirmCloseReply({ action: 'cancel' }); return; }
    if (!tabs.some(t => t.dirty)) { window.markmate.confirmCloseReply({ action: 'discard' }); return; }
  }

  // save: 保存所有脏 tab（而非仅当前激活 tab，避免其他脏 tab 内容丢失）
  let allSaved = true;
  const originalTabId = activeTabId;
  for (const dt of dirtyTabs) {
    // 切换到该 tab 以获取最新编辑内容
    if (dt.id !== activeTabId) await switchToTab(dt.id);

    // JSONL 有全量缓存时，用全量内容整文件回写（不会丢其余页），无需覆盖确认。
    const isJsonlWithCache = !!(currentCodeMode && currentCodeMode.lang === 'jsonl' && jsonlCachedLines);
    // 分页局部视图保护：仅当无全量缓存、codeEditor 仅含当前页时才会覆盖丢数据 → 确认
    if (isPagedPartialView() && currentJsonView === 'raw' && !isJsonlWithCache) {
      const ok = await window.markmate.confirmOverwrite(
        `当前为多页 JSONL（共 ${jsonlTotalLines} 条），「编辑文本」里只显示了第 ${jsonlPage + 1} 页。\n` +
        `保存会用当前页内容覆盖整个文件，其余页数据将丢失。\n\n` +
        `如需编辑大文件，建议用「另存为」把这一页单独存成新文件，或用专业软件处理。`
      );
      if (!ok) { allSaved = false; break; }
    }

    const content = (isChatViewMode() || isJsonlWithCache) ? buildJsonlContentFromEdits() : getContentForSave();
    const res = await window.markmate.saveContent(content, false);
    if (res.saved) {
      dt.dirty = false;
      dt.content = content;
      if (res.path) {
        dt.filePath = res.path;
        if (dt.id === activeTabId) {
          currentFilePath = res.path;
          statusFile.textContent = baseName(res.path);
        }
        dt.displayName = baseName(res.path);
      }
    } else {
      allSaved = false;
      break;
    }
  }

  // 切回原来的 tab
  if (originalTabId !== activeTabId && getTabById(originalTabId)) {
    await switchToTab(originalTabId);
  }

  if (allSaved) {
    markDirty(false);
    window.markmate.confirmCloseReply({ action: 'discard' });
  } else {
    window.markmate.confirmCloseReply({ action: 'cancel' });
  }
});

// ========= 文件管理 =========

// 启动时从主进程 JSON 文件恢复数据到 localStorage（解决 origin 变更导致 localStorage 丢失的问题）
// 同时，如果 JSON 文件没有数据但 localStorage 有，说明是老用户升级，需要把 localStorage 数据同步到 JSON
async function restoreAppDataIfNeeded() {
  try {
    const data = await window.markmate.readAppData();
    if (!data) return;
    const hasJsonRecent = data.recentFiles && data.recentFiles.length > 0;
    const hasJsonFav = data.favorites && data.favorites.length > 0;
    const lsRecent = localStorage.getItem(RECENT_KEY);
    const lsFav = localStorage.getItem(FAV_KEY);
    const hasLsRecent = lsRecent && lsRecent !== '[]';
    const hasLsFav = lsFav && lsFav !== '[]';

    // JSON 有数据但 localStorage 为空 → 恢复到 localStorage
    if (hasJsonRecent && !hasLsRecent) {
      localStorage.setItem(RECENT_KEY, JSON.stringify(data.recentFiles));
    }
    if (hasJsonFav && !hasLsFav) {
      localStorage.setItem(FAV_KEY, JSON.stringify(data.favorites));
    }
    // localStorage 有数据但 JSON 为空 → 同步到 JSON（老用户升级场景）
    if (hasLsRecent && !hasJsonRecent) {
      try { window.markmate.syncAppData('recentFiles', JSON.parse(lsRecent)); } catch (err) { console.warn('[MarkMate:renderer]', err); }
    }
    if (hasLsFav && !hasJsonFav) {
      try { window.markmate.syncAppData('favorites', JSON.parse(lsFav)); } catch (err) { console.warn('[MarkMate:renderer]', err); }
    }
  } catch (err) { console.warn('[MarkMate:renderer]', err); }
}

function getRecentFiles() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    if (Array.isArray(list) && list.length > MAX_RECENT) { list.length = MAX_RECENT; try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch (err) { console.warn('[MarkMate:renderer]', err); } }
    return Array.isArray(list) ? list : [];
  } catch (err) { console.warn('[MarkMate:localStorage]', err); return []; }
}
function saveRecentFiles(list) {
  localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  try { window.markmate.syncAppData('recentFiles', list); } catch (err) { console.warn('[MarkMate:renderer]', err); }
}
function addRecentFile(fp) {
  if (!fp) return;
  const list = getRecentFiles().filter(f => f.path !== fp);
  list.unshift({ path: fp, name: baseName(fp), time: Date.now() });
  if (list.length > MAX_RECENT) list.length = MAX_RECENT;
  saveRecentFiles(list);
}
function getFavorites() { try { return JSON.parse(localStorage.getItem(FAV_KEY) || '[]'); } catch (err) { console.warn('[MarkMate:localStorage]', err); return []; } }
function saveFavorites(list) {
  localStorage.setItem(FAV_KEY, JSON.stringify(list));
  try { window.markmate.syncAppData('favorites', list); } catch (err) { console.warn('[MarkMate:renderer]', err); }
}
function isFavorited(fp) { return getFavorites().some(f => f.path === fp); }
function toggleFavorite(fp, name) {
  if (!fp) return false;
  const list = getFavorites();
  const idx = list.findIndex(f => f.path === fp);
  if (idx >= 0) { list.splice(idx, 1); saveFavorites(list); return false; }
  else { list.push({ path: fp, name: name || baseName(fp) }); saveFavorites(list); return true; }
}

// ========= 快速打开 =========
let quickOpenActive = false;
let quickOpenIndex = 0;
const qoOverlay = document.getElementById('quick-open-overlay');
const qoInput = document.getElementById('quick-open-input');
const qoResults = document.getElementById('quick-open-results');

function showQuickOpen() {
  quickOpenActive = true; quickOpenIndex = 0;
  // 显隐由 .hidden 类控制（见 styles.css #quick-open-overlay.hidden），无需内联 display
  if (qoOverlay) qoOverlay.classList.remove('hidden');
  if (qoInput) { qoInput.value = ''; qoInput.focus(); }
  renderQuickResults('');
}
function hideQuickOpen() {
  quickOpenActive = false;
  if (qoOverlay) { qoOverlay.classList.add('hidden'); qoOverlay.style.display = ''; }
  if (qoInput) qoInput.value = '';
}
let quickOpenItems = [];
function buildQuickOpenItems(query) {
  const q = (query || '').toLowerCase();
  const items = [];
  const favs = getFavorites().filter(f => !q || f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q));
  if (favs.length) { items.push({ type: 'section', label: '收藏夹' }); favs.forEach(f => items.push({ type: 'fav', ...f })); }
  const recent = getRecentFiles().filter(f => !q || f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q));
  if (recent.length) { items.push({ type: 'section', label: '最近打开' }); recent.forEach(f => items.push({ type: 'recent', ...f })); }
  return items;
}
function renderQuickResults(query) {
  const items = buildQuickOpenItems(query);
  quickOpenItems = items;
  quickOpenIndex = 0;
  qoResults.innerHTML = '';
  if (!items.length) { qoResults.innerHTML = '<div class="qoi-empty">没有匹配的文件</div>'; return; }
  items.forEach((item, i) => {
    if (item.type === 'section') { const div = document.createElement('div'); div.className = 'qoi-section'; div.textContent = item.label; qoResults.appendChild(div); }
    else {
      const div = document.createElement('div');
      div.className = 'quick-open-item'; div.dataset.idx = i;
      // 只显示所在目录。原先用 shortPath.replace(item.name, '') 去掉文件名，
      // 但 replace 替换的是「第一处」出现：文件名恰好也是上级目录名的一部分时会截错位置。
      // home 缩写同时兼容 macOS（/Users/x）与 Windows（C:\Users\x）。
      const shortDir = dirName(item.path).replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[a-zA-Z]:[\\/]Users[\\/][^\\/]+)/i, '~');
      const pathText = shortDir + (shortDir ? '/' : '');
      const tag = item.type === 'fav' ? '★' : '';
      div.innerHTML = `<span class="qoi-name">${escapeHtml(item.name)}</span><span class="qoi-tag">${tag}</span><span class="qoi-path">${escapeHtml(pathText)}</span>`;
      div.addEventListener('click', () => openQuickItem(item));
      qoResults.appendChild(div);
    }
  });
  highlightQuickItem();
}
function highlightQuickItem() {
  const items = qoResults.querySelectorAll('.quick-open-item');
  items.forEach((el, i) => { el.classList.toggle('active', i === quickOpenIndex); });
}
function openQuickItem(item) {
  if (!item || item.type === 'section') return;
  hideQuickOpen();
  window.markmate.openFileByPath(item.path);
}
qoInput.addEventListener('input', () => renderQuickResults(qoInput.value));
qoInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { hideQuickOpen(); return; }
  const items = qoResults.querySelectorAll('.quick-open-item');
  if (!items.length) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); quickOpenIndex = Math.min(quickOpenIndex + 1, items.length - 1); highlightQuickItem(); items[quickOpenIndex]?.scrollIntoView({ block: 'nearest' }); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); quickOpenIndex = Math.max(quickOpenIndex - 1, 0); highlightQuickItem(); items[quickOpenIndex]?.scrollIntoView({ block: 'nearest' }); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    const selectable = quickOpenItems.filter(item => item.type !== 'section');
    if (selectable[quickOpenIndex]) openQuickItem(selectable[quickOpenIndex]);
  }
});
qoOverlay.addEventListener('click', (e) => { if (e.target === qoOverlay) hideQuickOpen(); });
window.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'p') { e.preventDefault(); e.stopPropagation(); showQuickOpen(); } }, true);
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && quickOpenActive) { if (!qoInput.matches(':focus')) hideQuickOpen(); } }, true);

var themeToggleBtn = document.getElementById('theme-toggle');
function updateThemeBtnTitle() {
  if (!themeToggleBtn) return;
  const cur = THEME_MODE_NAMES[themeMode] || '';
  const tip = `明暗模式（点击切换：浅色 → 深色 → 跟随系统）· 当前：${cur}`;
  themeToggleBtn.title = tip;
  themeToggleBtn.setAttribute('data-tip', tip);
}
if (themeToggleBtn) {
  themeToggleBtn.addEventListener('click', (e) => { e.preventDefault(); toggleTheme(); });
  themeToggleBtn.addEventListener('mouseenter', () => { showThemeTip(themeToggleBtn); });
  themeToggleBtn.addEventListener('mouseleave', hideThemeTip);
}
let themeTipEl = null;
function showThemeTip(anchor) {
  const cur = { light:'浅色', dark:'深色', system:'跟随系统（现在是' + (systemDark.matches ? '深' : '浅') + '色）' }[themeMode] || '';
  if (!themeTipEl) { themeTipEl = document.createElement('div'); themeTipEl.id = 'mp-theme-tip'; document.body.appendChild(themeTipEl); }
  themeTipEl.textContent = '当前：' + cur;
  themeTipEl.classList.add('show');
  const r = anchor.getBoundingClientRect();
  themeTipEl.style.right = (window.innerWidth - r.right) + 'px';
  themeTipEl.style.top = (r.bottom + 6) + 'px';
}
function hideThemeTip() { themeTipEl && themeTipEl.classList.remove('show'); }

const findBtn = document.getElementById('find-btn');
if (findBtn) findBtn.addEventListener('click', (e) => { e.preventDefault(); showFind(); });
const favBtn = document.getElementById('favorite-toggle');
if (favBtn) {
  favBtn.addEventListener('click', (e) => {
    e.preventDefault();
    if (!currentFilePath) { showQuickToast('先按 ' + modKey() + 'S 把文档保存成文件，才能收藏'); return; }
    const name = baseName(currentFilePath);
    const nowFav = toggleFavorite(currentFilePath, name);
    showQuickToast(nowFav ? '已加入左侧收藏夹' : '已取消收藏');
    updateFavoriteBtn();
    if (sidebarTab === 'files') refreshFileList();
  });
}
window.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && (e.key === 'd' || e.key === 'D')) { e.preventDefault(); e.stopPropagation(); favBtn && favBtn.click(); } }, true);

// 格式化
async function formatCurrentCode() {
  if (!currentCodeMode) { showQuickToast('这个文件不需要整理缩进'); return; }
  const inTreeView = currentJsonView !== 'raw' &&
    (currentCodeMode.lang === 'json' || currentCodeMode.lang === 'jsonl');

  // 如果当前在结构化视图中，需要先回退到 raw 视图再格式化
  if (inTreeView) {
    // JSONL 在树/对话视图下 codeEditor 未填充当前页内容（仅树渲染了数据），
    // 切换到 raw 之前必须先把当前页内容写进 codeEditor，否则会读到上一个文件的旧内容。
    if (currentCodeMode.lang === 'jsonl' && jsonlEntries.length > 0) {
      codeEditor.value = jsonlEntries.map(e => JSON.stringify(e)).join('\n');
    }
    switchToRawView(codeEditor.value);
    currentJsonView = 'raw';
    updateJsonViewButtons('raw');
  }

  const content = codeEditor.value || '';
  try {
    const r = await window.markmate.formatCode(content);
    if (!r || !r.ok) { showQuickToast('整理缩进失败：' + (r && r.error || '请检查内容格式是否正确')); return; }
    if (!r.changed) { showQuickToast('已经很整齐了，不用再整理'); return; }
    codeEditor.value = r.content;
    codeEditor.scrollTop = 0;
    codeEditor.selectionStart = codeEditor.selectionEnd = 0;
    markDirty(true);
    updateStatsForCode();
    highlightCode();
    scheduleAutoSave();

    // 格式化完成后，如果之前是结构视图，重新初始化
    if (currentCodeMode && (currentCodeMode.lang === 'json' || currentCodeMode.lang === 'jsonl')) {
      const targetView = currentCodeMode.lang === 'json' ? 'tree' : 'tree';
      await initJsonView(r.content, targetView);
    }

    showQuickToast('已整理缩进');
  } catch (err) { showQuickToast('整理缩进失败：' + (err.message || err)); }
}
const formatBtn = document.getElementById('format-code-btn');
if (formatBtn) formatBtn.addEventListener('click', (e) => { e.preventDefault(); formatCurrentCode(); });
window.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.repeat) return;
  if (e.key !== 'l' && e.key !== 'L') return;
  const linuxChord = isLinux && e.shiftKey && !e.altKey;
  const altChord = e.altKey && !e.shiftKey;
  if (!linuxChord && !altChord) return;
  e.preventDefault();
  e.stopPropagation();
  formatCurrentCode();
}, true);

const sourceToggleBtn = document.getElementById('source-toggle');
if (sourceToggleBtn) sourceToggleBtn.addEventListener('click', (e) => { e.preventDefault(); toggleSource(); });
const sourceCloseBtn = document.getElementById('source-close');
if (sourceCloseBtn) sourceCloseBtn.addEventListener('click', (e) => { e.preventDefault(); if (sourceVisible) toggleSource(); });

// ============ 窗口内拖拽打开文件 ============
function isFileDrag(e) { const types = e.dataTransfer && e.dataTransfer.types; if (!types) return false; for (let i = 0; i < types.length; i++) { if (types[i] === 'Files') return true; } return false; }
window.addEventListener('dragover', (e) => { if (!isFileDrag(e)) return; e.preventDefault(); e.stopPropagation(); document.body.classList.add('drag-over'); }, true);
window.addEventListener('dragleave', (e) => { if (!isFileDrag(e)) return; e.preventDefault(); e.stopPropagation(); if (e.target === document.documentElement || !e.relatedTarget) document.body.classList.remove('drag-over'); }, true);
window.addEventListener('drop', (e) => {
  if (!isFileDrag(e)) return;
  const files = Array.from(e.dataTransfer.files || []);
  const allImages = files.every((f) => /\.(png|jpg|jpeg|gif|svg|webp|bmp|ico)$/i.test(f.name));
  if (allImages) return;
  e.preventDefault(); e.stopPropagation();
  document.body.classList.remove('drag-over');
  const f = files.find((x) => /\.(md|markdown|mdown|mkd|mdtext|txt|xml|json|jsonl|ya?ml)$/i.test(x.name)) || files[0];
  if (!f) return;
  const p = window.markmate.openDroppedFileFromFile(f);
  if (!p && f.path) window.markmate.openDroppedFile(f.path);
}, true);
window.addEventListener('dragend', () => document.body.classList.remove('drag-over'), true);

// ============ 后台窗口卸下编辑器 ============
function suspendEditor() {
  if (editorSuspended) return;
  // 编辑器还在创建就拆，会把 tab 里的正文写成空串。等它就绪再拆。
  if (!currentCodeMode && vditor && !vditorReady) {
    const gen = suspendGen;
    setTimeout(() => { if (gen === suspendGen) suspendEditor(); }, 400);
    return;
  }
  if (autoSaveTimer) { clearTimeout(autoSaveTimer); autoSaveTimer = null; }
  if (currentCodeMode || vditorReady) {
    try { captureTabState(getActiveTab()); } catch (err) { console.warn('[MarkMate:suspend]', err); }
  }
  const tab = getActiveTab();
  const snapshot = tab && typeof tab.content === 'string' ? tab.content : '';
  if (isDirty && snapshot && !isPagedPartialView() && !jsonRawTooBig) {
    window.markmate.autoSave(snapshot).then((res) => {
      if (!res || !res.saved) return;
      if (!editorSuspended || getActiveTab() !== tab) return;
      if (tab.content !== snapshot) return;
      lastSavedContent = snapshot;
      tab.dirty = false;
      isDirty = false;
      window.markmate.setDirty(false);
      renderTabBar();
    }).catch(() => {});
  }
  editorSuspended = true;
  if (vditor) {
    try { vditor.destroy(); } catch (err) { console.warn('[MarkMate:suspend]', err); }
    vditor = null;
    vditorReady = false;
  }
  const el = document.getElementById('vditor');
  if (!el) return;
  if (currentCodeMode) { el.innerHTML = ''; return; }
  const raw = tab && typeof tab.content === 'string' ? tab.content : '';
  const shown = raw.length > 100000 ? raw.slice(0, 100000) + '\n\n… 后面的内容点一下窗口再排版' : raw;
  el.innerHTML = '<div class="editor-paused">后台只留着文本，点一下这个窗口就恢复排版</div><pre class="editor-paused-preview"></pre>';
  const pre = el.querySelector('.editor-paused-preview');
  if (pre) pre.textContent = shown;
}

function resumeEditor() {
  suspendGen++;
  if (!editorSuspended) return;
  editorSuspended = false;
  if (currentCodeMode) return;
  const tab = getActiveTab();
  preserveDirtyOnce = !!(tab && tab.dirty);
  loadContent(tab ? (tab.content || '') : (pendingValue || ''));
}

window.markmate.onEditorSuspend(() => { suspendEditor(); });
window.markmate.onEditorResume(() => { resumeEditor(); });

// ============ 启动 ============
async function bootEditor() {
  darkMode = computeDark();
  // 树形视图字符串阈值随窗口宽度自适应：监听 resize
  setupTreeResizeWatcher();
  let pendingFile = false;
  try {
    const info = await window.markmate.startupInfo();
    pendingFile = !!(info && info.pendingFile);
  } catch (err) { console.warn('[MarkMate:boot]', err); }
  // 马上要打开文件时，不要先把欢迎页排成所见即所得再拆掉。
  if (!pendingFile) createTab(null, WELCOME, null);
  applyThemeMode(false);
  if (styleTheme && styleTheme !== 'default') {
    document.body.setAttribute('data-style-theme', styleTheme);
    const preset = STYLE_THEMES[styleTheme];
    if (preset && preset.base && themeMode !== preset.base) {
      themeMode = preset.base; darkMode = preset.base === 'dark';
      applyEditorTheme();
      if (vditor && vditorReady) vditor.setTheme(darkMode ? 'dark' : 'classic', darkMode ? 'dark' : 'light', darkMode ? 'native' : 'github');
      window.markmate.setNativeTheme(themeMode);
    }
  }
  markDirty(false);
  bindJsonViewerEvents();
  window.markmate.rendererReady();
  if (pendingFile) {
    const overlay = document.getElementById('loading-overlay');
    if (overlay) overlay.classList.add('show');
    bootFallbackTimer = setTimeout(() => {
      bootFallbackTimer = null;
      if (!tabs.length) createTab(null, WELCOME, null);
      const waiting = document.getElementById('loading-overlay');
      if (waiting) waiting.classList.remove('show');
    }, 8000);
  }
}
bootEditor();

// ============ 版本升级（electron-updater 驱动）============
let updateDownloaded = false;
let updateDismissed = false;

// 状态栏里的「小通知」区域：与保存状态分开，几秒后自动淡出
let statusNoticeTimer = null;
function showStatusNotice(text, opts) {
  opts = opts || {};
  const el = document.getElementById('status-notice');
  if (!el) return;
  clearTimeout(statusNoticeTimer);
  el.textContent = '';
  const span = document.createElement('span');
  span.textContent = text;
  el.appendChild(span);
  if (opts.actionText && typeof opts.onAction === 'function') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'status-notice-action';
    b.textContent = opts.actionText;
    b.addEventListener('click', () => { hideStatusNotice(); opts.onAction(); });
    el.appendChild(b);
  }
  el.style.display = '';
  el.classList.remove('fade');
  void el.offsetWidth;
  statusNoticeTimer = setTimeout(() => {
    el.classList.add('fade');
    statusNoticeTimer = setTimeout(() => { el.style.display = 'none'; el.classList.remove('fade'); }, 700);
  }, opts.duration || 8000);
}
function hideStatusNotice() {
  clearTimeout(statusNoticeTimer);
  const el = document.getElementById('status-notice');
  if (el) { el.style.display = 'none'; el.classList.remove('fade'); }
}
function retryCheckUpdate() {
  try { const p = window.markmate.checkUpdate({ manual: true }); if (p && p.catch) p.catch(() => {}); } catch (err) { console.warn('[MarkMate:update]', err); }
}

window.markmate.onUpdateStatus((info) => {
  info = info || {};
  // 用户手动点「检查更新」：结果一律用提示条告知，并让之前被关掉的横幅重新出现
  if (info.manual) {
    updateDismissed = false;
    if (info.status === 'checking') showToast('正在检查更新…', { error: false });
    else if (info.status === 'up-to-date') showToast('已是最新版本，不用更新');
    else if (info.status === 'available') showToast(`发现新版本 ${info.version || ''}`.trim(), { error: false });
    else if (info.status === 'error') showToast(info.friendly || '检查更新失败，请稍后再试', { error: true });
  }
  if (updateDismissed) return;
  const banner = document.getElementById('update-banner');
  const msgEl = document.getElementById('update-banner-msg');
  const viewBtn = document.getElementById('update-banner-view');
  const dismissBtn = document.getElementById('update-banner-dismiss');

  switch (info.status) {
    case 'checking':
      // 不显示，静默检查
      break;
    case 'available':
      if (!banner || !msgEl) return;
      viewBtn.disabled = false;
      viewBtn.style.display = 'inline-block';
      if (window.markmate.platform === 'darwin' || window.markmate.portable) {
        // macOS：更新包要验签名，当前没有 Developer ID，下完也会失败。
        // Windows 便携版：更新清单里只有 NSIS 安装包，下完重启会弹出安装程序，
        // 手里的免安装 exe 不会被换掉。
        // 这两种都改成去下载页自己下。macOS 配了公证之后可以拿掉 darwin 这一支。
        msgEl.textContent = `MarkMate ${info.version} 已发布，前往下载页更新`;
        viewBtn.textContent = '前往下载';
        viewBtn.onclick = () => {
          // window.open 已被主进程的 setWindowOpenHandler 接管，会交给系统浏览器打开
          window.open('https://sirkayzh.github.io/markmate/download.html');
          banner.classList.add('hidden');
        };
      } else {
        msgEl.textContent = `MarkMate ${info.version} 可用，要现在下载吗？`;
        viewBtn.textContent = '下载更新';
        viewBtn.onclick = () => {
          msgEl.textContent = '正在下载…';
          viewBtn.disabled = true;
          window.markmate.startDownloadUpdate();
        };
      }
      banner.classList.remove('hidden');
      dismissBtn.onclick = () => { banner.classList.add('hidden'); updateDismissed = true; };
      break;
    case 'downloading':
      if (!banner || !msgEl) return;
      const pct = info.percent ? Math.round(info.percent) : 0;
      msgEl.textContent = `下载更新中… ${pct}%`;
      viewBtn.style.display = 'none';
      banner.classList.remove('hidden');
      break;
    case 'downloaded':
      if (!banner || !msgEl) return;
      updateDownloaded = true;
      msgEl.textContent = '更新已就绪，立即重启后可体验新版。';
      viewBtn.style.display = 'inline-block';
      viewBtn.textContent = '立即重启';
      viewBtn.disabled = false;
      viewBtn.onclick = () => window.markmate.installUpdate();
      banner.classList.remove('hidden');
      dismissBtn.onclick = () => { banner.classList.add('hidden'); updateDismissed = true; };
      break;
    case 'up-to-date':
      // 静默：启动时的自动检查没必要打扰用户
      break;
    case 'error':
      // 此前 error 和 up-to-date 共用一个空分支，于是"更新检查失败"和"已是最新"
      // 在用户端表现完全一致 —— 自动更新链路断了整整两个大版本都没人发现，
      // 因为所有人都以为自己已经是最新版。
      // 失败只在状态栏的独立「小通知」区显示（不占保存状态的位置，8 秒后淡出）；手动检查的失败已在上面用提示条说明。
      if (!info.manual) {
        showStatusNotice('暂时连不上更新服务器，不影响编辑', { actionText: '重试', onAction: retryCheckUpdate });
      }
      console.warn('[MarkMate:update] 检查更新失败：', info && info.error);
      break;
  }
});

// 启动后延迟触发一次检查（避免影响启动体验）
setTimeout(() => { window.markmate.checkUpdate().catch(() => {}); }, 3000);

// ============ 文档内搜索 ============
let findActive = false;
let findMatches = [];
let findIndex = -1;
let findHighlightMarks = [];
let findScope = 'page';        // 'page' | 'all'（仅多页 JSONL 有意义）
let findSelectionOffsets = null;  // 打开查找前，所见即所得里选中的文本区间
let findGlobalMatches = [];    // 全部模式：[{lineIdx}]（按行，命中行）
let findGlobalIdx = -1;
const findBar = document.getElementById('find-bar');
const findInput = document.getElementById('find-input');
const findCount = document.getElementById('find-count');
const findPrev = document.getElementById('find-prev');
const findNext = document.getElementById('find-next');
const findCloseBtn = document.getElementById('find-close');
const findScopeWrap = document.getElementById('find-scope');
const findScopePageBtn = document.getElementById('find-scope-page');
const findScopeAllBtn = document.getElementById('find-scope-all');

// 是否为"多页 JSONL"——只有这种情况才提供"本页/全部"切换
function findIsPagedJsonl() {
  return !!(currentCodeMode && currentCodeMode.lang === 'jsonl'
    && jsonlCachedLines && jsonlTotalLines > JSONL_PAGE_SIZE);
}

function updateFindSelectionUI() {
  const btn = document.getElementById('find-scope-selection');
  const on = !!findSelectionOffsets;
  if (btn) {
    btn.classList.toggle('hidden', !on);
    btn.classList.toggle('active', on);
  }
  if (!findInput) return;
  if (on) findInput.placeholder = '在选区中搜索…';
  else if (findScope === 'all') findInput.placeholder = '在整个文件中搜索…';
  else findInput.placeholder = '在当前页中搜索…';
}

function updateFindScopeUI() {
  if (findScopeWrap) {
    if (findIsPagedJsonl()) {
      findScopeWrap.classList.remove('hidden');
    } else {
      findScopeWrap.classList.add('hidden');
      findScope = 'page';  // 非分页文件强制本页
    }
    if (findScopePageBtn) findScopePageBtn.classList.toggle('active', findScope === 'page');
    if (findScopeAllBtn) findScopeAllBtn.classList.toggle('active', findScope === 'all');
  }
  updateFindSelectionUI();
}

function captureFindSelection() {
  const root = document.querySelector('.vditor-wysiwyg');
  const sel = document.getSelection();
  if (!root || !sel || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  if (!Feel.selectionQualifies(range)) return null;
  const rejectClasses = ['vditor-ir__marker', 'vditor-toolbar', 'vditor-wysiwyg__marker'];
  return Feel.measureSelection(root, range, (n) => {
    let p = n.parentElement;
    while (p && p !== root) {
      if (p.classList && rejectClasses.some(c => p.classList.contains(c))) return NodeFilter.FILTER_REJECT;
      p = p.parentElement;
    }
    return n.nodeValue && n.nodeValue.length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
  });
}

function showFind() {
  if (!findBar) return;
  const sel = document.getSelection();
  const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
  const collapsed = !range || range.collapsed;
  // 先记下选区，再把焦点交给查找框，否则选区会被收起。
  if (!(findActive && collapsed)) {
    const offsets = captureFindSelection();
    if (offsets) findSelectionOffsets = offsets;
    else if (!findActive) findSelectionOffsets = null;
  }
  findBar.classList.remove('hidden');
  findActive = true;
  updateFindScopeUI();
  setTimeout(() => { findInput.focus(); findInput.select(); }, 0);
}
function hideFind() {
  if (!findBar) return;
  findBar.classList.add('hidden'); findActive = false;
  clearFindHighlights();
  findMatches = []; findIndex = -1;
  findGlobalMatches = []; findGlobalIdx = -1;
  findSelectionOffsets = null;
  if (findCount) findCount.textContent = '0/0';
}
function clearFindHighlights() {
  findHighlightMarks.forEach(m => { const parent = m.parentNode; if (!parent) return; while (m.firstChild) parent.insertBefore(m.firstChild, m); parent.removeChild(m); parent.normalize(); });
  findHighlightMarks = [];
}

// 在当前视图的 DOM 里高亮 q，返回命中的 <mark> 数组（不负责跳转）
function highlightInCurrentView(q) {
  clearFindHighlights();
  const marks = [];
  if (!q) return marks;

  let root, rejectClasses;
  if (currentCodeMode) {
    if (currentJsonView === 'chat') {
      root = document.getElementById('json-chat-container');
    } else if (currentJsonView === 'raw') {
      root = document.querySelector('#code-highlight code');
    } else {
      root = document.getElementById('json-tree-container');
    }
    rejectClasses = ['json-type-tag', 'json-toggle', 'json-more'];
  } else {
    root = document.querySelector('.vditor-ir, .vditor-wysiwyg') || document.getElementById('vditor');
    rejectClasses = ['vditor-ir__marker', 'vditor-toolbar', 'vditor-wysiwyg__marker'];
  }
  if (!root) return marks;

  const lower = q.toLowerCase();
  const textNodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      let p = n.parentElement;
      while (p && p !== root) {
        if (p.classList && rejectClasses.some(c => p.classList.contains(c))) return NodeFilter.FILTER_REJECT;
        if (p.classList && p.classList.contains('json-children') && p.classList.contains('collapsed')) return NodeFilter.FILTER_REJECT;
        p = p.parentElement;
      }
      return n.nodeValue && n.nodeValue.length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    }
  });
  let n;
  while ((n = walker.nextNode())) textNodes.push(n);
  let acc = 0;
  textNodes.forEach(tn => {
    const text = tn.nodeValue;
    const nodeStart = acc;
    acc += text.length;
    let segments;
    if (findSelectionOffsets && !currentCodeMode) {
      const localStart = findSelectionOffsets.start - nodeStart;
      const localEnd = findSelectionOffsets.end - nodeStart;
      if (localEnd <= 0 || localStart >= text.length) return;
      segments = Feel.clipMatches(text, localStart, localEnd, lower);
    } else {
      const tl = text.toLowerCase();
      segments = [];
      let from = 0; let idx;
      while ((idx = tl.indexOf(lower, from)) !== -1) { segments.push([idx, idx + q.length]); from = idx + q.length; }
    }
    if (!segments.length) return;
    const frag = document.createDocumentFragment();
    let cur = 0;
    segments.forEach(([s, e]) => {
      if (s > cur) frag.appendChild(document.createTextNode(text.slice(cur, s)));
      const mk = document.createElement('mark'); mk.className = 'mp-find-mark'; mk.textContent = text.slice(s, e);
      frag.appendChild(mk); findHighlightMarks.push(mk); marks.push(mk); cur = e;
    });
    if (cur < text.length) frag.appendChild(document.createTextNode(text.slice(cur)));
    tn.parentNode.replaceChild(frag, tn);
  });
  return marks;
}

function performFind() {
  findMatches = []; findIndex = -1; findGlobalMatches = []; findGlobalIdx = -1;
  const q = (findInput.value || '').trim();
  if (!q) { clearFindHighlights(); if (findCount) findCount.textContent = '0/0'; return; }

  if (findScope === 'all' && findIsPagedJsonl()) {
    performFindAll(q);
    return;
  }

  // 本页搜索
  findMatches = highlightInCurrentView(q);
  if (findCount) findCount.textContent = findMatches.length ? ('1/' + findMatches.length) : '0/0';
  if (findMatches.length) jumpToFindMatch(0);
}

// 全部模式：扫描全部缓存行，按"命中行"导航；跳转时自动翻到对应页
function performFindAll(q) {
  const lower = q.toLowerCase();
  findGlobalMatches = [];
  // 筛选生效时只在「筛选结果」里找：筛选之外的行根本不在分页里，跳过去也显示不出来。
  // 行号统一记 jsonlCachedLines 的全局下标，翻页时再映射回分页位置（见 jumpToGlobalMatch）。
  const candidates = jsonlFilterIdx || null;
  const total = candidates ? candidates.length : jsonlCachedLines.length;
  for (let k = 0; k < total; k++) {
    const i = candidates ? candidates[k] : k;
    const line = jsonlCachedLines[i];
    if (!line || !line.toLowerCase().includes(lower)) continue;
    // 解析失败的坏行在分页时会被跳过、不进任何视图，命中了也定位不到 → 不计入。
    // 只对命中行做 parse，代价与命中数成正比。
    try { JSON.parse(line); } catch { continue; }
    findGlobalMatches.push({ lineIdx: i });
  }
  if (!findGlobalMatches.length) {
    clearFindHighlights();
    if (findCount) findCount.textContent = '0/0';
    return;
  }
  jumpToGlobalMatch(0);
}

function jumpToGlobalMatch(i) {
  if (!findGlobalMatches.length) return;
  findGlobalIdx = ((i % findGlobalMatches.length) + findGlobalMatches.length) % findGlobalMatches.length;
  const lineIdx = findGlobalMatches[findGlobalIdx].lineIdx;
  // 分页是按 jsonlActiveLines()（筛选时是过滤后的集合）切的，不是按全局行号。
  // 原先直接用 lineIdx / PAGE_SIZE，筛选生效时会翻到错误的页。
  const posInActive = jsonlFilterIdx ? jsonlFilterIdx.indexOf(lineIdx) : lineIdx;
  const targetPage = Math.floor(Math.max(0, posInActive) / JSONL_PAGE_SIZE);
  const q = (findInput.value || '').trim();

  // 需要翻页则切到对应页并重渲染当前视图
  if (targetPage !== jsonlPage) {
    loadJsonlPage(targetPage);
    if (currentJsonView === 'raw') {
      codeEditor.value = jsonlEntries.map(e => JSON.stringify(e)).join('\n');
      loadCodeContent(codeEditor.value);
    } else {
      switchJsonViewContent(currentJsonView);
    }
  }

  // 在当前页 DOM 高亮，并定位到该行对应的条目
  const marks = highlightInCurrentView(q);
  findMatches = marks;
  marks.forEach(m => m.classList.remove('mp-find-current'));

  // 该行在本页渲染出的条目里是第几个。
  // 不能用 lineIdx - 页起点：loadJsonlPage 会跳过 JSON.parse 失败的行，
  // 一旦页内有坏行，后面所有条目都会错位。jsonlEntryCacheIdx 记录了每个条目的全局下标，直接反查。
  const idxInPage = jsonlEntryCacheIdx.indexOf(lineIdx);
  let target = marks[0] || null;
  // tree/chat 视图：第 idxInPage 个条目里的第一个 mark
  const entries = currentJsonView === 'chat'
    ? document.querySelectorAll('#json-chat-container .json-chat-entry')
    : (currentJsonView === 'tree' ? document.querySelectorAll('#json-tree-container > .json-node > .json-children > .json-node') : null);
  if (entries && entries[idxInPage]) {
    const m = entries[idxInPage].querySelector('mark.mp-find-mark');
    if (m) target = m;
  }
  if (target) {
    target.classList.add('mp-find-current');
    target.scrollIntoView({ block: 'center', behavior: 'auto' });
  }
  if (findCount) findCount.textContent = (findGlobalIdx + 1) + '/' + findGlobalMatches.length + ' 行';
}

function jumpToFindMatch(i) {
  if (!findMatches.length) return;
  findMatches.forEach(m => m.classList.remove('mp-find-current'));
  findIndex = ((i % findMatches.length) + findMatches.length) % findMatches.length;
  const m = findMatches[findIndex];
  m.classList.add('mp-find-current');
  m.scrollIntoView({ block: 'center', behavior: 'auto' });
  if (findCount) findCount.textContent = (findIndex + 1) + '/' + findMatches.length;
}

// 上一个/下一个（按当前 scope 分派）
function findGoNext() {
  if (findScope === 'all' && findGlobalMatches.length) jumpToGlobalMatch(findGlobalIdx + 1);
  else jumpToFindMatch(findIndex + 1);
}
function findGoPrev() {
  if (findScope === 'all' && findGlobalMatches.length) jumpToGlobalMatch(findGlobalIdx - 1);
  else jumpToFindMatch(findIndex - 1);
}

function setFindScope(scope) {
  if (findScope === scope) return;
  findScope = scope;
  updateFindScopeUI();
  performFind();
}

if (findScopePageBtn) findScopePageBtn.addEventListener('click', () => setFindScope('page'));
if (findScopeAllBtn) findScopeAllBtn.addEventListener('click', () => setFindScope('all'));
const findScopeSelectionBtn = document.getElementById('find-scope-selection');
if (findScopeSelectionBtn) findScopeSelectionBtn.addEventListener('click', () => {
  findSelectionOffsets = null;
  updateFindSelectionUI();
  performFind();
});
if (findInput) {
  let findDebounce = null;
  findInput.addEventListener('input', () => { if (findDebounce) clearTimeout(findDebounce); findDebounce = setTimeout(performFind, 120); });
  findInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') { hideFind(); return; } if (e.key === 'Enter') { e.preventDefault(); if (e.shiftKey) findGoPrev(); else findGoNext(); } });
}
if (findPrev) findPrev.addEventListener('click', findGoPrev);
if (findNext) findNext.addEventListener('click', findGoNext);
if (findCloseBtn) findCloseBtn.addEventListener('click', hideFind);
window.addEventListener('keydown', (e) => {
  // 不带 Shift/Alt 才是搜索。Ctrl+Shift+F 是专注模式，不能在这里截走。
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault();
    e.stopPropagation();
    showFind();
  }
  if (e.key === 'Escape' && findActive && findInput && !findInput.matches(':focus')) hideFind();
}, true);
window.markmate.onShowFind(() => showFind());

// 菜单「关闭标签页」（⌘W/Ctrl+W）——菜单点击走此 IPC；快捷键另有 keydown 监听兜底
window.markmate.onCloseActiveTab(() => { if (activeTabId) closeTab(activeTabId); });

// ============ 历史版本 ============
const versionsOverlay = document.getElementById('versions-overlay');
const versionsList = document.getElementById('versions-list');
const versionsPreviewMeta = document.getElementById('versions-preview-meta');
const versionsPreviewContent = document.getElementById('versions-preview-content');
const versionsRestoreBtn = document.getElementById('versions-restore');
const versionsCopyBtn = document.getElementById('versions-copy');
const versionsCloseBtn = document.getElementById('versions-close');
let currentVersionContent = null;

function pad2(n) { return String(n).padStart(2, '0'); }
async function showVersions() {
  if (!currentFilePath) { showQuickToast('请先打开或保存一个文件，才能查看历史版本'); return; }
  versionsOverlay.classList.remove('hidden');
  versionsList.innerHTML = '<div class="ver-empty">加载中…</div>';
  versionsPreviewMeta.textContent = ''; versionsPreviewContent.textContent = '';
  versionsRestoreBtn.disabled = true; versionsCopyBtn.disabled = true;
  currentVersionContent = null;
  const list = await window.markmate.listVersions(currentFilePath);
  if (!list.length) { versionsList.innerHTML = '<div class="ver-empty">还没有历史版本，编辑后会自动产生。</div>'; return; }
  versionsList.innerHTML = list.map((v, i) => {
    const d = new Date(v.time);
    const time = d.getFullYear() + '-' + pad2(d.getMonth()+1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    const kb = (v.size / 1024).toFixed(1);
    return '<div class="ver-item" data-path="' + escapeAttr(v.path) + '"><div class="ver-time">' + time + '</div><div class="ver-meta">' + kb + ' KB · ' + (i === 0 ? '最新' : '第 ' + (i + 1) + ' 个') + '</div></div>';
  }).join('');
  versionsList.querySelectorAll('.ver-item').forEach(el => {
    el.addEventListener('click', async () => {
      versionsList.querySelectorAll('.ver-item').forEach(x => x.classList.remove('active'));
      el.classList.add('active');
      const p = el.dataset.path;
      const res = await window.markmate.readVersion(p);
      if (res && res.ok) { currentVersionContent = res.content; versionsPreviewMeta.textContent = baseName(p); versionsPreviewContent.textContent = res.content; versionsRestoreBtn.disabled = false; versionsCopyBtn.disabled = false; }
    });
  });
  const first = versionsList.querySelector('.ver-item');
  if (first) first.click();
}
function hideVersions() { if (versionsOverlay) versionsOverlay.classList.add('hidden'); }
if (versionsCloseBtn) versionsCloseBtn.addEventListener('click', hideVersions);
if (versionsOverlay) versionsOverlay.addEventListener('click', (e) => { if (e.target === versionsOverlay) hideVersions(); });
if (versionsRestoreBtn) versionsRestoreBtn.addEventListener('click', () => {
  if (currentVersionContent == null) return;
  if (!confirm('恢复后会覆盖当前编辑区内容（当前内容会作为一个新版本保留），确定吗？')) return;
  loadContent(currentVersionContent); markDirty(true); hideVersions(); showQuickToast('已恢复，正在自动保存…');
});
if (versionsCopyBtn) versionsCopyBtn.addEventListener('click', async () => {
  if (currentVersionContent == null) return;
  try { await navigator.clipboard.writeText(currentVersionContent); showQuickToast('已复制到剪贴板'); } catch (err) { console.warn('[MarkMate:clipboard]', err); showQuickToast('复制失败'); }
});
window.markmate.onShowVersions(() => showVersions());

// ============ 草稿恢复 ============
const draftBanner = document.getElementById('draft-banner');
const draftRestoreBtn = document.getElementById('draft-restore');
const draftDiscardBtn = document.getElementById('draft-discard');
let pendingDraft = null;

(async function checkDraftOnStartup() {
  try {
    const res = await window.markmate.checkDraft();
    if (res && res.has && res.content) { pendingDraft = res; if (draftBanner) draftBanner.classList.remove('hidden'); }
  } catch (err) { console.warn('[MarkMate:renderer]', err); }
})();

if (draftRestoreBtn) draftRestoreBtn.addEventListener('click', () => {
  if (!pendingDraft) return;
  loadContent(pendingDraft.content); markDirty(true);
  draftBanner.classList.add('hidden'); showQuickToast('已恢复上次没保存的内容');
});
// 「以后再说」：只收起横幅，草稿文件原样保留，下次启动还会提醒
const draftLaterBtn = document.getElementById('draft-later');
if (draftLaterBtn) draftLaterBtn.addEventListener('click', () => { draftBanner.classList.add('hidden'); });
// 「删除草稿」：永久删除，要再点一次确认，3 秒内不点就复原
let draftDiscardArmed = false;
let draftDiscardTimer = null;
function resetDraftDiscardBtn() {
  draftDiscardArmed = false;
  clearTimeout(draftDiscardTimer);
  if (draftDiscardBtn) { draftDiscardBtn.textContent = '删除草稿'; draftDiscardBtn.classList.remove('armed'); }
}
if (draftDiscardBtn) draftDiscardBtn.addEventListener('click', async () => {
  if (!draftDiscardArmed) {
    draftDiscardArmed = true;
    draftDiscardBtn.textContent = '再点一次确认删除';
    draftDiscardBtn.classList.add('armed');
    draftDiscardTimer = setTimeout(resetDraftDiscardBtn, 3000);
    return;
  }
  resetDraftDiscardBtn();
  if (pendingDraft && pendingDraft.path) await window.markmate.discardDraft(pendingDraft.path);
  pendingDraft = null; draftBanner.classList.add('hidden');
  showQuickToast('草稿已删除');
});

// ============ 小白友好：帮助入口 / 缩放 / 保存状态点击 / 提示条 ============

// ── 快捷键一览（帮助菜单）──
function buildShortcutGroups() {
  const m = modKey();
  const ms = (k) => modShiftKey(k);
  return [
    { title: '文件', items: [
      ['新建文档', m + 'N（或 ' + m + 'T）'], ['打开文件', m + 'O'], ['快速打开最近的文件', m + 'P'],
      ['保存', m + 'S'], ['另存为', ms('S')], ['关闭当前标签页', m + 'W'], ['收藏当前文件', m + 'D'],
    ] },
    { title: '编辑', items: [
      ['撤销', m + 'Z'], ['重做', isMac ? ms('Z') : 'Ctrl+Y'], ['粗体', m + 'B'], ['斜体', m + 'I'],
      ['在本文中查找', m + 'F'], ['整理缩进（JSON、YAML 等数据文件）', formatShortcut()],
    ] },
    { title: '视图', items: [
      ['显示 / 隐藏侧栏', m + '\\'], ['显示 / 隐藏 Markdown 原文', m + 'E'],
      ['专注模式', ms('F')], ['打字机模式', ms('T')], ['切换浅色 / 深色', m + '/'], ['切换排版风格', ms('/')],
      ['放大界面字号', m + '+'], ['缩小界面字号', m + '-'], ['恢复默认字号', m + '0'],
    ] },
    { title: '导出', items: [
      ['导出为 PDF', ms('P')], ['导出为 Word / 长图 / 网页', '点右上角【导出】'],
    ] },
  ];
}
function showShortcuts() {
  const overlay = document.getElementById('shortcuts-overlay');
  const body = document.getElementById('shortcuts-body');
  if (!overlay || !body) return;
  body.innerHTML = buildShortcutGroups().map((g) =>
    '<div class="sc-group"><div class="sc-title">' + escapeHtml(g.title) + '</div>' +
    g.items.map(([name, key]) => '<div class="sc-row"><span class="sc-name">' + escapeHtml(name) + '</span><kbd>' + escapeHtml(key) + '</kbd></div>').join('') +
    '</div>').join('');
  overlay.classList.remove('hidden');
  const closeBtn = document.getElementById('shortcuts-close');
  if (closeBtn) closeBtn.focus();
}
function hideShortcuts() { const o = document.getElementById('shortcuts-overlay'); if (o) o.classList.add('hidden'); }
(function setupShortcutsOverlay() {
  const overlay = document.getElementById('shortcuts-overlay');
  const closeBtn = document.getElementById('shortcuts-close');
  if (closeBtn) closeBtn.addEventListener('click', hideShortcuts);
  if (overlay) overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) hideShortcuts(); });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && overlay && !overlay.classList.contains('hidden')) { e.preventDefault(); e.stopPropagation(); hideShortcuts(); }
  }, true);
})();
if (window.markmate.onShowShortcuts) window.markmate.onShowShortcuts(() => showShortcuts());
// 帮助菜单「重新打开欢迎页」：新开一个标签页放欢迎内容
if (window.markmate.onShowWelcome) window.markmate.onShowWelcome(() => { createTab(null, WELCOME, null); });

// ── 状态栏右侧：A− / 100% / A＋（调整界面字号）──
(function setupZoomControls() {
  if (!window.markmate.zoomBy) return;   // 主进程没提供缩放接口时不显示这组按钮
  const wrap = document.getElementById('status-zoom');
  const outBtn = document.getElementById('zoom-out-btn');
  const inBtn = document.getElementById('zoom-in-btn');
  const resetBtn = document.getElementById('zoom-reset-btn');
  if (!wrap || !outBtn || !inBtn || !resetBtn) return;
  wrap.style.display = '';
  const show = (r) => { if (r && r.percent) resetBtn.textContent = Math.round(r.percent) + '%'; };
  const act = (dir) => { try { Promise.resolve(window.markmate.zoomBy(dir)).then(show).catch(() => {}); } catch (err) { console.warn('[MarkMate:zoom]', err); } };
  outBtn.addEventListener('click', () => act(-1));
  inBtn.addEventListener('click', () => act(1));
  resetBtn.addEventListener('click', () => act(0));
  const refresh = () => { if (window.markmate.getZoom) { try { Promise.resolve(window.markmate.getZoom()).then(show).catch(() => {}); } catch (err) { /* ignore */ } } };
  refresh();
  // 用菜单或快捷键缩放时，窗口尺寸会变，借此刷新百分比
  let zt = null;
  window.addEventListener('resize', () => { clearTimeout(zt); zt = setTimeout(refresh, 250); });
})();

// ── 状态栏保存状态：点击打开历史版本 / 处理冲突 ──
(function setupSaveStatusClick() {
  const el = document.getElementById('status-autosave');
  if (!el) return;
  el.addEventListener('click', async () => {
    if (saveStatusKind === 'conflict') {
      const r = await performSave({ saveAs: false });
      if (r && r.saved) showToast('已保存', { error: false });
    } else if (saveStatusKind === 'ok' && currentFilePath) {
      showVersions();
    }
  });
})();

// ── JSON 树形视图顶部「想修改内容？」提示条 ──
(function setupJsonEditHint() {
  const go = document.getElementById('json-edit-hint-go');
  const close = document.getElementById('json-edit-hint-close');
  if (go) go.addEventListener('click', () => { switchJsonView('raw'); });
  if (close) close.addEventListener('click', () => {
    try { localStorage.setItem(JSON_EDIT_HINT_KEY, '1'); } catch (err) { /* ignore */ }
    syncJsonToolbar();
  });
})();

// 启动后把专注 / 打字机 / 明暗 / 排版风格的初始状态告诉主进程，菜单勾选从一开始就是对的
notifyModeState();
notifyThemeState();
