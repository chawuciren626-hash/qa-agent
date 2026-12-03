import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * irval 单源守卫（P0-1）。
 *
 * 背景：判定链规则（irval）曾同时存在两份拷贝——
 *   aitestharness-ir/irval/                        （规则开发主战场，含 v1.1 的 R1~R5）
 *   aitestharness-tools/aitestharness_tools/irval/ （运行时工具实际 import 的那份）
 * 两份曾经漂移：主战场升到 v1.1（V-39 预期溯源 / V-40 漂移标记），运行时还停在旧版，
 * 结果是"宣称 v1.1、实际运行旧校验"——防线存在但没接进主链路。
 *
 * 本测试是机械防线：任何一份改了而另一份没跟上，CI 必须红。
 * 修复方式只有一种：把 aitestharness-ir/irval/ 整目录同步过去
 * （cp aitestharness-ir/irval/*.py aitestharness-tools/aitestharness_tools/irval/），
 * 禁止只改一边"先让测试过"。
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CANONICAL_DIR = join(repoRoot, 'aitestharness-ir', 'irval');
const RUNTIME_DIR = join(repoRoot, 'aitestharness-tools', 'aitestharness_tools', 'irval');

function listPyFiles(dir) {
  return readdirSync(dir).filter((name) => name.endsWith('.py')).sort();
}

function readAll(dir, files) {
  const contents = {};
  for (const name of files) {
    contents[name] = readFileSync(join(dir, name), 'utf8');
  }
  return contents;
}

test('irval 两份拷贝的文件清单一致（多文件少文件都算漂移）', () => {
  const canonical = listPyFiles(CANONICAL_DIR);
  const runtime = listPyFiles(RUNTIME_DIR);
  assert.deepEqual(
    runtime,
    canonical,
    `irval 文件清单漂移。规范目录: ${JSON.stringify(canonical)}；运行时目录: ${JSON.stringify(runtime)}。` +
      '请以 aitestharness-ir/irval 为准整目录同步。',
  );
});

test('irval 每个文件内容一致（P0-1：运行时必须用与规范同源的校验规则）', () => {
  const files = listPyFiles(CANONICAL_DIR);
  assert.ok(files.length > 0, '规范目录为空——测试挂错位置了');
  const canonical = readAll(CANONICAL_DIR, files);
  const runtime = readAll(RUNTIME_DIR, files);
  const drifted = files.filter((name) => canonical[name] !== runtime[name]);
  assert.deepEqual(
    drifted,
    [],
    `irval 规则漂移文件: ${JSON.stringify(drifted)}。` +
      '运行时校验与规范校验不一致 = 宣称的防线没有生效。' +
      '修复：cp aitestharness-ir/irval/*.py aitestharness-tools/aitestharness_tools/irval/',
  );
});

test('irval 运行时副本必须是 v1.1（R1~R5 预期溯源规则在场）', () => {
  // 直接盯住 v1.1 的三个入口：缺任何一个，说明同步的是更老的版本。
  const guards = {
    'schema_rules.py': 'check_expectation_provenance',
    'xref_rules.py': 'check_unverified_pass_xref',
    'xref_rules.py ': 'check_expect_drift',
  };
  for (const [file, symbol] of Object.entries(guards)) {
    const path = join(RUNTIME_DIR, file.trim());
    assert.ok(statSync(path).isFile(), `${file} 不存在于运行时副本`);
    const text = readFileSync(path, 'utf8');
    assert.ok(
      text.includes(symbol),
      `运行时 irval 缺 ${symbol}（${file}）——同步的是旧版，R1~R5 未进运行时`,
    );
  }
});
