const { app, BrowserWindow, Menu, dialog, ipcMain, shell, nativeTheme, protocol, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');
const { pathToFileURL, fileURLToPath } = require('url');
const os = require('os');

// ============ 平台检测 ============
const isMac = process.platform === 'darwin';

// ============ 多窗口状态管理 ============
// 每个窗口维护独立的文件上下文
const windowContexts = new Map(); // winId -> { currentFilePath, currentCodeMode, currentDirty, rendererReady, allowClose, closingInProgress }

function getContext(winId) { return windowContexts.get(winId); }
function setContext(winId, ctx) { windowContexts.set(winId, ctx); }
function deleteContext(winId) { windowContexts.delete(winId); }

function createDefaultContext() {
  return {
    currentFilePath: null,
    currentCodeMode: null,
    currentDirty: false,
    rendererReady: false,
    allowClose: false,
    closingInProgress: false,
  };
}

function getWin(id) { return BrowserWindow.getAllWindows().find(w => w.id === id); }

// 把系统/Node 抛出的英文错误翻成大白话（用于弹窗和返回给界面的提示）
function friendlyError(err) {
  const code = err && err.code;
  const msg = (err && err.message) ? String(err.message) : String(err);
  if (/[\u4e00-\u9fa5]/.test(msg)) return msg.replace(/^Error:\s*/, '');   // 我们自己抛的中文错误原样用
  if (code === 'ENOENT') return '找不到这个文件或文件夹，可能已被移动或删除了。';
  if (code === 'EACCES' || code === 'EPERM') return '没有权限读写这个位置，可以换一个文件夹再试。';
  if (code === 'ENOSPC') return '电脑磁盘空间不够了，清理一些空间后再试。';
  if (code === 'EBUSY') return '这个文件正被别的程序占用，关掉占用它的程序后再试。';
  if (code === 'EROFS') return '这个位置是只读的，没法写入，可以换一个位置再试。';
  return '出了点意外：' + msg.replace(/^Error:\s*/, '');
}

// ============ 创建窗口 ============
// 仅用于"app 未就绪 + 无窗口"场景的全局临时变量；
// 窗口已存在时，待打开路径存在对应 ctx.pendingOpenPath 上，避免多窗口竞态。
let _pendingOpenPathGlobal = null;

// 用户是否发起过退出（⌘Q / 菜单退出 / Dock 退出）。
// before-quit 会先 preventDefault 去走保存确认，窗口全关后靠这个标记补发 app.quit()。
let quitRequested = false;

function createWindow(initialTab) {
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 600,
    minHeight: 400,
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 所见即所得是一整块 contenteditable。开着拼写检查时，每开一个窗口
      // 系统都会把整篇再扫一遍，几个窗口叠在一起 CPU 和内存一起涨。
      spellcheck: false,
      backgroundThrottling: true,
      // 每个窗口都要编译同一份 vditor。热度检查会让第二个窗口重新解释一遍。
      v8CacheOptions: 'bypassHeatCheck',
    }
  });

  const ctx = createDefaultContext();
  // 如果新窗口要加载初始 tab
  if (initialTab) {
    ctx._initialTab = initialTab;
  }
  setContext(win.id, ctx);

  // ============ 外链一律交给系统浏览器，绝不在应用内加载 ============
  // 不设这两个 handler 的话：vditor 内部对 Markdown 链接会调 window.open(href)，
  // Electron 默认行为是新建一个 BrowserWindow 加载远程页面 —— 用户会得到一个
  // 没有地址栏、看不到真实域名、也没有前进后退的窗口（钓鱼面），
  // 而且这个窗口还会被我们注入的 CSP 打残，显示错乱。
  const openExternalIfSafe = (url) => {
    // 只放行正常的网页协议，挡掉 file:/javascript:/data: 等
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) {
      shell.openExternal(url).catch((err) => console.warn('[MarkMate:openExternal]', err));
    }
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalIfSafe(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    // 应用自身页面只会是 file://（loadFile），其余一切导航都是外链
    if (!/^file:\/\//i.test(url)) {
      e.preventDefault();
      openExternalIfSafe(url);
    }
  });

  win.loadFile(path.join(__dirname, 'src', 'index.html'));

  // 恢复上次记住的界面缩放（页面加载完才设置，否则会被重置）
  win.webContents.on('did-finish-load', () => {
    try {
      const lv = loadSavedZoomLevel();
      if (lv !== 0 && !win.isDestroyed()) win.webContents.setZoomLevel(lv);
    } catch (err) { console.warn('[MarkMate:zoom]', err); }
  });

  // 菜单勾选状态跟着当前聚焦窗口走
  win.on('focus', () => { const c = getContext(win.id); if (c) applyMenuState(c); });

  // Windows 上给 body 打 platform 标记（用于 CSS 隐藏 drag-bar 等）
  if (!isMac) {
    win.webContents.on('did-finish-load', () => {
      win.webContents.executeJavaScript(`document.body.setAttribute('data-platform','${process.platform}')`).catch(() => {});
    });
  }

  if (process.env.MARKMATE_DEBUG === '1') {
    win.webContents.openDevTools({ mode: 'right' });
  }

  win.on('closed', () => {
    // 必须先摘定时器：走 allowClose 路径关窗时，那个 30 秒的兜底定时器仍持有
    // ctx 与 win 的引用，要等到超时才释放（有 isDestroyed 兜底所以不崩，但是确定性的滞留）。
    const c = getContext(win.id);
    if (c && c._closeTimer) { clearTimeout(c._closeTimer); c._closeTimer = null; }
    if (c && c._suspendTimer) { clearTimeout(c._suspendTimer); c._suspendTimer = null; }
    deleteContext(win.id);
  });

  // 渲染进程崩溃兜底。close 流程依赖渲染层回 confirm-close-reply，渲染进程一崩就没人回，
  // 窗口会硬挂到 30 秒定时器超时才关。代码注释里一直声称"由 crashed 事件额外兜底"，
  // 但全文并不存在这个监听器 —— 这里把它补上。
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[MarkMate] 渲染进程异常退出:', details && details.reason);
    const c = getContext(win.id);
    if (c) {
      c.allowClose = true;
      if (c._closeTimer) { clearTimeout(c._closeTimer); c._closeTimer = null; }
    }
    if (!win.isDestroyed()) win.destroy();
  });

  win.on('close', (e) => {
    const ctx = getContext(win.id);
    if (!ctx) return;
    if (ctx.allowClose) return;
    // 不再用 ctx.currentDirty 做捷径判断——多 Tab 下单个 dirty 标志不反映全局。
    // 始终走 confirm-close 流程，由渲染层根据所有 Tab 的脏状态决定。
    if (ctx.closingInProgress) { e.preventDefault(); return; }
    e.preventDefault();
    ctx.closingInProgress = true;
    // 30 秒超时回退：渲染进程崩溃/挂起时强制关闭，防止窗口永久死锁。
    // 此前为 3 秒——但用户面对"未保存的更改"三态确认框思考超过 3 秒就会被强关丢数据。
    // 30 秒足够覆盖正常思考 + 用户主动离开的场景；崩溃场景由 webContents crashed 事件额外兜底。
    ctx._closeTimer = setTimeout(() => {
      ctx.allowClose = true;
      ctx.closingInProgress = false;
      if (!win.isDestroyed()) win.close();
    }, 30000);
    if (win.webContents) {
      win.webContents.send('confirm-close');
    } else {
      clearTimeout(ctx._closeTimer);
      ctx.allowClose = true;
      ctx.closingInProgress = false;
      win.close();
    }
  });

  // 后台窗口不再留着整份所见即所得。只开一个窗口、切去别的 App 时不卸，
  // 免得每次切回来都要重新排版。最小化，或者已经开了第二个窗口，才卸。
  const SUSPEND_DELAY_MS = 2500;
  const scheduleEditorSuspend = () => {
    const c = getContext(win.id);
    if (!c || win.isDestroyed()) return;
    if (c._suspendTimer) clearTimeout(c._suspendTimer);
    c._suspendTimer = setTimeout(() => {
      c._suspendTimer = null;
      if (win.isDestroyed() || win.isFocused()) return;
      const others = BrowserWindow.getAllWindows().some(w => w !== win && !w.isDestroyed());
      if (!win.isMinimized() && !others) return;
      try { win.webContents.setBackgroundThrottling(true); } catch (err) { console.warn('[MarkMate]', err); }
      if (!win.webContents.isDestroyed()) win.webContents.send('editor-suspend');
    }, win.isMinimized() ? 0 : SUSPEND_DELAY_MS);
  };
  const resumeEditor = () => {
    const c = getContext(win.id);
    if (c && c._suspendTimer) { clearTimeout(c._suspendTimer); c._suspendTimer = null; }
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    try { win.webContents.setBackgroundThrottling(false); } catch (err) { console.warn('[MarkMate]', err); }
    win.webContents.send('editor-resume');
  };
  win.on('blur', scheduleEditorSuspend);
  win.on('minimize', scheduleEditorSuspend);
  win.on('focus', resumeEditor);
  win.on('restore', resumeEditor);

  return win;
}

// ============ 代码文件支持 ============
const CODE_LANG_BY_EXT = {
  '.xml': 'xml', '.json': 'json', '.jsonl': 'jsonl', '.yml': 'yaml', '.yaml': 'yaml',
};
const CODE_EXT_LIST = Object.keys(CODE_LANG_BY_EXT).map(e => e.slice(1));
const TEXT_FILE_RE = /\.(md|markdown|mdown|mkd|mdtext|txt)$/i;
// 打开过的文档目录（含上一级，覆盖 ./assets 和 ../images）。
// mpmedia 不能只认 $HOME：Linux 上笔记常在 /mnt、/media、/data，未保存文档的图片在 /tmp。
const allowedMediaDirs = new Set();
function detectCodeLang(fp) {
  if (!fp) return null;
  const ext = path.extname(fp).toLowerCase();
  return CODE_LANG_BY_EXT[ext] || null;
}

function formatCodeText(raw, codeLang) {
  const src = raw == null ? '' : String(raw);
  try {
    if (codeLang === 'json') {
      const obj = JSON.parse(src);
      const out = JSON.stringify(obj, null, 2) + '\n';
      return { ok: true, text: out, changed: out !== src };
    }
    if (codeLang === 'jsonl') {
      const lines = src.split(/\r?\n/);
      const out = lines.map(line => {
        const t = line.trim();
        if (!t) return '';
        try { return JSON.stringify(JSON.parse(t)); }
        catch (_) { return line; }  // 行级 JSON 解析失败：保留原行（JSONL 格式化逐行容错，量大不刷日志）
      }).filter((v, i, arr) => !(v === '' && i === arr.length - 1)).join('\n') + '\n';
      return { ok: true, text: out, changed: out !== src };
    }
    if (codeLang === 'xml') {
      const flat = src.replace(/>\s+</g, '><').trim();
      if (!flat) return { ok: true, text: '', changed: false };
      let indent = 0;
      const out = flat.replace(/<[^>]+>[^<]*/g, (chunk) => {
        const tagEnd = chunk.indexOf('>') + 1;
        const tag = chunk.slice(0, tagEnd);
        const text = chunk.slice(tagEnd);
        const isClose = /^<\//.test(tag);
        const isVoid = /\/>$/.test(tag) || /^<\?/.test(tag) || /^<!/.test(tag);
        if (isClose) indent = Math.max(0, indent - 1);
        const line = '  '.repeat(indent) + tag + text + '\n';
        if (!isClose && !isVoid) indent += 1;
        return line;
      });
      return { ok: true, text: out, changed: out !== src };
    }
    if (codeLang === 'yaml') {
      return { ok: false, text: src, changed: false, error: 'YAML 文件暂时不支持自动整理缩进，请手动调整' };
    }
    return { ok: false, text: src, changed: false, error: '这类文件暂时不支持自动整理缩进' };
  } catch (err) {
    return { ok: false, text: src, changed: false, error: '内容的格式有错误，没法自动整理缩进。请先把编辑区提示的错误改好，再试一次。', detail: err && err.message || String(err) };
  }
}

