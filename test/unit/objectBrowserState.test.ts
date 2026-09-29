/**
 * 对象浏览器状态纯逻辑（objectBrowserState）单元测试：
 * 连接自动命名、类型过滤 + 搜索过滤。
 */
import * as assert from 'assert';
import { deriveConnectionName, visibleGroups, initialState } from '../../src/ui/objectBrowserState';
import { DbObjectRef } from '../../src/driver/types';

const ref = (type: string, name: string): DbObjectRef => ({ schema: 'HR', type: type as DbObjectRef['type'], name });

describe('objectBrowserState · 对象浏览器逻辑', () => {
  it('连接名自动派生：user@service / user@host / mock', () => {
    assert.strictEqual(
      deriveConnectionName({ username: 'HR', serviceName: 'FREEPDB1', host: 'ignored', connectString: '', type: 'oracle' }),
      'HR@FREEPDB1',
    );
    assert.strictEqual(
      deriveConnectionName({ username: 'system', serviceName: '', host: 'db.example.com', connectString: '', type: 'oracle' }),
      'system@db.example.com',
    );
    assert.strictEqual(
      deriveConnectionName({ username: '', serviceName: '', host: '', connectString: '', type: 'mock' }),
      'MOCK 演示库',
    );
  });

  it('visibleGroups：all 时空组也保留（分组骨架），搜索命中才保留', () => {
    const objects = { TABLE: [ref('TABLE', 'EMPLOYEES'), ref('TABLE', 'DEPARTMENTS')], VIEW: [] as DbObjectRef[] };
    const all = visibleGroups({ typeFilter: 'all', searchText: '', objects });
    assert.ok(all.some((g) => g.type === 'TABLE' && g.objects.length === 2));
    assert.ok(all.some((g) => g.type === 'VIEW' && g.objects.length === 0), 'all 模式空组保留骨架');

    const hit = visibleGroups({ typeFilter: 'all', searchText: 'depart', objects });
    assert.strictEqual(hit.length, 1);
    assert.strictEqual(hit[0].objects[0].name, 'DEPARTMENTS');

    const none = visibleGroups({ typeFilter: 'all', searchText: 'zzz', objects });
    assert.strictEqual(none.length, 0, '无命中无组');
  });

  it('visibleGroups：类型过滤仅取指定类型；搜索大小写不敏感', () => {
    const objects = { TABLE: [ref('TABLE', 'EMP')], SEQUENCE: [ref('SEQUENCE', 'SEQ_EMPLOYEES')] };
    const onlySeq = visibleGroups({ typeFilter: 'SEQUENCE', searchText: '', objects });
    assert.strictEqual(onlySeq.length, 1);
    assert.strictEqual(onlySeq[0].type, 'SEQUENCE');
    const ci = visibleGroups({ typeFilter: 'SEQUENCE', searchText: 'seq_emp', objects });
    assert.strictEqual(ci[0].objects.length, 1, '小写搜索命中大写对象名');
  });

  it('initialState：干净初始（无连接/无对象/all/空搜索）', () => {
    const s = initialState();
    assert.deepStrictEqual(s.connections, []);
    assert.strictEqual(s.typeFilter, 'all');
    assert.strictEqual(s.searchText, '');
  });
});
