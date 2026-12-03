import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectExpectation, inspectCaseExpectations, smokeEligible,
  verdictCeiling, applyCeiling, effectiveState, sourceTypes, expectationStates,
} from '../../scripts/expected-source.mjs';

/**
 * R1~R5 行为一致性守卫（P0-2b 第一步：防发散，不做完全统一）。
 *
 * 背景：R1~R5 有两份活实现——
 *   Python irval（P0-1 单源化的规则真源：V-39 预期溯源 / V-15 无 decide 断言 / 封顶器）
 *   本仓库 scripts/expected-source.mjs（用例格式 expectations[].text/kind，第三份实现）
 * 格式的完全统一是 P0-2b 后续迁移（用例格式 ↔ 契约格式的转换边界另行定稿），
 * 在此之前，两份实现在**共享词汇与关键行为**上必须一致——
 * 词汇表或 R2/R3 判定任何一边单方面变化，这个测试就会红。
 *
 * 停留在纸面的一致不是一致：这里测的是行为（调函数），不是读字符串。
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** irval 契约侧的枚举（读源码常量，避免又一份手抄清单）。 */
function irvalEnums() {
  const enumsPy = readFileSync(join(repoRoot, 'aitestharness-ir', 'irval', 'enums.py'), 'utf8');
  const pick = (name) => {
    const m = enumsPy.match(new RegExp(`"${name}":\\s*\\[([^\\]]+)\\]`));
    assert.ok(m, `irval enums.py 缺 ${name}`);
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  };
  return { states: pick('expect_state'), levels: pick('assert_level') };
}

test('预期状态词汇表与 irval 契约一致（verified/unverified/drifted）', () => {
  assert.deepEqual(expectationStates, ['verified', 'unverified', 'drifted']);
  assert.deepEqual(expectationStates, irvalEnums().states);
});

test('断言分级词汇表与 irval 契约一致（decide/observe）', () => {
  // JS 侧 kind 缺省 decide；irval 侧 level 枚举 decide/observe——两边必须同词汇
  assert.deepEqual(sourceTypes, ['doc', 'human', 'derived', 'model']);
  assert.deepEqual(irvalEnums().levels, ['decide', 'observe']);
});

test('R2 行为一致：model 来源 + verified 必须被拒（模型不能自证）', () => {
  const modelVerified = {
    text: '满 100 减 10', kind: 'decide',
    source: { type: 'model', ref: '推断', quote: '满 100 减 10' },
    state: 'verified', verified_by: 'human:lisi',
  };
  assert.throws(() => inspectExpectation(modelVerified), /R2|model/);
});

test('R2 行为一致：verified 必须有人签字（agent 不能给自己发证书）', () => {
  const docVerified = {
    text: '满 100 减 10', kind: 'decide',
    source: { type: 'doc', ref: 'PRD-v3 §3.2', quote: '满 100 减 10' },
    state: 'verified', verified_by: 'agent:test_case_agent',
  };
  assert.throws(() => inspectExpectation(docVerified), /human/);
});

test('R3 行为一致：无 verified decide 断言的用例 pass 上限是 inconclusive', () => {
  const unverifiedOnly = {
    id: 'CASE-1',
    expectations: [{
      text: '满 100 减 10', kind: 'decide',
      source: { type: 'model', ref: '推断', quote: '满 100 减 10' },
      state: 'unverified',
    }],
  };
  const ceiling = verdictCeiling(unverifiedOnly);
  assert.equal(ceiling.ceiling, 'inconclusive');
  const applied = applyCeiling('pass', unverifiedOnly);
  assert.equal(applied.verdict, 'inconclusive');
  assert.equal(applied.downgraded, true);
});

test('R3 行为一致：有 verified decide 断言时 pass 保留（封顶不越权）', () => {
  const verifiedBacked = {
    id: 'CASE-2',
    expectations: [{
      text: '满 100 减 10', kind: 'decide',
      source: { type: 'doc', ref: 'PRD-v3 §3.2', quote: '满 100 减 10' },
      state: 'verified', verified_by: 'human:lisi',
    }],
  };
  const applied = applyCeiling('pass', verifiedBacked);
  assert.equal(applied.verdict, 'pass');
  assert.equal(applied.downgraded, false);
});

test('R5 行为一致：drifted 折算为 unverified 计（不是"更正过"）', () => {
  assert.equal(effectiveState({ state: 'drifted' }), 'unverified');
  const driftedCase = {
    id: 'CASE-3',
    expectations: [{
      text: '满 100 减 10', kind: 'decide',
      source: { type: 'doc', ref: 'PRD-v3 §3.2', quote: '满 100 减 10' },
      state: 'drifted',
    }],
  };
  assert.equal(verdictCeiling(driftedCase).ceiling, 'inconclusive');
  const smoke = smokeEligible(driftedCase);
  assert.equal(smoke.eligible, false, 'drifted 不得进冒烟集（R1/R5）');
});

test('R1 行为一致：无来源的 decide 断言不进冒烟集', () => {
  const unsourced = {
    id: 'CASE-4',
    expectations: [{ text: '看起来对', kind: 'decide', state: 'unverified' }],
  };
  const smoke = smokeEligible(unsourced);
  assert.equal(smoke.eligible, false);
  assert.match(smoke.reason, /来源/);
});

test('P0-2 转正形态兼容：human 来源 + 人签 = 合法 verified（与 expectation.confirm 的输出一致）', () => {
  const humanConfirmed = {
    text: '满 100 减 10', kind: 'decide',
    source: { type: 'human', ref: 'confirm:human:lisi@202612021200', quote: '满 100 减 10' },
    state: 'verified', verified_by: 'human:lisi',
  };
  const normalized = inspectExpectation(humanConfirmed);
  assert.equal(normalized.state, 'verified');
  // 同一形态在封顶侧也要站得住：pass 保留
  const applied = applyCeiling('pass', { id: 'CASE-5', expectations: [humanConfirmed] });
  assert.equal(applied.verdict, 'pass');
});

test('JS 侧没有第三份词汇（text/kind 之外不得私造状态词）', () => {
  // 未知 state 必须被拒——私造状态词（如 "confirmed"）会让两份实现的判定口径分叉
  assert.throws(() => inspectExpectation({
    text: 'x', kind: 'decide', state: 'confirmed',
    source: { type: 'doc', ref: 'r', quote: 'q' },
  }), /state/);
});

test('irval 单源守卫仍然在位（P0-1 的防线不被本专项破坏）', () => {
  const irvalDir = join(repoRoot, 'aitestharness-tools', 'aitestharness_tools', 'irval');
  const files = readdirSync(irvalDir).filter((n) => n.endsWith('.py')).sort();
  assert.ok(files.length >= 12, 'irval 运行时副本文件缺失');
  const xref = readFileSync(join(irvalDir, 'xref_rules.py'), 'utf8');
  assert.ok(xref.includes('check_unverified_pass_xref'), 'V-39 入口不在运行时副本');
  const schema = readFileSync(join(irvalDir, 'schema_rules.py'), 'utf8');
  assert.ok(schema.includes('check_expectation_provenance'), 'V-39 结构规则不在运行时副本');
});