// ============ 文件操作 ============
function setTitle(win, filePath, dirty) {
  if (!win || win.isDestroyed()) return;
  // filePath 可能来自渲染层传上来的任意对象（open-in-new-window 的 tab.filePath），
  // 非字符串会让 path.basename 抛 "Path must be a string"，在同步 IPC 监听器里
  // 抛出就是主进程未捕获异常。这里统一降级成"未命名"。
  if (filePath != null && typeof filePath !== 'string') filePath = null;
  const name = filePath ? path.basename(filePath) : '未命名';
  win.setTitle(`${dirty ? '• ' : ''}${name} — MarkMate`);
  const absPath = filePath && path.isAbsolute(filePath) ? filePath : (filePath ? path.resolve(filePath) : '');
  win.setRepresentedFilename(absPath);
  win.setDocumentEdited(!!dirty);
}

// 从 IPC event 中找到对应的窗口上下文
function ctxFromEvent(event) {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return { ctx: null, win: null };
  return { ctx: getContext(win.id), win };
}

async function doOpen() {
  const focusedWin = BrowserWindow.getFocusedWindow();
  if (!focusedWin) return;
  const { canceled, filePaths } = await dialog.showOpenDialog(focusedWin, {
    title: '打开文件',
    properties: ['openFile'],
    filters: [
      { name: '文档（.md .txt 等）', extensions: ['md', 'markdown', 'mdown', 'mkd', 'mdtext', 'txt'] },
      { name: '数据文件（JSON / JSONL / YAML / XML）', extensions: CODE_EXT_LIST },
      { name: '所有文件', extensions: ['*'] }
    ]
  });
  if (canceled || !filePaths.length) return;
  openFileInWindow(focusedWin, filePaths[0]);
}

// 选择一个文件夹（菜单「打开文件夹…」与渲染层按钮共用）；取消返回 null
async function pickFolderFor(win) {
  const opts = { title: '选择要打开的文件夹', buttonLabel: '打开这个文件夹', properties: ['openDirectory'] };
  const { canceled, filePaths } = (win && !win.isDestroyed())
    ? await dialog.showOpenDialog(win, opts)
    : await dialog.showOpenDialog(opts);
  if (canceled || !filePaths || !filePaths.length) return null;
  return filePaths[0];
}

// ============ 智能读取（借鉴 Word "恢复文本转换器"：打不开时降级抢救，而不是直接拒绝）============
// fs.readFile(fp,'utf-8') 对非法字节序列不报错而是静默替换成 U+FFFD —— 用户看到满屏乱码
// 却不知道文件有问题。这里读 Buffer 后显式分层：
//   1) BOM 判定 UTF-16LE/BE（Windows 记事本旧格式的 .md 常见）
//   2) 头部 NUL 字节比例判定二进制（打开图片/加密文档时给出明确说法，不展示乱码）
//   3) UTF-8 严格解码（fatal）—— 能过说明内容健康
//   4) 严格解码失败（截断的多字节序列 / 编码损坏）→ 降级为宽松解码：
//      坏字节变 U+FFFD 但正文可读，并给用户可见的恢复提示
async function readTextSmart(fp) {
  const buf = await fs.promises.readFile(fp); // 真正的 IO 错误（不存在/无权限）在这里抛出
  const ret = (text, encoding, extra) => Object.assign({ text, encoding }, extra || {});
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return ret(buf.slice(2).toString('utf16le'), 'utf-16le');
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    return ret(Buffer.from(buf.slice(2)).swap16().toString('utf16le'), 'utf-16be');
  }
  let body = buf;
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    body = buf.slice(3); // UTF-8 BOM
  }
  // 二进制探测：文本文件头部几乎不可能出现 NUL 字节
  const head = body.slice(0, 8192);
  let nulls = 0;
  for (let i = 0; i < head.length; i++) { if (head[i] === 0) nulls++; }
  if (head.length > 0 && nulls / head.length > 0.01) {
    return ret(null, null, { binary: true });
  }
  try {
    return ret(new TextDecoder('utf-8', { fatal: true }).decode(body), 'utf-8');
  } catch (_) {
    // 尽力恢复：坏字节替换为 U+FFFD，正文保持可读（截断文件 / 编码损坏）
    return ret(new TextDecoder('utf-8').decode(body), 'utf-8', { lossy: true });
  }
}

function rememberMediaDir(fp) {
  if (typeof fp !== 'string' || !fp) return;
  let dir;
  try { dir = path.dirname(path.resolve(fp)); } catch { return; }
  const root = path.parse(dir).root;
  // 根目录本身不能当放行前缀，否则 / 会放行整块磁盘
  if (dir && dir !== root) allowedMediaDirs.add(dir);
  const parent = path.dirname(dir);
  if (parent && parent !== dir && parent !== root) allowedMediaDirs.add(parent);
}

function mediaPathAllowed(resolved) {
  const norm = (s) => process.platform === 'win32' ? s.toLowerCase() : s;
  const roots = [];
  const push = (p) => { try { if (p) roots.push(path.resolve(p)); } catch { /* 跳过无效根 */ } };
  push(os.homedir());
  push(os.tmpdir());
  try { push(app.getPath('temp')); } catch { /* ready 之前没有 */ }
  try { push(app.getPath('userData')); } catch { /* ready 之前没有 */ }
  for (const dir of allowedMediaDirs) push(dir);
  const n = norm(resolved);
  return roots.some((root) => {
    const r = norm(root);
    return n === r || n.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  });
}

async function openFileInWindow(win, fp) {
  if (!fp) return;
  rememberMediaDir(fp);
  const ctx = getContext(win.id);
  if (!ctx || !ctx.rendererReady) {
    if (ctx) ctx.pendingOpenPath = fp;  // 按窗口隔离，避免多窗口竞态
    if (!win && app.isReady()) createWindow();
    return;
  }
  try {
    // 异步读取，避免大文件冻结主进程（窗口可继续响应）
    const { text: rawContent, binary, lossy } = await readTextSmart(fp);
    if (binary) {
      dialog.showErrorBox('这个文件打不开',
        '“' + path.basename(fp) + '” 看起来不是文字文件（可能是图片、程序或加密文档），\nMarkMate 只能打开文字类的文件。\n\n请换一个文件试试。');
      return;
    }
    const codeLang = detectCodeLang(fp);
    ctx.currentFilePath = fp;
    noteFileStamp(ctx, fp);
    ctx.currentCodeMode = codeLang ? { lang: codeLang } : null;
    setTitle(win, fp, false);
    const content = codeLang ? rawContent : expandImagePaths(rawContent, fp);
    win.webContents.send('file-opened', {
      path: fp,
      content,
      codeMode: ctx.currentCodeMode,
      // 编码降级恢复的提示由渲染层在状态栏展示，不弹阻断式对话框
      recoverNote: lossy ? '这个文件里有一小部分文字读不出来，已尽量还原（读不出的地方显示为 \uFFFD）' : ''
    });
    app.addRecentDocument(fp);
    if (win.isMinimized()) win.restore();
    win.focus();
  } catch (err) {
    dialog.showErrorBox('没能打开这个文件', '“' + path.basename(String(fp)) + '”\n' + friendlyError(err) + '\n\n可以确认文件还在原来的位置，再重新打开一次。');
  }
}

// 全局打开文件入口（open-file 事件 / 命令行参数）
function openFile(fp) {
  if (!fp) return;
  // 优先发送到聚焦窗口
  const focusedWin = BrowserWindow.getFocusedWindow();
  if (focusedWin) {
    openFileInWindow(focusedWin, fp);
  } else if (BrowserWindow.getAllWindows().length > 0) {
    openFileInWindow(BrowserWindow.getAllWindows()[0], fp);
  } else {
    // 没有任何窗口时，临时记到全局；whenReady 回调创建窗口后消费
    _pendingOpenPathGlobal = fp;
    if (app.isReady()) createWindow();
  }
}

// 原子写：先写临时文件 + fsync，再 rename 覆盖目标。
// 直接 writeFileSync 是 O_TRUNC 语义（先清空再写），自动保存期间进程被杀 / 断电 / 磁盘满
// 都会留下 0 字节或半截文件，且原内容不可恢复。文件越大窗口期越长。
// 同分区 rename 是原子操作，所以目标文件要么是旧内容、要么是完整新内容，不存在中间态。
function atomicWrite(fp, data, enc) {
  const dir = path.dirname(fp);
  try { fs.accessSync(dir, fs.constants.W_OK); }
  catch {
    const err = new Error('没有权限写入这个目录：' + dir);
    err.code = 'EACCES';
    throw err;
  }
  // Linux 上目录可写时，rename 能盖掉一个 0444 的文件。先看文件本身能不能写。
  if (fs.existsSync(fp)) {
    try { fs.accessSync(fp, fs.constants.W_OK); }
    catch {
      const err = new Error('这个文件是只读的，没有覆盖：' + path.basename(fp));
      err.code = 'EACCES';
      throw err;
    }
  }
  const tmp = fp + '.markmate.tmp';
  // 记下原文件权限，rename 后补回（rename 会带走临时文件的默认权限）
  let mode = null;
  try { mode = fs.statSync(fp).mode; } catch { /* 新文件，无原权限 */ }
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, data, enc ? { encoding: enc } : undefined);
    fs.fsyncSync(fd);          // 确保真正落盘，不只是进 page cache
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (err) { console.warn('[MarkMate]', err); } }
  }
  try {
    fs.renameSync(tmp, fp);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 清理失败不影响主流程 */ }
    throw err;
  }
  if (mode != null) { try { fs.chmodSync(fp, mode); } catch (err) { console.warn('[MarkMate]', err); } }
}

function noteFileStamp(ctx, fp) {
  if (!ctx || !fp) return;
  if (!ctx.fileStamps) ctx.fileStamps = new Map();
  const key = path.resolve(fp);
  try { ctx.fileStamps.set(key, fs.statSync(fp).mtimeMs); }
  catch { ctx.fileStamps.delete(key); }
}

// 打开或我们自己写过之后记下修改时间。磁盘上的时间比这个新，说明外面改过。
function fileChangedOutside(ctx, fp) {
  if (!ctx || !fp || !ctx.fileStamps) return false;
  const key = path.resolve(fp);
  if (!ctx.fileStamps.has(key)) return false;
  let now;
  try { now = fs.statSync(fp).mtimeMs; } catch { return false; }
  return now > ctx.fileStamps.get(key) + 1;
}

function writeFile(fp, content, ctx) {
  rememberMediaDir(fp);
  if (currentCodeModeFromCtx(ctx)) {
    atomicWrite(fp, content == null ? '' : String(content), 'utf-8');
    noteFileStamp(ctx, fp);
    ctx.currentFilePath = fp;
    setTitle(getWinByCtx(ctx), fp, false);
    app.addRecentDocument(fp);
    clearDraftIfAny(ctx);
    return;
  }
  const normalized = normalizeImagePaths(content, fp);
  atomicWrite(fp, normalized, 'utf-8');
  noteFileStamp(ctx, fp);
  ctx.currentFilePath = fp;
  setTitle(getWinByCtx(ctx), fp, false);
  app.addRecentDocument(fp);
  clearDraftIfAny(ctx);
}

function currentCodeModeFromCtx(ctx) { return ctx ? ctx.currentCodeMode : null; }
function getWinByCtx(ctx) {
  if (!ctx) return null;
  for (const [winId, c] of windowContexts) {
    if (c === ctx) return getWin(winId);
  }
  return null;
}

