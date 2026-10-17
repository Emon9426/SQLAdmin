/**
 * 对象浏览器 WebviewView 行为测试（jsdom 真实执行客户端脚本）。
 * 验证：工具栏四窗口入口、原生下拉/搜索框（无 QuickPick）、登录前连接列表（信息+行内
 * 连接/编辑/删除）、分组树渲染与交互、点击对象发 openObject 消息。任何整页脚本早死都会在此暴露（强制测试规则）。
 */
import * as assert from 'assert';
import { buildObjectBrowserHtml } from '../../src/ui/objectBrowserHtml';
import { BrowserState } from '../../src/ui/objectBrowserState';

// jsdom 经 require 引入（项目 tsconfig 无 DOM lib），类型用本地最小接口
interface Jsdoc2 { getElementById(id: string): FormEl | null; querySelectorAll(sel: string): FormEl[] }
interface JsdomInst2 { window: Win & { document: Jsdoc2 } }
interface VConsole2 { on(event: 'jsdomError', cb: (e: Error) => void): void }
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { JSDOM, VirtualConsole } = require('jsdom') as {
  JSDOM: new (html: string, opts: { runScripts: 'dangerously'; virtualConsole: VConsole2 }) => JsdomInst2;
  VirtualConsole: new () => VConsole2;
};

interface FormEl {
  value: string; textContent: string; innerHTML: string; disabled: boolean;
  dispatchEvent(e: Event): boolean;
  options: { length: number; item(i: number): { value: string; textContent: string } };
  classList: { contains(c: string): boolean }; click(): void;
}
interface Win {
  __posted?: Array<Record<string, unknown>>;
  Event: new (type: string) => Event;
}

function loadView(state: BrowserState): { doc: Jsdoc2; win: Win; errors: string[] } {
  const html = buildObjectBrowserHtml(state, 'testnonce').replace(
    'const vscode = acquireVsCodeApi();',
    'const vscode = { postMessage(m){ (window.__posted = window.__posted || []).push(m); } };',
  );
  assert.ok(!html.includes('acquireVsCodeApi();'), '桩必须替换成功');
  const errors: string[] = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e: Error) => { errors.push(e.message); });
  const dom = new JSDOM(html, { runScripts: 'dangerously' as const, virtualConsole: vc });
  return { doc: dom.window.document, win: dom.window, errors };
}

const state = (): BrowserState => ({
  connections: [
    { id: 'c1', name: '本地 Oracle', type: 'oracle', connected: true, schema: 'HR', detail: 'HR@orcl', readOnly: false },
    { id: 'c2', name: '远程 Oracle', type: 'oracle', connected: false, schema: '', detail: 'SYS@db01:1521', readOnly: true },
  ],
  activeConnectionId: 'c1',
  schemas: ['HR', 'SH', 'SYS'],
  typeFilter: 'all',
  searchText: '',
  loadedTypes: ['TABLE', 'FUNCTION'],
  pendingChanges: 0,
  objects: {
    TABLE: [
      { schema: 'HR', type: 'TABLE', name: 'EMPLOYEES' },
      { schema: 'HR', type: 'TABLE', name: 'DEPARTMENTS' },
    ],
    FUNCTION: [{ schema: 'HR', type: 'FUNCTION', name: 'GET_SALARY' }],
  },
});

