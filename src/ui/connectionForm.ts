/**
 * 新建/编辑连接：Webview 独立窗口表单（替代原多步 QuickPick 向导）。
 * 安全：nonce + CSP；所有注入值经 esc() 转义；密码仅经 SecretStorage 传递（F1-03）。
 * 编辑时密码留空 = 保持已存密码不变（store.save 对 undefined 密码保留原密钥）。
 */
import * as vscode from 'vscode';
import { ConnectionConfig, newConnectionConfig } from '../driver/types';
import { ConnectionStore } from './connectionStore';
import { ConnectionsTree } from './connectionsTree';
import { loadTnsAliases } from '../core/tns';

interface FormValues {
  name: string; type: 'oracle' | 'mock'; mode: 'basic' | 'tns' | 'connstring';
  host: string; port: string; serviceName: string;
  tnsAlias: string; tnsFile: string; connectString: string;
  username: string; password: string; savePassword: boolean;
  role: 'default' | 'sysdba' | 'sysoper'; readOnly: boolean;
}

export class ConnectionForm {
  private static current: ConnectionForm | undefined;
  private readonly panel: vscode.WebviewPanel;
  private testing = false;

  static open(store: ConnectionStore, tree: ConnectionsTree | undefined, edit?: ConnectionConfig): void {
    if (ConnectionForm.current) {
      ConnectionForm.current.rebind(store, tree, edit);
      ConnectionForm.current.panel.reveal();
      return;
    }
    new ConnectionForm(store, tree, edit);
  }

