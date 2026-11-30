/**
 * llm-dataset.js — LLM 数据集专业化解析
 * 支持三种业界通用微调/标注格式：
 *   - Alpaca   {instruction, input, output}
 *   - ShareGPT {conversations: [{from, value}]}
 *   - Messages {messages: [{role, content}]}  (OpenAI / vLLM 通用对话格式)
 * 零依赖，纯 JS
 */

const LLMDataset = (() => {

  // ── Token 估算（字符级启发式） ──
  function estimateTokens(text) {
    if (!text) return 0;
    const s = String(text);
    // 中文约 2 chars/token，英文约 4 chars/token
    const cn = (s.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
    const en = s.length - cn;
    return Math.max(1, Math.ceil(cn / 1.8 + en / 4));
  }

  // ── 格式检测 ──
  /** 采样前 sampleSize 行判断 JSONL 格式 */
  function detectFormat(sampleLines) {
    if (!sampleLines || sampleLines.length === 0) return 'generic';
    const lines = (Array.isArray(sampleLines) ? sampleLines : [sampleLines])
      .filter(l => l && l.trim());

    let alpacaVotes = 0, sharegptVotes = 0, messagesVotes = 0, parsed = 0;

    for (const line of lines.slice(0, 10)) {
      try {
        const obj = JSON.parse(line.trim());
        if (!obj || typeof obj !== 'object') continue;
        parsed++;
        // Alpaca: 必须有 instruction 字段
        if ('instruction' in obj && typeof obj.instruction === 'string') {
          alpacaVotes++;
        }
        // ShareGPT: 必须有 conversations 数组，每项含 from/value
        if (Array.isArray(obj.conversations) && obj.conversations.length > 0) {
          const hasFromValue = obj.conversations.every(
            m => m && typeof m.from === 'string' && 'value' in m
          );
          if (hasFromValue) sharegptVotes++;
        }
        // Messages (OpenAI): 必须有 messages 数组，每项含 role/content
        if (Array.isArray(obj.messages) && obj.messages.length > 0) {
          const hasRoleContent = obj.messages.every(
            m => m && typeof m.role === 'string' && 'content' in m
          );
          if (hasRoleContent) messagesVotes++;
        }
      } catch (_) { /* 跳过无效行 */ }
    }

    if (parsed === 0) return 'generic';
    if (messagesVotes >= parsed * 0.5) return 'messages';
    if (sharegptVotes >= parsed * 0.5) return 'sharegpt';
    if (alpacaVotes >= parsed * 0.5) return 'alpaca';
    return 'generic';
  }

  // ── content 归一化 ──
  // OpenAI messages 的 content 可能是字符串，也可能是多模态数组 [{type,text},{type:'image_url',...}]
  function contentToText(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text;
          if (part.type === 'image_url') return '[图片]';
          if (part.type === 'image') return '[图片]';
        }
        return '';
      }).filter(Boolean).join('\n');
    }
    if (typeof content === 'object') return JSON.stringify(content);
    return String(content);
  }

  // ── 单条目格式识别 ──
  // 整个文件的 format 只是"多数票"结果；同一个文件里可能混着别的写法（比如多数是 messages，
  // 夹着一条 Alpaca）。逐条看自己的结构，才不会把读得懂的条目渲染成空卡片、
  // 也不会让统计里冒出"平均 0.7 轮、最少 0 轮"这种自相矛盾的数。
  // 返回 'messages' | 'sharegpt' | 'alpaca' | null（认不出）
  function detectEntryShape(e) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
    if (Array.isArray(e.messages) && e.messages.length > 0 &&
        e.messages.every(m => m && typeof m === 'object' && typeof m.role === 'string')) return 'messages';
    if (Array.isArray(e.conversations) && e.conversations.length > 0 &&
        e.conversations.every(m => m && typeof m === 'object' && typeof m.from === 'string')) return 'sharegpt';
    if (typeof e.instruction === 'string') return 'alpaca';
    return null;
  }

  // ── 角色的中文显示（只改显示，写回文件的 role / from 字段保持原值） ──
  function roleDisplay(role) {
    const raw = (role == null || role === '') ? 'unknown' : String(role);
    const key = raw.toLowerCase();
    let label = raw, tip = '角色：' + raw;
    if (key === 'system') { label = '系统设定'; tip = 'system：事先告诉 AI 它的身份和行为规则'; }
    else if (key === 'user' || key === 'human') { label = '用户'; tip = raw + '：提问的人'; }
    else if (key === 'assistant' || key === 'gpt') { label = 'AI 回复'; tip = raw + '：AI 给出的回答'; }
    else if (key === 'tool' || key === 'function') { label = '工具'; tip = raw + '：AI 调用的工具或函数返回的结果'; }
    else if (key === 'unknown') { label = '未知角色'; tip = '这条消息没有写明角色'; }
    return { label, title: tip, cls: key.replace(/[^a-z0-9_-]/g, '_') };
  }

  // 常见字段名的大白话说明（原字段名保留，只在后面加一句中文）
  const FIELD_GLOSS = {
    messages: '对话消息', conversations: '对话记录', instruction: '指令', input: '补充输入',
    output: '期望回答', system: '系统设定', prompt: '提问', completion: '回答',
    question: '问题', answer: '答案', response: '回答', text: '文本', id: '编号',
    tools: '可用工具', label: '标签', source: '来源', category: '分类',
  };
  function fieldGloss(k) { return Object.prototype.hasOwnProperty.call(FIELD_GLOSS, k) ? FIELD_GLOSS[k] : ''; }

  // ── 单条目 Token 估算 ──
  // format === 'generic' 时按整条 JSON 文本估算；否则按条目自己的结构取文字部分
  function estimateEntryTokens(entry, format) {
    if (!entry || typeof entry !== 'object') return estimateTokens(JSON.stringify(entry));
    const shape = format === 'generic' ? null : detectEntryShape(entry);
    if (shape === 'alpaca') {
      return estimateTokens(entry.instruction || '')
        + estimateTokens(contentToText(entry.input))
        + estimateTokens(contentToText(entry.output));
    }
    if (shape === 'sharegpt') {
      let total = 0;
      for (const msg of entry.conversations) total += estimateTokens(contentToText(msg.value));
      return total;
    }
    if (shape === 'messages') {
      let total = 0;
      for (const msg of entry.messages) total += estimateTokens(contentToText(msg.content));
      return total;
    }
    return estimateTokens(JSON.stringify(entry));
  }

  // ── 统计 ──
  // 轮次口径：只统计"能识别成对话"的条目（messages / ShareGPT / Alpaca）。
  //   一轮 = 用户提问一次（至少算 1 轮）；Alpaca 的 指令→输出 固定按 1 轮；
  //   认不出的条目不参与轮次/长度统计，数量记在 unrecognizedEntries 里由面板写明。
  function computeStats(rawEntries, format) {
    // 真实数据集里会有单独一行 "null"（合法 JSON）或数字/字符串行，
    // JSON.parse 出来就是 null/非对象。不过滤的话后面取字段会抛 TypeError，
    // 异常冒泡会中断整个查看器的渲染流程，用户只会以为软件崩了。
    const entries = (rawEntries || []).filter(e => e && typeof e === 'object');
    const skipped = (rawEntries || []).length - entries.length;
    const stats = {
      totalEntries: entries.length,
      skippedEntries: skipped,   // 非对象行（如单独的 null），已跳过
      estimatedTokens: 0,
      fieldDist: {},       // 字段覆盖率
      format,
      recognizedEntries: 0,      // 能识别成对话的条目数
      unrecognizedEntries: skipped,  // 认不出格式的条目数（含上面跳过的非对象行）
    };

    if (format === 'alpaca' || format === 'sharegpt' || format === 'messages') {
      stats.avgInstructionLen = 0; stats.maxInstructionLen = 0;
      stats.avgOutputLen = 0; stats.maxOutputLen = 0;
      stats.inputPresenceRate = 0;
      stats.roleDist = {};
      stats.avgMsgs = 0; stats.maxMsgs = 0; stats.minMsgs = Infinity;
      stats.avgTurns = 0; stats.maxTurns = 0; stats.minTurns = Infinity;
      stats.systemRate = 0;
      let alpacaCount = 0, inputCount = 0, sysCount = 0;
      let sumMsgs = 0, sumTurns = 0, instrSum = 0, outSum = 0;
      const addRole = (r) => { const k = r || 'unknown'; stats.roleDist[k] = (stats.roleDist[k] || 0) + 1; };
      const isUserRole = (r) => { const k = String(r || '').toLowerCase(); return k === 'user' || k === 'human'; };

      for (const e of entries) {
        const shape = detectEntryShape(e);
        stats.estimatedTokens += shape ? estimateEntryTokens(e, shape) : estimateTokens(JSON.stringify(e));
        for (const k of Object.keys(e)) stats.fieldDist[k] = (stats.fieldDist[k] || 0) + 1;
        if (!shape) { stats.unrecognizedEntries++; continue; }
        stats.recognizedEntries++;

        let msgCount, turns, hasSys = false;
        if (shape === 'alpaca') {
          alpacaCount++;
          const ins = String(e.instruction || '');
          const out = contentToText(e.output);
          instrSum += ins.length; outSum += out.length;
          stats.maxInstructionLen = Math.max(stats.maxInstructionLen, ins.length);
          stats.maxOutputLen = Math.max(stats.maxOutputLen, out.length);
          if (contentToText(e.input).trim()) inputCount++;
          msgCount = 2; turns = 1;
        } else if (shape === 'sharegpt') {
          const convs = e.conversations;
          msgCount = convs.length;
          turns = Math.max(1, convs.filter(m => isUserRole(m.from)).length);
          hasSys = convs.some(m => String(m.from).toLowerCase() === 'system');
          for (const m of convs) addRole(m.from);
        } else {
          const msgs = e.messages;
          msgCount = msgs.length;
          turns = Math.max(1, msgs.filter(m => isUserRole(m.role)).length);
          hasSys = msgs.some(m => String(m.role).toLowerCase() === 'system');
          for (const m of msgs) addRole(m.role);
        }
        if (hasSys) sysCount++;
        sumMsgs += msgCount; sumTurns += turns;
        stats.maxMsgs = Math.max(stats.maxMsgs, msgCount);
        stats.minMsgs = Math.min(stats.minMsgs, msgCount);
        stats.maxTurns = Math.max(stats.maxTurns, turns);
        stats.minTurns = Math.min(stats.minTurns, turns);
      }
      const n = stats.recognizedEntries;
      if (n > 0) {
        stats.avgMsgs = (sumMsgs / n).toFixed(1);
        stats.avgTurns = (sumTurns / n).toFixed(1);
        stats.systemRate = Math.round((sysCount / n) * 100);
      }
      if (alpacaCount > 0) {
        stats.avgInstructionLen = Math.round(instrSum / alpacaCount);
        stats.avgOutputLen = Math.round(outSum / alpacaCount);
        stats.inputPresenceRate = Math.round((inputCount / alpacaCount) * 100);
      }
      if (stats.minMsgs === Infinity) stats.minMsgs = 0;
      if (stats.minTurns === Infinity) stats.minTurns = 0;
    } else {
      // generic
      for (const e of entries) {
        stats.estimatedTokens += estimateTokens(JSON.stringify(e));
        for (const k of Object.keys(e)) {
          stats.fieldDist[k] = (stats.fieldDist[k] || 0) + 1;
        }
      }
    }

    return stats;
  }

  // ── 对话视图渲染 ──
  const TOKEN_TIP = '词元（token）：AI 计费和计算长度用的文字单位。这里只是按字数粗略估算，和实际会有出入。';
  const HINT_KEY = 'markmate.hint.chatEdit';

  function hintDismissed() {
    try { return localStorage.getItem(HINT_KEY) === '1'; } catch (_) { return false; }
  }

  // 顶部"可以直接修改"提示条：放在对话容器前面（兄弟节点），不混进条目列表里，
  // 免得被查找高亮、条目序号统计误当成内容。关闭后记住，不再出现。
  function syncEditHint(container, show) {
    const parent = container.parentNode;
    if (!parent) return;
    let bar = parent.querySelector(':scope > #chat-edit-hint');
    if (!show || hintDismissed()) { if (bar) bar.remove(); return; }
    if (bar) return;
    bar = document.createElement('div');
    bar.id = 'chat-edit-hint';
    bar.className = 'chat-edit-hint';
    const msg = document.createElement('span');
    msg.className = 'chat-edit-hint-text';
    msg.textContent = '💡 点文字就能直接修改，改完点右上角【保存】';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'chat-edit-hint-close';
    close.textContent = '×';
    close.title = '知道了，不再提示';
    close.setAttribute('aria-label', '关闭提示');
    close.addEventListener('click', () => {
      try { localStorage.setItem(HINT_KEY, '1'); } catch (_) { /* 无法记住也无妨 */ }
      bar.remove();
    });
    bar.appendChild(msg);
    bar.appendChild(close);
    parent.insertBefore(bar, container);
  }

  function renderChatView(container, entries, format, opts = {}) {
    container.innerHTML = '';
    if (!entries || entries.length === 0) {
      syncEditHint(container, false);
      container.innerHTML = '<div style="padding:20px;text-align:center;color:var(--text-muted)">这个文件里还没有可显示的数据</div>';
      return;
    }

    const start = opts.start || 0;
    const end = opts.end || entries.length;
    const editable = !!opts.editable;
    const onEdit = typeof opts.onEdit === 'function' ? opts.onEdit : null;
    const editedSet = opts.editedSet || null;
    const cachedIndexOf = typeof opts.cachedIndexOf === 'function' ? opts.cachedIndexOf : (i => i);
    syncEditHint(container, editable);

    for (let i = start; i < end && i < entries.length; i++) {
      const entry = entries[i];
      // 每条按自己的结构识别（见 detectEntryShape）；null / 非对象行、读不懂的条目
      // 不会再渲染成空卡片，而是显示"格式不一样，下面是原文"的灰色卡片。
      const shape = detectEntryShape(entry);
      const cachedIdx = cachedIndexOf(i);
      const entryCard = document.createElement('div');
      entryCard.className = 'json-chat-entry';
      if (!shape) entryCard.classList.add('unrecognized');
      if (editedSet && editedSet.has(cachedIdx)) entryCard.classList.add('edited');

      // 头部（可点击折叠）
      const header = document.createElement('div');
      header.className = 'json-chat-entry-header';
      header.title = '点击折叠 / 展开这一条';

      const headerLeft = document.createElement('span');
      headerLeft.className = 'json-chat-entry-headleft';
      const caret = document.createElement('span');
      caret.className = 'json-chat-caret';
      caret.textContent = '▼';
      headerLeft.appendChild(caret);
      const numSpan = document.createElement('span');
      numSpan.className = 'json-chat-entry-number';
      numSpan.textContent = `#${i + 1}`;
      headerLeft.appendChild(numSpan);
      const editedBadge = document.createElement('span');
      editedBadge.className = 'json-chat-edited-badge';
      editedBadge.textContent = '已改';
      editedBadge.title = '这一条有尚未保存的修改';
      headerLeft.appendChild(editedBadge);
      header.appendChild(headerLeft);

      const tokSpan = document.createElement('span');
      tokSpan.className = 'json-chat-entry-tokens';
      tokSpan.textContent = `约 ${estimateEntryTokens(entry, shape || 'generic')} 词元`;
      tokSpan.title = TOKEN_TIP;
      header.appendChild(tokSpan);
      entryCard.appendChild(header);

      // 消息容器（折叠目标）
      const body = document.createElement('div');
      body.className = 'json-chat-entry-body';

      // 编辑回调：标记该卡片为已改，并上抛给宿主
      const markEdited = (fieldPath, newText) => {
        entryCard.classList.add('edited');
        if (onEdit) onEdit(i, fieldPath, newText);
      };

      if (shape === 'alpaca') {
        const ins = { label: '指令', title: 'instruction：你要 AI 做的事' };
        const inp = { label: '输入', title: 'input：附带给 AI 的材料（可以留空）' };
        const out = { label: '输出', title: 'output：期望 AI 给出的回答' };
        const strEdit = (key, v) => (typeof v === 'string' || v == null)
          ? { editable, onEdit: markEdited, fieldPath: [key] } : { editable: false };
        body.appendChild(buildChatMsg(ins.label, entry.instruction, 'instruction', strEdit('instruction', entry.instruction), ins.title));
        // 输入：编辑态下只要原文有该字段就渲染（允许补充空 input）；只读态仅在非空时显示
        if ((editable && 'input' in entry) || (entry.input && String(entry.input).trim())) {
          body.appendChild(buildChatMsg(inp.label, contentToText(entry.input), 'input', strEdit('input', entry.input), inp.title));
        }
        if (entry.output !== undefined && entry.output !== null) {
          body.appendChild(buildChatMsg(out.label, contentToText(entry.output), 'output', strEdit('output', entry.output), out.title));
        }
      } else if (shape === 'sharegpt') {
        const convs = entry.conversations;
        for (let k = 0; k < convs.length; k++) {
          const msg = convs[k];
          const rd = roleDisplay(msg.from);
          body.appendChild(buildChatMsg(rd.label, contentToText(msg.value), rd.cls,
            typeof msg.value === 'string'
              ? { editable, onEdit: markEdited, fieldPath: ['conversations', k, 'value'] }
              : { editable: false }, rd.title));
        }
      } else if (shape === 'messages') {
        const msgs = entry.messages;
        for (let k = 0; k < msgs.length; k++) {
          const msg = msgs[k];
          const rd = roleDisplay(msg.role);
          // content 为字符串时可直接编辑；多模态数组 / 缺失只读展示
          let text = contentToText(msg.content);
          if (!text && msg.tool_calls) text = '（调用工具）' + JSON.stringify(msg.tool_calls);
          body.appendChild(buildChatMsg(rd.label, text, rd.cls,
            typeof msg.content === 'string'
              ? { editable, onEdit: markEdited, fieldPath: ['messages', k, 'content'] }
              : { editable: false }, rd.title));
        }
      } else {
        body.appendChild(buildUnrecognizedBody(entry));
      }
      entryCard.appendChild(body);

      // 点击头部折叠/展开（编辑态下点击文本不触发折叠）
      header.addEventListener('click', () => {
        const collapsed = entryCard.classList.toggle('collapsed');
        caret.textContent = collapsed ? '▶' : '▼';
      });

      container.appendChild(entryCard);
    }
  }

  // 读不懂的条目：灰色说明 + 可展开/折叠的原文（只读；要改请去【原始】视图）
  function buildUnrecognizedBody(entry) {
    const wrap = document.createElement('div');
    wrap.className = 'json-chat-unrec';
    const note = document.createElement('div');
    note.className = 'json-chat-unrec-note';
    note.textContent = (entry && typeof entry === 'object')
      ? '这条数据的格式和其它条不一样，下面是原文'
      : `这一行不是一条完整的数据（内容是 ${entry === null ? '空值 null' : String(JSON.stringify(entry)).slice(0, 40)}），下面是原文`;
    wrap.appendChild(note);

    let raw;
    try { raw = JSON.stringify(entry, null, 2); } catch (_) { raw = String(entry); }
    if (raw === undefined) raw = String(entry);
    const pre = document.createElement('pre');
    pre.className = 'json-chat-unrec-raw';
    pre.textContent = raw;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'json-chat-unrec-toggle';
    const setOpen = (open) => {
      pre.style.display = open ? '' : 'none';
      btn.textContent = open ? '收起原文' : '展开原文';
    };
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setOpen(pre.style.display === 'none');
    });
    const tip = document.createElement('div');
    tip.className = 'json-chat-unrec-tip';
    tip.textContent = '想修改这条？请切换到上方的【原始】视图。';
    setOpen(raw.length <= 600);
    wrap.appendChild(btn);
    wrap.appendChild(pre);
    wrap.appendChild(tip);
    return wrap;
  }

  function buildChatMsg(roleLabel, text, roleClass, editInfo, roleTitle) {
    editInfo = editInfo || {};
    const msgDiv = document.createElement('div');
    msgDiv.className = 'json-chat-msg';

    const roleEl = document.createElement('div');
    roleEl.className = 'json-chat-role role-' + roleClass;
    roleEl.textContent = roleLabel;
    if (roleTitle) roleEl.title = roleTitle;
    msgDiv.appendChild(roleEl);

    const textEl = document.createElement('div');
    textEl.className = 'json-chat-text';
    textEl.textContent = (text == null) ? '' : text;

    if (editInfo.editable) {
      textEl.classList.add('editable');
      textEl.title = '点击这段文字就能直接修改';
      // plaintext-only：避免富文本粘贴产生 <div>/<br>，innerText 取值稳定
      try { textEl.contentEditable = 'plaintext-only'; }
      catch (_) { textEl.contentEditable = 'true'; }
      textEl.spellcheck = false;
      textEl.dataset.field = (editInfo.fieldPath || []).join('.');
      const fire = () => {
        if (editInfo.onEdit) editInfo.onEdit(editInfo.fieldPath, textEl.innerText);
      };
      textEl.addEventListener('input', fire);
      // 兜底：某些环境不支持 plaintext-only，粘贴时强制纯文本
      textEl.addEventListener('paste', (e) => {
        if (textEl.contentEditable === 'plaintext-only') return;
        e.preventDefault();
        const t = (e.clipboardData || window.clipboardData).getData('text');
        document.execCommand('insertText', false, t);
      });
    }
    msgDiv.appendChild(textEl);

    return msgDiv;
  }

  // ── 统计面板渲染 ──
  function renderStatsPanel(container, stats) {
    if (!stats) return;
    const grid = container.querySelector('.json-stats-grid');
    if (!grid) return;
    grid.innerHTML = '';

    // hint：悬停 ⓘ 时显示的大白话解释
    const addStat = (label, value, hint) => {
      const item = document.createElement('div');
      item.className = 'json-stat-item';
      if (hint) item.title = hint;
      const lbl = document.createElement('span');
      lbl.className = 'json-stat-label';
      lbl.appendChild(document.createTextNode(label));
      if (hint) {
        const info = document.createElement('span');
        info.className = 'json-stat-info';
        info.title = hint;
        info.textContent = 'ⓘ';
        lbl.appendChild(info);
      }
      item.appendChild(lbl);
      const val = document.createElement('span');
      val.className = 'json-stat-value';
      val.textContent = value;
      if (String(value).length > 24) val.classList.add('json-stat-long');  // 长文本（字段列表等）用小一号字，免得面板过高
      item.appendChild(val);
      grid.appendChild(item);
    };

    const mergedRoles = () => {
      const merged = {};
      for (const [k, v] of Object.entries(stats.roleDist || {})) {
        const l = roleDisplay(k).label;
        merged[l] = (merged[l] || 0) + v;
      }
      return Object.entries(merged).map(([l, v]) => `${l} ${v} 条`).join(' | ');
    };

    addStat('条目数', stats.totalEntries, '文件里一共有多少条数据（JSONL 里的一行就是一条）。');
    addStat('词元（估算）', stats.estimatedTokens.toLocaleString(), TOKEN_TIP);
    if (stats.filtered) addStat('统计范围', '筛选出的条目', '下面的数字只统计你筛选出来的这些条目。');
    else if (stats.scopeAll) addStat('统计范围', '整个文件', '下面的数字统计整个文件，不只是当前这一页。');

    if (stats.format === 'alpaca') {
      addStat('指令平均长度', stats.avgInstructionLen + ' 字', 'instruction（指令）平均有多少个字。');
      addStat('带「输入」的占比', stats.inputPresenceRate + '%', 'input（输入）里写了内容的条目占比。');
      addStat('输出平均长度', stats.avgOutputLen + ' 字', 'output（输出）平均有多少个字。');
      addStat('最长的指令', stats.maxInstructionLen + ' 字', '所有条目中最长的一条 instruction（指令）。');
      addStat('最长的输出', stats.maxOutputLen + ' 字', '所有条目中最长的一条 output（输出）。');
    } else if (stats.format === 'sharegpt' || stats.format === 'messages') {
      const roundTip = '一轮 = 用户提问一次、AI 回答一次。只统计能识别成对话的条目；「指令 / 输出」型的数据每条按 1 轮算。';
      if (stats.recognizedEntries > 0) {
        const single = stats.maxTurns <= 1;
        addStat('对话类型', single ? '单轮问答' : '多轮对话',
          single ? '每条数据都只有 1 轮（一问一答）。' : '至少有一条数据超过 1 轮（来回多次对话）。');
        addStat('平均轮次', stats.avgTurns + (single ? '（单轮）' : ''), roundTip);
        if (!single) {
          addStat('最多轮次', stats.maxTurns, roundTip);
          addStat('最少轮次', stats.minTurns, roundTip);
        }
        addStat('平均消息数', stats.avgMsgs, '每条数据里平均有几条消息（系统设定、用户提问、AI 回复、工具结果都算一条）。');
        addStat('有系统设定的对话占比', stats.systemRate + '%', 'system（系统设定）是事先告诉 AI 身份和规则的那条消息。这里是带有它的对话所占的比例。');
        const roles = mergedRoles();
        if (roles) addStat('各角色消息数', roles, '各个角色（用户 / AI 回复 / 系统设定 / 工具）一共说了多少条。');
      }
    }
    if (stats.unrecognizedEntries > 0 && stats.format !== 'generic') {
      addStat('无法识别的条目', stats.unrecognizedEntries + ' 条',
        '这些条目的格式和其它条不一样，没有算进轮次和长度统计。在【对话】视图里能看到它们的原文。');
    }

    if (stats.fieldDist && Object.keys(stats.fieldDist).length > 0) {
      const all = Object.entries(stats.fieldDist).sort((a, b) => b[1] - a[1]);
      const fields = all.slice(0, 6).map(([k, v]) => {
        const g = fieldGloss(k);
        return `${k}${g ? '（' + g + '）' : ''} ×${v}`;
      }).join('、') + (all.length > 6 ? `…等 ${all.length} 个` : '');
      addStat('主要字段', fields, '每条数据里出现的字段名，「×数字」是有多少条数据带这个字段。括号里是字段含义的中文说明。');
    }
  }

  return { detectFormat, detectEntryShape, roleDisplay, estimateTokens, estimateEntryTokens, computeStats, renderChatView, renderStatsPanel, contentToText };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = LLMDataset;
}
