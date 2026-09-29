/**
 * 连接树 + 对象树（F1-04 / F5-01..02）：PL/SQL Developer 风格——
 * 连接 → [Schema 选择器] + 对象类型分组（Functions/Procedures/…/Tables/Views…）→ 对象。
 * 浏览 Schema 由选择器决定（默认会话 currentSchema），不影响会话本身；
 * 懒加载；对象节点点击打开（表→数据，代码对象→DDL/源码）。
 */
import * as vscode from 'vscode';
import { ConnectionConfig, OBJECT_TYPES, ObjectType, DbObjectRef } from '../driver/types';
import { ConnectionStore } from './connectionStore';
import { SessionManager } from '../sessions/sessionManager';

export type TreeNode =
  | { kind: 'connection'; cfg: ConnectionConfig; connected: boolean }
  | { kind: 'schemaSelector'; connectionId: string; schema: string }
  | { kind: 'type'; connectionId: string; schema: string; objectType: ObjectType }
  | { kind: 'object'; connectionId: string; ref: DbObjectRef }
  | { kind: 'info'; label: string };

const TYPE_ICONS: Record<string, string> = {
  TABLE: 'table', VIEW: 'eye', 'MATERIALIZED VIEW': 'eye-closed', SEQUENCE: 'list-ordered',
  PROCEDURE: 'symbol-method', FUNCTION: 'symbol-function', PACKAGE: 'package',
  'PACKAGE BODY': 'package', TRIGGER: 'zap', SYNONYM: 'link', TYPE: 'symbol-class',
  'TYPE BODY': 'symbol-class', INDEX: 'list-tree', JOB: 'clock', 'DB LINK': 'globe',
};

/** PL/SQL Developer 风格英文复数标签 */
const TYPE_LABELS: Record<string, string> = {
  TABLE: 'Tables', VIEW: 'Views', 'MATERIALIZED VIEW': 'Materialized views', SEQUENCE: 'Sequences',
  PROCEDURE: 'Procedures', FUNCTION: 'Functions', PACKAGE: 'Packages', 'PACKAGE BODY': 'Package bodies',
  TRIGGER: 'Triggers', SYNONYM: 'Synonyms', TYPE: 'Types', 'TYPE BODY': 'Type bodies',
  INDEX: 'Indexes', JOB: 'Jobs', 'DB LINK': 'DB links',
};

const TYPE_LABELS_ZH: Record<string, string> = {
  TABLE: '表', VIEW: '视图', 'MATERIALIZED VIEW': '物化视图', SEQUENCE: '序列',
  PROCEDURE: '存储过程', FUNCTION: '函数', PACKAGE: '包', 'PACKAGE BODY': '包体',
  TRIGGER: '触发器', SYNONYM: '同义词', TYPE: '类型', 'TYPE BODY': '类型体',
  INDEX: '索引', JOB: '作业', 'DB LINK': '数据库链接',
};

export class ConnectionsTree implements vscode.TreeDataProvider<TreeNode> {
  private readonly _onDidChangeTree = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTree.event;
  /** 每个连接当前浏览的 Schema（PL/SQL Developer 的 Schema 下拉语义：仅影响浏览，默认会话 schema） */
  private readonly browseSchema = new Map<string, string>();

  constructor(private store: ConnectionStore, private sessions: SessionManager) {
    sessions.onDidChange(() => this.refresh());
  }

  refresh(): void { this._onDidChangeTree.fire(); }

  /** 当前浏览 Schema（未选择时回落到会话 currentSchema） */
  currentBrowseSchema(connectionId: string): string | undefined {
    if (this.browseSchema.has(connectionId)) { return this.browseSchema.get(connectionId); }
    return this.sessions.sessionsOfConnection(connectionId)[0]?.driver.currentSchema;
  }

