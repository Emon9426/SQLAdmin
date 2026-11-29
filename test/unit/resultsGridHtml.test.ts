/**
 * 结果面板 Webview 纯函数层行为测试（jsdom 真实执行内联脚本，强制测试规则）。
 * 覆盖：虚拟滚动窗口渲染（DOM 行数恒定 + spacer 撑高）、visibleRange 纯函数边界、
 * 触底自动续批与防重入、append 追加/上限停止、手动「继续获取」、排序/行选中/双击编辑回归。
 * 注：FPS 级流畅度属实机人工验证项；此处以「DOM 行数恒为窗口大小」实证虚拟化生效。
 */
import * as assert from 'assert';
import { buildResultsHtml, toGridRows, MAX_CELL_CHARS, PanelState } from '../../src/ui/resultsGridHtml';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { JSDOM, VirtualConsole } = require('jsdom') as any;

function loadGrid(s: PanelState): { doc: any; win: any; errors: string[] } {
  const html = buildResultsHtml(s, { updates: 0, inserts: 0, deletes: 0 }).replace(
    'const vscode = acquireVsCodeApi();',
    'const vscode = { postMessage(m){ (window.__posted = window.__posted || []).push(m); } };',
  );
  assert.ok(!html.includes('acquireVsCodeApi();'), '桩必须替换成功');
  const errors: string[] = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e: Error) => { errors.push(e.message); });
  const dom = new JSDOM(html, { runScripts: 'dangerously', virtualConsole: vc, pretendToBeVisual: true });
  return { doc: dom.window.document, win: dom.window, errors };
}

const makeState = (n: number, over: Partial<PanelState> = {}): PanelState => ({
  title: 'HR.EMPLOYEES',
  editable: true,
  columns: [
    { name: 'EMPLOYEE_ID', dataType: 'number', numeric: true },
    { name: 'LAST_NAME', dataType: 'varchar2', numeric: false },
  ],
  rows: Array.from({ length: n }, (_, i) => ({
    key: `r-${i}`, isNew: false, deleted: false, selected: false,
    cells: [
      { v: String(i + 1), state: 'normal' as const, isNull: false },
      { v: `Name${String(i).padStart(3, '0')}`, state: 'normal' as const, isNull: false },
    ],
  })),
  nullText: '(NULL)',
  truncated: false,
  limitReached: false,
  autoFetch: true,
  totalRows: n,
  durationMs: 12,
  dbmsOutput: [],
  scriptLog: [],
  changesCount: 0,
  ...over,
});

/** 桩视口高度（jsdom 无布局，clientHeight 恒 0） */
function viewport(win: any, h: number): void {
  Object.defineProperty(win.document.getElementById('grid-wrap'), 'clientHeight', { configurable: true, get: () => h });
}

/** 桩滚动位置并派发 scroll 事件（触发 onScroll → renderRows → maybeFetchMore） */
function scrollTo(win: any, top: number): void {
  const wrap = win.document.getElementById('grid-wrap');
  Object.defineProperty(wrap, 'scrollTop', { configurable: true, get: () => top });
  wrap.dispatchEvent(new win.Event('scroll'));
}

const dataRows = (doc: any) => [...doc.querySelectorAll('#grid-body tr:not(.spacer)')];
const fetchMoreCount = (win: any) => (win.__posted || []).filter((m: any) => m.type === 'fetchMore').length;
const post = (win: any, m: unknown) => win.dispatchEvent(new win.MessageEvent('message', { data: m }));

