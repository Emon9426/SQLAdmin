/**
 * 结果面板 Webview 纯函数层（零 vscode 依赖）：整页 HTML 生成 + 内联脚本（虚拟滚动网格）。
 * 分层约定同 objectBrowserHtml.ts：动态数据仅经 S / SUMMARY 注入（</script 已转义）；
 * `const vscode = acquireVsCodeApi();` 必须独立成行——jsdom 测试以字符串替换桩掉它。
 *
 * 虚拟滚动（F2-04）：固定行高 26px，仅渲染可视窗口 + 上下 spacer 撑起滚动条，10 万行 DOM 恒定。
 * 分批取数：滚动触底或「继续获取」按钮 → fetchMore 消息 → 扩展侧 OFFSET/FETCH 续批 → append 消息追加。
 * 排序/筛选在已加载行上客户端计算（computeView）；排序/筛选激活时不自动续批（触底≠数据尾），手动按钮仍可用。
 */
import { QueryResult, ChangesetSummary } from '../driver/types';

export interface GridCell { v: string; state: 'normal' | 'mod' | 'err'; isNull: boolean }
export interface GridRow { key: string; isNew: boolean; deleted: boolean; cells: GridCell[]; selected: boolean }
export interface PanelState {
  title: string;
  editable: boolean;
  readOnlyReason?: string;
  columns: { name: string; dataType: string; numeric: boolean }[];
  rows: GridRow[];
  nullText: string;
  truncated: boolean;
  /** 已加载至 maxLoadedRows 上限：停止续批，引导导出 */
  limitReached: boolean;
  /** 滚动触底自动续批（sqladmin.results.autoFetchMore） */
  autoFetch: boolean;
  totalRows: number;
  durationMs: number;
  dbmsOutput: string[];
  scriptLog: string[];
  changesCount: number;
  lastError?: string;
}

export const nullishSentinel = '__SQLADMIN_NULL__';

/** 单元格文本上限：超长 CLOB/VARCHAR 截断显示（全量经导出获取） */
export const MAX_CELL_CHARS = 2000;
/** BLOB 十六进制预览字节数上限 */
export const MAX_BLOB_HEX_BYTES = 256;

