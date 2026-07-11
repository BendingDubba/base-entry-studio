// VibeCAD app — chat-driven agent loop on the Claude API (claude-fable-5),
// tool execution against the local kernel, and all the editor chrome.

import { buildModel, csgAvailable, setGmodCatalog } from './kernel.js';
import { Viewport, downloadBlob } from './viewport.js';

// ----------------------------------------------------------------------------
// state
// ----------------------------------------------------------------------------
const state = {
  messages: [],          // Anthropic message history (incl. thinking + tool blocks)
  code: '',
  title: 'Untitled',
  overrides: {},         // param name -> value
  params: [],
  working: false,
  manualDirty: false,    // user edited code by hand since last Claude turn
  history: [],           // undo stack of code strings
  future: [],            // redo stack
  serverHasKey: false,
};

const $ = (id) => document.getElementById(id);
const els = {
  landing: $('landing'), editor: $('editor'),
  promptInput: $('promptInput'), riffBtn: $('riffBtn'), blankBtn: $('blankBtn'),
  typeWrap: $('typeWrap'), sketchWrap: $('sketchWrap'), sketchPad: $('sketchPad'),
  sketchNote: $('sketchNote'), sketchClear: $('sketchClear'),
  chatScroll: $('chatScroll'), chatForm: $('chatForm'), chatInput: $('chatInput'), sendBtn: $('sendBtn'),
  codeEditor: $('codeEditor'), runCodeBtn: $('runCodeBtn'), modelStats: $('modelStats'),
  paramList: $('paramList'), paramsTab: $('paramsTab'),
  modelTitle: $('modelTitle'), workState: $('workState'), workLabel: $('workLabel'),
  codePanel: $('codePanel'), cpHead: $('cpHead'), cpBody: $('cpBody'), cpDot: $('cpDot'),
  cpTitle: $('cpTitle'), cpExpand: $('cpExpand'),
  partsMenu: $('partsMenu'), modeLabel: $('modeLabel'),
  keyModal: $('keyModal'), keyInput: $('keyInput'), keySave: $('keySave'), demoBtn: $('demoBtn'),
  importFile: $('importFile'), toast: $('toast'),
  gmodBtn: $('gmodBtn'), gmodDot: $('gmodDot'), gmodModal: $('gmodModal'),
  gmodDirInput: $('gmodDirInput'), gmodStatusLine: $('gmodStatusLine'),
  ad2Modal: $('ad2Modal'),
  sketchModal: $('sketchModal'), editorSketchPad: $('editorSketchPad'),
  editorSketchClear: $('editorSketchClear'), editorSketchBtn: $('editorSketchBtn'),
  sketchChip: $('sketchChip'), sketchChipImg: $('sketchChipImg'), sketchChipRemove: $('sketchChipRemove'),
};

const viewport = new Viewport($('viewport'), $('viewcube'));

// ----------------------------------------------------------------------------
// small ui helpers
// ----------------------------------------------------------------------------
let toastTimer;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2600);
}

function setWorking(on) {
  state.working = on;
  els.workState.classList.toggle('busy', on);
  els.workState.classList.toggle('idle', !on);
  els.workLabel.textContent = on ? 'CLAUDE IS WORKING' : 'LIVE';
  els.sendBtn.disabled = on;
  viewport.autoRotate = on && spinWhileWorking;
}

function setTitle(t) {
  state.title = t || 'Untitled';
  els.modelTitle.textContent = state.title;
  document.title = `${state.title} — VibeCAD`;
}

function showView(name) {
  if (name === 'editor') {
    els.landing.classList.add('leaving');
    setTimeout(() => {
      els.landing.classList.remove('active', 'leaving');
      els.editor.classList.add('active');
      viewport._resize();
    }, 320);
  } else {
    els.editor.classList.remove('active');
    els.landing.classList.add('active');
  }
}

function scrollChat() {
  els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
}

// ----------------------------------------------------------------------------
// chat rendering
// ----------------------------------------------------------------------------
function addUserMessage(text, sketchDataUrl) {
  const div = document.createElement('div');
  div.className = 'msg user';
  const who = document.createElement('div');
  who.className = 'who';
  who.textContent = 'YOU';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  div.append(who, bubble);
  if (sketchDataUrl) {
    const img = document.createElement('img');
    img.className = 'sketch-thumb';
    img.src = sketchDataUrl;
    div.appendChild(img);
  }
  els.chatScroll.appendChild(div);
  scrollChat();
}

function addSystemNote(text) {
  const div = document.createElement('div');
  div.className = 'sysnote';
  div.textContent = text;
  els.chatScroll.appendChild(div);
  scrollChat();
}

/** One streamed Claude message: thinking blocks, text blocks, tool status lines. */
class ClaudeMessage {
  constructor() {
    this.root = document.createElement('div');
    this.root.className = 'msg claude';
    const who = document.createElement('div');
    who.className = 'who';
    who.textContent = 'CLAUDE';
    this.root.appendChild(who);
    els.chatScroll.appendChild(this.root);
    this.current = null; // {kind, el, textEl}
    this.toolLines = new Map(); // block index -> line el
    scrollChat();
  }