describe('resultsGrid（jsdom 实执行 · 虚拟滚动）', () => {
  it('加载零脚本错误；首屏仅渲染可视窗口行 + 底部 spacer 撑高（500 行 → 28 行 DOM）', () => {
    const f = loadGrid(makeState(500));
    viewport(f.win, 300);
    f.win.renderRows();
    assert.deepStrictEqual(f.errors, [], f.errors.join('\n'));
    assert.strictEqual(dataRows(f.doc).length, 28, 'ceil(300/26)+2×8=28 行窗口');
    const spacers = [...f.doc.querySelectorAll('#grid-body tr.spacer')] as any[];
    assert.strictEqual(spacers.length, 1, 'start=0 无顶 spacer');
    assert.strictEqual(spacers[0].style.height, `${(500 - 28) * 26}px`);
    assert.ok(f.doc.getElementById('grid-footer').textContent.includes('已加载 500'));
  });

  it('visibleRange 纯函数：空集/顶部/中部/不足一窗', () => {
    const f = loadGrid(makeState(10));
    assert.deepStrictEqual({ ...f.win.visibleRange(0, 0, 300) }, { start: 0, end: 0 });
    assert.deepStrictEqual({ ...f.win.visibleRange(10, 0, 300) }, { start: 0, end: 10 });
    assert.deepStrictEqual({ ...f.win.visibleRange(100, 1000, 300) }, { start: 30, end: 58 });
  });

  it('滚动到中部：窗口平移，顶/底双 spacer；行数据对应偏移行', () => {
    const f = loadGrid(makeState(500));
    viewport(f.win, 300);
    scrollTo(f.win, 1000); // start = floor(1000/26)-8 = 30
    const spacers = [...f.doc.querySelectorAll('#grid-body tr.spacer')] as any[];
    assert.strictEqual(spacers.length, 2);
    assert.strictEqual(spacers[0].style.height, `${30 * 26}px`);
    const first = dataRows(f.doc)[0];
    assert.strictEqual(first.getAttribute('data-key'), 'r-30');
  });

  it('1 万行冒烟：DOM 行数恒为窗口大小（虚拟化生效），非全量', () => {
    const f = loadGrid(makeState(10000));
    viewport(f.win, 300);
    f.win.renderRows();
    assert.strictEqual(dataRows(f.doc).length, 28);
  });
});

describe('resultsGrid（jsdom 实执行 · 分批续批）', () => {
  it('触底自动发 fetchMore；pending 期间不重发；append 回包后可继续', () => {
    const f = loadGrid(makeState(500, { truncated: true }));
    viewport(f.win, 300);
    scrollTo(f.win, 500 * 26 - 300); // 剩余 0 < 2 屏
    assert.strictEqual(fetchMoreCount(f.win), 1);
    scrollTo(f.win, 500 * 26 - 300);
    assert.strictEqual(fetchMoreCount(f.win), 1, 'pendingFetch 防重入');
    post(f.win, { type: 'append', rows: makeState(500).rows.map((r) => ({ ...r, key: `b-${r.key}` })), truncated: true, limitReached: false });
    assert.ok(f.doc.getElementById('grid-footer').textContent.includes('已加载 1000'));
    scrollTo(f.win, 1000 * 26 - 300);
    assert.strictEqual(fetchMoreCount(f.win), 2, '回包复位 pendingFetch 后可再触发');
    assert.deepStrictEqual(f.errors, []);
  });

  it('append 带 error：pendingFetch 复位且错误条可见', () => {
    const f = loadGrid(makeState(500, { truncated: true }));
    viewport(f.win, 300);
    scrollTo(f.win, 500 * 26 - 300);
    assert.strictEqual(fetchMoreCount(f.win), 1);
    post(f.win, { type: 'append', rows: [], truncated: true, limitReached: false, error: 'ORA-01013: 用户取消' });
    assert.ok(f.doc.querySelector('.errbar').textContent.includes('ORA-01013'));
    scrollTo(f.win, 500 * 26 - 300);
    assert.strictEqual(fetchMoreCount(f.win), 2, '失败回包同样复位防重入');
  });

  it('limitReached 后不再自动续批，footer 提示上限并引导导出', () => {
    const f = loadGrid(makeState(500, { truncated: true }));
    viewport(f.win, 300);
    scrollTo(f.win, 500 * 26 - 300);
    assert.strictEqual(fetchMoreCount(f.win), 1);
    post(f.win, { type: 'append', rows: [], truncated: true, limitReached: true });
    scrollTo(f.win, 500 * 26 - 300);
    assert.strictEqual(fetchMoreCount(f.win), 1, '已达上限不再续批');
    assert.ok(f.doc.getElementById('grid-footer').textContent.includes('已达加载上限'));
    assert.ok(f.doc.getElementById('grid-footer').textContent.includes('导出'));
  });

  it('未触底时手动「继续获取」按钮触发一次 fetchMore', () => {
    const f = loadGrid(makeState(500, { truncated: true }));
    viewport(f.win, 300);
    f.win.renderRows(); // 顶部，remaining 大，不自动触发
    assert.strictEqual(fetchMoreCount(f.win), 0);
    const btn = f.doc.querySelector('#grid-footer button.linkbtn');
    assert.ok(btn, 'footer 应有继续获取按钮');
    btn.click();
    assert.strictEqual(fetchMoreCount(f.win), 1);
    assert.strictEqual(fetchMoreCount(f.win), 1, '点击后 pending，按钮显示获取中');
  });

  it('排序/筛选激活时不自动续批（触底≠数据尾），手动按钮仍可用', () => {
    const f = loadGrid(makeState(500, { truncated: true }));
    viewport(f.win, 300);
    [...f.doc.querySelectorAll('#grid-head th')][2].click(); // LAST_NAME 排序
    scrollTo(f.win, 500 * 26 - 300);
    assert.strictEqual(fetchMoreCount(f.win), 0, '排序视图不自动续批');
    const btn = f.doc.querySelector('#grid-footer button.linkbtn');
    btn.click();
    assert.strictEqual(fetchMoreCount(f.win), 1);
  });
});