// ============ 图片路径处理 ============
// 本地路径 ↔ mpmedia:// / file:// URL 的唯一转换入口。
// 此前生成端和 4 个解析端各写各的，在 macOS 上侥幸自洽（绝对路径天然以 / 开头），
// 到 Windows 上彻底错位：C:\Users\x\a.png → mpmedia://C:/Users/x/a.png → 解析端强补 /
// → /C:/Users/x/a.png → path.win32.resolve 得到 \C:\Users\x\a.png → 过不了 home 校验，
// 所有本地图片 403。统一约定：URL 路径部分永远以 / 开头，Windows 盘符前多一个 /。
function pathToMpmediaUrl(absPath) {
  let posix = String(absPath).split(path.sep).join('/');
  if (!posix.startsWith('/')) posix = '/' + posix;   // C:/x → /C:/x
  // 逐段 encodeURIComponent（而非整体 encodeURI），让 # ? : 等保留字符也被编码，URL 本身合法。
  // 注：实测旧写法（encodeURI 不编码 #）在 Electron 的 protocol.handle 下对「notes #1/pic.png」
  // 这类路径也能正常加载 —— 之前在 Node 里用 new URL() 模拟得出的「# 会被当锚点剥掉」不成立，
  // 这里不是在修 bug，只是不去依赖这个行为。盘符段 C: 会被编码成 C%3A，由 urlToLocalPath 还原。
  return 'mpmedia://' + posix.split('/').map(encodeURIComponent).join('/');
}
function urlToLocalPath(url) {
  let p = String(url).replace(/^(file|mpmedia):\/\//i, '');
  // decodeURIComponent 才能还原 %23 / %3F / %3A（decodeURI 会保留它们不解码）；
  // 对旧版 encodeURI 生成的 URL 同样兼容（未编码的保留字符原样通过）
  try { p = decodeURIComponent(p); } catch { /* 含非法 % 序列时按原样处理 */ }
  // /C:/x 或 /C:\x → C:/x（兼容新格式 mpmedia:///C:/ 与 file:///C:/）
  if (/^\/[a-zA-Z]:[\/\\]/.test(p)) p = p.slice(1);
  // 兼容 v2.1.1 及之前在 macOS 上生成的 URL；posix 下绝对路径必须以 / 开头
  if (process.platform !== 'win32' && !p.startsWith('/')) p = '/' + p;
  return path.resolve(p);
}
// 导出 HTML/PDF/PNG 时用的 file:// URL。pathToFileURL 会正确处理 Windows 盘符
// 以及路径中的空格 / # / ? 等字符（手工拼接遇到 # 会被当成锚点截断）。
function localPathToFileUrl(absPath) {
  return pathToFileURL(absPath).href;
}

function normalizeImagePaths(content, mdPath) {
  if (!content || !mdPath) return content;
  const mdDir = path.dirname(mdPath);
  const convert = (url) => {
    if (!/^(file|mpmedia):\/\//i.test(url)) return null;
    try {
      const abs = urlToLocalPath(url);
      if (!path.isAbsolute(abs)) return null;
      const rel = path.relative(mdDir, abs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
      return './' + rel.split(path.sep).join('/');
    } catch (err) { console.error('[MarkMate:io]', err); return null; }
  };
  content = content.replace(/(!\[[^\]]*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g,
    (m, head, url, tail) => { const r = convert(url); return r ? head + r + tail : m; });
  content = content.replace(/(<img\b[^>]*?\ssrc=["'])([^"']+)(["'][^>]*>)/gi,
    (m, head, url, tail) => { const r = convert(url); return r ? head + r + tail : m; });
  return content;
}

function expandImagePaths(content, mdPath) {
  if (!content || !mdPath) return content;
  const mdDir = path.dirname(mdPath);
  const convert = (url) => {
    if (/^(file:|mpmedia:|https?:|data:)/i.test(url)) return null;
    if (url.startsWith('#') || url.startsWith('//')) return null;
    try {
      const abs = path.resolve(mdDir, url);
      if (!/\.(png|jpe?g|gif|svg|webp|bmp|ico|avif)$/i.test(abs)) return null;
      return pathToMpmediaUrl(abs);
    } catch (err) { console.error('[MarkMate:io]', err); return null; }
  };
  content = content.replace(/(!\[[^\]]*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g,
    (m, head, url, tail) => { const r = convert(url); return r ? head + r + tail : m; });
  content = content.replace(/(<img\b[^>]*?\ssrc=["'])([^"']+)(["'][^>]*>)/gi,
    (m, head, url, tail) => { const r = convert(url); return r ? head + r + tail : m; });
  return content;
}

// ============ 保存 ============
async function doSave() {
  const win = BrowserWindow.getFocusedWindow();
  if (win) win.webContents.send('request-save', { saveAs: false });
}
async function doSaveAs() {
  const win = BrowserWindow.getFocusedWindow();
  if (win) win.webContents.send('request-save', { saveAs: true });
}

ipcMain.handle('save-content', async (event, { content, saveAs } = {}) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!ctx || !win) return { saved: false };
  let fp = ctx.currentFilePath;
  if (saveAs || !fp) {
    const isCode = !!ctx.currentCodeMode;
    const defaultExt = isCode ? path.extname(ctx.currentFilePath || '') || '.txt' : '.md';
    const defaultName = fp ? path.basename(fp) : ('未命名' + defaultExt);
    const filters = isCode
      ? [{ name: '数据文件（JSON / JSONL / YAML / XML）', extensions: CODE_EXT_LIST }, { name: '所有文件', extensions: ['*'] }]
      : [{ name: '文档（.md）', extensions: ['md'] }];
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: saveAs ? '另存为' : '保存文档',
      message: '选一个位置保存，之后修改会自动存到这个文件里',
      defaultPath: defaultName, filters
    });
    if (canceled || !filePath) return { saved: false, canceled: true };
    fp = filePath;
  }
  if (!saveAs && fileChangedOutside(ctx, fp)) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['取消', '用我的版本覆盖'],
      defaultId: 0,
      cancelId: 0,
      title: '文件在别处被改过了',
      message: '这个文件在 MarkMate 之外被修改过',
      detail: '如果继续保存，会用现在编辑器里的内容替换掉那边的改动。\n不想覆盖的话请点「取消」，再用「另存为…」另存一份。'
    });
    if (response !== 1) return { saved: false, conflict: true };
  }
  try {
    writeFile(fp, content, ctx);
    const snapText = ctx.currentCodeMode ? String(content || '') : normalizeImagePaths(content, fp);
    snapshotVersion(fp, snapText);
    return { saved: true, path: fp };
  } catch (err) {
    await dialog.showMessageBox(win, {
      type: 'error',
      buttons: ['好'],
      title: '没能保存',
      message: '内容还没有存进文件，请先不要关闭窗口',
      detail: friendlyError(err) + '\n\n您写的内容还在窗口里，不会丢。可以用「文件 › 另存为…」换一个位置保存。',
    });
    return { saved: false, error: friendlyError(err) };
  }
});

// ============ 导出任意文本到指定路径（如筛选后的 JSONL 子集） ============
ipcMain.handle('save-text-as', async (event, { content, defaultName, ext } = {}) => {
  const { win } = ctxFromEvent(event);
  if (!win) return { saved: false };
  const e = (ext || 'jsonl').replace(/^\./, '');
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '另存为',
    defaultPath: defaultName || ('export.' + e),
    filters: [{ name: e.toUpperCase() + ' 文件', extensions: [e] }, { name: '所有文件', extensions: ['*'] }],
  });
  if (canceled || !filePath) return { saved: false, canceled: true };
  try {
    atomicWrite(filePath, content, 'utf-8');
    return { saved: true, path: filePath };
  } catch (err) {
    dialog.showErrorBox('没能保存这个文件', friendlyError(err) + '\n\n可以换一个位置再试一次。');
    return { saved: false, error: friendlyError(err) };
  }
});

// ============ 自动保存 ============
ipcMain.handle('auto-save', async (event, { content } = {}) => {
  const { ctx } = ctxFromEvent(event);
  if (!ctx) return { saved: false };
  try {
    if (ctx.currentFilePath) {
      if (fileChangedOutside(ctx, ctx.currentFilePath)) return { saved: false, conflict: true };
      writeFile(ctx.currentFilePath, content, ctx);
      const snapText = ctx.currentCodeMode ? String(content || '') : normalizeImagePaths(content, ctx.currentFilePath);
      snapshotVersion(ctx.currentFilePath, snapText);
      return { saved: true, autoSaved: true, path: ctx.currentFilePath };
    } else {
      saveDraft(content, ctx);
      return { saved: false, draft: true };
    }
  } catch (err) {
    console.error('[auto-save]', err);
    return { saved: false, error: String(err), friendly: friendlyError(err) };
  }
});

// ============ 大文件覆盖确认 ============
ipcMain.handle('confirm-overwrite', async (event, { message } = {}) => {
  const { win } = ctxFromEvent(event);
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['取消', '仍然保存'],
    defaultId: 0,
    cancelId: 0,
    title: '确认覆盖',
    message: '这次改动很大，确定要覆盖整个文件吗？',
    detail: message || '',
  });
  return response === 1; // true = 用户确认保存
});

// ============ 格式化 ============
ipcMain.handle('format-code', async (event, { content } = {}) => {
  const { ctx } = ctxFromEvent(event);
  if (!ctx || !ctx.currentCodeMode) return { ok: false, error: '当前打开的不是数据文件，不需要整理缩进' };
  const r = formatCodeText(content, ctx.currentCodeMode.lang);
  if (!r.ok) return { ok: false, error: r.error || '整理缩进没有成功', detail: r.detail };
  return { ok: true, content: r.text, changed: r.changed };
});

// ============ 版本历史 ============
ipcMain.handle('list-versions', async (event, { filePath } = {}) => {
  const { ctx } = ctxFromEvent(event);
  const fp = filePath || (ctx ? ctx.currentFilePath : null);
  if (!fp) return [];
  try {
    const dir = versionDirFor(fp);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter(n => n.endsWith('.md'))
      .map(n => {
        const full = path.join(dir, n);
        const stat = fs.statSync(full);
        return { name: n, path: full, time: stat.mtimeMs, size: stat.size };
      })
      .sort((a, b) => b.time - a.time);
  } catch (err) { console.error('[MarkMate]', err); return []; }
});

// 安全校验：确保路径在 userData 内，防止路径穿越读取/删除任意文件
function isPathInsideUserData(p) {
  if (!p || typeof p !== 'string') return false;
  const resolved = path.resolve(p);
  const userDataPath = path.resolve(app.getPath('userData'));
  return resolved.startsWith(userDataPath + path.sep);
}

ipcMain.handle('read-version', async (event, { versionPath } = {}) => {
  const { ctx } = ctxFromEvent(event);
  if (!isPathInsideUserData(versionPath)) return { ok: false, error: '找不到这个历史版本' };
  try {
    const raw = fs.readFileSync(versionPath, 'utf-8');
    let content;
    if (ctx && ctx.currentCodeMode) {
      content = raw;
    } else if (ctx && ctx.currentFilePath) {
      content = expandImagePaths(raw, ctx.currentFilePath);
    } else {
      content = raw;
    }
    return { ok: true, content };
  } catch (err) {
    return { ok: false, error: '没能读取这个历史版本：' + friendlyError(err) };
  }
});

ipcMain.handle('check-draft', async (event) => {
  try {
    const draftDir = getDraftDir();
    if (!fs.existsSync(draftDir)) return { has: false };
    // 排除「其他仍然打开着的窗口」正在写的草稿。
    // 原先是全局取 mtime 最新的一份，不管请求者是谁：窗口 1 正在编辑未命名文档时开窗口 2，
    // 窗口 2 会被提示"恢复"窗口 1 的实时草稿 —— 内容串台，恢复后两个窗口还会互相覆盖。
    // 真正需要恢复的只有"没有任何活窗口认领"的草稿（上次崩溃遗留的）。
    const self = BrowserWindow.fromWebContents(event.sender);
    const liveOthers = new Set(
      BrowserWindow.getAllWindows()
        .filter(w => !w.isDestroyed() && (!self || w.id !== self.id))
        .map(w => draftFilename(w.id))
    );
    const files = fs.readdirSync(draftDir)
      .filter(n => n.startsWith('unsaved-draft') && n.endsWith('.md'))
      .filter(n => !liveOthers.has(n));
    if (!files.length) return { has: false };
    const items = files.map(n => {
      const full = path.join(draftDir, n);
      const stat = fs.statSync(full);
      return { path: full, time: stat.mtimeMs, size: stat.size };
    }).sort((a, b) => b.time - a.time);
    const newest = items[0];
    const content = fs.readFileSync(newest.path, 'utf-8');
    return { has: true, path: newest.path, time: newest.time, content };
  } catch (err) {
    return { has: false, error: String(err) };
  }
});