  _caret(parent) {
    this._removeCaret();
    this.caret = document.createElement('span');
    this.caret.className = 'cursor-caret';
    parent.appendChild(this.caret);
  }
  _removeCaret() {
    this.caret?.remove();
    this.caret = null;
  }

  startThinking() {
    const wrap = document.createElement('div');
    wrap.className = 'think';
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'think-head';
    head.innerHTML = '<span class="tchev">⌄</span> THINKING';
    const body = document.createElement('div');
    body.className = 'think-body';
    head.addEventListener('click', () => wrap.classList.toggle('collapsed'));
    wrap.append(head, body);
    this.root.appendChild(wrap);
    this.current = { kind: 'thinking', el: wrap, textEl: body };
    this._caret(body);
    scrollChat();
  }

  appendThinking(t) {
    if (this.current?.kind !== 'thinking') return;
    this.caret?.remove();
    this.current.textEl.append(t);
    this._caret(this.current.textEl);
    scrollChat();
  }

  startText() {
    const p = document.createElement('div');
    p.className = 'ctext';
    this.root.appendChild(p);
    this.current = { kind: 'text', el: p, textEl: p };
    this._caret(p);
    scrollChat();
  }

  appendText(t) {
    if (this.current?.kind !== 'text') return;
    this.caret?.remove();
    this.current.textEl.append(t);
    this._caret(this.current.textEl);
    scrollChat();
  }

  startTool(index, toolName) {
    const line = document.createElement('div');
    line.className = 'tool-line';
    line.dataset.status = 'running';
    const label = toolName === 'write_model' ? 'Write' : toolName === 'edit_model' ? 'Edit' : toolName;
    line.innerHTML = `<span class="t-name">${label}</span><span>·</span><span class="t-status">running</span>`;
    this.root.appendChild(line);
    this.toolLines.set(index, line);
    this.current = { kind: 'tool', el: line };
    this._removeCaret();
    scrollChat();
  }

  setToolStatus(index, status) {
    const line = this.toolLines.get(index);
    if (!line) return;
    line.dataset.status = status;
    line.querySelector('.t-status').textContent = status;
  }

  endBlock() {
    this._removeCaret();
    this.current = null;
  }

  finish() {
    this._removeCaret();
    // auto-collapse thinking blocks a beat after the message completes
    setTimeout(() => {
      this.root.querySelectorAll('.think').forEach((t) => t.classList.add('collapsed'));
    }, 900);
  }
}

// ----------------------------------------------------------------------------
// code panel (live diff display)
// ----------------------------------------------------------------------------
const codePanel = {
  visible: false,
  show() {
    els.codePanel.classList.remove('hidden');
    this.visible = true;
  },
  hide() {
    els.codePanel.classList.add('hidden');
    this.visible = false;
  },
  setLive(on) {
    els.cpDot.classList.toggle('live', on);
    els.cpTitle.innerHTML = on ? 'EDITING&nbsp; MODEL.JS' : 'MODEL.JS';
  },
  /** stream raw text lines (during generation) */
  stream(lines, cls) {
    this.show();
    els.cpBody.innerHTML = '';
    const slice = lines.slice(-(this.expandedNow() ? 400 : 7));
    for (const l of slice) {
      const span = document.createElement('span');
      span.className = `ln ${cls}`;
      span.style.animation = 'none';
      span.textContent = (cls === 'add' ? '+ ' : cls === 'del' ? '- ' : '  ') + l;
      els.cpBody.appendChild(span);
    }
    els.cpBody.scrollTop = els.cpBody.scrollHeight;
  },
  /** render a computed diff, animated line by line */
  renderDiff(diff) {
    this.show();
    els.cpBody.innerHTML = '';
    const interesting = windowDiff(diff, this.expandedNow() ? 1e9 : 9);
    interesting.forEach((d, i) => {
      const span = document.createElement('span');
      span.className = `ln ${d.type === 'add' ? 'add' : d.type === 'del' ? 'del' : 'ctx'}`;
      span.style.animationDelay = `${Math.min(i * 45, 900)}ms`;
      span.textContent = (d.type === 'add' ? '+ ' : d.type === 'del' ? '- ' : '  ') + d.text;
      els.cpBody.appendChild(span);
    });
  },
  renderFull() {
    this.show();
    els.cpBody.innerHTML = '';
    for (const l of state.code.split('\n')) {
      const span = document.createElement('span');
      span.className = 'ln plain';
      span.style.animation = 'none';
      span.textContent = '  ' + l;
      els.cpBody.appendChild(span);
    }
  },
  expandedNow() {
    return els.codePanel.classList.contains('expanded');
  },
};

els.cpHead.addEventListener('click', () => {
  els.codePanel.classList.toggle('expanded');
  els.cpExpand.textContent = codePanel.expandedNow() ? 'click to collapse' : 'click to expand';
  if (codePanel.expandedNow() && lastDiff) codePanel.renderDiff(lastDiff);
  else if (codePanel.expandedNow()) codePanel.renderFull();
});

// --- line diff (LCS) ---------------------------------------------------------
function diffLines(oldText, newText) {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  const n = a.length, m = b.length;
  // LCS table (files are small)
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: 'same', text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: 'del', text: a[i] }); i++; }
    else { out.push({ type: 'add', text: b[j] }); j++; }
  }
  while (i < n) out.push({ type: 'del', text: a[i++] });
  while (j < m) out.push({ type: 'add', text: b[j++] });
  return out;
}

