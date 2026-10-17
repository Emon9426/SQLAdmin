/**
 * 对象浏览器侧栏（WebviewView，PL/SQL Developer 风格布局）：
 * 工具栏（刷新 + 四类窗口入口）/ 连接选择 / Schema 下拉 + 类型过滤 + 搜索 / 类型分组对象树。
 * 所有选择均为视图内原生控件（无 QuickPick）；对象按 连接|Schema|类型 缓存，刷新重建。
 */
import * as vscode from 'vscode';
import { DbObjectRef, OBJECT_TYPES, ObjectType, ConnectionConfig } from '../driver/types';
import { ConnectionStore } from './connectionStore';
import { SessionManager, SessionInfo } from '../sessions/sessionManager';
import { BrowserState, initialState, connectionDetail } from './objectBrowserState';
import { buildObjectBrowserHtml } from './objectBrowserHtml';
import { ConnectionForm } from './connectionForm';
import { WindowKind } from './windowKinds';

export interface ObjectBrowserHosts {
  connect: (cfg: ConnectionConfig) => Promise<SessionInfo | undefined>;
  newWindow: (kind: WindowKind) => unknown;
}

export class ObjectBrowserView implements vscode.WebviewViewProvider {
  static readonly viewId = 'sqladmin.objectBrowser';
  private view?: vscode.WebviewView;
  private state: BrowserState = initialState();
  /** 浏览 Schema（每连接；浏览语义，不改会话 CURRENT_SCHEMA） */
  private readonly browseSchema = new Map<string, string>();
  private readonly objectCache = new Map<string, DbObjectRef[]>();
  private readonly schemaCache = new Map<string, string[]>();
  private updateSeq = 0;

  constructor(private store: ConnectionStore, private sessions: SessionManager, private hosts: ObjectBrowserHosts) {
    sessions.onDidChange(() => { void this.update(); });
  }

  /** 活动连接的会话（工具栏新建窗口用） */
  activeSession(): SessionInfo | undefined {
    const active = this.state.activeConnectionId;
    if (active) {
      const s = this.sessions.sessionsOfConnection(active)[0];
      if (s) { return s; }
    }
    return this.sessions.all()[0];
  }

  currentState(): BrowserState { return this.state; }

