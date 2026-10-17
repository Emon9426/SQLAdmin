/**
 * 对象浏览器 WebviewView HTML 生成（纯函数，零 vscode 依赖）。
 * 布局对齐 PL/SQL Developer：工具栏（刷新 + 四类窗口入口）→ 连接选择 →
 * Schema 下拉 + 类型过滤下拉 + 搜索框 → 类型分组对象树。
 * 全部为视图内原生控件（select/input/button），严禁回退到 VS Code QuickPick。
 */
import { BrowserState, visibleGroups } from './objectBrowserState';

export function buildObjectBrowserHtml(state: BrowserState, nonce: string): string {
  const init = JSON.stringify(state).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
<style>
  body { font-family: var(--vscode-font-family); font-size: 12px; color: var(--vscode-foreground); padding: 6px 8px; margin: 0; }
  .toolbar { display: flex; gap: 2px; margin-bottom: 6px; }
  .toolbar button { flex: 1; padding: 3px 2px; font-size: 11px; cursor: pointer; border: 1px solid transparent; background: transparent; color: var(--vscode-foreground); }
  .toolbar button:hover { background: var(--vscode-list-hoverBackground); }
  .toolbar button .ico { display: block; font-size: 13px; line-height: 1.2; }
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
  <button id="tb-refresh" title="刷新对象列表"><span class="ico">⟳</span>刷新</button>
  <button id="tb-sql" title="新建 SQL 窗口（Ctrl+Enter 执行语句）"><span class="ico">▤</span>SQL</button>
  <button id="tb-test" title="新建 Test 窗口（运行 PL/SQL 块 + 绑定变量）"><span class="ico">▷</span>Test</button>
  <button id="tb-explain" title="新建执行计划窗口（EXPLAIN PLAN）"><span class="ico">≣</span>计划</button>
  <button id="tb-program" title="新建程序窗口（编译 PL/SQL 单元，错误标红）"><span class="ico">✎</span>程序</button>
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
let firstRender = true;

function el(tag, attrs, text) {
  const n = document.createElement(tag);
  for (const k in attrs || {}) { n.setAttribute(k, attrs[k]); }
  if (text !== undefined) { n.textContent = text; }
  return n;
}
function render() {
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
  if (firstRender) { for (const g of visible(S)) { if (g.objects.length) expanded.add(g.type); } firstRender = false; }
  const groups = visible(S);
  if (groups.length === 0) { note.textContent = S.searchText ? '无匹配对象' : '（无对象，点「刷新」加载）'; return; }
  for (const g of groups) {
    const gd = el('div', { class: 'group' });
    const head = el('div', { class: 'ghead' });
    head.appendChild(el('span', { class: 'caret' }, expanded.has(g.type) ? '▾' : '▸'));
    head.appendChild(el('span', {}, g.label));
    head.appendChild(el('span', { class: 'cnt' }, String(g.objects.length)));
    head.addEventListener('click', () => { expanded.has(g.type) ? expanded.delete(g.type) : expanded.add(g.type); render(); });
    gd.appendChild(head);
    if (expanded.has(g.type)) {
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
  const TYPES = ['FUNCTION','PROCEDURE','PACKAGE','PACKAGE BODY','TYPE','TYPE BODY','TRIGGER','TABLE','INDEX','VIEW','MATERIALIZED VIEW','SEQUENCE','SYNONYM'];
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
for (const [id, w] of [['tb-sql', 'sql'], ['tb-test', 'test'], ['tb-explain', 'explain'], ['tb-program', 'program']]) {
  document.getElementById(id).addEventListener('click', () => vscode.postMessage({ kind: 'newWindow', window: w }));
}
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
document.getElementById('type-sel').addEventListener('change', (e) => { S.typeFilter = e.target.value; render(); });
document.getElementById('search').addEventListener('input', (e) => { S.searchText = e.target.value; render(); });
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.kind === 'state') {
    Object.assign(S, m.state);
    firstRender = true;
    render();
  } else if (m.kind === 'busy') {
    document.getElementById('note').textContent = m.text || '加载中…';
  }
});
render();
</script>
</body></html>`;
}