/** keep changed lines (+1 line of context), capped */
function windowDiff(diff, cap) {
  const keep = new Set();
  diff.forEach((d, i) => {
    if (d.type !== 'same') { keep.add(i - 1); keep.add(i); keep.add(i + 1); }
  });
  const out = [];
  for (let i = 0; i < diff.length && out.length < cap; i++) {
    if (keep.has(i)) out.push(diff[i]);
  }
  return out.length ? out : diff.slice(0, Math.min(cap, diff.length));
}

let lastDiff = null;

// ----------------------------------------------------------------------------
// model build + params + parts
// ----------------------------------------------------------------------------
function rebuild({ frame = false } = {}) {
  const result = buildModel(state.code, state.overrides);
  if (!result.error) {
    viewport.setParts(result.parts);
    state.params = result.params;
    renderParams();
    renderPartsMenu();
    if (result.title) setTitle(result.title);
    if (frame) viewport.frame();
  }
  els.codeEditor.value = state.code;
  els.modelStats.textContent = `${state.code.split('\n').length} lines · ${result.parts.length} parts`;
  return result;
}

function pushHistory(prev) {
  state.history.push(prev);
  if (state.history.length > 80) state.history.shift();
  state.future.length = 0;
  syncUndoButtons();
}

function syncUndoButtons() {
  $('t-undo').disabled = state.history.length === 0;
  $('t-redo').disabled = state.future.length === 0;
}

function renderParams() {
  const n = state.params.length;
  els.paramsTab.childNodes[0].textContent = `${n} PARAMS`;
  els.paramsTab.classList.toggle('has-params', n > 0);
  els.paramList.innerHTML = n
    ? ''
    : '<div class="param-empty">No params yet — they appear when the model registers <span>param()</span> values.</div>';
  for (const p of state.params) {
    const row = document.createElement('div');
    row.className = 'param-row';
    const head = document.createElement('div');
    head.className = 'param-head';
    head.innerHTML = `<span class="param-name">${p.name}</span><span class="param-val">${fmt(p.current)}</span>`;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = p.min;
    input.max = p.max;
    input.step = p.step;
    input.value = p.current;
    const paint = () => {
      const pct = ((input.value - p.min) / (p.max - p.min)) * 100;
      input.style.setProperty('--fill', `${pct}%`);
    };
    paint();
    input.addEventListener('input', () => {
      state.overrides[p.name] = parseFloat(input.value);
      head.querySelector('.param-val').textContent = fmt(parseFloat(input.value));
      paint();
      requestAnimationFrame(() => rebuild());
    });
    row.append(head, input);
    els.paramList.appendChild(row);
  }
}
const fmt = (v) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.round(v * 100) / 100);

function renderPartsMenu() {
  const info = viewport.partsInfo();
  els.partsMenu.innerHTML = info.length ? '' : '<div class="dd-empty">no parts yet</div>';
  for (const p of info) {
    const btn = document.createElement('button');
    btn.innerHTML = `<span class="part-row${p.visible ? '' : ' off'}">
      <i class="part-swatch" style="background:${p.color}"></i>
      <span class="part-name">${p.name}</span>
      <span class="part-eye">${p.visible ? '👁' : '–'}</span></span>`;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      viewport.setPartVisible(p.name, !p.visible);
      renderPartsMenu();
    });
    els.partsMenu.appendChild(btn);
  }
}

// ----------------------------------------------------------------------------
// tool execution
// ----------------------------------------------------------------------------
const CODE_ECHO_CAP = 8000;
const echoCode = () =>
  state.code.length > CODE_ECHO_CAP ? state.code.slice(0, CODE_ECHO_CAP) + '\n/* …truncated… */' : state.code;

function summarizeBuild(result) {
  if (result.error) {
    return {
      is_error: true,
      content:
        `model.js threw: ${result.error.message}\n` +
        `The new code was kept — fix it with edit_model.\n\nCurrent model.js:\n${echoCode()}`,
    };
  }
  if (result.parts.length === 0) {
    return {
      is_error: true,
      content:
        'The code ran, but no parts were added to the assembly — nothing is visible. ' +
        'Call add(part, { name, color }) for every part you want rendered.',
    };
  }
  const names = result.parts.map((p) => p.name).join(', ');
  return {
    content: `OK — ${result.parts.length} part(s) in the assembly: ${names}. ${result.params.length} param(s) registered.${csgAvailable() ? '' : ' (note: CSG unavailable in this browser — avoid union/subtract/intersect)'}`,
  };
}

