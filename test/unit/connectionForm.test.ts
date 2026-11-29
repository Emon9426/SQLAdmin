/**
 * 连接表单 webview 行为测试（jsdom 真实执行客户端脚本，不依赖 VS Code）。
 * 背景：v0.2.0 曾因客户端脚本早死（INIT 注入后误用 JSON.parse）导致整页按钮失灵——
 * 本文件是防回归闸门：任何语法错误、引用错误、HTML↔JS 元素契约破坏都会在此暴露。
 */
import * as assert from 'assert';
import { buildConnectionFormHtml } from '../../src/ui/connectionFormHtml';
import { newConnectionConfig, ConnectionConfig } from '../../src/driver/types';

// jsdom 经 require 引入（避免引入其类型对 DOM lib 的依赖），构造签名用本地最小接口
interface JsdomWindow { document: FormDoc }
interface JsdomInstance { window: JsdomWindow }
interface VirtualConsoleLike { on(event: 'jsdomError', cb: (e: Error) => void): void }
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { JSDOM, VirtualConsole } = require('jsdom') as {
  JSDOM: new (html: string, opts: { runScripts: 'dangerously'; virtualConsole: VirtualConsoleLike }) => JsdomInstance;
  VirtualConsole: new () => VirtualConsoleLike;
};

interface LoadOpts {
  cfg?: ConnectionConfig;
  aliases?: string[];
  tnsFile?: string;
  tnsError?: string;
  isEdit?: boolean;
}

/** 项目 tsconfig 不含 DOM lib，此处用最小结构断言（jsdom 对象经 unknown 桥接） */
interface FormEl {
  value: string; placeholder: string; textContent: string; className: string;
  classList: { contains(c: string): boolean }; click(): void;
}
interface FormDoc { getElementById(id: string): FormEl | null; querySelector(sel: string): FormEl | null }
interface LoadedForm {
  doc: FormDoc;
  win: { __posted?: Array<{ kind: string; values?: { name?: string; port?: string } }> };
  errors: string[];
}
const $ = (f: LoadedForm, id: string): FormEl => {
  const el = f.doc.getElementById(id);
  assert.ok(el, `元素缺失 #${id}`);
  return el as FormEl;
};

/** 生成 HTML（acquireVsCodeApi 桩成消息记录器）并让 jsdom 真实执行内联脚本 */
function loadForm(o: LoadOpts = {}): LoadedForm {
  const html = buildConnectionFormHtml({
    cfg: o.cfg ?? newConnectionConfig({ name: '', type: 'oracle' }),
    aliases: o.aliases ?? ['ORCL', 'FREEPDB1'],
    tnsFile: o.tnsFile ?? 'C:/tnsnames.ora',
    tnsError: o.tnsError ?? '',
    isEdit: o.isEdit ?? false,
    nonce: 'testnonce',
  }).replace(
    'const vscode = acquireVsCodeApi();',
    'const vscode = { postMessage(m){ (window.__posted = window.__posted || []).push(m); } };',
  );
  assert.ok(!html.includes('acquireVsCodeApi();'), '桩必须替换成功（否则 jsdom 无法执行）');
  const errors: string[] = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e: Error) => { errors.push(e.message + (e.stack ? `\n${e.stack.split('\n')[1] ?? ''}` : '')); });
  const dom = new JSDOM(html, { runScripts: 'dangerously' as const, virtualConsole: vc });
  return { doc: dom.window.document, win: dom.window as unknown as LoadedForm['win'], errors };
}

function posted(win: LoadedForm['win']): Array<{ kind: string; values?: { name?: string; port?: string } }> {
  return win.__posted ?? [];
}