  refresh(): void { void this.update(true); }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = buildObjectBrowserHtml(initialState(), Math.random().toString(36).slice(2));
    view.webview.onDidReceiveMessage((m) => { void this.onMessage(m); });
    void this.update(true);
  }

  private postBusy(text: string): void {
    void this.view?.webview.postMessage({ kind: 'busy', text });
  }

  private async onMessage(m: { kind: string; connId?: string; schema?: string; window?: string; connectionId?: string; ref?: DbObjectRef; type?: string }): Promise<void> {
    if (m.kind === 'activate' && m.connId) {
      this.state.activeConnectionId = m.connId;
      await this.update();
    } else if (m.kind === 'connect' && m.connId) {
      const cfg = await this.store.get(m.connId);
      if (!cfg) { return; }
      this.postBusy(`连接 ${cfg.name}…`);
      await this.hosts.connect(cfg);
      this.state.activeConnectionId = m.connId;
      await this.update(true);
    } else if (m.kind === 'disconnect' && m.connId) {
      for (const s of this.sessions.sessionsOfConnection(m.connId)) {
        await this.sessions.closeSession(s.id, { silentRollback: true });
      }
      await this.update();
    } else if (m.kind === 'newConnection') {
      // 主编辑区打开连接表单（保存后经 tree.refresh 回刷本视图）
      ConnectionForm.open(this.store, { refresh: () => this.refresh() });
    } else if (m.kind === 'editConnection' && m.connId) {
      const cfg = await this.store.get(m.connId);
      if (cfg) { ConnectionForm.open(this.store, { refresh: () => this.refresh() }, cfg); }
    } else if (m.kind === 'removeConnection' && m.connId) {
      const cfg = await this.store.get(m.connId);
      if (!cfg) { return; }
      const pick = await vscode.window.showWarningMessage(`删除连接「${cfg.name}」？（不删除数据库对象）`, { modal: true }, '删除');
      if (pick !== '删除') { return; }
      for (const s of this.sessions.sessionsOfConnection(cfg.id)) { await this.sessions.closeSession(s.id, { silentRollback: true }); }
      await this.store.remove(cfg.id);
      await this.update(true);
    } else if (m.kind === 'setSchema' && m.schema && this.state.activeConnectionId) {
      this.browseSchema.set(this.state.activeConnectionId, m.schema);
      await this.update(true);
    } else if (m.kind === 'refresh') {
      await this.update(true);
    } else if (m.kind === 'loadType' && m.type) {
      await this.loadType(m.type as ObjectType);
    } else if (m.kind === 'loadAll') {
      await this.loadAllTypes();
    } else if (m.kind === 'newWindow' && m.window) {
      await this.hosts.newWindow(m.window as WindowKind);
    } else if (m.kind === 'commit') {
      await vscode.commands.executeCommand('sqladmin.commitTransaction');
      await this.update();
    } else if (m.kind === 'rollback') {
      await vscode.commands.executeCommand('sqladmin.rollbackTransaction');
      await this.update();
    } else if (m.kind === 'runStatement') {
      await vscode.commands.executeCommand('sqladmin.runStatement');
    } else if (m.kind === 'openObject' && m.ref) {
      // 复用现有命令处理（node 形状与原树节点一致）
      const node = { kind: 'object' as const, connectionId: m.connectionId ?? this.state.activeConnectionId ?? '', ref: m.ref };
      await vscode.commands.executeCommand(m.ref.type === 'TABLE' ? 'sqladmin.openTableData' : 'sqladmin.viewDdl', node);
    }
  }

  private async update(invalidate = false): Promise<void> {
    const seq = ++this.updateSeq;
    const conns = await this.store.list();
    const state: BrowserState = { ...this.state, connections: conns.map((cfg) => ({
      id: cfg.id, name: cfg.name, type: cfg.type,
      connected: this.sessions.sessionsOfConnection(cfg.id).length > 0,
      schema: this.browseSchema.get(cfg.id)
        ?? this.sessions.sessionsOfConnection(cfg.id)[0]?.driver.currentSchema ?? '',
      detail: connectionDetail(cfg), readOnly: cfg.readOnly,
    })) };
    // 活动连接：优先既有选择 → 第一个已连接 → 第一个
    const valid = state.connections.find((c) => c.id === state.activeConnectionId);
    if (!valid) { state.activeConnectionId = (state.connections.find((c) => c.connected) ?? state.connections[0])?.id; }
    const activeId = state.activeConnectionId;
    const active = state.connections.find((c) => c.id === activeId && c.connected);
    state.pendingChanges = activeId
      ? this.sessions.sessionsOfConnection(activeId).reduce((n, s) => n + this.sessions.totalPending(s), 0)
      : 0;
    if (active) {
      const session = this.sessions.sessionsOfConnection(active.id)[0];
      if (session) {
        try {
          const schemaKey = `${active.id}|session-schemas`;
          if (invalidate) { this.schemaCache.delete(schemaKey); }
          let schemas = this.schemaCache.get(schemaKey);
          if (!schemas) { schemas = await session.driver.listSchemas(); this.schemaCache.set(schemaKey, schemas); }
          const browse = this.browseSchema.get(active.id) ?? session.driver.currentSchema;
          this.browseSchema.set(active.id, browse);
          state.schemas = schemas;
          // 按需加载（效率）：连接/切 Schema 后不预取对象；仅回填已加载过的类型缓存
          if (invalidate) {
            for (const t of OBJECT_TYPES) { this.objectCache.delete(`${active.id}|${browse}|${t}`); }
          }
          state.loadedTypes = OBJECT_TYPES.filter((t) => this.objectCache.has(`${active.id}|${browse}|${t}`));
          state.objects = Object.fromEntries(state.loadedTypes.map((t) => [t, this.objectCache.get(`${active.id}|${browse}|${t}`)!]));
        } catch (e) {
          state.objects = {};
          state.loadedTypes = [];
          state.schemas = [active.schema || '—'];
        }
      }
    } else {
      state.schemas = [];
      state.objects = {};
      state.loadedTypes = [];
    }
    if (seq !== this.updateSeq) { return; } // 过期更新丢弃
    this.state = state;
    void this.view?.webview.postMessage({ kind: 'state', state });
  }

  /** 按需加载某一类型的对象列表（展开分组/类型过滤时调用；带缓存） */
  async loadType(type: ObjectType): Promise<void> {
    const active = this.state.connections.find((c) => c.id === this.state.activeConnectionId && c.connected);
    if (!active) { return; }
    const session = this.sessions.sessionsOfConnection(active.id)[0];
    if (!session) { return; }
    const schema = this.browseSchema.get(active.id) ?? session.driver.currentSchema;
    const key = `${active.id}|${schema}|${type}`;
    if (!this.objectCache.has(key)) {
      try {
        this.objectCache.set(key, await session.driver.listObjects(schema, type));
      } catch {
        this.objectCache.set(key, []);
      }
    }
    await this.update();
  }

  /** 加载全部类型（搜索需要全库匹配时触发一次） */
  async loadAllTypes(): Promise<void> {
    await Promise.all(OBJECT_TYPES.map((t) => this.loadType(t)));
  }
}