  private constructor(private store: ConnectionStore, private tree: ConnectionsTree | undefined, private edit?: ConnectionConfig) {
    this.panel = vscode.window.createWebviewPanel(
      'sqladmin.connectionForm',
      edit ? `编辑连接：${edit.name}` : '新建连接',
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    ConnectionForm.current = this;
    this.panel.onDidDispose(() => { if (ConnectionForm.current === this) { ConnectionForm.current = undefined; } });
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
    void this.render();
  }

  private rebind(store: ConnectionStore, tree: ConnectionsTree | undefined, edit?: ConnectionConfig): void {
    this.store = store; this.tree = tree; this.edit = edit;
    this.panel.title = edit ? `编辑连接：${edit.name}` : '新建连接';
    void this.render();
  }

  private async render(): Promise<void> {
    const cfg = this.edit ?? newConnectionConfig();
    const tns = loadTnsAliases(vscode.workspace.getConfiguration('sqladmin.tns').get('customPath') ?? '');
    const aliases = tns.entries.flatMap((e) => e.aliases);
    const nonce = Math.random().toString(36).slice(2);
    const v: FormValues = {
      name: cfg.name || '', type: cfg.type === 'mock' ? 'mock' : 'oracle', mode: cfg.mode,
      host: cfg.host || '127.0.0.1', port: String(cfg.port || 1521), serviceName: cfg.serviceName || '',
      tnsAlias: cfg.tnsAlias || '', tnsFile: cfg.tnsFile || '', connectString: cfg.connectString || '',
      username: cfg.username || (cfg.type === 'mock' ? 'HR' : ''),
      password: '', savePassword: cfg.savePassword, role: cfg.role, readOnly: cfg.readOnly,
    };
    // 脚本上下文不做 HTML 实体转义（会被原样解析破坏 JSON）；< 统一转 \u003c 防止 </script> 逃逸
    const init = JSON.stringify({ values: v, aliases, tnsFile: tns.file ?? '', tnsError: tns.error ?? '', isEdit: !!this.edit }).replace(/</g, '\\u003c');
    this.panel.webview.html = `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 12px 20px 40px; max-width: 640px; margin: 0 auto; }
  h2 { font-size: 15px; font-weight: 600; margin: 4px 0 14px; }
  h3 { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; color: var(--vscode-descriptionForeground); border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 4px; margin: 20px 0 10px; }
  .row { display: flex; gap: 10px; margin-bottom: 10px; }
  .row > label { flex: 0 0 130px; padding-top: 5px; font-size: 12px; }
  .row > .ctl { flex: 1; }
  input[type=text], input[type=password], select {
    width: 100%; box-sizing: border-box; padding: 4px 6px; font-size: 13px; font-family: inherit;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); outline: none;
  }
  input:focus, select:focus { border-color: var(--vscode-focusBorder); }
  textarea { width: 100%; box-sizing: border-box; min-height: 56px; padding: 4px 6px; font-size: 12px; font-family: var(--vscode-editor-font-family, monospace); resize: vertical; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
  .check { display: flex; align-items: center; gap: 6px; font-size: 12px; margin-bottom: 8px; }
  .hint { font-size: 11px; color: var(--vscode-descriptionForeground); margin: 2px 0 6px 140px; }
  .seg { display: inline-flex; border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); }
  .seg button { padding: 4px 14px; font-size: 12px; border: none; cursor: pointer; color: var(--vscode-foreground); background: transparent; }
  .seg button.on { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .actions { display: flex; gap: 10px; margin-top: 24px; position: sticky; bottom: 0; padding: 10px 0; background: var(--vscode-editor-background); }
  .actions button { padding: 5px 18px; font-size: 13px; cursor: pointer; border: none; }
  #btn-test { background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff); }
  #btn-save { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  #btn-cancel { background: transparent; color: var(--vscode-foreground); border: 1px solid var(--vscode-panel-border) !important; }
  button:disabled { opacity: .5; cursor: default; }
  #status { font-size: 12px; margin-top: 14px; white-space: pre-wrap; }
  #status.ok { color: var(--vscode-testing-iconPassed, #73c991); }
  #status.err { color: var(--vscode-testing-iconFailed, #f14c4c); }
  #status.busy { color: var(--vscode-descriptionForeground); }
  .hidden { display: none; }
</style></head>
<body>
<h2 id="title"></h2>

<h3>基本</h3>
<div class="row"><label>连接类型</label><div class="ctl"><div class="seg" id="seg-type">
  <button type="button" data-v="oracle">Oracle</button>
  <button type="button" data-v="mock">Mock 演示库</button>
</div></div></div>
<div class="row"><label>连接名称</label><div class="ctl"><input type="text" id="f-name" placeholder="如 本地 Oracle 26ai Free"></div></div>

<div id="sec-oracle">
<h3>Oracle 寻址</h3>
<div class="row"><label>模式</label><div class="ctl"><div class="seg" id="seg-mode">
  <button type="button" data-v="basic">基本</button>
  <button type="button" data-v="tns">TNS 别名</button>
  <button type="button" data-v="connstring">连接串</button>
</div></div></div>
<div id="m-basic">
  <div class="row"><label>主机</label><div class="ctl"><input type="text" id="f-host"></div></div>
  <div class="row"><label>端口</label><div class="ctl"><input type="text" id="f-port"></div></div>
  <div class="row"><label>服务名</label><div class="ctl"><input type="text" id="f-service" placeholder="如 FREEPDB1 / XEPDB1"></div></div>
</div>
<div id="m-tns" class="hidden">
  <div class="row"><label>TNS 别名</label><div class="ctl"><input type="text" id="f-tns" list="tns-list"><datalist id="tns-list"></datalist></div></div>
  <div class="hint" id="tns-note"></div>
  <div class="row"><label>tnsnames 路径</label><div class="ctl"><input type="text" id="f-tnsfile" placeholder="留空 = 自动定位（TNS_ADMIN → ORACLE_HOME）"></div></div>
</div>
<div id="m-cs" class="hidden">
  <div class="row"><label>连接串</label><div class="ctl"><textarea id="f-cs" placeholder="host:1521/service 或完整连接描述符"></textarea></div></div>
</div>
</div>

<h3>凭据</h3>
<div class="row"><label>用户名</label><div class="ctl"><input type="text" id="f-user"></div></div>
<div class="row"><label>密码</label><div class="ctl"><input type="password" id="f-pwd"></div></div>
<div class="check"><input type="checkbox" id="f-savepwd"><label for="f-savepwd">保存密码（VS Code 安全存储，永不明文写入配置）</label></div>

<h3>高级</h3>
<div class="row"><label>角色</label><div class="ctl"><select id="f-role">
  <option value="default">default</option><option value="sysdba">SYSDBA</option><option value="sysoper">SYSOPER</option>
</select></div></div>
<div class="check"><input type="checkbox" id="f-ro"><label for="f-ro">只读连接（禁止结果编辑与 DML，生产环境建议开启）</label></div>

<div class="actions">
  <button id="btn-test">测试连接</button>
  <button id="btn-save">保存</button>
  <button id="btn-cancel">取消</button>
</div>
<div id="status"></div>

<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const INIT = ${init};
const S = JSON.parse(INIT);

function seg(el, val, cb) {
  const bs = el.querySelectorAll('button');
  const set = (v) => { bs.forEach(b => b.classList.toggle('on', b.dataset.v === v)); cb(v); };
  bs.forEach(b => b.addEventListener('click', () => set(b.dataset.v)));
  set(val);
}
function fill(id, v) { document.getElementById(id).value = v ?? ''; }

fill('f-name', S.values.name); fill('f-host', S.values.host); fill('f-port', S.values.port);
fill('f-service', S.values.serviceName); fill('f-tns', S.values.tnsAlias); fill('f-tnsfile', S.values.tnsFile);
fill('f-cs', S.values.connectString); fill('f-user', S.values.username);
document.getElementById('f-savepwd').checked = S.values.savePassword;
document.getElementById('f-ro').checked = S.values.readOnly;
fill('f-role', S.values.role);
document.getElementById('title').textContent = S.isEdit ? '编辑连接' : '新建数据库连接';
if (S.values.password === undefined) { /* noop */ }
document.getElementById('f-pwd').placeholder = S.isEdit ? '留空 = 保持原密码不变' : (S.values.type === 'mock' ? '演示库默认 demo' : '');
if (S.values.type === 'mock') fill('f-user', S.values.username || 'HR');
S.aliases.forEach(a => { const o = document.createElement('option'); o.value = a; document.getElementById('tns-list').appendChild(o); });
document.getElementById('tns-note').textContent = S.tnsError
  ? '⚠ ' + S.tnsError
  : (S.aliases.length ? '解析到 ' + S.aliases.length + ' 个别名（' + S.tnsFile + '）' : '未找到 tnsnames.ora，可手填别名或路径');

function applyType(t) {
  document.getElementById('sec-oracle').classList.toggle('hidden', t === 'mock');
}
function applyMode(m) {
  document.getElementById('m-basic').classList.toggle('hidden', m !== 'basic');
  document.getElementById('m-tns').classList.toggle('hidden', m !== 'tns');
  document.getElementById('m-cs').classList.toggle('hidden', m !== 'connstring');
}
seg(document.getElementById('seg-type'), S.values.type, applyType);
seg(document.getElementById('seg-mode'), S.values.mode, applyMode);

function gather() {
  return {
    name: document.getElementById('f-name').value.trim(),
    type: document.querySelector('#seg-type .on').dataset.v,
    mode: document.querySelector('#seg-mode .on').dataset.v,
    host: document.getElementById('f-host').value.trim(),
    port: document.getElementById('f-port').value.trim(),
    serviceName: document.getElementById('f-service').value.trim(),
    tnsAlias: document.getElementById('f-tns').value.trim(),
    tnsFile: document.getElementById('f-tnsfile').value.trim(),
    connectString: document.getElementById('f-cs').value.trim(),
    username: document.getElementById('f-user').value.trim(),
    password: document.getElementById('f-pwd').value,
    savePassword: document.getElementById('f-savepwd').checked,
    role: document.getElementById('f-role').value,
    readOnly: document.getElementById('f-ro').checked,
  };
}
function setStatus(cls, text) {
  const el = document.getElementById('status');
  el.className = cls; el.textContent = text;
}
document.getElementById('btn-test').addEventListener('click', () => {
  const g = gather();
  if (!g.name) { setStatus('err', '请先填写连接名称'); return; }
  setStatus('busy', '正在测试连接…');
  vscode.postMessage({ kind: 'test', values: g });
});
document.getElementById('btn-save').addEventListener('click', () => {
  const g = gather();
  if (!g.name) { setStatus('err', '请先填写连接名称'); return; }
  vscode.postMessage({ kind: 'save', values: g });
});
document.getElementById('btn-cancel').addEventListener('click', () => vscode.postMessage({ kind: 'cancel' }));

window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.kind === 'testResult') { setStatus(m.ok ? 'ok' : 'err', (m.ok ? '✓ ' : '✗ ') + m.detail); }
});
</script>
</body></html>`;
  }

  private onMessage(m: { kind: string; values?: FormValues }): void {
    if (m.kind === 'cancel') { this.panel.dispose(); return; }
    if (!m.values) { return; }
    if (m.kind === 'test') { void this.doTest(m.values); }
    if (m.kind === 'save') { void this.doSave(m.values); }
  }

  private buildConfig(v: FormValues, base: ConnectionConfig): ConnectionConfig {
    const cfg = { ...base };
    cfg.name = v.name;
    cfg.type = v.type;
    cfg.username = v.username;
    cfg.savePassword = v.savePassword;
    cfg.role = v.role;
    cfg.readOnly = v.readOnly;
    if (v.type === 'oracle') {
      cfg.mode = v.mode;
      cfg.host = v.host; cfg.port = Number(v.port) || 1521; cfg.serviceName = v.serviceName;
      cfg.tnsAlias = v.tnsAlias; cfg.tnsFile = v.tnsFile; cfg.connectString = v.connectString;
    }
    return cfg;
  }

  /** 密码优先级：表单填写 > 编辑对象内存中的 > SecretStorage 中的 */
  private async resolvePassword(v: FormValues): Promise<string | undefined> {
    if (v.password && v.password.length > 0) { return v.password; }
    if (this.edit) { return (await this.store.getPassword(this.edit.id)) ?? this.edit.password; }
    return v.type === 'mock' ? 'demo' : undefined;
  }

  private async doTest(v: FormValues): Promise<void> {
    if (this.testing) { return; }
    this.testing = true;
    try {
      const { createDriver } = await import('../driver/registry');
      const cfg = this.buildConfig(v, this.edit ?? newConnectionConfig());
      const pwd = await this.resolvePassword(v);
      const tester = createDriver(cfg);
      const r = await tester.testConnection(pwd);
      void this.panel.webview.postMessage({ kind: 'testResult', ok: r.ok, detail: r.detail });
      tester.close().catch(() => undefined);
    } catch (e) {
      void this.panel.webview.postMessage({ kind: 'testResult', ok: false, detail: String(e) });
    } finally {
      this.testing = false;
    }
  }

  private async doSave(v: FormValues): Promise<void> {
    const cfg = this.buildConfig(v, this.edit ?? newConnectionConfig());
    const pwd = await this.resolvePassword(v);
    if (cfg.type !== 'mock' && cfg.savePassword && pwd === undefined) {
      void this.panel.webview.postMessage({ kind: 'testResult', ok: false, detail: '请填写密码（或关闭「保存密码」改为每次连接时询问）' });
      return;
    }
    await this.store.save(cfg, pwd);
    this.tree?.refresh();
    this.panel.dispose();
    vscode.window.showInformationMessage(`SQLAdmin: 连接「${cfg.name}」已保存`);
  }
}
