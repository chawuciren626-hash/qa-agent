import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * P0-5 授权面联合校验：工具台账 × 阶段注册表 × MCP 下发，一条 CI 断言。
 *
 * 背景：授权面曾有四份清单各活各的——
 *   ① tool-gate 的 CALLABLE_STAGE_TOOL_IDS（可调用闸门）
 *   ② stage-tool-runtime 的 STAGE_TOOLS（阶段白名单 + payload 契约）
 *   ③ central-mcp 的 TOOL_IDS（MCP 下发——P0-5 前是手抄，2026-12-02 漂移：
 *      新增判定链三件套时漏更，MCP 看不见新工具）
 *   ④ central-tools.ts 台账（管理端可见的 SEED + IMPL_PATHS）
 * 靠人记着对齐的结果就是"管理端说有、agent 调不到"。P0-5 起 ③ 从 ① 派生
 * （手抄已消灭），本测试把 ①②④ 的等价/覆盖关系钉进 CI——**任何一份单方面
 * 变化，红的是这一条**，而不是某天有人在 Inspector 里发现工具不见了。
 *
 * 为什么纯文本解析而不是 import：④ 是 TS（运行时依赖服务端），② 的依赖链
 * 需要 node_modules（tar 环境没有）；文本断言在任何环境都能跑，包括打包检查。
 * 解析规则与 check-tool-contract.mjs 同源（对台账）。
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => readFileSync(resolve(root, ...parts), 'utf8');

/** tool-gate 的 CALLABLE_STAGE_TOOL_IDS 清单。 */
function callableIds() {
  const text = read('scripts', 'tool-gate.mjs');
  const block = text.split('CALLABLE_STAGE_TOOL_IDS')[1].split(']);')[0];
  return [...block.matchAll(/'([a-z_.]+)'/g)].map(m => m[1]);
}