export function stringify(v: unknown): string {
  if (v === null || v === undefined) { return nullishSentinel; }
  if (v instanceof Date) {
    const p = (x: number) => String(x).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())} ${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}`;
  }
  // BLOB / RAW（fetchAsBuffer 取回）：hex 预览 + 总字节数标注
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(v)) {
    if (v.length === 0) { return '(空 BLOB)'; }
    const head = v.subarray(0, MAX_BLOB_HEX_BYTES).toString('hex').toUpperCase();
    return v.length > MAX_BLOB_HEX_BYTES ? `${head}…(BLOB 共 ${v.length} 字节)` : `${head}(BLOB ${v.length} 字节)`;
  }
  // 未覆盖的复杂类型（如 BFILE 对象）：给出类型名而非 "[object Object]"
  if (typeof v === 'object') { return `(${(v as object).constructor?.name ?? 'LOB'} 类型)`; }
  const s = String(v);
  if (s.length > MAX_CELL_CHARS) { return `${s.slice(0, MAX_CELL_CHARS)}…(共 ${s.length} 字符)`; }
  return s;
}

/**
 * QueryResult 行 → GridRow（首屏与续批共用）。
 * originals 与 rows 同序；vals 为原始值字符串化（含 __ROWID__ 于 [0]，供编辑还原/undoCell）。
 * key：可编辑结果用 ROWID，否则按 r-<startIndex+i> 续接编号。
 */
export function toGridRows(res: QueryResult, startIndex: number): { rows: GridRow[]; originals: Array<{ key: string; vals: string[] }> } {
  const rowIdCol = res.editable?.rowIdColumn;
  const rowIdIdx = rowIdCol ? (res.columns ?? []).findIndex((c) => c.name === rowIdCol) : -1;
  const rows: GridRow[] = [];
  const originals: Array<{ key: string; vals: string[] }> = [];
  (res.rows ?? []).forEach((raw, i) => {
    const r = raw as unknown[];
    const key = String(rowIdIdx >= 0 ? r[rowIdIdx] : `r-${startIndex + i}`);
    originals.push({ key, vals: r.map((v) => stringify(v)) });
    rows.push({
      key,
      isNew: false,
      deleted: false,
      selected: false,
      cells: r.filter((_, ci) => ci !== rowIdIdx).map((v) => ({ v: stringify(v), state: 'normal' as const, isNull: v === null || v === undefined })),
    });
  });
  return { rows, originals };
}

export function buildResultsHtml(s: PanelState, summary: ChangesetSummary): string {
  const stateLiteral = JSON.stringify(s).replace(/<\/script/gi, '<\\/script');
  const summaryLiteral = JSON.stringify(summary);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  body { font-family: var(--vscode-font-family); font-size: 12.5px; color: var(--vscode-editor-foreground); padding: 0; margin: 0; }
  .tabs { display: flex; gap: 2px; padding: 4px 8px 0; background: var(--vscode-panel-background); border-bottom: 1px solid var(--vscode-panel-border); }
  .tab { padding: 4px 12px; cursor: pointer; color: var(--vscode-descriptionForeground); border-radius: 4px 4px 0 0; }
  .tab.active { color: var(--vscode-panelTitle-activeForeground); border-bottom:  2px solid var(--vscode-panelTitle-activeBorder); }
  .toolbar { display: flex; align-items: center; gap: 6px; padding: 5px 10px; flex-wrap: wrap; background: var(--vscode-panel-background); border-bottom: 1px solid var(--vscode-panel-border); }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 3px; padding: 3px 12px; cursor: pointer; font-size: 12px; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.warn { background: var(--vscode-inputValidation-warningBackground, #9a6700); color: #fff; }
  button:disabled { opacity: 0.4; cursor: not-allowed; }
  button.commit-hl:not(:disabled) { box-shadow: 0 0 0 1px var(--vscode-focusBorder), 0 0 8px var(--vscode-button-background); }
  button.linkbtn { padding: 1px 8px; font-size: 11px; border-radius: 8px; }
  input.filter { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px; padding: 2px 8px; width: 180px; }
  .grid-wrap { overflow: auto; max-height: 60vh; }
  table { border-collapse: collapse; width: 100%; font-family: var(--vscode-editor-font-family); font-size: 12px; table-layout: fixed; }
  th { position: sticky; top: 0; background: var(--vscode-editorGroupHeader-tabsBackground); color: var(--vscode-foreground); text-align: left; padding: 4px 8px; border: 1px solid var(--vscode-panel-border); cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  td { padding: 3px 8px; border: 1px solid var(--vscode-panel-border); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: default; }
  tr { height: 26px; }
  tr.spacer td { border: none; padding: 0; }
  tr.new td { background: color-mix(in srgb, var(--vscode-testing-iconPassed) 18%, transparent); }
  tr.deleted td { background: color-mix(in srgb, var(--vscode-testing-iconFailed) 20%, transparent); text-decoration: line-through; opacity: 0.75; }
  td.mod { background: color-mix(in srgb, var(--vscode-editorGutter.modifiedBackground, #e2b93d) 35%, transparent); }
  td.err { background: color-mix(in srgb, var(--vscode-testing-iconFailed) 35%, transparent); }
  td.null { color: var(--vscode-descriptionForeground); font-style: italic; }
  tr.sel td { background: color-mix(in srgb, var(--vscode-list-activeSelectionBackground) 70%, transparent); }
  td input { width: 100%; height: 18px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-focusBorder); font: inherit; }
  .footer { display: flex; gap: 16px; padding: 4px 10px; color: var(--vscode-descriptionForeground); font-size: 11.5px; flex-wrap: wrap; align-items: center; }
  .pre { white-space: pre-wrap; font-family: var(--vscode-editor-font-family); padding: 8px 12px; margin: 0; }
  .badge { background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); border-radius: 9px; padding: 0 8px; font-size: 11px; }
  .errbar { background: color-mix(in srgb, var(--vscode-inputValidation-errorBackground, #5a1d1d) 80%, transparent); padding: 4px 10px; color: var(--vscode-errorForeground); }
</style></head>
<body>
<div class="tabs" id="tabs"></div>
<div id="view"></div>
<script>
const S = ${stateLiteral};
const SUMMARY = ${summaryLiteral};
const vscode = acquireVsCodeApi();
let sortCol = -1, sortDesc = false, filterText = '';
let view = 'grid';
let pendingFetch = false;   // fetchMore 防重入：扩展侧 append 回包（成功/失败均回）时复位
let editing = null;         // { inp, key, colIdx, initial }
const ROW_H = 26, OVERSCAN = 8;
let viewRows = [];          // computeView() 缓存：filter+sort 后的已加载行
function esc(t){return String(t).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;')}
function attrSel(t){return String(t).replace(/\\\\/g,'\\\\\\\\').replace(/"/g,'\\\\"')}
function changed(){ return S.changesCount > 0; }
function post(t, extra){ vscode.postMessage(Object.assign({ type: t }, extra||{})); }
function computeView(){
  let rows = S.rows.filter(r => !filterText || r.cells.some(c => c.v && c.v.toLowerCase().includes(filterText.toLowerCase())));
  if (sortCol >= 0) {
    rows = rows.slice().sort((a,b)=>{
      const x=a.cells[sortCol].v, y=b.cells[sortCol].v;
      const n=S.columns[sortCol].numeric? (parseFloat(x)||0)-(parseFloat(y)||0) : x.localeCompare(y);
      return sortDesc?-n:n;
    });
  }
  return rows;
}
function visibleRange(total, scrollTop, viewportH){
  if (total <= 0) { return { start: 0, end: 0 }; }
  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const count = Math.ceil(viewportH / ROW_H) + OVERSCAN * 2;
  return { start, end: Math.min(total, start + count) };
}
function rowHtml(r){
  let h = '<tr data-key="'+esc(r.key)+'" class="'+(r.isNew?'new ':'')+(r.deleted?'deleted ':'')+(r.selected?'sel ':'')+'" onclick="toggleSel(\\''+esc(r.key)+'\\')">';
  h += '<td>'+(r.deleted?'✕':(r.selected?'▸':''))+'</td>';
  r.cells.forEach((c, ci) => {
    const cls = [c.state==='mod'?'mod':'', c.isNull?'null':''].join(' ');
    h += '<td class="'+cls+'" data-key="'+esc(r.key)+'" data-col="'+ci+'" ondblclick="editCell(this,\\''+esc(r.key)+'\\','+ci+')" title="'+esc(c.v)+'">'+esc(c.isNull?S.nullText:c.v)+'</td>';
  });
  h += '</tr>';
  return h;
}
function spacerHtml(px){
  return '<tr class="spacer" style="height:'+px+'px"><td colspan="'+(S.columns.length+1)+'"></td></tr>';
}
function toolbarHtml(){
  const btn = (label, msg, cls, extra) =>
    '<button ' + (extra||'') + ' class="'+cls+'" onclick="post(\\''+msg+'\\')">'+label+'</button>';
  let h = '<div class="toolbar">';
  h += '<input class="filter" placeholder="筛选已加载行…" value="'+esc(filterText)+'" oninput="onFilter(this.value)">';
  h += '<span style="flex:1"></span>';
  if (S.editable) {
    h += btn('＋ 行', 'addRow', 'secondary');
    h += btn('－ 删行', 'deleteRows', 'secondary', 'id="btnDel"');
    h += btn('⌫ 撤销单元格', 'undoCell', 'secondary');
    h += '<button class="secondary" onclick="post(\\'preview\\')">👁 预览更改' + (changed() ? ' <span class="badge">'+S.changesCount+'</span>' : '') + '</button>';
    h += '<button id="btnCommit" class="commit-hl" ' + (changed()?'':'disabled') + ' onclick="post(\\'commit\\')">✓ 提交' + (changed() ? ' ('+S.changesCount+')' : '') + '</button>';
    h += '<button id="btnRollback" class="warn" ' + (changed()?'':'disabled') + ' onclick="post(\\'rollbackConfirm\\')">↩ 回滚</button>';
  } else if (S.readOnlyReason) {
    h += '<span style="color:var(--vscode-descriptionForeground)">🔒 ' + esc(S.readOnlyReason) + '</span>';
  }
  h += btn('⬇ 导出', 'export', 'secondary');
  h += '</div>';
  return h;
}
function updateErrbar(){
  const eb = document.getElementById('errbar');
  if (!eb) { return; }
  if (S.lastError) { eb.style.display = ''; eb.textContent = '✗ ' + S.lastError; }
  else { eb.style.display = 'none'; }
}
function footerHtml(){
  let trunc = '';
  if (S.limitReached) {
    trunc = '（已达加载上限，导出“全部行”可获取全量）';
  } else if (S.truncated) {
    trunc = '（已截断）<button class="linkbtn" onclick="fetchMoreManual()">'+(pendingFetch?'获取中…':'⬇ 继续获取')+'</button>';
  }
  const dirty = S.changesCount>0 ? ' · <b>更改 '+S.changesCount+'（改'+SUMMARY.updates+' 增'+SUMMARY.inserts+' 删'+SUMMARY.deletes+'）</b>' : '';
  return '<span>行 '+viewRows.length+' / 已加载 '+S.rows.length+(S.totalRows>S.rows.length?' / 共 '+S.totalRows:'')+trunc+'</span><span>'+S.durationMs+' ms</span>'+(dirty?'<span>'+dirty+'</span>':'');
}
function updateFooter(){
  const f = document.getElementById('grid-footer');
  if (f) { f.innerHTML = footerHtml(); }
}
function gridShellHtml(){
  let h = toolbarHtml();
  h += '<div class="errbar" id="errbar" style="display:none"></div>';
  h += '<div class="grid-wrap" id="grid-wrap"><table><thead id="grid-head"><tr><th style="width:28px"></th>';
  S.columns.forEach((c, i) => {
    h += '<th style="width:'+Math.floor(92/S.columns.length)+'%" title="'+esc(c.dataType)+'" onclick="sortBy('+i+')">'+esc(c.name)+(sortCol===i?(sortDesc?' ▼':' ▲'):'')+'</th>';
  });
  h += '</tr></thead><tbody id="grid-body"></tbody></table></div>';
  h += '<div class="footer" id="grid-footer">'+footerHtml()+'</div>';
  return h;
}
function render(){
  document.getElementById('tabs').innerHTML = [
    '<span class="tab '+(view==='grid'?'active':'')+'" onclick="setView(\\'grid\\')">结果集</span>',
    '<span class="tab '+(view==='script'?'active':'')+'" onclick="setView(\\'script\\')">脚本输出</span>',
    '<span class="tab '+(view==='out'?'active':'')+'" onclick="setView(\\'out\\')">DBMS_OUTPUT</span>',
  ].join('');
  const v = document.getElementById('view');
  if (view === 'grid') {
    v.innerHTML = gridShellHtml();
    viewRows = computeView();
    const wrap = document.getElementById('grid-wrap');
    if (wrap) { wrap.addEventListener('scroll', onScroll, { passive: true }); }
    renderRows();
    updateErrbar();
    // 首次同步渲染时 clientHeight 可能为 0（未布局），布局完成后补一帧
    requestAnimationFrame(() => { if (view === 'grid') { renderRows(); } });
  } else if (view === 'script') { v.innerHTML = '<pre class="pre">' + esc(S.scriptLog.join('\\n') || '(无脚本输出)') + '</pre>'; }
  else { v.innerHTML = '<pre class="pre">' + esc(S.dbmsOutput.join('\\n') || '(无输出)') + '</pre>'; }
}
function setView(x){ view = x; render(); }
function onScroll(){ renderRows(); }
function renderRows(){
  const tb = document.getElementById('grid-body');
  if (!tb) { return; }
  const wrap = document.getElementById('grid-wrap');
  const st = wrap ? wrap.scrollTop : 0;
  const vh = wrap ? (wrap.clientHeight || 400) : 400;
  const range = visibleRange(viewRows.length, st, vh);
  let h = '';
  if (range.start > 0) { h += spacerHtml(range.start * ROW_H); }
  for (let i = range.start; i < range.end; i++) { h += rowHtml(viewRows[i]); }
  if (viewRows.length - range.end > 0) { h += spacerHtml((viewRows.length - range.end) * ROW_H); }
  tb.innerHTML = h;
  restoreEditing(range.start, range.end);
  maybeFetchMore();
}
function maybeFetchMore(){
  if (!S.truncated || S.limitReached || pendingFetch || !S.autoFetch) { return; }
  if (filterText || sortCol >= 0) { return; }
  const wrap = document.getElementById('grid-wrap');
  if (!wrap) { return; }
  const remaining = viewRows.length * ROW_H - (wrap.scrollTop + wrap.clientHeight);
  if (remaining < wrap.clientHeight * 2) { fetchMoreManual(); }
}
function fetchMoreManual(){
  if (pendingFetch || !S.truncated || S.limitReached) { return; }
  pendingFetch = true;
  post('fetchMore');
  updateFooter();
}
function updateSortArrows(){
  document.querySelectorAll('#grid-head th').forEach((th, idx) => {
    if (idx === 0) { return; }
    const col = S.columns[idx - 1];
    if (col) { th.textContent = col.name + (sortCol === idx - 1 ? (sortDesc ? ' ▼' : ' ▲') : ''); }
  });
}
function sortBy(i){
  if (sortCol === i) { sortDesc = !sortDesc; } else { sortCol = i; sortDesc = false; }
  updateSortArrows();
  viewRows = computeView();
  const wrap = document.getElementById('grid-wrap');
  if (wrap) { wrap.scrollTop = 0; }
  renderRows();
}
function onFilter(val){
  filterText = val;
  viewRows = computeView();
  const wrap = document.getElementById('grid-wrap');
  if (wrap) { wrap.scrollTop = 0; }
  renderRows();
  updateFooter();
}
function toggleSel(key){
  const r = S.rows.find(x => x.key === key);
  if (r) { r.selected = !r.selected; renderRows(); }
}
document.addEventListener('click', e => { if (editing && (!editing.inp || !editing.inp.contains(e.target))) { applyEdit(false); } }, true);
function editCell(td, key, colIdx){
  if (!S.editable) { return; }
  // 二进制列（BLOB/RAW，hex 预览展示）不可编辑——编辑 hex 文本无意义且无法写回
  if (/blob|bfile|raw/i.test(S.columns[colIdx]?.dataType || '')) { return; }
  if (editing) { applyEdit(false); }
  const row = S.rows.find(r => r.key === key);
  if (!row || row.isNew || row.deleted) { return; }
  editing = { inp: null, key, colIdx, initial: row.cells[colIdx].isNull ? 'NULL' : row.cells[colIdx].v };
  remountEditor(td);
}
function remountEditor(td){
  const inp = document.createElement('input');
  inp.value = editing.inp ? editing.inp.value : editing.initial;
  td.textContent = '';
  td.appendChild(inp);
  const cur = editing;
  editing = { inp, key: cur.key, colIdx: cur.colIdx, initial: cur.initial };
  bindEditorKeys(inp);
  inp.focus(); inp.select();
}
function bindEditorKeys(inp){
  inp.onkeydown = (e) => {
    if (e.key === 'Enter') { applyEdit(true); }
    if (e.key === 'Escape') { applyEdit(false); }
  };
}
function restoreEditing(start, end){
  if (!editing) { return; }
  const vi = viewRows.findIndex((r) => r.key === editing.key);
  if (vi < start || vi >= end) { applyEdit(false); return; }
  const td = document.querySelector('td[data-key="'+attrSel(editing.key)+'"][data-col="'+editing.colIdx+'"]');
  if (td) { remountEditor(td); }
}
function applyEdit(confirm){
  if (!editing) { return; }
  const { inp, key, colIdx } = editing;
  const val = inp ? inp.value : '';
  editing = null;
  renderRows();
  if (!confirm) { return; }
  const col = S.columns[colIdx];
  if (!col) { return; }
  const isNull = /^null$/i.test(val.trim());
  if (!isNull && col.numeric && val.trim() !== '' && isNaN(Number(val.trim()))) {
    vscode.postMessage({ type: 'cellEditError', key, colIdx, message: '类型错误：'+col.name+' 为 '+col.dataType+'，输入“'+val+'”不是数字' });
    return;
  }
  vscode.postMessage({ type: 'cellEdit', key, colIdx, value: isNull ? null : (col.numeric ? Number(val.trim()) : val) });
}
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'state') {
    const wrap = document.getElementById('grid-wrap');
    const st = wrap ? wrap.scrollTop : 0;
    Object.assign(S, m.state);
    viewRows = computeView();
    render();
    const wrap2 = document.getElementById('grid-wrap');
    if (wrap2) { wrap2.scrollTop = st; }
  } else if (m.type === 'append') {
    pendingFetch = false;
    if (m.error) { S.lastError = m.error; }
    (m.rows || []).forEach((r) => S.rows.push(r));
    S.truncated = !!m.truncated;
    S.limitReached = !!m.limitReached;
    viewRows = computeView();
    if (view === 'grid') { renderRows(); updateFooter(); updateErrbar(); }
  }
});
render();
</script>
</body></html>`;
}
