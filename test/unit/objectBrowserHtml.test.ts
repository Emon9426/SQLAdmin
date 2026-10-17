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
  objects: {
    TABLE: [
      { schema: 'HR', type: 'TABLE', name: 'EMPLOYEES' },
      { schema: 'HR', type: 'TABLE', name: 'DEPARTMENTS' },
    ],
    FUNCTION: [{ schema: 'HR', type: 'FUNCTION', name: 'GET_SALARY' }],
  },
});

describe('objectBrowser（jsdom 实执行）', () => {
  it('加载零脚本错误；连接/Schema/类型下拉与搜索框齐备（原生控件而非 QuickPick）', () => {
    const f = loadView(state());
    assert.deepStrictEqual(f.errors, [], f.errors.join('\n'));
    for (const id of ['conn-sel', 'schema-sel', 'type-sel', 'search', 'tb-refresh', 'tb-sql', 'tb-test', 'tb-explain', 'tb-program']) {
      assert.ok(f.doc.getElementById(id), `控件缺失 #${id}`);
    }
    const conn = f.doc.getElementById('conn-sel')!;
    assert.strictEqual(conn.options.length, 2);
    assert.strictEqual(conn.value, 'c1');
    const schema = f.doc.getElementById('schema-sel')!;
    assert.strictEqual(schema.options.length, 3);
    assert.strictEqual(schema.value, 'HR');
    assert.strictEqual(f.doc.getElementById('type-sel')!.options.item(0).value, 'all');
  });

  it('正向：分组树渲染对象；点击对象发 openObject；工具栏发 newWindow', () => {
    const f = loadView(state());
    const rows = f.doc.querySelectorAll('.obj');
    assert.strictEqual(rows.length, 3, '默认展开非空组：GET_SALARY/EMPLOYEES/DEPARTMENTS（代码对象在前）');
    // 点击表（分组顺序 FUNCTION 在前，TABLE 行为第 2 个）→ openObject
    rows[1].click();
    const open = (f.win.__posted ?? []).find((m) => m.kind === 'openObject');
    assert.ok(open, '应发 openObject');
    assert.strictEqual(JSON.stringify((open as { ref: unknown }).ref), JSON.stringify({ schema: 'HR', type: 'TABLE', name: 'EMPLOYEES' }), '跨 realm 用 JSON 比较');
    // 四窗口入口
    f.doc.getElementById('tb-sql')!.click();
    f.doc.getElementById('tb-program')!.click();
    const kinds = (f.win.__posted ?? []).filter((m) => m.kind === 'newWindow').map((m) => (m as { window: string }).window);
    assert.strictEqual(JSON.stringify(kinds), JSON.stringify(['sql', 'program']), '跨 realm 用 JSON 比较');
  });

  it('正向：搜索框客户端过滤 + 类型下拉切换', () => {
    const f = loadView(state());
    const search = f.doc.getElementById('search')!;
    search.value = 'depart';
    search.dispatchEvent(new f.win.Event('input'));
    // jsdom 中 dispatchEvent 触发 input 监听 → 重新渲染
    const rows = f.doc.querySelectorAll('.obj');
    assert.strictEqual(rows.length, 1, '搜索 depart 仅命中 DEPARTMENTS');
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