async function executeTool(block) {
  const input = block.input || {};
  if (block.name === 'write_model') {
    if (typeof input.code !== 'string') return { is_error: true, content: 'write_model requires a code string.' };
    pushHistory(state.code);
    const old = state.code;
    state.code = input.code;
    if (input.title) setTitle(input.title);
    const result = rebuild({ frame: true });
    lastDiff = diffLines(old, state.code);
    codePanel.renderDiff(lastDiff);
    state.manualDirty = false;
    await wait(450); // let the build land visually
    return summarizeBuild(result);
  }

  if (block.name === 'edit_model') {
    const { old_str: oldStr, new_str: newStr, replace_all: all } = input;
    if (typeof oldStr !== 'string' || typeof newStr !== 'string') {
      return { is_error: true, content: 'edit_model requires old_str and new_str strings.' };
    }
    const count = oldStr.length ? state.code.split(oldStr).length - 1 : 0;
    if (count === 0) {
      return {
        is_error: true,
        content: `old_str was not found in model.js. Match it exactly, including whitespace.\n\nCurrent model.js:\n${echoCode()}`,
      };
    }
    if (count > 1 && !all) {
      return { is_error: true, content: `old_str appears ${count} times — make it unique or pass replace_all: true.` };
    }
    pushHistory(state.code);
    const old = state.code;
    state.code = all ? state.code.split(oldStr).join(newStr) : state.code.replace(oldStr, newStr);
    const result = rebuild();
    lastDiff = diffLines(old, state.code);
    codePanel.renderDiff(lastDiff);
    state.manualDirty = false;
    await wait(450);
    return summarizeBuild(result);
  }

  return { is_error: true, content: `Unknown tool: ${block.name}` };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ----------------------------------------------------------------------------
// streaming — SSE parse of /api/generate
// ----------------------------------------------------------------------------
class ApiError extends Error {
  constructor(message, code, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** best-effort extraction of a string field's value from partial JSON */
function partialField(partial, field) {
  const key = `"${field}"`;
  let i = partial.indexOf(key);
  if (i < 0) return null;
  i = partial.indexOf(':', i + key.length);
  if (i < 0) return null;
  let j = i + 1;
  while (j < partial.length && /\s/.test(partial[j])) j++;
  if (partial[j] !== '"') return null;
  j++;
  let out = '';
  let complete = false;
  for (; j < partial.length; j++) {
    const c = partial[j];
    if (c === '\\') {
      const n = partial[j + 1];
      if (n === undefined) break;
      if (n === 'n') out += '\n';
      else if (n === 't') out += '\t';
      else if (n === '"') out += '"';
      else if (n === '\\') out += '\\';
      else if (n === 'r') out += '';
      else if (n === 'u') {
        const hex = partial.slice(j + 2, j + 6);
        if (hex.length === 4) { out += String.fromCharCode(parseInt(hex, 16)); j += 4; }
        else break;
      } else out += n;
      j++;
    } else if (c === '"') { complete = true; break; }
    else out += c;
  }
  return { value: out, complete };
}

/** live preview of streaming tool input in the code panel */
function liveToolPreview(toolName, partialJson) {
  codePanel.setLive(true);
  if (toolName === 'write_model') {
    const code = partialField(partialJson, 'code');
    if (code && code.value) codePanel.stream(code.value.split('\n'), 'add');
  } else if (toolName === 'edit_model') {
    const oldS = partialField(partialJson, 'old_str');
    const newS = partialField(partialJson, 'new_str');
    if (newS && newS.value) {
      els.cpBody.innerHTML = '';
      codePanel.show();
      const dels = (oldS?.value || '').split('\n').slice(-4);
      const adds = newS.value.split('\n').slice(-6);
      for (const l of dels) appendLn('del', '- ' + l);
      for (const l of adds) appendLn('add', '+ ' + l);
      els.cpBody.scrollTop = els.cpBody.scrollHeight;
    } else if (oldS && oldS.value) {
      els.cpBody.innerHTML = '';
      codePanel.show();
      for (const l of oldS.value.split('\n').slice(-7)) appendLn('del', '- ' + l);
    }
  }
  function appendLn(cls, text) {
    const span = document.createElement('span');
    span.className = `ln ${cls}`;
    span.style.animation = 'none';
    span.textContent = text;
    els.cpBody.appendChild(span);
  }
}

async function streamMessage(messages, cm) {
  const headers = { 'content-type': 'application/json' };
  const localKey = localStorage.getItem('vibecad_key');
  if (localKey) headers['x-vibecad-key'] = localKey;

  const res = await fetch('/api/generate', {
    method: 'POST',
    headers,
    body: JSON.stringify({ messages }),
  });

  if (!res.ok) {
    let detail = null;
    try { detail = await res.json(); } catch { /* ignore */ }
    const msg = detail?.error?.message || `API error (HTTP ${res.status})`;
    throw new ApiError(msg, detail?.error?.code || detail?.error?.type, res.status);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const blocks = [];
  let stopReason = null;

  const handleEvent = (ev) => {
    switch (ev.type) {
      case 'content_block_start': {
        const b = ev.content_block;
        if (b.type === 'thinking') {
          blocks[ev.index] = { type: 'thinking', thinking: b.thinking || '', signature: '' };
          cm.startThinking();
          if (b.thinking) cm.appendThinking(b.thinking);
        } else if (b.type === 'redacted_thinking') {
          blocks[ev.index] = { type: 'redacted_thinking', data: b.data };
        } else if (b.type === 'text') {
          blocks[ev.index] = { type: 'text', text: b.text || '' };
          cm.startText();
          if (b.text) cm.appendText(b.text);
        } else if (b.type === 'tool_use') {
          blocks[ev.index] = { type: 'tool_use', id: b.id, name: b.name, _json: '' };
          cm.startTool(ev.index, b.name);
          codePanel.setLive(true);
          codePanel.show();
          els.cpBody.innerHTML = '';
        }
        break;
      }
      case 'content_block_delta': {
        const blk = blocks[ev.index];
        if (!blk) break;
        const d = ev.delta;
        if (d.type === 'thinking_delta') { blk.thinking += d.thinking; cm.appendThinking(d.thinking); }
        else if (d.type === 'text_delta') { blk.text += d.text; cm.appendText(d.text); }
        else if (d.type === 'signature_delta') { blk.signature = (blk.signature || '') + d.signature; }
        else if (d.type === 'input_json_delta') {
          blk._json += d.partial_json;
          liveToolPreview(blk.name, blk._json);
        }
        break;
      }
      case 'content_block_stop': {
        const blk = blocks[ev.index];
        if (blk?.type === 'tool_use') {
          try { blk.input = blk._json ? JSON.parse(blk._json) : {}; }
          catch { blk.input = {}; }
          delete blk._json;
        }
        cm.endBlock();
        break;
      }
      case 'message_delta':
        if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
        break;
      case 'error':
        throw new ApiError(ev.error?.message || 'stream error', ev.error?.type);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = frame
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('');
      if (!data) continue;
      handleEvent(JSON.parse(data));
    }
  }

  // strip stream-only fields, drop holes
  const content = blocks.filter(Boolean).map((b) => {
    if (b.type === 'thinking') return { type: 'thinking', thinking: b.thinking, signature: b.signature };
    if (b.type === 'redacted_thinking') return { type: 'redacted_thinking', data: b.data };
    if (b.type === 'text') return { type: 'text', text: b.text };
    if (b.type === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input || {} };
    return b;
  });

  return { content, stopReason };
}

// ----------------------------------------------------------------------------
// the agent loop
// ----------------------------------------------------------------------------
const MAX_TURNS = 24;

async function runAgent(userContent, displayText, sketchUrl) {
  if (state.working) return;
  setWorking(true);
  addUserMessage(displayText, sketchUrl);
  state.messages.push({ role: 'user', content: userContent });

  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const cm = new ClaudeMessage();
      let result;
      try {
        result = await streamMessage(state.messages, cm);
      } catch (e) {
        cm.finish();
        throw e;
      }
      state.messages.push({ role: 'assistant', content: result.content });
      cm.finish();
      codePanel.setLive(false);

      if (result.stopReason !== 'tool_use') break;

      const toolBlocks = result.content
        .map((b, i) => ({ b, i: result.content.indexOf(b) }))
        .filter(({ b }) => b.type === 'tool_use');

      const toolResults = [];
      for (const { b } of toolBlocks) {
        // tool line indexes were keyed by stream block index; find by order instead
        const lineIndex = [...cm.toolLines.keys()][toolResults.length];
        const r = await executeTool(b);
        cm.setToolStatus(lineIndex, r.is_error ? 'error' : 'done');
        toolResults.push({
          type: 'tool_result',
          tool_use_id: b.id,
          content: r.content,
          ...(r.is_error ? { is_error: true } : {}),
        });
      }
      state.messages.push({ role: 'user', content: toolResults });
    }
  } catch (e) {
    if (e instanceof ApiError && (e.code === 'no_key' || e.status === 401)) {
      // roll back the failed turn so a retry is clean
      state.messages.pop();
      addSystemNote('No API key configured — add one to talk to Claude.');
      openKeyModal();
    } else {
      addSystemNote(`Something went wrong: ${e.message}`);
      console.error(e);
    }
  }
  setWorking(false);
  if (viewport.meshes.size) viewport.frame();
}

function buildUserContent(text) {
  let t = text;
  if (state.manualDirty && state.code.trim()) {
    t += `\n\n(note: I edited model.js by hand since your last change — current contents:)\n${echoCode()}`;
    state.manualDirty = false;
  }
  return t;
}

// ----------------------------------------------------------------------------
// landing interactions
// ----------------------------------------------------------------------------
let inputMode = 'type';
document.querySelectorAll('.seg-btn').forEach((btn) =>
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    inputMode = btn.dataset.input;
    els.typeWrap.classList.toggle('hidden', inputMode !== 'type');
    els.sketchWrap.classList.toggle('hidden', inputMode !== 'sketch');
    if (inputMode === 'type') els.promptInput.focus();
  })
);