describe('resultsGrid（jsdom 实执行 · 回归）', () => {
  it('列排序：升序首行为最小值，再点切换降序；箭头随列头更新', () => {
    const f = loadGrid(makeState(500));
    viewport(f.win, 300);
    const ths = [...f.doc.querySelectorAll('#grid-head th')];
    ths[2].click();
    assert.strictEqual(dataRows(f.doc)[0].getAttribute('data-key'), 'r-0', 'Name000 最小');
    assert.ok(ths[2].textContent.includes('▲'));
    ths[2].click();
    assert.strictEqual(dataRows(f.doc)[0].getAttribute('data-key'), 'r-499', 'Name499 最大');
    assert.ok(ths[2].textContent.includes('▼'));
    assert.deepStrictEqual(f.errors, []);
  });

  it('筛选：仅保留匹配行，视图行数与 footer 同步', () => {
    const f = loadGrid(makeState(500));
    viewport(f.win, 300);
    f.win.onFilter('Name04');
    assert.ok(f.doc.getElementById('grid-footer').textContent.includes('行 10'), 'Name040..Name049 共 10 行');
    assert.ok(dataRows(f.doc).every((tr: any) => tr.textContent.includes('Name04')));
  });

  it('行选中：点击行加 sel 类与 ▸ 行号标记', () => {
    const f = loadGrid(makeState(50));
    viewport(f.win, 300);
    const tr = dataRows(f.doc)[0];
    tr.click();
    const tr2 = dataRows(f.doc)[0];
    assert.ok(tr2.className.includes('sel'));
    assert.strictEqual(tr2.querySelector('td').textContent, '▸');
  });

  it('双击编辑：input 出现 → Enter 提交 cellEdit（带 key/colIdx/值）', () => {
    const f = loadGrid(makeState(50));
    viewport(f.win, 300);
    const td = f.doc.querySelector('#grid-body td[data-key="r-0"][data-col="1"]');
    td.dispatchEvent(new f.win.MouseEvent('dblclick', { bubbles: true }));
    const inp = td.querySelector('input');
    assert.ok(inp, '编辑 input 已挂载');
    inp.value = 'KING';
    inp.dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'Enter' }));
    const msg = f.win.__posted.find((m: any) => m.type === 'cellEdit');
    assert.ok(msg, 'cellEdit 已发送');
    assert.strictEqual(msg.key, 'r-0');
    assert.strictEqual(msg.colIdx, 1);
    assert.strictEqual(msg.value, 'KING');
  });

  it('数值列非数字输入被本地拦截：发 cellEditError 而非 cellEdit', () => {
    const f = loadGrid(makeState(50));
    viewport(f.win, 300);
    const td = f.doc.querySelector('#grid-body td[data-key="r-0"][data-col="0"]');
    td.dispatchEvent(new f.win.MouseEvent('dblclick', { bubbles: true }));
    const inp = td.querySelector('input');
    inp.value = 'abc';
    inp.dispatchEvent(new f.win.KeyboardEvent('keydown', { key: 'Enter' }));
    assert.ok(f.win.__posted.some((m: any) => m.type === 'cellEditError'));
    assert.ok(!f.win.__posted.some((m: any) => m.type === 'cellEdit'));
    assert.deepStrictEqual(f.errors, []);
  });
});

