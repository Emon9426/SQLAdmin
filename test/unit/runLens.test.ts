/** 行号区执行镜头定位（computeStatementLenses）单元测试 */
import * as assert from 'assert';
import { computeStatementLenses } from '../../src/providers/runLensCore';

describe('runLens · 语句镜头定位（纯函数）', () => {
  it('多语句各得一行镜头，行号为语句起始 0 基行', () => {
    const text = '-- 头注释\nSELECT 1 FROM DUAL;\n\nUPDATE T SET X = 1;\n';
    const lenses = computeStatementLenses(text);
    assert.strictEqual(lenses.length, 2);
    assert.strictEqual(lenses[0].line, 1, '第一条语句在第 2 行（0 基 1）');
    assert.ok(lenses[0].text.includes('SELECT 1'));
    assert.strictEqual(lenses[1].line, 3, '空行后语句行号正确');
    assert.ok(lenses[1].text.includes('UPDATE T'));
  });

  it('PL/SQL 块整体一条镜头（内部分号不拆分）', () => {
    const text = 'BEGIN\n  NULL;\nEND;\nSELECT 1 FROM DUAL;\n';
    const lenses = computeStatementLenses(text);
    assert.strictEqual(lenses.length, 2);
    assert.ok(lenses[0].text.startsWith('BEGIN'));
    assert.strictEqual(lenses[1].line, 3);
  });

  it('注释/空内容不产生镜头', () => {
    assert.deepStrictEqual(computeStatementLenses('-- only comment\n'), []);
    assert.deepStrictEqual(computeStatementLenses(''), []);
    assert.deepStrictEqual(computeStatementLenses('\n\n  \n'), []);
  });

  it('末尾无分号语句仍被收集', () => {
    const lenses = computeStatementLenses('SELECT 1 FROM DUAL');
    assert.strictEqual(lenses.length, 1);
    assert.strictEqual(lenses[0].line, 0);
  });
});