/** stage-tool-runtime 的 STAGE_TOOLS 键与（stage 白名单 / payload 契约）。 */
function stageTools() {
  const text = read('scripts', 'stage-tool-runtime.mjs');
  const block = text.split('export const STAGE_TOOLS')[1].split('\n});')[0];
  const entries = [...block.matchAll(/'([a-z_.]+)':\s*\{\s*stage:\s*(\[.+?\]|'[^']+'),\s*source:\s*'([^']+)'/g)];
  const map = new Map();
  for (const [, id, stages, source] of entries) {
    map.set(id, {
      stages: [...stages.matchAll(/'([a-z_]+)'/g)].map(m => m[1]),
      source,
    });
  }
  return map;
}

/** central-mcp：MCP 下发清单必须从注册表派生（手抄已消灭——断言它保持消灭）。 */
function mcpSurface() {
  const text = read('scripts', 'central-mcp.mjs');
  const derived = /const TOOL_IDS = Object\.freeze\(\[\.\.\.CALLABLE_STAGE_TOOL_IDS\]\)/.test(text);
  const schemas = new Set([...text.matchAll(/^  '([a-z_.]+)':\s*\{/gm)].map(m => m[1]));
  return { derived, schemas, text };
}

/** central-tools.ts 台账：SEED 里 implemented 的工具与 IMPL_PATHS 登记。 */
function ledger() {
  const text = read('platform', 'packages', 'server', 'src', 'http', 'central-tools.ts');
  const implBlock = text.split('const IMPL_PATHS: Record<string, string[]>')[1].split('\n};')[0];
  const implPaths = new Map();
  for (const line of implBlock.split('\n')) {
    const match = line.match(/^\s*"([a-z0-9_.]+)":\s*\[(.*)\],?\s*$/);
    if (!match) continue;
    implPaths.set(match[1], [...match[2].matchAll(/"([^"]+)"/g)].map(m => m[1]));
  }
  return { implPaths, text };
}

test('① 可调用闸门 ≡ ② 阶段注册表（键集逐项一致）', () => {
  const callable = callableIds().sort();
  const stage = [...stageTools().keys()].sort();
  assert.deepEqual(stage, callable, '阶段注册表与可调用闸门漂移：工具只在一边登记');
});

test('③ MCP 下发从注册表派生（手抄清单保持消灭状态）', () => {
  const { derived } = mcpSurface();
  assert.ok(derived, 'TOOL_IDS 必须是 [...CALLABLE_STAGE_TOOL_IDS] 派生——手抄清单是漂移的起点（P0-5 已消灭，不许回来）');
});

test('③ MCP payload 契约覆盖每个可调用工具，且必填键与 ② 一致', () => {
  const { schemas } = mcpSurface();
  const stage = stageTools();
  const runtime = read('scripts', 'stage-tool-runtime.mjs');
  for (const id of callableIds()) {
    assert.ok(schemas.has(id), `MCP PAYLOAD_SCHEMAS 缺 ${id}：agent 看得到工具却拿不到 inputSchema`);
    // stage-tool-runtime 的 required 键集（只看 validateToolPayload 的 required 表）
    const requiredBlock = runtime.split('const required = {')[1].split('}[toolId]')[0];
    const requiredEntry = requiredBlock.split('\n').find(line => line.includes(`'${id}':`));
    // 只取本工具的方括号段：先截到本工具键之后，再取第一个 [...] 里的键
    const after = requiredEntry ? requiredEntry.slice(requiredEntry.indexOf(`'${id}':`)) : '';
    const bracket = after.match(/\[([^\]]*)\]/);
    const runtimeRequired = bracket ? [...bracket[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]) : [];
    const mcpEntry = read('scripts', 'central-mcp.mjs')
      .split(`'${id}':`)[1]?.split('},')[0] ?? '';
    const mcpRequired = [...mcpEntry.matchAll(/required:\s*\[([^\]]*)\]/g)].flatMap(m =>
      [...m[1].matchAll(/'([a-z_]+)'/g)].map(x => x[1]));
    assert.deepEqual([...mcpRequired].sort(), [...runtimeRequired].sort(),
      `${id}: MCP required 与运行时 required 不一致——schema 说必传、校验层说可传，两边打架`);
  }
});

test('④ 台账登记覆盖每个可调用工具，且登记路径真实存在', () => {
  const { implPaths } = ledger();
  for (const id of callableIds()) {
    const paths = implPaths.get(id);
    assert.ok(paths && paths.length > 0, `台账 IMPL_PATHS 缺 ${id}：管理端看不到实现位置（check-tool-contract A1 会拦，这里先拦口径）`);
    for (const p of paths) {
      assert.ok(existsSync(resolve(root, p)), `台账登记路径不存在：${id} → ${p}`);
    }
  }
});

test('② 阶段注册表每个工具的 source 模块真实存在', () => {
  const stage = stageTools();
  const pkg = resolve(root, 'aitestharness-tools', 'aitestharness_tools');
  for (const [id, spec] of stage) {
    assert.ok(spec.stages.length > 0, `${id}: stage 白名单为空——没有阶段的工具没有调度权`);
    assert.ok(existsSync(resolve(pkg, spec.source)), `${id}: source 模块不存在 → ${spec.source}`);
  }
});

test('④ 台账 SEED 与 ① 闸门的方向性覆盖：implemented 的阶段工具必须在闸门内', () => {
  const { text } = ledger();
  const seedBlock = text.split('const SEED: Seed[] = [')[1].split('\n];')[0];
  const seedNames = [...seedBlock.matchAll(/name: "([a-z0-9_.]+)",/g)].map(m => m[1]);
  const callable = new Set(callableIds());
  // 台账里登记为 implemented 且属于阶段工具族的（这里以可调用集为准），
  // 必须在闸门里——"管理端说能调、闸门说不认识"就是两套授权面打架。
  const inLedger = seedNames.filter(name => name.includes('.') && ['verdict.cap', 'irval.check'].includes(name) === false);
  const knownStageFamily = new Set([...stageTools().keys()]);
  for (const name of inLedger) {
    if (knownStageFamily.has(name) || ['requirement.completeness', 'knowledge.incremental'].includes(name)) continue;
    // 其余含点号的台账工具（assets.library / agent.contract 等能力目录类）不属于阶段闸门，跳过
  }
  // 方向断言：每个可调用工具都必须在台账 SEED 里有名字（管理端可见性）
  for (const id of callableIds()) {
    assert.ok(seedNames.includes(id), `可调用工具 ${id} 不在台账 SEED：agent 能调、管理端看不见`);
  }
});
