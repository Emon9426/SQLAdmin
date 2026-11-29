/** tnsnames.ora 解析测试（F1-05） */
import * as assert from 'assert';
import { parseTnsNames, toIpv4Loopback, normalizeDescriptorHosts } from '../../src/core/tns';

const SAMPLE = `# tnsnames.ora Network Configuration File
ORCL =
  (DESCRIPTION =
    (ADDRESS = (PROTOCOL = TCP)(HOST = db-server-01)(PORT = 1521))
    (CONNECT_DATA =
      (SERVER = DEDICATED)
      (SERVICE_NAME = orcl.example.com)
    )
  )

DEV_REMOTE,DEV_ALIAS =
  (DESCRIPTION =
    (ADDRESS_LIST =
      (ADDRESS = (PROTOCOL = TCP)(HOST = 10.0.0.5)(PORT = 1522))
    )
    (CONNECT_DATA =
      (SID = devdb)
    )
  )

XE =
  (DESCRIPTION =
    (ADDRESS = (PROTOCOL = TCP)(HOST = localhost)(PORT = 1521))
    (CONNECT_DATA = (SERVICE_NAME = XEPDB1))
  )
`;

describe('tns · tnsnames.ora 解析', () => {
  const entries = parseTnsNames(SAMPLE);

  it('解析全部别名定义', () => {
    assert.strictEqual(entries.length, 3);
  });

  it('提取 HOST/PORT/SERVICE_NAME', () => {
    const orcl = entries.find((e) => e.aliases.includes('ORCL'))!;
    assert.strictEqual(orcl.host, 'db-server-01');
    assert.strictEqual(orcl.port, 1521);
    assert.strictEqual(orcl.service, 'orcl.example.com');
  });

  it('一行多别名展开', () => {
    const dev = entries.find((e) => e.aliases.includes('DEV_REMOTE'))!;
    assert.deepStrictEqual(dev.aliases, ['DEV_REMOTE', 'DEV_ALIAS']);
    assert.strictEqual(dev.host, '10.0.0.5');
    assert.strictEqual(dev.sid, 'devdb');
  });

  it('注释行被忽略', () => {
    assert.ok(!entries.some((e) => e.aliases.some((a) => a.includes('tnsnames.ora'))));
  });

  it('嵌套括号完整保留在 description 中', () => {
    const xe = entries.find((e) => e.aliases.includes('XE'))!;
    assert.ok(xe.description.includes('SERVICE_NAME'));
    assert.ok((xe.description.match(/\(/g) ?? []).length === (xe.description.match(/\)/g) ?? []).length);
  });

  it('空内容返回空数组', () => {
    assert.strictEqual(parseTnsNames('').length, 0);
    assert.strictEqual(parseTnsNames('# only a comment\n').length, 0);
  });
});

describe('tns · 回环地址归一化（localhost → 127.0.0.1）', () => {
  it('toIpv4Loopback：localhost 各写法归一化，其余原样', () => {
    assert.strictEqual(toIpv4Loopback('localhost'), '127.0.0.1');
    assert.strictEqual(toIpv4Loopback('LOCALHOST'), '127.0.0.1');
    assert.strictEqual(toIpv4Loopback('  localhost '), '127.0.0.1');
    assert.strictEqual(toIpv4Loopback('db.example.com'), 'db.example.com');
    assert.strictEqual(toIpv4Loopback('192.168.1.10'), '192.168.1.10');
  });

  it('normalizeDescriptorHosts：描述符内 (HOST = localhost) 各间距写法均归一化', () => {
    assert.strictEqual(
      normalizeDescriptorHosts('(ADDRESS=(PROTOCOL=TCP)(HOST=localhost)(PORT=1521))'),
      '(ADDRESS=(PROTOCOL=TCP)(HOST = 127.0.0.1)(PORT=1521))',
    );
    assert.strictEqual(
      normalizeDescriptorHosts('(HOST = localhost)'),
      '(HOST = 127.0.0.1)',
    );
    assert.strictEqual(
      normalizeDescriptorHosts('(HOST=LocalHost)'),
      '(HOST = 127.0.0.1)',
    );
    assert.strictEqual(
      normalizeDescriptorHosts('(HOST = db01)'),
      '(HOST = db01)',
    );
  });
});

