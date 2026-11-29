/**
 * OBJECT_TYPES 分组数据（PL/SQL Developer 风格对象树）单元测试。
 * 树 UI 的渲染顺序/分类集合由此数据驱动——数据错了树就错了。
 * 「无对象的类型返回空数组」语义由实库集成覆盖（oracle.test.ts ORA-12 / suite.ts TC-08）。
 */
import * as assert from 'assert';
import { OBJECT_TYPES } from '../../src/driver/types';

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
});
