/**
 * 对象浏览器 WebviewView HTML 生成（纯函数，零 vscode 依赖）。
 * 布局对齐 PL/SQL Developer：工具栏（新建窗口六类下拉 + 执行/提交/回滚/断开/刷新）→
 * 连接选择 → Schema 下拉 + 类型过滤下拉 + 搜索框 → 两级对象树（类型→对象，
 * 默认折叠、按需加载；登录前为连接列表）。
 * 全部为视图内原生控件（select/input/button），严禁回退到 VS Code QuickPick。
 */
import { BrowserState, visibleGroups } from './objectBrowserState';
import { NEW_WINDOW_OPTIONS } from './windowKinds';

export function buildObjectBrowserHtml(state: BrowserState, nonce: string): string {
  const init = JSON.stringify(state).replace(/</g, '\\u003c');
  const winOptions = NEW_WINDOW_OPTIONS.map((o) => `<option value="${o.kind}">${o.label}</option>`).join('');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
<style>
  body { font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); padding: 6px 8px; margin: 0; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 2px; margin-bottom: 6px; }
  .toolbar select#newwin-sel { flex: 1.4; min-width: 90px; }
  .toolbar button { flex: 1; min-width: 44px; padding: 2px 4px; font-size: 11px; cursor: pointer; border: 1px solid transparent; background: transparent; color: var(--vscode-foreground); }
  .toolbar button:hover:not(:disabled) { background: var(--vscode-list-hoverBackground); }
  .toolbar button:disabled { opacity: .4; cursor: default; }
  .toolbar button.commit { color: var(--vscode-testing-iconPassed, #73c991); }
  .toolbar button.rollback { color: var(--vscode-testing-iconFailed, #f14c4c); }
  select, input[type=text] {
    font-size: 11px; padding: 2px 4px; font-family: inherit;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent); outline: none;
  }
  select:focus, input:focus { border-color: var(--vscode-focusBorder); }
  .filters { display: flex; gap: 4px; margin-bottom: 6px; }
  .filters select#schema-sel { flex: 1.2; min-width: 0; }
  .filters select#type-sel { flex: 1; min-width: 0; }
  .filters input { flex: 1.4; min-width: 0; }
  .connrow { display: flex; gap: 4px; margin-bottom: 6px; }
  .connrow select { flex: 1; min-width: 0; }
  .connrow button { padding: 2px 8px; font-size: 11px; cursor: pointer; border: 1px solid var(--vscode-panel-border); background: transparent; color: var(--vscode-foreground); }
  .connrow button#conn-edit, .connrow button#conn-new { padding: 2px 6px; }
  /* 登录前连接列表：PL/SQL Developer 未登录会话列表风格（平铺行 + 状态点 + 行内动作） */
  .conn-list-bar { margin-bottom: 6px; }
  .conn-list-bar button { width: 100%; padding: 3px; font-size: 11px; cursor: pointer; background: transparent; color: var(--vscode-foreground); border: 1px dashed var(--vscode-panel-border); }
  .conn-list-bar button:hover { border-color: var(--vscode-focusBorder); }
  .conn-item { display: flex; align-items: center; gap: 6px; padding: 4px 2px; cursor: pointer; border-radius: 2px; }
  .conn-item:hover { background: var(--vscode-list-hoverBackground); }
  .conn-item.act { background: var(--vscode-list-inactiveSelectionBackground, rgba(128,128,128,.14)); }
  .conn-item .dot { font-size: 10px; color: var(--vscode-descriptionForeground); }
  .conn-item .dot.on { color: var(--vscode-testing-iconPassed, #73c991); }
  .conn-item .cmain { flex: 1; min-width: 0; }
  .conn-item .cname { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .conn-item .cdetail { font-size: 10px; color: var(--vscode-descriptionForeground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .conn-item .cacts { display: inline-flex; gap: 2px; }
  .conn-item .cacts button { padding: 1px 5px; font-size: 10px; cursor: pointer; border: 1px solid var(--vscode-panel-border); background: transparent; color: var(--vscode-foreground); }
  .group { margin-bottom: 1px; }
  .group > .ghead { display: flex; align-items: center; gap: 4px; padding: 2px 4px; cursor: pointer; border-radius: 2px; }
  .group > .ghead:hover { background: var(--vscode-list-hoverBackground); }
  .ghead .caret { width: 12px; display: inline-block; color: var(--vscode-descriptionForeground); }
  .ghead .cnt { color: var(--vscode-descriptionForeground); font-size: 10px; margin-left: auto; }
  .obj { display: flex; align-items: center; padding: 1px 4px 1px 22px; cursor: pointer; border-radius: 2px; }
  .obj:hover { background: var(--vscode-list-hoverBackground); }
  .obj .nm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .obj .tag { font-size: 9px; color: var(--vscode-descriptionForeground); margin-left: auto; padding-left: 6px; }
  .empty { color: var(--vscode-descriptionForeground); padding: 8px 4px; }
  .busy { color: var(--vscode-descriptionForeground); padding: 4px; }
</style></head>
<body>
<div class="toolbar">
  <select id="newwin-sel" title="新建窗口（PL/SQL Developer 六类）"><option value="">新建窗口…</option>${winOptions}</select>
  <button id="tb-run" title="执行当前语句/缓冲（Ctrl+Enter，作用于聚焦的 SQL 窗口或 .sql 文件）">执行</button>
  <button id="tb-commit" class="commit" title="提交活动连接的未提交更改（Ctrl+Alt+C）">提交</button>
  <button id="tb-rollback" class="rollback" title="回滚活动连接的未提交更改（Ctrl+Alt+R）">回滚</button>
  <button id="tb-disconnect" title="断开活动连接（未提交更改默认回滚）">断开</button>
  <button id="tb-refresh" title="刷新（对象列表与 Schema）">⟳</button>
</div>
<div class="connrow">
  <select id="conn-sel" title="连接（选择未连接的连接将登录）"></select>
  <button id="conn-btn" title="连接 / 断开当前连接">连接</button>
  <button id="conn-edit" title="在主页面编辑当前连接">✎</button>
  <button id="conn-new" title="新建连接（主页面表单）">＋</button>
</div>
<div class="filters">
  <select id="schema-sel" title="浏览 Schema（仅影响浏览，不改会话）"></select>
  <select id="type-sel" title="对象类型过滤"><option value="all">All objects</option></select>
  <input type="text" id="search" placeholder="搜索对象名…">
</div>
<div id="tree"></div>
<div id="note" class="empty"></div>

<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const S = ${init};
const expanded = new Set();
const LABELS = {
  TABLE: 'Tables', VIEW: 'Views', 'MATERIALIZED VIEW': 'Materialized views', SEQUENCE: 'Sequences',
  PROCEDURE: 'Procedures', FUNCTION: 'Functions', PACKAGE: 'Packages', 'PACKAGE BODY': 'Package bodies',
  TRIGGER: 'Triggers', SYNONYM: 'Synonyms', TYPE: 'Types', 'TYPE BODY': 'Type bodies',
  INDEX: 'Indexes', JOB: 'Jobs', 'DB LINK': 'DB links',
};
const TYPES = ['FUNCTION','PROCEDURE','PACKAGE','PACKAGE BODY','TYPE','TYPE BODY','TRIGGER','TABLE','INDEX','VIEW','MATERIALIZED VIEW','SEQUENCE','SYNONYM'];

function el(tag, attrs, text) {
  const n = document.createElement(tag);
  for (const k in attrs || {}) { n.setAttribute(k, attrs[k]); }
  if (text !== undefined) { n.textContent = text; }
  return n;
}
function isLoaded(t) { return (S.loadedTypes || []).indexOf(t) >= 0; }
function render() {
  // 工具栏按钮状态（提交/回滚仅在有未提交更改时可用，F3-09；执行/断开需已连接）
  const activeConn = S.connections.find((c) => c.id === S.activeConnectionId && c.connected);
  const commit = document.getElementById('tb-commit');
  const rollback = document.getElementById('tb-rollback');
  commit.textContent = S.pendingChanges > 0 ? '提交(' + S.pendingChanges + ')' : '提交';
  rollback.textContent = S.pendingChanges > 0 ? '回滚(' + S.pendingChanges + ')' : '回滚';
  commit.disabled = rollback.disabled = !(activeConn && S.pendingChanges > 0);
  document.getElementById('tb-run').disabled = !activeConn;
  document.getElementById('tb-disconnect').disabled = !activeConn;

  const connSel = document.getElementById('conn-sel');
  connSel.innerHTML = '';
  if (S.connections.length === 0) {
    connSel.appendChild(el('option', { value: '' }, '（无已保存连接）'));
  }
  for (const c of S.connections) {
    connSel.appendChild(el('option', { value: c.id }, c.name + (c.connected ? '  ●' : '')));
  }
  connSel.value = S.activeConnectionId || (S.connections[0] && S.connections[0].id) || '';
  const active = S.connections.find((c) => c.id === S.activeConnectionId && c.connected);
  const connBtn = document.getElementById('conn-btn');
  connBtn.textContent = active ? '断开' : '连接';
  connBtn.disabled = !connSel.value;

  const schemaSel = document.getElementById('schema-sel');
  schemaSel.innerHTML = '';
  if (!active) {
    schemaSel.appendChild(el('option', { value: '' }, '未连接'));
    schemaSel.disabled = true;
  } else {
    schemaSel.disabled = false;
    for (const s of (S.schemas.length ? S.schemas : [active.schema])) {
      schemaSel.appendChild(el('option', { value: s }, s));
    }
    schemaSel.value = active.schema;
  }
  const typeSel = document.getElementById('type-sel');
  if (typeSel.options.length <= 1) {
    for (const t of ['FUNCTION','PROCEDURE','PACKAGE','PACKAGE BODY','TYPE','TYPE BODY','TRIGGER','TABLE','INDEX','VIEW','MATERIALIZED VIEW','SEQUENCE','SYNONYM']) {
      const o = el('option', { value: t });
      o.textContent = t === 'FUNCTION' ? 'Functions' : t === 'PROCEDURE' ? 'Procedures' : t === 'PACKAGE' ? 'Packages' : t === 'PACKAGE BODY' ? 'Package bodies'
        : t === 'TYPE' ? 'Types' : t === 'TYPE BODY' ? 'Type bodies' : t === 'TRIGGER' ? 'Triggers' : t === 'TABLE' ? 'Tables'
        : t === 'INDEX' ? 'Indexes' : t === 'VIEW' ? 'Views' : t === 'MATERIALIZED VIEW' ? 'Materialized views'
        : t === 'SEQUENCE' ? 'Sequences' : 'Synonyms';
      typeSel.appendChild(o);
    }
  }
  typeSel.value = S.typeFilter;

  const tree = document.getElementById('tree');
  const note = document.getElementById('note');
  tree.innerHTML = ''; note.textContent = '';
  if (!active) { renderConnList(); return; } // 登录前：连接列表（信息 + 行内 连接/编辑/删除）
  // 登录后：两级对象树（类型 → 对象），默认折叠、按需加载（展开未加载类型时触发 loadType）
  const stext = (S.searchText || '').trim().toLowerCase();
  const groups = visible(S);
  if (groups.length === 0) { note.textContent = S.searchText ? '无匹配对象' : '（无对象）'; return; }
  for (const g of groups) {
    // 搜索态：命中的组自动展开（输入即见结果）；否则按用户手动展开
    const open = expanded.has(g.type) || (!!stext && g.objects.length > 0);
    const gd = el('div', { class: 'group' });
    const head = el('div', { class: 'ghead' });
    head.appendChild(el('span', { class: 'caret' }, open ? '▾' : '▸'));
    head.appendChild(el('span', {}, LABELS[g.type] || g.type));
    head.appendChild(el('span', { class: 'cnt' }, isLoaded(g.type) ? String(g.objects.length) : '⋯'));
    head.addEventListener('click', () => {
      if (expanded.has(g.type)) {
        expanded.delete(g.type);
      } else {
        expanded.add(g.type);
        if (!isLoaded(g.type)) { vscode.postMessage({ kind: 'loadType', type: g.type }); } // 按需加载
      }
      render();
    });
    gd.appendChild(head);
    if (open && isLoaded(g.type)) {
      for (const o of g.objects) {
        const row = el('div', { class: 'obj', title: o.schema + '.' + o.name + ' (' + o.type + ')\\n点击：' + (o.type === 'TABLE' ? '查看表数据' : '查看 DDL') });
        row.appendChild(el('span', { class: 'nm' }, o.name));
        row.appendChild(el('span', { class: 'tag' }, o.type === 'TABLE' ? '表' : ''));
        row.addEventListener('click', () => vscode.postMessage({ kind: 'openObject', connectionId: S.activeConnectionId, ref: o }));
        gd.appendChild(row);
      }
    }
    tree.appendChild(gd);
  }
}
/** 登录前：全部已保存连接的平铺列表（PL/SQL Developer 未登录会话列表风格） */
function renderConnList() {
  const tree = document.getElementById('tree');
  const note = document.getElementById('note');
  const list = el('div', { class: 'conn-list' });
  const bar = el('div', { class: 'conn-list-bar' });
  const nb = el('button', { id: 'btn-newconn', title: '新建连接（主页面表单）' }, '＋ 新建连接');
  nb.addEventListener('click', () => vscode.postMessage({ kind: 'newConnection' }));
  bar.appendChild(nb);
  list.appendChild(bar);
  if (!S.connections.length) { note.textContent = '尚未保存连接——点击「＋ 新建连接」创建'; }
  for (const c of S.connections) {
    const item = el('div', { class: 'conn-item' + (c.id === S.activeConnectionId ? ' act' : ''), title: '点击登录：' + c.name });
    item.appendChild(el('span', { class: 'dot ' + (c.connected ? 'on' : 'off') }, c.connected ? '●' : '○'));
    const main = el('div', { class: 'cmain' });
    main.appendChild(el('div', { class: 'cname' }, c.name + (c.readOnly ? ' 🔒' : '')));
    main.appendChild(el('div', { class: 'cdetail' }, (c.detail || '') + ' · ' + c.type));
    const acts = el('span', { class: 'cacts' });
    const mk = (label, title, kind) => {
      const b = el('button', { class: 'ca', title: title }, label);
      b.addEventListener('click', (ev) => { ev.stopPropagation(); vscode.postMessage({ kind: kind, connId: c.id }); });
      return b;
    };
    acts.appendChild(mk(c.connected ? '断开' : '连接', c.connected ? '断开该连接' : '登录该连接', c.connected ? 'disconnect' : 'connect'));
    acts.appendChild(mk('编辑', '在主页面编辑连接', 'editConnection'));
    acts.appendChild(mk('删除', '删除连接（确认后生效）', 'removeConnection'));
    item.appendChild(main);
    item.appendChild(acts);
    item.addEventListener('click', () => { if (!c.connected) { vscode.postMessage({ kind: 'connect', connId: c.id }); } });
    list.appendChild(item);
  }
  tree.appendChild(list);
}
function visible(S) {
  const text = (S.searchText || '').trim().toLowerCase();
  const types = S.typeFilter === 'all' ? TYPES : [S.typeFilter];
  const out = [];
  for (const t of types) {
    const refs = (S.objects || {})[t] || [];
    const hits = text ? refs.filter((r) => r.name.toLowerCase().includes(text)) : refs;
    if (hits.length > 0 || (!text && S.typeFilter === 'all')) { out.push({ type: t, label: t, objects: hits }); }
  }
  return out;
}
document.getElementById('tb-refresh').addEventListener('click', () => vscode.postMessage({ kind: 'refresh' }));
document.getElementById('newwin-sel').addEventListener('change', (e) => {
  const v = e.target.value;
  if (v) { vscode.postMessage({ kind: 'newWindow', window: v }); e.target.value = ''; }
});
document.getElementById('tb-run').addEventListener('click', () => vscode.postMessage({ kind: 'runStatement' }));
document.getElementById('tb-commit').addEventListener('click', () => vscode.postMessage({ kind: 'commit' }));
document.getElementById('tb-rollback').addEventListener('click', () => vscode.postMessage({ kind: 'rollback' }));
document.getElementById('tb-disconnect').addEventListener('click', () => {
  if (S.activeConnectionId) { vscode.postMessage({ kind: 'disconnect', connId: S.activeConnectionId }); }
});
document.getElementById('conn-sel').addEventListener('change', (e) => vscode.postMessage({ kind: 'activate', connId: e.target.value }));
document.getElementById('conn-btn').addEventListener('click', () => {
  const c = S.connections.find((x) => x.id === document.getElementById('conn-sel').value);
  if (!c) { return; }
  vscode.postMessage(c.connected ? { kind: 'disconnect', connId: c.id } : { kind: 'connect', connId: c.id });
});
document.getElementById('conn-edit').addEventListener('click', () => {
  const id = document.getElementById('conn-sel').value;
  if (id) { vscode.postMessage({ kind: 'editConnection', connId: id }); }
});
document.getElementById('conn-new').addEventListener('click', () => vscode.postMessage({ kind: 'newConnection' }));
document.getElementById('schema-sel').addEventListener('change', (e) => vscode.postMessage({ kind: 'setSchema', schema: e.target.value }));
document.getElementById('type-sel').addEventListener('change', (e) => {
  S.typeFilter = e.target.value;
  if (S.typeFilter !== 'all' && !isLoaded(S.typeFilter)) { vscode.postMessage({ kind: 'loadType', type: S.typeFilter }); }
  render();
});
document.getElementById('search').addEventListener('input', (e) => {
  S.searchText = e.target.value;
  // 搜索需要全库匹配：尚有未加载类型时触发一次全量加载（loadAll 幂等，已加载类型走缓存）
  if (S.searchText.trim() && (S.loadedTypes || []).length < TYPES.length) {
    vscode.postMessage({ kind: 'loadAll' });
  }
  render();
});
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.kind === 'state') {
    Object.assign(S, m.state);
    render();
  } else if (m.kind === 'busy') {
    document.getElementById('note').textContent = m.text || '加载中…';
  }
});
render();
</script>
</body></html>`;
}