ipcMain.handle('discard-draft', async (event, { draftPath } = {}) => {
  if (!isPathInsideUserData(draftPath)) return { ok: false, error: '找不到这份草稿' };
  try { if (draftPath && fs.existsSync(draftPath)) fs.unlinkSync(draftPath); return { ok: true }; }
  catch (err) { console.error('[MarkMate:autoSave]', err); return { ok: false }; }
});

// ============ 历史/草稿存储 ============
const MAX_VERSIONS_PER_FILE = 10;
// 超过这个体积就不做版本快照（见 snapshotVersion 注释）
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
// 每个快照目录里记一份源文件绝对路径，用来判断「源文件还在不在」
const HISTORY_SOURCE_MARKER = '.source';
// 没有 .source 标记的旧目录（本版本之前创建的）无法反查源路径，只能按时间兜底；
// 阈值刻意取得很长 —— 源文件仍在编辑的目录，下一次快照就会补上标记，不会走到这里。
const LEGACY_HISTORY_MAX_DAYS = 180;
// 草稿是「从未保存过的内容」，宁可多留：超过这个天数才清
const DRAFT_RETENTION_DAYS = 90;
function appDataDir() { return path.join(app.getPath('userData'), 'history'); }
function getDraftDir() { return path.join(app.getPath('userData'), 'drafts'); }

// 启动时回收 userData。此前 versionDirFor 生成的目录永不回收：
// 用户删除 / 改名源文件后快照仍留在磁盘上，userData 只增不减。
//
// 刻意【不】按「多久没动过」删历史：两个月后重新打开一篇老文档，版本历史应该还在。
// 只清两类确定无用的东西：源文件已不存在的孤儿目录、空目录。
function pruneUserData() {
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();

  // 1) 快照目录
  try {
    const root = appDataDir();
    if (fs.existsSync(root)) {
      for (const name of fs.readdirSync(root)) {
        const dir = path.join(root, name);
        try {
          const st = fs.statSync(dir);
          if (!st.isDirectory()) continue;
          const snaps = fs.readdirSync(dir).filter(n => n.endsWith('.md'));
          if (snaps.length === 0) { fs.rmSync(dir, { recursive: true, force: true }); continue; }

          const marker = path.join(dir, HISTORY_SOURCE_MARKER);
          if (fs.existsSync(marker)) {
            const src = fs.readFileSync(marker, 'utf-8').trim();
            // 源文件已被删除 / 改名 → 孤儿，清掉
            if (src && !fs.existsSync(src)) fs.rmSync(dir, { recursive: true, force: true });
          } else if (now - st.mtimeMs > LEGACY_HISTORY_MAX_DAYS * DAY) {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        } catch (err) { console.warn('[MarkMate] prune history', err); }
      }
    }
  } catch (err) { console.warn('[MarkMate] prune history', err); }

  // 2) 草稿：窗口 id 每次冷启动重新分配，历史会话的草稿不会再被任何窗口「认领」，
  //    不清的话 drafts 只增不减，还可能在启动时弹出几个月前的陈旧草稿。
  try {
    const dir = getDraftDir();
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('unsaved-draft')) continue;
        const f = path.join(dir, name);
        try {
          if (now - fs.statSync(f).mtimeMs > DRAFT_RETENTION_DAYS * DAY) fs.unlinkSync(f);
        } catch (err) { console.warn('[MarkMate] prune drafts', err); }
      }
    }
  } catch (err) { console.warn('[MarkMate] prune drafts', err); }
}

// ============ 持久化数据（不依赖 localStorage origin） ============
const APP_DATA_FILE = path.join(app.getPath('userData'), 'markmate-data.json');
function readAppData() {
  try {
    if (fs.existsSync(APP_DATA_FILE)) {
      const d = JSON.parse(fs.readFileSync(APP_DATA_FILE, 'utf-8'));
      // 文件内容可能是合法 JSON 但不是对象（null / 数组 / 字符串）——JSON.parse 不抛，
      // 原样返回后 replaceAppData 里 data[key] = items 会对 null 抛 TypeError，
      // 而 sync-app-data 是同步 ipcMain.on，没 try/catch → 主进程未捕获异常。
      if (d && typeof d === 'object' && !Array.isArray(d)) return d;
      console.warn('[MarkMate] markmate-data.json 结构异常，已忽略');
    }
  } catch (err) { console.warn('[MarkMate]', err); }
  return { recentFiles: [], favorites: [] };
}
function writeAppData(data) {
  try {
    // 原子写入：先写临时文件再 rename，避免写中断导致 JSON 文件损坏
    const tmp = APP_DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmp, APP_DATA_FILE);
  } catch (err) { console.warn('[MarkMate]', err); }
}
// 首次启动时，如果 JSON 文件不存在但 localStorage 有数据（app:// origin 旧数据），
// 尝试从 LevelDB 迁移（通过渲染进程在首次检测到空 localStorage 时从 IPC 拉取）
function mergeAppData(key, items) {
  const data = readAppData();
  // 去重合并：以 path 为主键
  const existing = new Map((data[key] || []).map(f => [f.path, f]));
  for (const item of items) {
    if (!existing.has(item.path)) {
      existing.set(item.path, item);
    }
  }
  data[key] = Array.from(existing.values());
  writeAppData(data);
  return data[key];
}
function replaceAppData(key, items) {
  const data = readAppData();
  data[key] = items;
  writeAppData(data);
  return items;
}
function hashPath(fp) {
  let h = 5381;
  for (let i = 0; i < fp.length; i++) h = ((h << 5) + h + fp.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, '0');
}
function versionDirFor(fp) {
  const base = path.basename(fp).replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]/g, '_').slice(0, 40);
  return path.join(appDataDir(), `${base}-${hashPath(fp)}`);
}
function pad(n) { return String(n).padStart(2, '0'); }
function timestamp() {
  const d = new Date();
  // 毫秒直接拼在秒后面、不加分隔符：这样旧的无毫秒文件名（…115505）恰好是新文件名
  // （…115505123）的前缀，字典序仍然等于时间序，snapshotVersion 的淘汰逻辑不受影响。
  // 只到秒的话，同一秒内手动保存 + 自动保存会生成同名文件而互相覆盖，用户丢一个中间版本。
  return `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${String(d.getMilliseconds()).padStart(3, '0')}`;
}
function snapshotVersion(fp, content) {
  // 只限份数不限体积的话，一个 100MB 的 JSONL 数据集自动保存几轮就会在 userData 里
  // 堆 10 份副本 = 1GB。大文件的版本历史价值低、代价高，直接跳过。
  if (content != null && Buffer.byteLength(String(content), 'utf-8') > MAX_SNAPSHOT_BYTES) return;
  try {
    const dir = versionDirFor(fp);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // 记录源文件路径，供 pruneUserData 判断是否成了孤儿（旧目录会在这里被自动补上标记）
    const marker = path.join(dir, HISTORY_SOURCE_MARKER);
    if (!fs.existsSync(marker)) {
      try { fs.writeFileSync(marker, path.resolve(fp), 'utf-8'); } catch (err) { console.warn('[MarkMate]', err); }
    }
    const existing = fs.readdirSync(dir).filter(n => n.endsWith('.md')).sort();
    if (existing.length) {
      const last = path.join(dir, existing[existing.length - 1]);
      try { const lastContent = fs.readFileSync(last, 'utf-8'); if (lastContent === content) return; } catch (err) { console.warn('[MarkMate]', err); }
    }
    const file = path.join(dir, `${timestamp()}.md`);
    // 快照也走原子写：直写被中断留下半截快照，read-version 时才暴露
    atomicWrite(file, content, 'utf-8');
    const all = fs.readdirSync(dir).filter(n => n.endsWith('.md')).sort();
    while (all.length > MAX_VERSIONS_PER_FILE) {
      const oldest = all.shift();
      try { fs.unlinkSync(path.join(dir, oldest)); } catch (err) { console.warn('[MarkMate]', err); }
    }
  } catch (err) { console.error('[snapshot]', err); }
}
function draftFilename(winId) {
  const suffix = winId && winId > 0 ? `-w${winId}` : '';
  return `unsaved-draft${suffix}.md`;
}
function saveDraft(content, ctx) {
  try {
    const dir = getDraftDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const winId = ctx ? getWinByCtx(ctx)?.id : 0;
    const file = path.join(dir, draftFilename(winId));
    // 草稿是崩溃恢复的最后防线，同样走原子写：直写被中断 = 下次启动 check-draft
    // 读失败返回 {has:false}，用户丢掉的是整份未保存内容。
    atomicWrite(file, content, 'utf-8');
  } catch (err) { console.error('[draft]', err); }
}
function clearDraftIfAny(ctx) {
  try { const winId = ctx ? getWinByCtx(ctx)?.id : 0; const file = path.join(getDraftDir(), draftFilename(winId)); if (fs.existsSync(file)) fs.unlinkSync(file); } catch (err) { console.warn('[MarkMate]', err); }
}

// ============ 脏标记 / 关闭确认 ============
ipcMain.on('set-dirty', (event, dirty) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!ctx || !win) return;
  ctx.currentDirty = !!dirty;
  setTitle(win, ctx.currentFilePath, ctx.currentDirty);
});

ipcMain.handle('ask-close-confirm', async (event, { names } = {}) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!win) return 'cancel';
  // 由渲染层告知「到底哪些文件有未保存改动」。原先一律取 ctx.currentFilePath（当前激活 tab）：
  //   - 关闭后台的脏 tab 时，对话框显示的是另一个文件的名字；
  //   - 关窗时多个 tab 都脏，只显示激活那一个，用户以为只有一个文件有改动就点了「不保存」。
  let list = Array.isArray(names) ? names.filter(n => typeof n === 'string' && n).map(n => n.slice(0, 120)) : [];
  if (!list.length) list = [(ctx && ctx.currentFilePath) ? path.basename(ctx.currentFilePath) : '未命名'];
  const MAX_SHOW = 8;
  const message = list.length === 1
    ? `"${list[0]}" 有尚未保存的更改`
    : `${list.length} 个文件有尚未保存的更改`;
  const detail = list.length === 1
    ? '关闭前是否要保存？'
    : list.slice(0, MAX_SHOW).map(n => '• ' + n).join('\n')
      + (list.length > MAX_SHOW ? `\n…等共 ${list.length} 个` : '')
      + '\n\n选择「不保存」将丢弃以上全部改动。';
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [list.length === 1 ? '保存' : '全部保存', list.length === 1 ? '不保存' : '全部不保存', '取消'],
    defaultId: 0, cancelId: 2,
    title: '未保存的更改',
    message,
    detail
  });
  if (response === 0) return 'save';
  if (response === 1) return 'discard';
  return 'cancel';
});

ipcMain.on('confirm-close-reply', (event, payload) => {
  const { ctx, win } = ctxFromEvent(event);
  if (ctx) {
    if (ctx._closeTimer) { clearTimeout(ctx._closeTimer); ctx._closeTimer = null; }
    ctx.closingInProgress = false;
  }
  const action = payload && payload.action;
  if (action === 'discard') {
    if (ctx) ctx.allowClose = true;
    if (win) win.close();
  } else {
    if (ctx) ctx.allowClose = false;
    // 用户在关闭确认里点了"取消" → 这次退出意图作废，
    // 否则之后随手关掉最后一个窗口会被误当成 ⌘Q 而把整个 App 退掉。
    quitRequested = false;
  }
});