// sketch pads (landing + editor share the same behavior)
function makeSketchpad(canvas) {
  const ctx = canvas.getContext('2d');
  const reset = () => {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.strokeStyle = '#1b1914';
    ctx.lineWidth = 4;
  };
  reset();
  let drawing = false;
  let used = false;
  const pos = (e) => {
    const r = canvas.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * canvas.width, ((e.clientY - r.top) / r.height) * canvas.height];
  };
  canvas.addEventListener('pointerdown', (e) => {
    drawing = true;
    used = true;
    try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
    ctx.beginPath();
    ctx.moveTo(...pos(e));
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    ctx.lineTo(...pos(e));
    ctx.stroke();
  });
  canvas.addEventListener('pointerup', () => (drawing = false));
  return {
    clear() { reset(); used = false; },
    used: () => used,
    dataUrl: () => canvas.toDataURL('image/png'),
  };
}

const landingPad = makeSketchpad(els.sketchPad);
els.sketchClear.addEventListener('click', () => landingPad.clear());

/** [image, text] content for the API from a sketch data URL */
function sketchContent(dataUrl, text) {
  return [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: dataUrl.split(',')[1] } },
    { type: 'text', text },
  ];
}

function riff() {
  if (inputMode === 'sketch' && landingPad.used()) {
    const dataUrl = landingPad.dataUrl();
    const note = els.sketchNote.value.trim() || 'Model the object in this sketch.';
    showView('editor');
    setTimeout(() => runAgent(sketchContent(dataUrl, note), note, dataUrl), 420);
  } else {
    const text = els.promptInput.value.trim();
    if (!text) { els.promptInput.focus(); return; }
    showView('editor');
    setTimeout(() => runAgent(buildUserContent(text), text), 420);
  }
}
els.riffBtn.addEventListener('click', riff);
els.promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); riff(); }
});
els.blankBtn.addEventListener('click', () => showView('editor'));