describe('connectionForm · 连接表单 webview（jsdom 实执行）', () => {
  it('页面加载零脚本错误（整页脚本早死 = 按钮全哑事故根因，必须守住）', () => {
    const f = loadForm();
    assert.deepStrictEqual(f.errors, [], `脚本错误：\n${f.errors.join('\n')}`);
  });

  it('契约：客户端脚本引用的所有元素 id 均存在于 HTML（新增引用漏建即红）', () => {
    const f = loadForm();
    const html = buildConnectionFormHtml({
      cfg: newConnectionConfig(), aliases: [], tnsFile: '', tnsError: '', isEdit: false, nonce: 'n',
    });
    const ids = [...html.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
    assert.ok(ids.length >= 15, `应提取到足够 id（实际 ${ids.length}），提取逻辑可能失效`);
    for (const id of new Set(ids)) {
      assert.ok(f.doc.getElementById(id), `脚本引用的元素缺失：#${id}`);
    }
    // 分段按钮的 .on 初始态（gather 依赖 querySelector('#seg-x .on')）
    for (const seg of ['seg-type', 'seg-mode']) {
      assert.ok(f.doc.querySelector(`#${seg} .on`), `${seg} 初始应有 .on 选中项`);
    }
  });

  it('注入安全：INIT 为对象字面量直注（不得再包 JSON.parse），< 已转义', () => {
    const html = buildConnectionFormHtml({
      cfg: newConnectionConfig({ name: '<x>' }), aliases: [], tnsFile: '', tnsError: '', isEdit: false, nonce: 'n',
    });
    assert.ok(!html.includes('JSON.parse(INIT)'), '禁止回到 JSON.parse(INIT) 写法（v0.2.0 事故）');
    const m = html.match(/const S = (\{[\s\S]*?\});/);
    assert.ok(m, '应存在 const S = {...} 注入');
    const restored = JSON.parse(m[1].replace(/\\u003c/g, '<'));
    assert.strictEqual(restored.values.name, '<x>', '\\u003c 转义后应可还原原始值');
    assert.ok(!/<script[\s\S]*?<\/script>[\s\S]*?<x>/.test(html), '用户值不得逃逸出脚本注入点');
  });

  it('新建模式：名称不预填默认值（防「New Connection」前缀事故），placeholder 提示自动命名', () => {
    const f = loadForm();
    assert.strictEqual($(f, 'f-name').value, '', '新连接名称必须为空');
    // 保存时留空由宿主 deriveConnectionName 自动命名（objectBrowserState 单测覆盖）
    $(f, 'f-name').value = '';
    $(f, 'btn-save').click();
    assert.ok(posted(f.win).some((m) => m.kind === 'save' && m.values?.name === ''), '空名称原样上送，由宿主派生');
  });

  it('正向：测试连接/保存/取消均发消息且携带表单值', () => {
    const f = loadForm();
    $(f, 'f-name').value = 'IT-FORM';
    $(f, 'f-user').value = 'HR';
    $(f, 'btn-test').click();
    const last = posted(f.win).slice(-1)[0];
    assert.strictEqual(last?.kind, 'test');
    assert.strictEqual(last?.values?.name, 'IT-FORM');
    $(f, 'btn-save').click();
    assert.ok(posted(f.win).some((m) => m.kind === 'save'));
    $(f, 'btn-cancel').click();
    assert.ok(posted(f.win).some((m) => m.kind === 'cancel'));
  });

  it('正向：连接类型固定 Oracle（无演示库入口），模式分段切换正确显隐区块', () => {
    const f = loadForm();
    const html = buildConnectionFormHtml({
      cfg: newConnectionConfig(), aliases: [], tnsFile: '', tnsError: '', isEdit: false, nonce: 'n',
    });
    assert.ok(!/data-v="mock"/.test(html), 'Mock 演示库已移除，表单不得再出现');
    const hidden = (id: string) => f.doc.getElementById(id)!.classList.contains('hidden');
    assert.ok(!hidden('sec-oracle'), 'oracle 类型初始显示寻址区');
    f.doc.querySelector('#seg-mode button[data-v="connstring"]')!.click();
    assert.ok(!hidden('m-cs') && hidden('m-basic'), 'connstring 模式显示连接串区、隐藏基本区');
    f.doc.querySelector('#seg-mode button[data-v="tns"]')!.click();
    assert.ok(!hidden('m-tns') && hidden('m-cs'), 'tns 模式显示别名区、隐藏连接串区');
  });

  it('名称留空合法（自动命名）：保存消息照发且携带空名称', () => {
    const f = loadForm();
    $(f, 'btn-save').click();
    const last = posted(f.win).slice(-1)[0];
    assert.strictEqual(last?.kind, 'save');
    assert.strictEqual(last?.values?.name, '', '空名称原样上送，由宿主 deriveConnectionName 派生');
  });

  it('反向：非法端口等异常输入不致脚本抛错（宿主侧回退 1521）', () => {
    const f = loadForm();
    $(f, 'f-name').value = 'X';
    $(f, 'f-port').value = 'abc';
    $(f, 'btn-save').click();
    assert.strictEqual(f.errors.length, 0, '不得产生脚本错误');
    assert.strictEqual(posted(f.win).slice(-1)[0]?.values?.port, 'abc', '原样上送由宿主处置');
  });

  it('编辑模式：isEdit=true 时占位符提示保持原密码', () => {
    const f = loadForm({ cfg: newConnectionConfig({ name: 'PROD', type: 'oracle' }), isEdit: true });
    assert.strictEqual($(f, 'f-pwd').placeholder, '留空 = 保持原密码不变');
    assert.strictEqual($(f, 'f-name').value, 'PROD');
  });

  it('TNS 解析失败：表单仍可用并显示错误提示（不阻断）', () => {
    const f = loadForm({ tnsError: '未找到 tnsnames.ora', aliases: [] });
    assert.strictEqual(f.errors.length, 0);
    assert.ok(f.doc.getElementById('tns-note')!.textContent!.includes('未找到'), '应显示 TNS 错误提示');
    $(f, 'f-name').value = 'N';
    $(f, 'btn-save').click();
    assert.ok(posted(f.win).some((m) => m.kind === 'save'), 'TNS 失败不得阻断保存流程');
  });
});