// 对话视图切 Tab 时，若有未保存标注，弹三态确认（保存/放弃/取消）
ipcMain.handle('ask-chat-edits-confirm', async (event, { count } = {}) => {
  const { win } = ctxFromEvent(event);
  if (!win) return 'cancel';
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['保存', '放弃修改', '取消'],
    defaultId: 0, cancelId: 2,
    title: '还有修改没保存',
    message: `对话视图里有 ${count} 处修改还没有保存`,
    detail: '切换前要保存这些修改吗？选择「放弃修改」会丢掉这些改动。'
  });
  if (response === 0) return 'save';
  if (response === 1) return 'discard';
  return 'cancel';
});

// ============ 新建 ============
function doNew() {
  const win = BrowserWindow.getFocusedWindow();
  if (win) {
    const ctx = getContext(win.id);
    if (ctx) { ctx.currentFilePath = null; ctx.currentCodeMode = null; }
    setTitle(win, null, false);
    win.webContents.send('file-new');
  }
}

// ============ 导出 ============
function exportStem(ctx) {
  return ctx && ctx.currentFilePath
    ? path.basename(ctx.currentFilePath, path.extname(ctx.currentFilePath))
    : '未命名';
}
function docBaseDir(ctx) {
  return ctx && ctx.currentFilePath ? path.dirname(ctx.currentFilePath) : null;
}
function absolutizeImageSrc(html, baseDir) {
  return html.replace(/<img\b([^>]*?)\ssrc=(["'])([^"']+)\2/gi, (m, pre, q, src) => {
    if (/^mpmedia:\/\//i.test(src)) {
      try { return `<img${pre} src=${q}${localPathToFileUrl(urlToLocalPath(src))}${q}`; }
      catch (err) { console.warn('[MarkMate:img-rewrite]', err); return m; }
    }
    if (/^(https?:|file:|data:)/i.test(src)) return m;
    if (!baseDir) return m;
    try {
      // HTML 里的相对路径可能已是 URL 编码（my%20pic.png），先解码再转，否则 pathToFileURL 会二次编码成 %2520
      let rel = src;
      try { rel = decodeURI(src); } catch { /* 保持原样 */ }
      return `<img${pre} src=${q}${localPathToFileUrl(path.resolve(baseDir, rel))}${q}`;
    } catch (err) { console.warn('[MarkMate:img-rewrite]', err); return m; }
  });
}
let cachedVditorCss = null;
function loadVditorCss() {
  if (cachedVditorCss !== null) return cachedVditorCss;
  try { const cssPath = path.join(__dirname, 'node_modules', 'vditor', 'dist', 'index.css'); cachedVditorCss = fs.readFileSync(cssPath, 'utf-8'); } catch (err) { console.warn('[MarkMate:vditor-css]', err); cachedVditorCss = ''; }
  return cachedVditorCss;
}
function wrapExportHtml(title, bodyHtml, opts = {}) {
  const css = loadVditorCss();
  const baseCss = `body{margin:0;padding:40px;background:#fff;color:#24292e;font-family:-apple-system,"PingFang SC","Helvetica Neue","Microsoft YaHei",sans-serif;line-height:1.7;font-size:16px;-webkit-font-smoothing:antialiased;}.vditor-reset{max-width:820px;margin:0 auto;}.vditor-reset img{max-width:100%;height:auto;}.vditor-reset pre{background:#f6f8fa;padding:16px;border-radius:6px;overflow:auto;font-family:"SF Mono",Menlo,Consolas,monospace;font-size:14px;}.vditor-reset code{background:rgba(175,184,193,.2);padding:.2em .4em;border-radius:4px;font-family:"SF Mono",Menlo,Consolas,monospace;font-size:.9em;}.vditor-reset pre code{background:transparent;padding:0;}.vditor-reset table{border-collapse:collapse;margin:16px 0;font-size:14px;}.vditor-reset table td,.vditor-reset table th{border:1px solid #d0d7de;padding:4px 6px;word-wrap:break-word;overflow-wrap:break-word;}.vditor-reset blockquote{border-left:4px solid #d0d7de;margin:16px 0;padding:0 16px;color:#57606a;}.vditor-reset h1,.vditor-reset h2{border-bottom:1px solid #eaecef;padding-bottom:.3em;}@media print{body{padding:0;}.vditor-reset{max-width:none;}.vditor-reset table{display:table !important;width:100% !important;table-layout:auto !important;overflow:visible !important;font-size:11px;word-break:normal !important;}.vditor-reset table td,.vditor-reset table th{padding:3px 4px;white-space:normal !important;word-break:break-word !important;overflow-wrap:anywhere !important;overflow:visible !important;}.vditor-reset table thead{display:table-header-group;}.vditor-reset table tr{display:table-row !important;}pre,blockquote,img{page-break-inside:avoid;}tr{page-break-inside:avoid;}h1,h2,h3,h4{page-break-after:avoid;}}`;
  return `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>${title}</title><style>${css}\n${baseCss}\n${opts.extraCss || ''}</style></head><body><div class="vditor-reset">${bodyHtml}</div></body></html>`;
}

ipcMain.handle('export-html', async (event, { html } = {}) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!win) return { saved: false };
  const { canceled, filePath } = await dialog.showSaveDialog(win, { title: '导出为网页', defaultPath: exportStem(ctx) + '.html', filters: [{ name: '网页文件（.html）', extensions: ['html'] }] });
  if (canceled || !filePath) return { saved: false, canceled: true };
  try { const finalHtml = wrapExportHtml(path.basename(filePath), absolutizeImageSrc(html, docBaseDir(ctx))); atomicWrite(filePath, finalHtml, 'utf-8'); return { saved: true, path: filePath }; }
  catch (err) { dialog.showErrorBox('没能导出为网页', friendlyError(err) + '\n\n可以换一个位置再试一次。'); return { saved: false, error: friendlyError(err) }; }
});

ipcMain.handle('export-pdf', async (event, { html } = {}) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!win) return { saved: false };
  const { canceled, filePath } = await dialog.showSaveDialog(win, { title: '导出为 PDF', defaultPath: exportStem(ctx) + '.pdf', filters: [{ name: 'PDF 文件', extensions: ['pdf'] }] });
  if (canceled || !filePath) return { saved: false, canceled: true };
  let pdfWin = null;
  try {
    const fullHtml = wrapExportHtml(path.basename(filePath), absolutizeImageSrc(html, docBaseDir(ctx)));
    pdfWin = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(fullHtml);
    await pdfWin.loadURL(dataUrl);
    await new Promise(r => setTimeout(r, 250));
    const data = await pdfWin.webContents.printToPDF({ printBackground: true, pageSize: 'A4', margins: { marginType: 'custom', top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 } });
    atomicWrite(filePath, data);
    return { saved: true, path: filePath };
  } catch (err) { dialog.showErrorBox('没能导出为 PDF', friendlyError(err) + '\n\n可以换一个位置再试一次。'); return { saved: false, error: friendlyError(err) }; }
  finally { if (pdfWin) try { pdfWin.destroy(); } catch (err) { console.warn('[MarkMate]', err); } }
});

ipcMain.handle('export-docx', async (event, { buffer } = {}) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!win) return { saved: false };
  const { canceled, filePath } = await dialog.showSaveDialog(win, { title: '导出为 Word', defaultPath: exportStem(ctx) + '.docx', filters: [{ name: 'Word 文档（.docx）', extensions: ['docx'] }] });
  if (canceled || !filePath) return { saved: false, canceled: true };
  try { atomicWrite(filePath, Buffer.from(buffer)); return { saved: true, path: filePath }; }
  catch (err) { dialog.showErrorBox('没能导出为 Word', friendlyError(err) + '\n\n可以换一个位置再试一次。'); return { saved: false, error: friendlyError(err) }; }
});

// 窗口比文档矮时，按视口高度往下截，再拼成一张图。
// Windows / Linux 把窗口高度限制在屏幕内，整页截一张会缺掉下半截。
async function stitchPngSlices(pngBuffers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-png-'));
  const stitchWin = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { sandbox: false, contextIsolation: true, nodeIntegration: false },
  });
  try {
    pngBuffers.forEach((buf, i) => {
      fs.writeFileSync(path.join(dir, String(i).padStart(4, '0') + '.png'), buf);
    });
    const html = `<!DOCTYPE html><meta charset="utf-8"><body><script>
const names = ${JSON.stringify(pngBuffers.map((_, i) => String(i).padStart(4, '0') + '.png'))};
(async () => {
  const imgs = [];
  for (const name of names) {
    const img = new Image();
    img.src = name;
    await img.decode();
    imgs.push(img);
  }
  const w = Math.max.apply(null, imgs.map(img => img.naturalWidth));
  const h = imgs.reduce((sum, img) => sum + img.naturalHeight, 0);
  if (w > 16384 || h > 16384) throw new Error('文档过长（拼图超过 16384 像素），建议改用 PDF 导出');
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  let y = 0;
  for (const img of imgs) { ctx.drawImage(img, 0, y); y += img.naturalHeight; }
  window.__png = canvas.toDataURL('image/png').split(',')[1];
})().catch((err) => { window.__pngError = String(err && err.message || err); });
</script></body>`;
    fs.writeFileSync(path.join(dir, 'stitch.html'), html);
    await stitchWin.loadFile(path.join(dir, 'stitch.html'));
    const result = await stitchWin.webContents.executeJavaScript(`new Promise((resolve) => {
      const timer = setInterval(() => {
        if (window.__pngError) { clearInterval(timer); resolve({ error: window.__pngError }); }
        else if (window.__png) { clearInterval(timer); resolve({ b64: window.__png }); }
      }, 50);
    })`);
    if (!result || result.error) throw new Error(result && result.error || '拼图失败');
    return Buffer.from(result.b64, 'base64');
  } finally {
    try { stitchWin.destroy(); } catch (err) { console.warn('[MarkMate]', err); }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { console.warn('[MarkMate]', err); }
  }
}

async function captureBySlices(expWin, cssW, cssH, checkTimeout) {
  try { expWin.webContents.setZoomFactor(1); } catch (err) { console.warn('[MarkMate:zoom]', err); }
  await expWin.webContents.executeJavaScript(`(() => {
    document.documentElement.style.height = '100%';
    document.documentElement.style.overflow = 'auto';
    document.body.style.overflow = 'visible';
    document.body.style.minHeight = '${cssH}px';
  })()`);
  await new Promise(r => setTimeout(r, 150));
  const [viewW, viewH] = expWin.getContentSize();
  const sliceH = Math.max(1, viewH);
  const capW = Math.min(cssW, viewW);
  const slices = [];
  for (let y = 0; y < cssH; y += sliceH) {
    checkTimeout();
    const h = Math.min(sliceH, cssH - y);
    await expWin.webContents.executeJavaScript(`window.scrollTo(0, ${y})`);
    await new Promise(r => setTimeout(r, 120));
    const image = await expWin.webContents.capturePage({
      x: 0, y: 0, width: capW, height: h,
    });
    slices.push(image.toPNG());
  }
  if (slices.length === 1) return slices[0];
  return stitchPngSlices(slices);
}