// ----------------------------------------------------------------------------
// editor interactions
// ----------------------------------------------------------------------------
let pendingSketch = null; // data URL attached to the next chat message

function clearSketchChip() {
  pendingSketch = null;
  els.sketchChip.classList.add('hidden');
}

const editorPad = makeSketchpad(els.editorSketchPad);
els.editorSketchBtn.addEventListener('click', () => els.sketchModal.showModal());
els.editorSketchClear.addEventListener('click', () => editorPad.clear());
els.sketchModal.addEventListener('close', () => {
  if (els.sketchModal.returnValue !== 'attach') return;
  if (!editorPad.used()) { toast('draw something first'); return; }
  pendingSketch = editorPad.dataUrl();
  els.sketchChipImg.src = pendingSketch;
  els.sketchChip.classList.remove('hidden');
});
els.sketchChipRemove.addEventListener('click', clearSketchChip);

els.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = els.chatInput.value.trim();
  if ((!text && !pendingSketch) || state.working) return;
  els.chatInput.value = '';
  if (pendingSketch) {
    const display = text || 'Work this sketch into the model.';
    const dataUrl = pendingSketch;
    clearSketchChip();
    runAgent(sketchContent(dataUrl, buildUserContent(display)), display, dataUrl);
  } else {
    runAgent(buildUserContent(text), text);
  }
});
els.chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    els.chatForm.requestSubmit();
  }
});

// tabs
document.querySelectorAll('.tab').forEach((tab) =>
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('active', p.id === `pane-${tab.dataset.tab}`));
    if (tab.dataset.tab === 'model') els.codeEditor.value = state.code;
  })
);

els.runCodeBtn.addEventListener('click', () => {
  pushHistory(state.code);
  state.code = els.codeEditor.value;
  state.manualDirty = true;
  const r = rebuild({ frame: true });
  if (r.error) toast(`✗ ${r.error.message}`);
  else toast(`✓ rebuilt — ${r.parts.length} parts`);
});

// dropdowns
document.querySelectorAll('.dd').forEach((dd) => {
  dd.querySelector('.dd-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    document.querySelectorAll('.dd').forEach((o) => o !== dd && o.classList.remove('open'));
    dd.classList.toggle('open');
    if (dd.id === 'partsDD') renderPartsMenu();
  });
});
document.addEventListener('click', () => document.querySelectorAll('.dd').forEach((d) => d.classList.remove('open')));

// render mode
document.querySelectorAll('#modeDD [data-mode]').forEach((btn) =>
  btn.addEventListener('click', () => {
    viewport.setMode(btn.dataset.mode);
    els.modeLabel.textContent = btn.textContent;
    $('t-wire').classList.toggle('on', btn.dataset.mode === 'wire');
    $('t-xray').classList.toggle('on', btn.dataset.mode === 'xray');
  })
);

// topbar buttons
$('codeBtn').addEventListener('click', () => {
  if (codePanel.visible) codePanel.hide();
  else {
    if (lastDiff) codePanel.renderDiff(lastDiff);
    else codePanel.renderFull();
  }
});
$('importBtn').addEventListener('click', () => els.importFile.click());
els.importFile.addEventListener('change', async () => {
  const file = els.importFile.files[0];
  if (!file) return;
  viewport.importSTL(await file.arrayBuffer(), file.name);
  toast(`imported ${file.name}`);
  els.importFile.value = '';
});
// --- AD2 (AdvDupe2) export ----------------------------------------------------
/** World-space triangles + surface info per visible part, for the prop packer. */
function collectPartsForAD2() {
  const parts = [];
  const round = (v) => Math.round(v * 100) / 100;
  for (const [name, mesh] of viewport.meshes) {
    if (!mesh.visible) continue;
    const m = mesh.material;

    let color = [Math.round(m.color.r * 255), Math.round(m.color.g * 255), Math.round(m.color.b * 255)];
    if (m.map?.image?.getContext) {
      // textured part — average the texture for the prop color
      const one = document.createElement('canvas');
      one.width = one.height = 1;
      const ctx = one.getContext('2d');
      ctx.drawImage(m.map.image, 0, 0, 1, 1);
      const px = ctx.getImageData(0, 0, 1, 1).data;
      color = [px[0], px[1], px[2]];
    }

    const pos = mesh.geometry.attributes.position;
    const index = mesh.geometry.index;
    const vert = (i) => [round(pos.getX(i)), round(pos.getY(i)), round(pos.getZ(i))];
    const triangles = [];
    if (index) {
      for (let i = 0; i + 2 < index.count; i += 3) {
        triangles.push([vert(index.getX(i)), vert(index.getX(i + 1)), vert(index.getX(i + 2))]);
      }
    } else {
      for (let i = 0; i + 2 < pos.count; i += 3) {
        triangles.push([vert(i), vert(i + 1), vert(i + 2)]);
      }
    }
    if (!triangles.length) continue;

    parts.push({
      name,
      color,
      alpha: m.userData.baseOpacity ?? 1,
      material: m.userData.gmodName || null,
      triangles,
    });
  }
  return parts;
}