describe('objectBrowser（jsdom 实执行）', () => {
  it('加载零脚本错误；工具栏/连接/Schema/类型下拉与搜索框齐备（原生控件而非 QuickPick）', () => {
    const f = loadView(state());
    assert.deepStrictEqual(f.errors, [], f.errors.join('\n'));
    for (const id of ['newwin-sel', 'tb-run', 'tb-commit', 'tb-rollback', 'tb-disconnect', 'tb-refresh', 'conn-sel', 'schema-sel', 'type-sel', 'search']) {
      assert.ok(f.doc.getElementById(id), `控件缺失 #${id}`);
    }
    const wins = f.doc.getElementById('newwin-sel')!;
    assert.strictEqual(wins.options.length, 7, '占位项 + 六类窗口');
    const conn = f.doc.getElementById('conn-sel')!;
    assert.strictEqual(conn.options.length, 2);
    assert.strictEqual(conn.value, 'c1');
    const schema = f.doc.getElementById('schema-sel')!;
    assert.strictEqual(schema.options.length, 3);
    assert.strictEqual(schema.value, 'HR');
    assert.strictEqual(f.doc.getElementById('type-sel')!.options.item(0).value, 'all');
  });

  it('正向：默认全折叠（懒加载）；展开已加载类型渲染对象，点击对象发 openObject', () => {
    const f = loadView(state());
    assert.strictEqual(f.doc.querySelectorAll('.obj').length, 0, '默认不自动展开任何分组（按需加载）');
    const heads = f.doc.querySelectorAll('.ghead');
    assert.strictEqual(heads.length, 13, 'all 模式显示全部 13 个类型分组骨架');
    assert.ok(heads[0].textContent.includes('Functions'), '分组用友好标签');
    assert.ok(heads[0].textContent.includes('1'), '已加载类型显示对象数');
    heads[0].click(); // FUNCTION（已加载）→ 展开
    const rows = f.doc.querySelectorAll('.obj');
    assert.strictEqual(rows.length, 1, '展开已加载类型后渲染对象');
    rows[0].click();
    const open = (f.win.__posted ?? []).find((m) => m.kind === 'openObject');
    assert.ok(open, '应发 openObject');
    assert.strictEqual(JSON.stringify((open as { ref: unknown }).ref), JSON.stringify({ schema: 'HR', type: 'FUNCTION', name: 'GET_SALARY' }), '跨 realm 用 JSON 比较');
  });

  it('正向：展开未加载类型 → 发 loadType 按需加载；未加载组计数显示 ⋯', () => {
    const f = loadView(state());
    const heads = f.doc.querySelectorAll('.ghead');
    const proc = heads[1]; // PROCEDURE 未加载（fixture 仅 TABLE/FUNCTION）
    assert.ok(proc.textContent.includes('⋯'), '未加载类型计数为 ⋯');
    proc.click();
    const msg = (f.win.__posted ?? []).find((m) => m.kind === 'loadType');
    assert.ok(msg, '展开未加载类型应发 loadType');
    assert.strictEqual((msg as { type: string }).type, 'PROCEDURE');
  });

  it('正向：搜索触发一次 loadAll 且命中组自动展开过滤', () => {
    const f = loadView(state());
    const search = f.doc.getElementById('search')!;
    search.value = 'depart';
    search.dispatchEvent(new f.win.Event('input'));
    assert.ok((f.win.__posted ?? []).some((m) => m.kind === 'loadAll'), '未全加载时搜索应触发 loadAll');
    assert.strictEqual(f.doc.querySelectorAll('.obj').length, 1, '搜索 depart 仅命中 DEPARTMENTS 且自动展开');
    assert.ok((f.win.__posted ?? []).every((m) => m.kind !== 'loadType'), '搜索走 loadAll 而非逐类型');
  });

  it('正向：工具栏 新建窗口下拉/执行/断开 消息契约（选择后复位占位项）', () => {
    const f = loadView(state());
    const sel = f.doc.getElementById('newwin-sel')!;
    sel.value = 'command';
    sel.dispatchEvent(new f.win.Event('change'));
    f.doc.getElementById('tb-run')!.click();
    f.doc.getElementById('tb-disconnect')!.click();
    const kinds = (f.win.__posted ?? []).map((m) => ({ kind: m.kind, window: m.window, connId: m.connId }));
    assert.strictEqual(JSON.stringify(kinds), JSON.stringify([
      { kind: 'newWindow', window: 'command', connId: undefined },
      { kind: 'runStatement', window: undefined, connId: undefined },
      { kind: 'disconnect', window: undefined, connId: 'c1' },
    ]), '跨 realm 用 JSON 比较');
    assert.strictEqual(f.doc.getElementById('newwin-sel')!.value, '', '创建窗口后选择复位');
  });

  it('提交/回滚按钮：无未提交更改禁用；有更改显示数量并点击发消息（F3-09）', () => {
    const f0 = loadView(state());
    assert.strictEqual(f0.doc.getElementById('tb-commit')!.disabled, true, 'pending=0 时提交禁用');
    assert.strictEqual(f0.doc.getElementById('tb-rollback')!.disabled, true);
    const st = state(); st.pendingChanges = 2;
    const f = loadView(st);
    assert.strictEqual(f.doc.getElementById('tb-commit')!.textContent, '提交(2)');
    assert.strictEqual(f.doc.getElementById('tb-rollback')!.textContent, '回滚(2)');
    assert.strictEqual(f.doc.getElementById('tb-rollback')!.disabled, false);
    f.doc.getElementById('tb-commit')!.click();
    f.doc.getElementById('tb-rollback')!.click();
    const kinds = (f.win.__posted ?? []).filter((m) => m.kind === 'commit' || m.kind === 'rollback').map((m) => m.kind);
    assert.strictEqual(JSON.stringify(kinds), JSON.stringify(['commit', 'rollback']));
  });

  it('正向：Schema/类型下拉 change 发消息或本地过滤', () => {
    const f = loadView(state());
    const schema = f.doc.getElementById('schema-sel')!;
    schema.value = 'SH';
    schema.dispatchEvent(new f.win.Event('change'));
    const set = (f.win.__posted ?? []).find((m) => m.kind === 'setSchema');
    assert.ok(set, 'Schema 下拉 change 应发 setSchema');
    assert.strictEqual((set as { schema: string }).schema, 'SH');
  });

  it('登录前：左侧渲染全部连接列表（名称+用户@目标+类型），行内 连接/编辑/删除 发对应消息', () => {
    const st = state();
    st.connections = st.connections.map((c) => ({ ...c, connected: false }));
    st.activeConnectionId = 'c1';
    st.objects = {}; st.schemas = [];
    const f = loadView(st);
    assert.strictEqual(f.errors.length, 0, f.errors.join('\n'));
    assert.strictEqual(f.doc.getElementById('schema-sel')!.disabled, true);
    const items = f.doc.querySelectorAll('.conn-item');
    assert.strictEqual(items.length, 2, '全部已保存连接都应列出');
    assert.ok(items[0].textContent.includes('本地 Oracle'), '列表项应含连接名');
    assert.ok(items[0].textContent.includes('HR@orcl'), '列表项应含用户@目标详情');
    assert.ok(items[1].textContent.includes('🔒'), '只读连接应带锁标');
    // 新建按钮
    f.doc.getElementById('btn-newconn')!.click();
    // 行内动作按钮顺序：每项 [连接, 编辑, 删除] → c1 的编辑 = .ca[1]，c2 的删除 = .ca[5]
    const acts = f.doc.querySelectorAll('.conn-item .ca');
    assert.strictEqual(acts.length, 6, '两个连接 × 3 个动作');
    acts[1].click();
    acts[5].click();
    // 点击行 = 登录该连接
    items[0].click();
    const kinds = (f.win.__posted ?? []).map((m) => ({ kind: m.kind, connId: m.connId }));
    assert.strictEqual(JSON.stringify(kinds), JSON.stringify([
      { kind: 'newConnection', connId: undefined },
      { kind: 'editConnection', connId: 'c1' },
      { kind: 'removeConnection', connId: 'c2' },
      { kind: 'connect', connId: 'c1' },
    ]), '跨 realm 用 JSON 比较');
  });

  it('登录前：无已保存连接时显示新建引导，不崩溃', () => {
    const st = state();
    st.connections = []; st.activeConnectionId = undefined; st.objects = {}; st.schemas = [];
    const f = loadView(st);
    assert.strictEqual(f.errors.length, 0);
    assert.strictEqual(f.doc.querySelectorAll('.conn-item').length, 0);
    assert.ok(f.doc.getElementById('note')!.textContent.includes('尚未保存连接'), '应引导新建');
    assert.ok(f.doc.getElementById('btn-newconn'), '新建按钮应存在');
  });

  it('已连接态：连接行 ✎/＋ 编辑与新建入口发消息', () => {
    const f = loadView(state());
    f.doc.getElementById('conn-edit')!.click();
    f.doc.getElementById('conn-new')!.click();
    const kinds = (f.win.__posted ?? []).filter((m) => m.kind === 'editConnection' || m.kind === 'newConnection')
      .map((m) => ({ kind: m.kind, connId: m.connId }));
    assert.strictEqual(JSON.stringify(kinds), JSON.stringify([
      { kind: 'editConnection', connId: 'c1' },
      { kind: 'newConnection', connId: undefined },
    ]), '跨 realm 用 JSON 比较');
  });

  it('反向：未连接时对象树区域不渲染、Schema 禁用，不崩溃', () => {
    const st = state();
    st.connections = st.connections.map((c) => ({ ...c, connected: false }));
    st.activeConnectionId = 'c2';
    st.objects = {}; st.schemas = [];
    const f = loadView(st);
    assert.strictEqual(f.errors.length, 0);
    assert.strictEqual(f.doc.getElementById('schema-sel')!.disabled, true);
    assert.strictEqual(f.doc.querySelectorAll('.obj').length, 0, '未连接不渲染对象树');
  });
});