ipcMain.handle('export-png', async (event, { pixelRatio } = {}) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!win) return { saved: false };
  const { canceled, filePath } = await dialog.showSaveDialog(win, { title: '导出为长图', defaultPath: exportStem(ctx) + '.png', filters: [{ name: '图片（.png）', extensions: ['png'] }] });
  if (canceled || !filePath) return { saved: false, canceled: true };
  // 不能用 ipcMain.once：
  // 1) 超时后 once 监听器不会被摘掉。下一次导出时，这个陈旧的监听器会抢先消费掉回复
  //    并被移除，本次的 Promise 永远没人 resolve → 又走超时。从此每次导出都失败，只能重启。
  // 2) once 不区分发送方。两个窗口几乎同时导出时，A 的监听器会吃掉 B 的回复，
  //    A 导出的是 B 的文档内容，B 永远超时 —— 静默生成错误文件。
  let html = await new Promise((resolve) => {
    if (!win || win.isDestroyed()) return resolve(null);
    const wc = win.webContents;
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      ipcMain.removeListener('export-png-html', onReply);
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    function onReply(e, payload) {
      if (e.sender !== wc) return;          // 只认本窗口的回复
      if (payload && payload.ok) finish(payload.html == null ? '' : String(payload.html));
      else finish(null);
    }
    ipcMain.on('export-png-html', onReply);
    timer = setTimeout(() => finish(null), 5000);
    wc.send('request-png-html');
  });
  // null 才是超时。空白文档的正文是空字符串，不能当成没拿到内容。
  if (html == null) { dialog.showErrorBox('没能导出为长图', '没能及时拿到文档内容，请稍等一会儿再试一次。'); return { saved: false, error: '没能及时拿到文档内容，请稍后再试' }; }
  if (!String(html).trim()) html = '<p><br></p>';
  let expWin = null;
  try {
    const ratio = Math.max(1, Math.min(4, Number(pixelRatio) || 2));
    const baseWidth = 820; const winWidth = baseWidth + 80;
    expWin = new BrowserWindow({
      show: false, x: -10000, y: -10000, width: winWidth, height: 800,
      useContentSize: true, enableLargerThanScreen: isMac,  // macOS only，Windows 上无效
      webPreferences: { sandbox: true, offscreen: false, zoomFactor: ratio },
    });
    const fullHtml = wrapExportHtml('export', absolutizeImageSrc(html, docBaseDir(ctx)), {
      extraCss: `html,body{overflow:visible !important;}body{padding:30px 40px;}.vditor-reset{max-width:${baseWidth}px;margin:0 auto;}*{-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;}.vditor-reset pre{overflow:visible;white-space:pre-wrap;word-break:break-word;}`
    });
    const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(fullHtml);
    const EXPORT_PNG_TIMEOUT = 60000;
    const startedAt = Date.now();
    function checkTimeout() { if (Date.now() - startedAt > EXPORT_PNG_TIMEOUT) throw new Error('导出超时（文档可能过长，建议改用 PDF 导出）'); }
    await expWin.loadURL(dataUrl);
    await new Promise(r => setTimeout(r, 400));
    checkTimeout();
    const docSize = await expWin.webContents.executeJavaScript(`(() => { const b = document.body, d = document.documentElement; const imgs = Array.from(document.images || []); return Promise.all(imgs.map(i => i.complete ? Promise.resolve() : new Promise(r => { i.onload = i.onerror = r; }))).then(() => ({ w: Math.max(b.scrollWidth, d.scrollWidth, b.clientWidth, d.clientWidth), h: Math.max(b.scrollHeight, d.scrollHeight, b.clientHeight, d.clientHeight) })); })()`);
    const targetW = Math.max(winWidth, Math.ceil(docSize.w));
    const targetH = Math.ceil(docSize.h) + 4;
    expWin.setContentSize(targetW, targetH);
    await new Promise(r => setTimeout(r, 350));
    checkTimeout();
    const [, actualH] = expWin.getContentSize();
    const fits = actualH >= targetH - 2;
    const buf = fits
      ? (await expWin.webContents.capturePage({ x: 0, y: 0, width: targetW, height: targetH })).toPNG()
      : await captureBySlices(expWin, targetW, targetH, checkTimeout);
    atomicWrite(filePath, buf);
    return { saved: true, path: filePath };
  } catch (err) { dialog.showErrorBox('没能导出为长图', friendlyError(err) + '\n\n如果文档很长，可以改用「导出为 PDF」。'); return { saved: false, error: friendlyError(err) }; }
  finally { if (expWin) try { expWin.destroy(); } catch (err) { console.warn('[MarkMate]', err); } }
});

ipcMain.handle('get-export-resources', async (event) => {
  const { ctx } = ctxFromEvent(event);
  return { vditorCss: loadVditorCss(), baseDir: docBaseDir(ctx) };
});

ipcMain.handle('reveal-assets-dir', async (event) => {
  const { ctx } = ctxFromEvent(event);
  const baseDir = (ctx && ctx.currentFilePath) ? path.dirname(ctx.currentFilePath) : app.getPath('temp');
  const assetsDir = path.join(baseDir, 'assets');
  try { if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true }); shell.openPath(assetsDir); return { ok: true, path: assetsDir }; }
  catch (err) { return { ok: false, error: String(err) }; }
});

// ============ 视图缩放 ============
// 不用 role:'zoomIn' 等：其默认 accelerator CmdOrCtrl+Plus 在 Windows 键盘上匹配不到
// （按 Ctrl++ 实际发送 Ctrl+= 或 Ctrl+Shift+=，'+' 需 Shift 组合），见 issue #1。
// 改为显式 accelerator + 隐藏别名项，行为等价（zoomLevel 0.5 步进，0 复位）。
// 缩放档位记在 userData/markmate-data.json 的 zoomLevel 字段里，下次启动、新开窗口都会恢复。
const ZOOM_MIN = -3, ZOOM_MAX = 5;
const clampZoom = (lv) => Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(lv * 2) / 2));
const zoomPercent = (lv) => Math.round(Math.pow(1.2, lv) * 100);   // Chromium：缩放系数 = 1.2 ^ 档位
function loadSavedZoomLevel() {
  const v = Number(readAppData().zoomLevel);
  return Number.isFinite(v) ? clampZoom(v) : 0;
}
function saveZoomLevel(lv) {
  try {
    const d = readAppData();
    if (d.zoomLevel === lv) return;
    d.zoomLevel = lv;
    writeAppData(d);
  } catch (err) { console.warn('[MarkMate:zoom]', err); }
}
const zoomBy = (dir, win) => {
  // 菜单 click 会传入目标窗口；非菜单调用（兜底）用聚焦窗口
  const w = win && !win.isDestroyed() ? win : BrowserWindow.getFocusedWindow();
  if (!w || w.isDestroyed()) return { percent: zoomPercent(loadSavedZoomLevel()) };
  try {
    const lv = w.webContents.getZoomLevel();
    const next = dir === 0 ? 0 : clampZoom(lv + 0.5 * dir);
    w.webContents.setZoomLevel(next);
    saveZoomLevel(next);
    return { percent: zoomPercent(next) };
  } catch (err) { console.warn('[MarkMate:zoom]', err); return { percent: 100 }; }
};

ipcMain.handle('zoom-by', (event, dir) => {
  const w = BrowserWindow.fromWebContents(event.sender);
  const d = dir === 0 ? 0 : (Number(dir) > 0 ? 1 : -1);
  return zoomBy(d, w);
});
ipcMain.handle('get-zoom', (event) => {
  const w = BrowserWindow.fromWebContents(event.sender);
  try { if (w && !w.isDestroyed()) return { percent: zoomPercent(w.webContents.getZoomLevel()) }; } catch (err) { console.warn('[MarkMate:zoom]', err); }
  return { percent: zoomPercent(loadSavedZoomLevel()) };
});

// ============ 打开文件夹 ============
ipcMain.handle('pick-folder', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
  try {
    const dirPath = await pickFolderFor(win);
    return dirPath ? { ok: true, dirPath } : { ok: false };
  } catch (err) { console.warn('[MarkMate:pick-folder]', err); return { ok: false }; }
});

// ============ 更新检查 ============
// 自动检查（启动后 3 秒，渲染层触发）与手动检查（菜单「检查更新…」/ 界面按钮）共用 runUpdateCheck。
// 手动检查期间发出的 update-status 都带 manual:true，渲染层据此决定要不要弹提示。
let _autoUpdater = null;
let _updateManual = false;
let _updateTerminalSeen = false;
function updateFriendlyError(msg) {
  const m = String(msg || '');
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|net::|timeout|socket|network|offline/i.test(m)) return '暂时连不上更新服务器，请检查网络。不影响正常使用。';
  if (/404|latest.*\.yml|Cannot find|No published versions/i.test(m)) return '更新服务器上暂时没有找到新版本的信息，不影响正常使用，稍后再试。';
  if (/403|429|rate limit/i.test(m)) return '更新服务器现在比较忙，请稍后再试，不影响正常使用。';
  return '这次没能检查更新，不影响正常使用，可以稍后再试。';
}
function sendUpdateStatus(payload) {
  const data = _updateManual ? Object.assign({ manual: true }, payload) : payload;
  if (_updateManual && payload && payload.status !== 'checking' && payload.status !== 'downloading') _updateTerminalSeen = true;
  BrowserWindow.getAllWindows().forEach(w => {
    if (!w.isDestroyed()) w.webContents.send('update-status', data);
  });
}
function getUpdater() {
  if (_autoUpdater) return _autoUpdater;
  // 懒加载，避免在 app ready 前访问 app.getVersion()
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => sendUpdateStatus({ status: 'checking' }));
  autoUpdater.on('update-available', (info) => sendUpdateStatus({ status: 'available', version: info.version }));
  autoUpdater.on('update-not-available', () => sendUpdateStatus({ status: 'up-to-date' }));
  autoUpdater.on('download-progress', (p) => sendUpdateStatus({ status: 'downloading', percent: p.percent, transferred: p.transferred, total: p.total }));
  autoUpdater.on('update-downloaded', () => sendUpdateStatus({ status: 'downloaded' }));
  autoUpdater.on('error', (err) => {
    const message = err && err.message || String(err);
    sendUpdateStatus({ status: 'error', error: message, friendly: updateFriendlyError(message) });
  });
  _autoUpdater = autoUpdater;
  return autoUpdater;
}
async function runUpdateCheck(opts) {
  const manual = !!(opts && opts.manual);
  const updater = getUpdater();
  if (manual) { _updateManual = true; _updateTerminalSeen = false; }
  try {
    const result = await updater.checkForUpdates();
    const hasUpdate = !!(result && result.updateInfo && result.updateInfo.version !== app.getVersion());
    const version = result && result.updateInfo && result.updateInfo.version;
    // 手动检查却没收到任何结论（例如刚好有一次自动检查在进行、或开发模式跳过检查）时补发一条，保证用户一定看到结果
    if (manual && !_updateTerminalSeen) sendUpdateStatus(hasUpdate ? { status: 'available', version } : { status: 'up-to-date' });
    return { hasUpdate, version };
  } catch (err) {
    const message = err && err.message || String(err);
    const friendly = updateFriendlyError(message);
    if (manual && !_updateTerminalSeen) sendUpdateStatus({ status: 'error', error: message, friendly });
    return { hasUpdate: false, error: message, friendly };
  } finally {
    if (manual) _updateManual = false;
  }
}
ipcMain.handle('check-update', async (event, opts) => runUpdateCheck(opts && typeof opts === 'object' ? opts : undefined));

// ============ 菜单勾选状态同步 ============
// 渲染层把当前「专注 / 打字机 / 明暗 / 排版风格」报上来，这里直接改菜单项的勾选（不重建菜单，快捷键不受影响）。
// 状态记在窗口上下文里，窗口重新获得焦点时再套用一次，多窗口下勾选始终跟着当前窗口走。
const THEME_MODE_IDS = ['light', 'dark', 'system'];
const STYLE_THEME_IDS = ['default', 'github', 'night', 'sepia', 'slate'];
function applyMenuState(ctx) {
  try {
    const menu = Menu.getApplicationMenu();
    if (!menu || !ctx) return;
    const setChecked = (id, v) => { const it = menu.getMenuItemById(id); if (it) it.checked = !!v; };
    const m = ctx.modeState;
    if (m) { setChecked('menu-focus', m.focus); setChecked('menu-typewriter', m.typewriter); }
    const t = ctx.themeState;
    if (t) {
      if (THEME_MODE_IDS.includes(t.mode)) THEME_MODE_IDS.forEach(k => setChecked('menu-theme-' + k, k === t.mode));
      if (STYLE_THEME_IDS.includes(t.style)) STYLE_THEME_IDS.forEach(k => setChecked('menu-style-' + k, k === t.style));
    }
  } catch (err) { console.warn('[MarkMate:menu-state]', err); }
}
function shouldApplyMenuFor(win) {
  const f = BrowserWindow.getFocusedWindow();
  return !f || (win && f.id === win.id);
}
ipcMain.on('mode-state', (event, st) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!ctx || !st || typeof st !== 'object') return;
  ctx.modeState = { focus: !!st.focus, typewriter: !!st.typewriter };
  if (shouldApplyMenuFor(win)) applyMenuState(ctx);
});
ipcMain.on('theme-state', (event, st) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!ctx || !st || typeof st !== 'object') return;
  ctx.themeState = { mode: String(st.mode || ''), style: String(st.style || '') };
  if (shouldApplyMenuFor(win)) applyMenuState(ctx);
});

