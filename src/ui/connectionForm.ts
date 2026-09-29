/**
 * 新建/编辑连接：Webview 独立窗口表单（替代原多步 QuickPick 向导）。
 * 安全：nonce + CSP；所有注入值经 esc() 转义；密码仅经 SecretStorage 传递（F1-03）。
 * 编辑时密码留空 = 保持已存密码不变（store.save 对 undefined 密码保留原密钥）。
 */
import * as vscode from 'vscode';
import { ConnectionConfig, newConnectionConfig } from '../driver/types';
import { ConnectionStore } from './connectionStore';

import { loadTnsAliases } from '../core/tns';
import { deriveConnectionName } from './objectBrowserState';
import { buildConnectionFormHtml, FormValues } from './connectionFormHtml';


export class ConnectionForm {
  private static current: ConnectionForm | undefined;
  private readonly panel: vscode.WebviewPanel;
  private testing = false;

  static open(store: ConnectionStore, tree: { refresh(): void } | undefined, edit?: ConnectionConfig): void {
    if (ConnectionForm.current) {
      ConnectionForm.current.rebind(store, tree, edit);
      ConnectionForm.current.panel.reveal();
      return;
    }
    new ConnectionForm(store, tree, edit);
  }

  private constructor(private store: ConnectionStore, private tree: { refresh(): void } | undefined, private edit?: ConnectionConfig) {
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

  private rebind(store: ConnectionStore, tree: { refresh(): void } | undefined, edit?: ConnectionConfig): void {
    this.store = store; this.tree = tree; this.edit = edit;
    this.panel.title = edit ? `编辑连接：${edit.name}` : '新建连接';
    void this.render();
  }

  private async render(): Promise<void> {
    const cfg = this.edit ?? newConnectionConfig({ name: '' }); // 新连接不预填默认名（避免「New Connection」前缀）
    const tns = loadTnsAliases(vscode.workspace.getConfiguration('sqladmin.tns').get('customPath') ?? '');
    this.panel.webview.html = buildConnectionFormHtml({
      cfg,
      aliases: tns.entries.flatMap((e) => e.aliases),
      tnsFile: tns.file ?? '',
      tnsError: tns.error ?? '',
      isEdit: !!this.edit,
      nonce: Math.random().toString(36).slice(2),
    });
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
    if (!v.name) { v.name = deriveConnectionName(v); } // 留空自动命名：user@service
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
