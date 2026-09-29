/**
 * OBJECT_TYPES 分组数据（PL/SQL Developer 风格对象树）单元测试。
 * 树 UI 的渲染顺序/分类集合由此数据驱动——数据错了树就错了。
 */
import * as assert from 'assert';
import { OBJECT_TYPES, ObjectType, newConnectionConfig } from '../../src/driver/types';
import { MockDriver, resetMockDatabase } from '../../src/driver/mockDriver';

describe('OBJECT_TYPES · PL/SQL Developer 风格分组', () => {
  it('代码对象在前、存储对象在后（对齐 PL/SQL Developer 对象浏览器顺序）', () => {
    assert.deepStrictEqual(
      OBJECT_TYPES.slice(0, 7),
      ['FUNCTION', 'PROCEDURE', 'PACKAGE', 'PACKAGE BODY', 'TYPE', 'TYPE BODY', 'TRIGGER'],
    );
    assert.ok(OBJECT_TYPES.indexOf('TABLE') > OBJECT_TYPES.indexOf('TRIGGER'), 'Tables 应在代码对象之后');
    assert.strictEqual(OBJECT_TYPES[OBJECT_TYPES.length - 1], 'SYNONYM');
  });

  it('覆盖主流分类且无重复', () => {
    for (const t of [
      'TABLE', 'VIEW', 'MATERIALIZED VIEW', 'INDEX', 'SEQUENCE', 'SYNONYM',
      'FUNCTION', 'PROCEDURE', 'PACKAGE', 'PACKAGE BODY', 'TYPE', 'TYPE BODY', 'TRIGGER',
    ] as const) {
      assert.ok((OBJECT_TYPES as readonly string[]).includes(t), `缺少分类 ${t}`);
    }
    assert.strictEqual(new Set(OBJECT_TYPES).size, OBJECT_TYPES.length, '分类不得重复');
  });

  it('反向：Mock 对无数据的类型返回空数组（树显示（无），不抛错）', async () => {
    resetMockDatabase();
    const d = new MockDriver(newConnectionConfig({ name: 'T', type: 'mock' }));
    await d.connect('demo');
    for (const t of ['PACKAGE BODY', 'TYPE BODY', 'INDEX', 'MATERIALIZED VIEW', 'JOB'] as ObjectType[]) {
      assert.deepStrictEqual(await d.listObjects('HR', t), [], `${t} 应为空数组`);
    }
    assert.ok((await d.listObjects('HR', 'TABLE')).length > 0, '表类型不受影响');
    await d.close();
  });
});