// ============ 菜单 ============
function buildMenu() {
  // 给当前聚焦窗口发一个事件
  const toFocused = (channel, ...args) => () => { const w = BrowserWindow.getFocusedWindow(); if (w) w.webContents.send(channel, ...args); };
  const HELP_URL = 'https://sirkayzh.github.io/markmate/';
  const FEEDBACK_URL = 'https://sirkayzh.github.io/markmate/feedback.html';
  const openUrl = (url) => () => { shell.openExternal(url).catch((err) => console.warn('[MarkMate:openExternal]', err)); };
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about', label: '关于 MarkMate' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 MarkMate' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: '退出 MarkMate' }
      ]
    }] : []),
    {
      label: '文件',
      submenu: [
        { label: '新建文档', accelerator: 'CmdOrCtrl+N', click: toFocused('file-new') },
        // 「新建标签页」与「新建文档」是同一个功能：菜单里只显示一个，保留 ⌘T 快捷键
        { label: '新建文档', accelerator: 'CmdOrCtrl+T', visible: false, click: toFocused('file-new') },
        { label: '打开…', accelerator: 'CmdOrCtrl+O', click: doOpen },
        {
          label: '打开文件夹…',
          click: async () => {
            const w = BrowserWindow.getFocusedWindow();
            if (!w) return;
            const dirPath = await pickFolderFor(w);
            if (dirPath && !w.isDestroyed()) w.webContents.send('folder-picked', { dirPath });
          }
        },
        { label: '快速打开…', accelerator: 'CmdOrCtrl+P', click: toFocused('quick-open') },
        { type: 'separator' },
        { label: '保存', accelerator: 'CmdOrCtrl+S', click: doSave },
        { label: '另存为…', accelerator: 'CmdOrCtrl+Shift+S', click: doSaveAs },
        { type: 'separator' },
        { label: '关闭标签页', accelerator: 'CmdOrCtrl+W', click: toFocused('close-active-tab') },
        { type: 'separator' },
        { label: '收藏当前文件', accelerator: 'CmdOrCtrl+D', click: toFocused('toggle-favorite') },
        { type: 'separator' },
        { label: '历史版本…', click: toFocused('show-versions') },
        { label: '打开历史版本所在文件夹', click: () => shell.openPath(path.join(app.getPath('userData'), 'history')) },
        { label: '打开图片所在文件夹', click: toFocused('reveal-assets-dir') },
        { type: 'separator' },
        {
          label: '导出',
          submenu: [
            { label: '导出为 PDF…', accelerator: 'CmdOrCtrl+Shift+P', click: toFocused('request-export', 'pdf') },
            { label: '导出为 Word…', click: toFocused('request-export', 'docx') },
            { label: '导出为网页（HTML）…', click: toFocused('request-export', 'html') },
            { label: '导出为长图（PNG）…', click: toFocused('request-export', 'png') }
          ]
        },
        // macOS 的退出在应用菜单里。Windows / Linux 没有那一栏，这里补上，快捷键是 Ctrl+Q。
        ...(isMac ? [] : [
          { type: 'separator' },
          { role: 'quit', label: '退出', accelerator: 'CmdOrCtrl+Q' },
        ]),
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
        { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '在本文中查找…', accelerator: 'CmdOrCtrl+F', click: toFocused('show-find') },
        { type: 'separator' },
        { label: '显示/隐藏侧栏', accelerator: 'CmdOrCtrl+\\', click: toFocused('toggle-outline') },
        { label: '显示/隐藏 Markdown 原文', accelerator: 'CmdOrCtrl+E', click: toFocused('toggle-source') },
        { type: 'separator' },
        // 勾选态由渲染层经 mode-state 同步回来
        { id: 'menu-focus', label: '专注模式', type: 'checkbox', checked: false, accelerator: 'CmdOrCtrl+Shift+F', click: toFocused('toggle-focus-mode') },
        { id: 'menu-typewriter', label: '打字机模式', type: 'checkbox', checked: false, accelerator: 'CmdOrCtrl+Shift+T', click: toFocused('toggle-typewriter-mode') },
        { type: 'separator' },
        {
          label: '明暗模式',
          submenu: [
            { id: 'menu-theme-light', label: '浅色', type: 'radio', click: toFocused('set-theme', 'light') },
            { id: 'menu-theme-dark', label: '深色', type: 'radio', click: toFocused('set-theme', 'dark') },
            { id: 'menu-theme-system', label: '跟随系统', type: 'radio', checked: true, click: toFocused('set-theme', 'system') }
          ]
        },
        { label: '切换浅色/深色', accelerator: 'CmdOrCtrl+/', click: toFocused('toggle-theme') },
        {
          label: '排版风格',
          submenu: [
            { id: 'menu-style-default', label: '默认', type: 'radio', checked: true, click: toFocused('set-style-theme', 'default') },
            { id: 'menu-style-github', label: 'GitHub', type: 'radio', click: toFocused('set-style-theme', 'github') },
            { id: 'menu-style-night', label: '夜间', type: 'radio', click: toFocused('set-style-theme', 'night') },
            { id: 'menu-style-sepia', label: '护眼米黄', type: 'radio', click: toFocused('set-style-theme', 'sepia') },
            { id: 'menu-style-slate', label: '石板', type: 'radio', click: toFocused('set-style-theme', 'slate') }
          ]
        },
        { label: '下一个排版风格', accelerator: 'CmdOrCtrl+Shift+/', click: toFocused('next-style-theme') },
        { type: 'separator' },
        {
          // 勾选态由渲染层 localStorage 持久化，经 autocorrect-state 同步回来。
          // 广播到所有窗口：开关状态存在共享 localStorage，但各窗口内存里的
          // enabled 是独立变量，只发聚焦窗口会造成多窗口行为不一致。
          id: 'menu-autocorrect',
          label: '中文输入法下自动识别 Markdown 符号（＃→#）', type: 'checkbox', checked: false,
          click: () => { BrowserWindow.getAllWindows().forEach(w => { if (!w.isDestroyed()) w.webContents.send('toggle-autocorrect'); }); }
        },
        { type: 'separator' },
        { label: '实际大小', accelerator: 'CmdOrCtrl+0', click: (mi, w) => zoomBy(0, w) },
        { label: '放大', accelerator: 'CmdOrCtrl+Plus', click: (mi, w) => zoomBy(1, w) },
        { label: '放大', accelerator: 'CmdOrCtrl+=', visible: false, click: (mi, w) => zoomBy(1, w) },
        { label: '放大', accelerator: 'CmdOrCtrl+Shift+=', visible: false, click: (mi, w) => zoomBy(1, w) },
        { label: '缩小', accelerator: 'CmdOrCtrl+-', click: (mi, w) => zoomBy(-1, w) },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        // close 这个 role 自带 Ctrl+W，会和「关闭标签页」抢键。关窗口改成 Ctrl+Shift+W。
        { role: 'close', label: '关闭窗口', accelerator: 'CmdOrCtrl+Shift+W' }
      ]
    },
    {
      label: '帮助',
      ...(isMac ? { role: 'help' } : {}),
      submenu: [
        { label: '快捷键一览', click: toFocused('show-shortcuts') },
        { label: '重新打开欢迎页', click: toFocused('show-welcome') },
        { label: '使用说明', click: openUrl(HELP_URL) },
        { type: 'separator' },
        { label: '检查更新…', click: () => { runUpdateCheck({ manual: true }).catch((err) => console.warn('[MarkMate:update]', err)); } },
        { label: '反馈问题…', click: openUrl(FEEDBACK_URL) },
        { type: 'separator' },
        { label: '高级', submenu: [{ role: 'toggleDevTools', label: '开发者工具（排查问题用）' }] },
        ...(isMac ? [] : [
          { type: 'separator' },
          { role: 'about', label: '关于 MarkMate' },
        ]),
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  // 重建菜单后，把当前聚焦窗口记着的状态重新套上
  const fw = BrowserWindow.getFocusedWindow();
  const fctx = fw && getContext(fw.id);
  if (fctx) applyMenuState(fctx);
}

// ============ IPC: 文件拖入 / 双击打开 ============
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); } else {
  app.on('second-instance', (_event, argv) => {
    // 用户尝试打开第二个实例 → 在当前实例中打开文件
    const fp = fileFromArgv(argv);
    if (fp) openFile(fp);
    // 聚焦已有窗口
    const win = BrowserWindow.getAllWindows()[0];
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
}

app.on('open-file', (event, fp) => { event.preventDefault(); openFile(fp); });
ipcMain.on('open-dropped-file', (event, fp) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) openFileInWindow(win, fp);
});

// 渲染进程起来之后先问一句：是不是马上要打开文件。
// 是的话不要先排版欢迎页再拆掉，那一次 vditor 初始化（含 3.8MB 的 lute）是白做的。
ipcMain.handle('startup-info', (event) => {
  const { ctx } = ctxFromEvent(event);
  const pendingFile = !!((ctx && (ctx.pendingOpenPath || ctx._initialTab)) || _pendingOpenPathGlobal);
  return { pendingFile };
});

// ============ IPC: 渲染进程就绪 ============
ipcMain.on('renderer-ready', (event) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!ctx || !win) return;
  ctx.rendererReady = true;

  // 如果有初始 tab（从 detach/新窗口创建），发送给渲染层
  if (ctx._initialTab) {
    const tab = ctx._initialTab;
    win.webContents.send('file-opened', {
      path: tab.filePath || '',
      content: tab.content || '',
      codeMode: tab.codeMode || null,
    });
    if (tab.filePath) {
      rememberMediaDir(tab.filePath);
      ctx.currentFilePath = tab.filePath;
      ctx.currentCodeMode = tab.codeMode;
      setTitle(win, tab.filePath, !!tab.dirty);
    }
    delete ctx._initialTab;
  }

  // 冷启动待打开文件（两个来源：全局待定 / 本窗口 ctx 上待定）
  const pendingPath = ctx.pendingOpenPath || _pendingOpenPathGlobal;
  if (pendingPath) {
    ctx.pendingOpenPath = null;
    _pendingOpenPathGlobal = null;
    openFileInWindow(win, pendingPath);
  }
});

ipcMain.on('set-native-theme', (event, mode) => {
  if (mode === 'light' || mode === 'dark' || mode === 'system') nativeTheme.themeSource = mode;
});

function broadcastNativeTheme() {
  const shouldDark = nativeTheme.shouldUseDarkColors;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('native-theme-updated', shouldDark);
  }
}
nativeTheme.on('updated', broadcastNativeTheme);

// ============ IPC: 全角符号自动纠正状态（菜单 checkbox 同步）============
ipcMain.on('autocorrect-state', (event, enabled) => {
  try {
    const menu = Menu.getApplicationMenu();
    const item = menu && menu.getMenuItemById('menu-autocorrect');
    if (item) item.checked = !!enabled;
  } catch (err) { console.warn('[MarkMate:menu-state]', err); }
});