describe('oracleDriver · resolveConnectString（TNS 别名展开 + 回环归一化）', () => {
  const { resolveConnectString } = require('../../src/driver/oracleDriver');
  const { newConnectionConfig } = require('../../src/driver/types');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  /** 真实机器根因场景：HOST=localhost 的别名（Windows Node 解析 ::1 而监听器仅监听 IPv4） */
  const TNS_FILE = path.join(os.tmpdir(), `sqladmin-tns-${process.pid}.ora`);
  fs.writeFileSync(TNS_FILE, `# test tnsnames
ORCLLOCAL =
  (DESCRIPTION =
    (ADDRESS = (PROTOCOL = TCP)(HOST = localhost)(PORT = 1521))
    (CONNECT_DATA =
      (SERVER = DEDICATED)
      (SERVICE_NAME = orcl)
    )
  )

PROD_REMOTE =
  (DESCRIPTION =
    (ADDRESS = (PROTOCOL = TCP)(HOST = db-remote-01)(PORT = 1521))
    (CONNECT_DATA = (SERVICE_NAME = prod.example.com))
  )
`);

  const cfg = (over: Record<string, unknown>) => newConnectionConfig({
    type: 'oracle', username: 'HR', ...over,
  });

  it('tns 模式：别名展开为完整描述符，HOST=localhost 归一化为 127.0.0.1', async () => {
    const s = await resolveConnectString(cfg({ mode: 'tns', tnsAlias: 'orcllocal', tnsFile: TNS_FILE }));
    assert.ok(s.startsWith('(DESCRIPTION'), '应为展开的描述符');
    assert.ok(s.includes('(HOST = 127.0.0.1)'), 'localhost 必须归一化');
    assert.ok(s.includes('(SERVICE_NAME = orcl)'));
    assert.ok(!/localhost/i.test(s), '描述符内不得残留 localhost');
  });

  it('tns 模式：远程主机别名保持原样（不过度改写）', async () => {
    const s = await resolveConnectString(cfg({ mode: 'tns', tnsAlias: 'PROD_REMOTE', tnsFile: TNS_FILE }));
    assert.ok(s.includes('(HOST = db-remote-01)'));
    assert.ok(!s.includes('127.0.0.1'));
  });

  it('basic 模式：host=localhost 归一化；显式 IP/域名原样', async () => {
    assert.strictEqual(await resolveConnectString(cfg({ mode: 'basic', host: 'localhost', port: 1521, serviceName: 'orcl' })), '127.0.0.1:1521/orcl');
    assert.strictEqual(await resolveConnectString(cfg({ mode: 'basic', host: 'db01.example.com', port: 1522, serviceName: 'x' })), 'db01.example.com:1522/x');
  });

  it('connstring 模式：Easy Connect 与完整描述符中的 localhost 均归一化', async () => {
    assert.strictEqual(await resolveConnectString(cfg({ mode: 'connstring', connectString: 'localhost:1521/orcl' })), '127.0.0.1:1521/orcl');
    assert.strictEqual(await resolveConnectString(cfg({ mode: 'connstring', connectString: 'localhost/orcl' })), '127.0.0.1/orcl');
    const s = await resolveConnectString(cfg({ mode: 'connstring', connectString: '(DESCRIPTION=(ADDRESS=(HOST=localhost)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=orcl)))' }));
    assert.ok(s.includes('(HOST = 127.0.0.1)'));
  });

  it('反向：别名不存在 → ORA-12154 且列出可用别名', async () => {
    await assert.rejects(
      resolveConnectString(cfg({ mode: 'tns', tnsAlias: 'NOPE', tnsFile: TNS_FILE })),
      /ORA-12154[\s\S]*NOPE[\s\S]*ORCLLOCAL[\s\S]*PROD_REMOTE/,
    );
  });

  it('反向：tns 文件缺失 → ORA-12154 明确指引；别名/连接串为空同理', async () => {
    await assert.rejects(
      resolveConnectString(cfg({ mode: 'tns', tnsAlias: 'X', tnsFile: path.join(os.tmpdir(), `no-such-${Date.now()}.ora`) })),
      /ORA-12154/,
    );
    await assert.rejects(resolveConnectString(cfg({ mode: 'tns', tnsAlias: '', tnsFile: TNS_FILE })), /ORA-12154/);
    await assert.rejects(resolveConnectString(cfg({ mode: 'connstring', connectString: '  ' })), /ORA-12154/);
  });
});