  /** 切换浏览 Schema（Schema 选择器调用），仅刷新树不改变会话 */
  setBrowseSchema(connectionId: string, schema: string): void {
    this.browseSchema.set(connectionId, schema);
    this.refresh();
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    if (element.kind === 'connection') {
      const item = new vscode.TreeItem(element.cfg.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.contextValue = 'connection';
      item.iconPath = new vscode.ThemeIcon('database', element.connected
        ? new vscode.ThemeColor('testing.iconPassed')
        : new vscode.ThemeColor('descriptionForeground'));
      const schema = this.currentBrowseSchema(element.cfg.id);
      item.description = element.connected ? `${schema ?? ''} ●` : (element.cfg.type === 'mock' ? '演示' : '');
      item.tooltip = `${element.cfg.type.toUpperCase()} · ${element.cfg.mode}${element.cfg.readOnly ? ' · 只读 🔒' : ''}`;
      item.command = { command: 'sqladmin.connect', title: '连接', arguments: [element] };
      return item;
    }
    if (element.kind === 'schemaSelector') {
      const item = new vscode.TreeItem(`Schema:  ${element.schema}`, vscode.TreeItemCollapsibleState.None);
      item.contextValue = 'schemaSelector';
      item.iconPath = new vscode.ThemeIcon('account');
      item.description = '点击切换';
      item.tooltip = '切换对象树浏览的 Schema（不影响会话 CURRENT_SCHEMA）';
      item.command = { command: 'sqladmin.selectSchema', title: '切换浏览 Schema', arguments: [element] };
      return item;
    }
    if (element.kind === 'type') {
      const item = new vscode.TreeItem(TYPE_LABELS[element.objectType] ?? element.objectType, vscode.TreeItemCollapsibleState.Collapsed);
      item.contextValue = 'type';
      item.iconPath = new vscode.ThemeIcon(TYPE_ICONS[element.objectType] ?? 'circle-outline');
      item.description = TYPE_LABELS_ZH[element.objectType] ?? element.objectType;
      item.tooltip = `${TYPE_LABELS_ZH[element.objectType] ?? ''}（${element.schema}）`;
      return item;
    }
    if (element.kind === 'object') {
      const isTable = element.ref.type === 'TABLE';
      const item = new vscode.TreeItem(element.ref.name, vscode.TreeItemCollapsibleState.None);
      item.contextValue = `object${isTable ? '.table' : ''}`;
      item.iconPath = new vscode.ThemeIcon(TYPE_ICONS[element.ref.type] ?? 'circle-outline');
      item.tooltip = `${element.ref.schema}.${element.ref.name} (${TYPE_LABELS_ZH[element.ref.type] ?? element.ref.type})`;
      item.command = {
        command: isTable ? 'sqladmin.openTableData' : 'sqladmin.viewDdl',
        title: isTable ? '查看表数据' : '查看 DDL',
        arguments: [element],
      };
      return item;
    }
    return new vscode.TreeItem(element.label);
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (!element) {
      const conns = await this.store.list();
      if (conns.length === 0) { return []; }
      return conns.map((cfg) => ({
        kind: 'connection' as const, cfg, connected: this.sessions.sessionsOfConnection(cfg.id).length > 0,
      }));
    }
    if (element.kind === 'connection') {
      const session = this.sessions.sessionsOfConnection(element.cfg.id)[0];
      if (!session) { return [{ kind: 'info', label: '未连接（点击连接名称登录）' }]; }
      const schema = this.currentBrowseSchema(element.cfg.id) ?? '';
      if (!schema) { return [{ kind: 'info', label: '无法确定当前 Schema（会话异常）' }]; }
      // PL/SQL Developer 风格：Schema 选择器在前 + 对象类型分组
      return [
        { kind: 'schemaSelector' as const, connectionId: element.cfg.id, schema },
        ...OBJECT_TYPES.map((t) => ({ kind: 'type' as const, connectionId: element.cfg.id, schema, objectType: t })),
      ];
    }
    if (element.kind === 'type') {
      const session = this.sessions.sessionsOfConnection(element.connectionId)[0];
      if (!session) { return [{ kind: 'info', label: '会话已断开' }]; }
      try {
        const objs = await session.driver.listObjects(element.schema, element.objectType);
        if (objs.length === 0) { return [{ kind: 'info', label: '（无）' }]; }
        return objs.map((ref) => ({ kind: 'object' as const, connectionId: element.connectionId, ref }));
      } catch (e) {
        return [{ kind: 'info', label: `加载失败: ${String(e)}` }];
      }
    }
    return [];
  }
}