// ============ IPC: Tab 激活通知 ============
ipcMain.on('tab-activated', (event, { filePath, codeMode, dirty } = {}) => {
  const { ctx, win } = ctxFromEvent(event);
  if (!ctx || !win) return;
  ctx.currentFilePath = filePath || null;
  if (ctx.currentFilePath) rememberMediaDir(ctx.currentFilePath);
  ctx.currentCodeMode = codeMode || null;
  ctx.currentDirty = !!dirty;
  setTitle(win, ctx.currentFilePath, ctx.currentDirty);
});

// ============ IPC: 移到新窗口 ============
ipcMain.on('open-in-new-window', (event, info) => {
  const newWin = createWindow(info);
  if (newWin) newWin.focus();
});

// ============ IPC: 在文件夹中显示文件 ============
ipcMain.on('reveal-file-in-finder', (event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return;
  if (!fs.existsSync(filePath)) return;
  shell.showItemInFolder(filePath);   // 只是在 Finder 里揭示，不会执行文件
});

// ============ IPC: 在 Finder 中打开文件夹 ============
ipcMain.on('open-folder', (event, dirPath) => {
  if (typeof dirPath !== 'string' || !dirPath) return;
  // 必须确认是目录：shell.openPath 是"用系统默认程序打开任意路径"，
  // 对 .app / .exe / .command / .bat 来说就等于**执行**。
  // 只校验"存在"的话，渲染层一旦被注入就能借这个通道运行任意本地程序，
  // 把 contextIsolation + nodeIntegration:false 的沙箱边界绕过去。
  let st;
  try { st = fs.statSync(dirPath); } catch (err) { return; }
  if (!st.isDirectory()) return;
  shell.openPath(dirPath);
});

// ============ IPC: 目录列表 / 最近文件 ============
ipcMain.handle('list-directory', async (event, dirPath) => {
  try {
    if (!dirPath || !fs.existsSync(dirPath)) return [];
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const codeExtRe = new RegExp(`\\.(${CODE_EXT_LIST.join('|')})$`, 'i');
    return entries
      .filter(e => e.isDirectory() || TEXT_FILE_RE.test(e.name) || codeExtRe.test(e.name))
      .map(e => ({ name: e.name, isDir: e.isDirectory(), path: path.join(dirPath, e.name) }))
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : (a.isDir ? -1 : 1)));
  } catch (err) { console.error('[MarkMate]', err); return []; }
});

ipcMain.handle('get-recent-files', async () => {
  const data = readAppData();
  return data.recentFiles || [];
});

// 渲染进程同步历史/收藏数据到主进程（持久化到 JSON 文件）
ipcMain.on('sync-app-data', (event, { key, items } = {}) => {
  if (key === 'recentFiles' || key === 'favorites') {
    replaceAppData(key, items);
  }
});

// 渲染进程启动时拉取主进程持久化数据（用于恢复 localStorage）
ipcMain.handle('read-app-data', async () => {
  return readAppData();
});

// ============ IPC: 图片上传 ============
// 使用 Electron 原生对话框选择图片（替代浏览器 <input type="file">，避免 Electron 中不弹出）
ipcMain.handle('open-image-dialog', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
  if (!win) return { canceled: true, files: [] };
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: '选择图片',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'tiff', 'ico'] }]
  });
  if (canceled || !filePaths.length) return { canceled: true, files: [] };
  // 只回路径。以前把整张图读成数字数组再过 IPC，一张 5MB 的图会胀成几十 MB，
  // 多选几张就把窗口卡住。复制发生在 save-uploaded-image。
  const files = filePaths.map(fp => ({ name: path.basename(fp), path: fp }));
  return { canceled: false, files };
});

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|bmp|webp|svg|tiff|ico|avif)$/i;
ipcMain.handle('save-uploaded-image', async (event, { name, type, size, buffer, sourcePath } = {}) => {
  const { ctx } = ctxFromEvent(event);
  try {
    const baseDir = ctx && ctx.currentFilePath
      ? path.dirname(ctx.currentFilePath)
      : app.getPath('temp');
    const assetsDir = path.join(baseDir, 'assets');
    if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });
    const fromDisk = typeof sourcePath === 'string' && sourcePath && IMAGE_EXT_RE.test(sourcePath);
    const ext = path.extname(fromDisk ? sourcePath : (name || '')) || '.png';
    const stem = path.basename(fromDisk ? sourcePath : (name || 'image'), ext).replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '_').slice(0, 40) || 'image';
    const ts = Date.now();
    let filename = `${stem}${ext}`;
    let fullPath = path.join(assetsDir, filename);
    if (fs.existsSync(fullPath)) { filename = `${stem}_${ts}${ext}`; fullPath = path.join(assetsDir, filename); }
    if (fromDisk) {
      if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) return { url: '', path: '' };
      fs.copyFileSync(sourcePath, fullPath);
    } else {
      if (!buffer) return { url: '', path: '' };
      const buf = Buffer.from(buffer);
      atomicWrite(fullPath, buf);
    }
    const fileUrl = pathToMpmediaUrl(fullPath);
    const relPath = (ctx && ctx.currentFilePath) ? './assets/' + filename : '';
    return { url: fileUrl, relPath, path: fullPath };
  } catch (err) {
    console.error('[MarkMate] 图片保存失败:', err);
    return { url: '', path: '' };
  }
});

// ============ 命令行参数 ============
function argvToPath(arg) {
  // Linux 桌面项的 Exec 用 %U，文件管理器传入的是 file:///home/用户/笔记.md，
  // 不是本地路径。existsSync 对这种字符串直接返回 false，窗口能开、文件却没开。
  if (/^file:/i.test(arg)) {
    try { return fileURLToPath(arg); }
    catch (err) { console.warn('[MarkMate:argv]', err); return null; }
  }
  return arg;
}

function fileFromArgv(argv) {
  // 不硬编码 argv 索引（不同打包方式/启动方式下 argv 布局不同），
  // 直接过滤出存在的文件路径
  const codeExtRe = new RegExp(`\\.(${CODE_EXT_LIST.join('|')})$`, 'i');
  for (const raw of argv) {
    if (!raw || raw.startsWith('-')) continue;
    const a = argvToPath(raw);
    if (!a || a === '.' || a === __dirname || a === process.execPath) continue;
    try {
      if (!fs.existsSync(a) || fs.statSync(a).isDirectory()) continue;
    } catch (err) { console.warn('[MarkMate:argv]', err); continue; }
    if (TEXT_FILE_RE.test(a) || codeExtRe.test(a)) return a;
  }
  return null;
}

// ============ 自定义协议 ============
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'mpmedia', privileges: { standard: false, secure: true, supportFetchAPI: true, stream: true } }
]);

app.whenReady().then(() => {
  // 回收 userData 里超期 / 失效的快照与草稿（见 pruneUserData 注释）
  pruneUserData();
  try { session.defaultSession.setSpellCheckerEnabled(false); } catch (err) { console.warn('[MarkMate]', err); }

  // ============ Content Security Policy ============
  // 渐进式 CSP：先收紧 connect-src（防数据外泄）与 object-src（防插件），
  // script-src 暂时放行 'unsafe-inline'（vditor/prism 等第三方库依赖），
  // 后续可逐步收紧到 nonce-based。
  // 注：file:// 协议下 'self' 含义不稳，显式补 file:/data:/blob:/mpmedia:。
  const csp = [
    "default-src 'self' file: data: blob: mpmedia:",
    "script-src 'self' file: 'unsafe-inline'",
    "style-src 'self' file: 'unsafe-inline'",
    "img-src 'self' file: data: blob: mpmedia: https:",
    "connect-src 'self' file: data: https://api.github.com https://github.com https://*.githubusercontent.com",
    "font-src 'self' file: data:",
    "worker-src 'self' file: blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join('; ');
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp]
      }
    });
  });

  // ============ 版本升级（electron-updater）============
  // 检查逻辑见 runUpdateCheck / getUpdater（模块级，菜单「检查更新…」与 check-update 共用）
  const autoUpdater = getUpdater();

  ipcMain.on('start-download-update', () => {
    autoUpdater.downloadUpdate().catch(() => {});
  });

  ipcMain.on('install-update', () => {
    autoUpdater.quitAndInstall();
  });

  // ============ 自定义协议 ============
  protocol.handle('app', (request) => {
    const reqUrl = new URL(request.url);
    const relativePath = reqUrl.pathname.replace(/^\//, '');
    const filePath = path.normalize(path.join(__dirname, relativePath));
    if (!filePath.startsWith(__dirname)) return new Response('Not Found', { status: 404 });
    try {
      const data = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mime = {
        '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
        '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
        '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff',
        '.ttf': 'font/ttf', '.eot': 'application/vnd.ms-fontobject', '.otf': 'font/otf',
        '.webp': 'image/webp', '.wasm': 'application/wasm', '.map': 'application/json',
      }[ext] || 'application/octet-stream';
      const isText = /^(text\/|application\/javascript|application\/json|image\/svg)/.test(mime);
      const ct = isText ? mime + '; charset=utf-8' : mime;
      return new Response(data, { headers: { 'Content-Type': ct } });
    } catch (err) { console.warn('[MarkMate:mpmedia]', err); return new Response('Not Found', { status: 404 }); }
  });

  protocol.handle('mpmedia', (request) => {
    try {
      // urlToLocalPath 用 path.resolve 吃掉 ..。放行主目录、临时目录，以及本次打开过的文档目录。
      const resolved = urlToLocalPath(request.url);
      if (!mediaPathAllowed(resolved)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (!/\.(png|jpe?g|gif|svg|webp|bmp|ico|avif)$/i.test(resolved)) {
        return new Response('Forbidden', { status: 403 });
      }
      let st;
      try { st = fs.statSync(resolved); } catch (err) { console.warn('[MarkMate:mpmedia]', err); return new Response('Not Found', { status: 404 }); }
      if (!st.isFile()) return new Response('Not Found', { status: 404 });
      // 流式读。整文件 readFileSync 会堵在主进程上，几个带图的窗口会一起卡。
      const nodeStream = fs.createReadStream(resolved);
      nodeStream.on('error', (err) => console.warn('[MarkMate:mpmedia]', err));
      const data = Readable.toWeb(nodeStream);
      const ext = path.extname(resolved).toLowerCase();
      const mime = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp',
        '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
      }[ext] || 'application/octet-stream';
      return new Response(data, { headers: { 'Content-Type': mime } });
    } catch (err) { console.warn('[MarkMate:mpmedia]', err); return new Response('Not Found', { status: 404 }); }
  });

  createWindow();
  buildMenu();

  const argFile = fileFromArgv(process.argv);
  if (argFile) _pendingOpenPathGlobal = argFile;

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', (e) => {
  const wins = BrowserWindow.getAllWindows();
  let anyNeedsConfirm = false;
  // 不再依赖 ctx.currentDirty（单文件脏标记），让每个窗口的 close 事件走 confirm-close 流程
  // 由渲染层判定。这里对所有尚未确认关闭的窗口都触发 close（而非只处理第一个），
  // 否则多窗口退出时只有一个窗口弹确认，其余窗口的未保存内容可能被静默丢弃。
  for (const win of wins) {
    const ctx = getContext(win.id);
    if (ctx && !ctx.allowClose) {
      anyNeedsConfirm = true;
      if (!win.isDestroyed()) win.close();
    }
  }
  if (anyNeedsConfirm) {
    // 记住"用户确实想退出"。preventDefault 只是为了先走完各窗口的保存确认流程，
    // 等窗口全部关掉后必须由 window-all-closed 把 quit 重新发起一次。
    // 少了这个标记，macOS 上 ⌘Q 的表现是"窗口全关了、App 还在 Dock 里"，得按第二次才真退出。
    quitRequested = true;
    e.preventDefault();
  }
});

app.on('window-all-closed', () => {
  // darwin 下平时关掉所有窗口不退出（macOS 习惯），但如果这次是用户主动 ⌘Q 触发的，就必须退出
  if (quitRequested || process.platform !== 'darwin') app.quit();
});

if (process.env.MARKMATE_TEST === '1') {
  module.exports = { fileFromArgv, mediaPathAllowed, rememberMediaDir };
}