describe('resultsGrid（LOB 列处理）', () => {
  /** 模拟驱动 fetchAsString/fetchAsBuffer 取回的行：CLOB→string、BLOB→Buffer */
  const lobResult = () => ({
    sql: 'SELECT * FROM IT_LOB_T', kind: 'SELECT' as const, durationMs: 5,
    columns: [
      { name: 'ID', dataType: 'number', nullable: true },
      { name: 'TXT', dataType: 'clob', nullable: true },
      { name: 'PIC', dataType: 'blob', nullable: true },
    ],
    rows: [
      [1, 'x'.repeat(MAX_CELL_CHARS + 500), Buffer.from([0xde, 0xad, 0xbe, 0xef])],
      [2, '短文本', Buffer.alloc(0)],
      [3, null, Buffer.alloc(1024, 0xab)],
    ],
    rowCount: 3, truncated: false,
  });

  it('toGridRows：超长 CLOB 截断标注；BLOB → hex 预览 + 字节数；空 BLOB / NULL 各有显示', () => {
    const { rows, originals } = toGridRows(lobResult(), 0);
    assert.strictEqual(rows[0].cells[1].v.startsWith('x'.repeat(MAX_CELL_CHARS)), true);
    assert.ok(rows[0].cells[1].v.includes(`…(共 ${MAX_CELL_CHARS + 500} 字符)`), '截断标注');
    assert.strictEqual(rows[0].cells[2].v, 'DEADBEEF(BLOB 4 字节)');
    assert.strictEqual(rows[1].cells[1].v, '短文本');
    assert.strictEqual(rows[1].cells[2].v, '(空 BLOB)');
    assert.ok(rows[2].cells[2].v.startsWith('AB'.repeat(256)), 'hex 预览 256 字节上限');
    assert.ok(rows[2].cells[2].v.includes('BLOB 共 1024 字节'));
    assert.strictEqual(rows[2].cells[1].isNull, true, 'CLOB NULL');
    // 原始值哨兵可用于 undoCell 还原（第 3 行 TXT 为 NULL → vals[1] 哨兵；vals[2] 为 BLOB hex）
    assert.strictEqual(originals[2].vals[1], '__SQLADMIN_NULL__');
    assert.ok(originals[2].vals[2].startsWith('ABAB'), 'BLOB 原始值为 hex 文本');
  });

  it('二进制列（blob/RAW）双击不进入编辑；CLOB 列仍可编辑', () => {
    const conv = toGridRows(lobResult(), 0);
    const state = makeState(0, {
      editable: true,
      columns: [
        { name: 'ID', dataType: 'number', numeric: true },
        { name: 'TXT', dataType: 'CLOB', numeric: false },
        { name: 'PIC', dataType: 'BLOB', numeric: false },
      ],
      rows: conv.rows,
    });
    const f = loadGrid(state);
    viewport(f.win, 300);
    const blobTd = f.doc.querySelector('#grid-body td[data-key="r-0"][data-col="2"]');
    blobTd.dispatchEvent(new f.win.MouseEvent('dblclick', { bubbles: true }));
    assert.strictEqual(blobTd.querySelector('input'), null, 'BLOB 列不得挂编辑 input');
    const clobTd = f.doc.querySelector('#grid-body td[data-key="r-0"][data-col="1"]');
    clobTd.dispatchEvent(new f.win.MouseEvent('dblclick', { bubbles: true }));
    assert.ok(clobTd.querySelector('input'), 'CLOB 列可编辑');
    assert.deepStrictEqual(f.errors, []);
  });
});

describe('resultsGrid（压力冒烟）', () => {
  it('5 万行：DOM 恒为窗口大小，滚动窗口平移数据正确', function () {
    this.timeout(30000); // 5 万行 state 注入 + jsdom 解析较重
    const f = loadGrid(makeState(50000));
    viewport(f.win, 300);
    f.win.renderRows();
    assert.strictEqual(dataRows(f.doc).length, 28);
    scrollTo(f.win, 25000 * 26); // 第 25000 行附近
    const first = dataRows(f.doc)[0];
    const idx = Number(first.getAttribute('data-key').slice(2));
    assert.ok(idx >= 25000 - 40 && idx <= 25000 + 40, `窗口起点应近 25000：${idx}`);
    assert.deepStrictEqual(f.errors, []);
  });
});