async function exportAD2() {
  const parts = collectPartsForAD2();
  if (!parts.length) return toast('nothing to export yet');
  toast('packing props…');
  try {
    const res = await fetch('/api/export/ad2', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: state.title,
        parts,
        options: {
          scale: parseFloat($('ad2Scale').value) || 8,
          voxelSize: parseInt($('ad2Detail').value) || 12,
          maxProps: parseInt($('ad2MaxProps').value) || 4000,
          zOffset: parseFloat($('ad2ZOffset').value),
          fillInterior: $('ad2Fill').checked,
          weld: $('ad2Weld').checked,
        },
      }),
    });
    const out = await res.json();
    if (!res.ok) throw new Error(out?.error?.message || `export failed (HTTP ${res.status})`);

    const propsNote = `${out.props.toLocaleString()} props${out.truncated ? ' (hit the prop cap)' : ''}`;
    if (out.saved) {
      toast(`AD2 saved — ${propsNote}`);
      addSystemNote(`Exported ${propsNote} → ${out.filePath} — in game: AdvDupe2 › vibecad folder.`);
    } else {
      const bytes = Uint8Array.from(atob(out.base64), (c) => c.charCodeAt(0));
      downloadBlob(new Blob([bytes], { type: 'text/plain' }), out.fileName);
      toast(`AD2 downloaded — ${propsNote}`);
      addSystemNote(`GMod isn't mounted, so the dupe downloaded instead (${propsNote}). Drop it in garrysmod/data/advdupe2/.`);
    }
  } catch (e) {
    toast(`AD2 export failed: ${e.message}`);
  }
}

els.ad2Modal.addEventListener('close', () => {
  if (els.ad2Modal.returnValue === 'go') exportAD2();
});

document.querySelectorAll('#exportDD [data-export]').forEach((btn) =>
  btn.addEventListener('click', () => {
    const slug = state.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'model';
    if (btn.dataset.export === 'ad2') {
      if (!viewport.meshes.size) return toast('nothing to export yet');
      $('ad2Dest').textContent = state.gmod?.mounted
        ? ' straight into your game (data/advdupe2/vibecad)'
        : ' (GMod not mounted — it will download instead)';
      els.ad2Modal.showModal();
    } else if (btn.dataset.export === 'glb') {
      if (!viewport.meshes.size) return toast('nothing to export yet');
      viewport.exportGLB(`${slug}.glb`).then(
        () => toast('GLB saved — drop it into a game engine'),
        (e) => { console.error(e); toast('GLB export failed'); }
      );
    } else if (btn.dataset.export === 'stl') {
      if (!viewport.meshes.size) return toast('nothing to export yet');
      viewport.exportSTL(`${slug}.stl`);
      toast('STL saved — send it to the printer');
    } else if (btn.dataset.export === 'code') {
      downloadBlob(new Blob([state.code], { type: 'text/javascript' }), `${slug}.model.js`);
    } else if (btn.dataset.export === 'png') {
      viewport.snapshotPNG(`${slug}.png`);
    }
  })
);
$('shareBtn').addEventListener('click', async () => {
  if (!state.code.trim()) return toast('nothing to share yet');
  const payload = btoa(unescape(encodeURIComponent(JSON.stringify({ t: state.title, c: state.code }))));
  const url = `${location.origin}${location.pathname}#m=${payload}`;
  try {
    await navigator.clipboard.writeText(url);
    toast('share link copied');
  } catch {
    prompt('Share link:', url);
  }
});
$('keyBtn').addEventListener('click', openKeyModal);

