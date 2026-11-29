/**
 * 本机 tnsnames.ora 解析器（需求 F1-05，M）。
 *
 * 解析策略（经典 tnsnames 格式）：
 * - 别名定义行从第 0 列开始（不含前导空白），形如 `NAME =` 或 `NAME1,NAME2 =`；
 * - 描述体为其后的嵌套括号内容，直到下一个顶格定义行；
 * - `#` 引导行注释（不在引号内时）。
 */

export interface TnsEntry {
  aliases: string[];
  description: string;
  host?: string;
  port?: number;
  service?: string;
  sid?: string;
}

export function parseTnsNames(content: string): TnsEntry[] {
  // 预处理：去掉行注释（保守处理：仅当 # 之前没有未闭合引号时；简化为按行去掉非引号内 #）
  const lines: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = '';
    let inQuote = false;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (ch === '"') { inQuote = !inQuote; line += ch; continue; }
      if (ch === '#' && !inQuote) { break; }
      line += ch;
    }
    lines.push(line);
  }

  const entries: TnsEntry[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // 顶格且包含 '=' 的行 = 别名定义行
    if (line.length > 0 && !/\s/.test(line[0]) && line.includes('=')) {
      const eq = line.indexOf('=');
      const aliasPart = line.slice(0, eq).trim();
      const aliases = aliasPart.split(',').map((a) => a.trim()).filter((a) => a.length > 0);
      const restOfLine = line.slice(eq + 1);
      i++;
      // 收集描述体：直到下一个顶格定义行
      const descLines: string[] = [restOfLine];
      while (i < lines.length) {
        const next = lines[i];
        if (next.length > 0 && !/\s/.test(next[0]) && next.includes('=')) { break; }
        descLines.push(next);
        i++;
      }
      const description = descLines.join('\n').trim();
      if (aliases.length && description.length) {
        entries.push({ aliases, description, ...extractDetails(description) });
      }
    } else {
      i++;
    }
  }
  return entries;
}

function extractDetails(description: string): Pick<TnsEntry, 'host' | 'port' | 'service' | 'sid'> {
  const host = firstMatch(description, /\bHOST\s*=\s*([A-Za-z0-9._-]+)/i);
  const portStr = firstMatch(description, /\bPORT\s*=\s*(\d+)/i);
  const service = firstMatch(description, /\bSERVICE_NAME\s*=\s*([A-Za-z0-9._$#-]+)/i);
  const sid = firstMatch(description, /\bSID\s*=\s*([A-Za-z0-9._$#-]+)/i);
  return {
    host: host || undefined,
    port: portStr ? Number(portStr) : undefined,
    service: service || undefined,
    sid: sid || undefined,
  };
}

function firstMatch(s: string, re: RegExp): string | undefined {
  const m = s.match(re);
  return m ? m[1] : undefined;
}

export function findTnsFile(customPath: string): string | undefined {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');

  const candidates: string[] = [];
  if (customPath) {
    candidates.push(customPath);
  }
  const tnsAdmin = process.env.TNS_ADMIN;
  if (tnsAdmin) {
    candidates.push(path.join(tnsAdmin, 'tnsnames.ora'));
  }
  const oracleHome = process.env.ORACLE_HOME ?? process.env.ORACLE_BASE;
  if (oracleHome) {
    candidates.push(path.join(oracleHome, 'network', 'admin', 'tnsnames.ora'));
  }
  // 常见 Instant Client 位置
  const homedir = (require('os') as typeof import('os')).homedir();
  candidates.push(path.join(homedir, 'oracle', 'network', 'admin', 'tnsnames.ora'));
  candidates.push(path.join(homedir, '.oracle', 'network', 'admin', 'tnsnames.ora')); // Windows Instant Client 惯例
  // 数据库服务器安装目录（无 TNS_ADMIN/ORACLE_HOME 时兜底，如 C:\Oracle\<home>\network\admin）
  candidates.push(...oracleInstallHomeCandidates());

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) { return c; }
    } catch {
      /* 忽略不可访问路径 */
    }
  }
  return undefined;
}

/** 扫描常见数据库安装根目录下的 network/admin/tnsnames.ora（OFA 布局，有界扫描） */
function oracleInstallHomeCandidates(): string[] {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const roots = process.platform === 'win32'
    ? ['C:\\Oracle', 'D:\\Oracle', 'E:\\Oracle', 'C:\\app', 'D:\\app']
    : ['/u01/app/oracle/product', '/u01/app/oracle', '/opt/oracle'];
  const out: string[] = [];
  const pushAdmin = (home: string) => out.push(path.join(home, 'network', 'admin', 'tnsnames.ora'));
  for (const root of roots) {
    let level1: string[] = [];
    try {
      level1 = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(root, d.name));
    } catch {
      continue; // 根目录不存在或不可读
    }
    for (const dir of level1) {
      pushAdmin(dir); // 布局1：<root>\<home>\network\admin（如 C:\Oracle\WINDOWS.X64_193000_db_home）
      try {
        // 布局2：<root>\<user>\product\<version>\dbhome_1\network\admin（如 C:\app\emon\product\19.0.0\dbhome_1）
        for (const ver of fs.readdirSync(path.join(dir, 'product'), { withFileTypes: true })) {
          if (ver.isDirectory()) { pushAdmin(path.join(dir, 'product', ver.name, 'dbhome_1')); }
        }
      } catch {
        /* 无 product 子目录 */
      }
    }
  }
  return out;
}

/** localhost → 127.0.0.1：Windows 上 Node 将 localhost 解析为 IPv6(::1) 优先，而 Oracle 监听器常仅监听 IPv4 回环 */
export function toIpv4Loopback(host: string): string {
  const h = host.trim();
  return /^localhost$/i.test(h) ? '127.0.0.1' : h;
}

/** 连接描述符内的 (HOST = localhost) 归一化为 127.0.0.1（原因同 toIpv4Loopback） */
export function normalizeDescriptorHosts(descriptor: string): string {
  return descriptor.replace(/\(\s*HOST\s*=\s*localhost\s*\)/gi, '(HOST = 127.0.0.1)');
}

export function loadTnsAliases(customPath: string): { file?: string; entries: TnsEntry[]; error?: string } {
  const fs = require('fs') as typeof import('fs');
  const file = findTnsFile(customPath);
  if (!file) {
    return { entries: [], error: customPath ? `未找到 tnsnames.ora: ${customPath}` : '未找到本机 tnsnames.ora（可设置 sqladmin.tns.customPath）' };
  }
  try {
    const content = fs.readFileSync(file, 'utf8');
    return { file, entries: parseTnsNames(content) };
  } catch (e) {
    return { file, entries: [], error: `读取 tnsnames.ora 失败: ${String(e)}` };
  }
}