// toolbar
$('t-undo').addEventListener('click', () => {
  if (!state.history.length) return;
  state.future.push(state.code);
  state.code = state.history.pop();
  state.manualDirty = true;
  rebuild();
  syncUndoButtons();
});
$('t-redo').addEventListener('click', () => {
  if (!state.future.length) return;
  state.history.push(state.code);
  state.code = state.future.pop();
  state.manualDirty = true;
  rebuild();
  syncUndoButtons();
});
$('t-frame').addEventListener('click', () => viewport.frame());
$('t-zin').addEventListener('click', () => viewport.zoom(0.78));
$('t-zout').addEventListener('click', () => viewport.zoom(1.28));
$('t-wire').addEventListener('click', function () {
  const on = !this.classList.contains('on');
  this.classList.toggle('on', on);
  $('t-xray').classList.remove('on');
  viewport.setMode(on ? 'wire' : 'live');
  els.modeLabel.textContent = on ? 'WIRE' : 'LIVE';
});
$('t-xray').addEventListener('click', function () {
  const on = !this.classList.contains('on');
  this.classList.toggle('on', on);
  $('t-wire').classList.remove('on');
  viewport.setMode(on ? 'xray' : 'live');
  els.modeLabel.textContent = on ? 'XRAY' : 'LIVE';
});
$('t-shadow').classList.add('on');
$('t-shadow').addEventListener('click', function () {
  const on = !this.classList.contains('on');
  this.classList.toggle('on', on);
  viewport.setShadows(on);
});
let spinWhileWorking = true;
$('t-spin').addEventListener('click', function () {
  this.classList.toggle('on');
  viewport.autoRotate = this.classList.contains('on');
  spinWhileWorking = !this.classList.contains('on');
});
syncUndoButtons();

// ----------------------------------------------------------------------------
// GMod materials
// ----------------------------------------------------------------------------
// async gmodTex() loads repaint shared canvases — nudge the GPU copies + swatches
window.addEventListener('vibecad:texload', () => {
  viewport.refreshTextures();
  renderPartsMenu();
});

async function refreshGmod() {
  try {
    const status = await (await fetch('/api/gmod')).json();
    state.gmod = status;
    els.gmodDot.classList.toggle('on', Boolean(status.mounted));
    if (status.mounted) {
      const { materials } = await (await fetch('/api/gmod/materials')).json();
      setGmodCatalog({ mounted: true, names: new Set(materials.map((m) => m.name)) });
    } else {
      setGmodCatalog({ mounted: false, names: new Set() });
    }
    return status;
  } catch {
    return null;
  }
}

function renderGmodStatus(s) {
  if (!s) {
    els.gmodStatusLine.innerHTML = '<b class="bad">Server unreachable</b>';
  } else if (s.mounted) {
    els.gmodStatusLine.innerHTML =
      `<b class="ok">Mounted ✓</b>&nbsp; ${s.materials} textures from <span style="font-family:var(--mono);font-size:12px">${s.dir}</span> (${s.source})`;
  } else {
    els.gmodStatusLine.innerHTML = `<b class="bad">Not mounted</b> — ${s.error || "no Garry's Mod install found"}`;
  }
}

els.gmodBtn.addEventListener('click', async () => {
  const s = state.gmod || (await refreshGmod());
  els.gmodDirInput.value = s?.source === 'manual' ? s.dir || '' : '';
  renderGmodStatus(s);
  els.gmodModal.showModal();
});

els.gmodModal.addEventListener('close', async () => {
  const action = els.gmodModal.returnValue;
  if (action !== 'save' && action !== 'detect') return;
  const dir = action === 'detect' ? '' : els.gmodDirInput.value.trim();
  try {
    const res = await fetch('/api/gmod', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dir }),
    });
    const status = await res.json();
    state.gmod = status;
    els.gmodDot.classList.toggle('on', Boolean(status.mounted));
    await refreshGmod();
    toast(status.mounted
      ? `GMod mounted — ${status.materials} textures for Claude`
      : `GMod not mounted: ${status.error || 'no install found'}`);
  } catch (e) {
    toast(`GMod config failed: ${e.message}`);
  }
});

// ----------------------------------------------------------------------------
// key modal + boot
// ----------------------------------------------------------------------------
function openKeyModal() {
  els.keyInput.value = localStorage.getItem('vibecad_key') || '';
  els.keyModal.showModal();
}
els.keyModal.addEventListener('close', () => {
  if (els.keyModal.returnValue === 'save') {
    const k = els.keyInput.value.trim();
    if (k) {
      localStorage.setItem('vibecad_key', k);
      toast('key saved to this browser');
    }
  } else if (els.keyModal.returnValue === 'demo') {
    startDemo();
  }
});

async function startDemo() {
  showView('editor');
  const { runDemo } = await import('./demo.js');
  runDemo({
    ClaudeMessage,
    addUserMessage,
    executeTool,
    setWorking,
    codePanel,
    liveToolPreview,
    state,
    viewport,
  });
}

// debug handle
window.vibecad = { state, viewport };

async function boot() {
  try {
    const health = await (await fetch('/api/health')).json();
    state.serverHasKey = health.hasKey;
  } catch { /* server will complain later */ }

  refreshGmod(); // non-blocking — fills the catalog + status dot when it lands

  // shared model in the hash?
  const m = location.hash.match(/#m=(.+)/);
  if (m) {
    try {
      const { t, c } = JSON.parse(decodeURIComponent(escape(atob(m[1]))));
      state.code = c || '';
      setTitle(t);
      showView('editor');
      rebuild({ frame: true });
      toast('opened shared model');
      return;
    } catch { /* fall through to landing */ }
  }

  if (new URLSearchParams(location.search).has('demo')) {
    startDemo();
    return;
  }

  els.promptInput.focus();
}
boot();
