#!/usr/bin/env node
/**
 * P0-6 合流闸门（merge gate）：一条命令跑完 PR 必须过的全部守卫。
 *
 * 为什么本地要有这一条：CI（engineering-tests.yml）会跑 `npm test` 全量，
 * 但本地推送前有它，红在本地比红在 CI 便宜一个来回——尤其本仓库的守卫
 * 多数是"零依赖秒级"的（文本断言/冒烟脚本），没有理由等到 CI 才发现。
 *
 * 纳入清单的判据（缺一不可）：
 *   1. 零外部依赖——node + python3 就能跑，任何环境（tar 解包/打包检查）同一条命令；
 *   2. 防的是"漂移"而不是"功能"——每条守卫都钉着一份跨文件契约
 *      （单源/词汇表/授权面/场景覆盖），任何一份被单方面改动它就红；
 *   3. 快——全套 < 1 分钟，不给人"跳过闸门"的理由。
 *
 * 依赖 node_modules 的测试（stage-tool-runtime / central-mcp 等）**故意不在
 * 这里**：本地 tar 环境没有依赖装不了假绿，它们归 CI（npm test）管——
 * 这条边界写在 docs/施工治理-PR化与merge-gate.md。
 *
 * 退出码：0 = 可合流；1 = 有红。摘要逐条列名，失败处直接给出复跑命令。
 */
import { spawnSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PYTHON = process.env.QA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NO_DEP = '--experimental-strip-types';   // 验收测试直连 TS 源码（P0-4）

/** 逐条守卫。name 唯一；cmd 为可复跑的命令行。 */
const GUARDS = [
  // ---- JS 验收守卫（零依赖）----
  { name: '授权面联合校验（台账×阶段注册×MCP 下发）',
    cmd: ['node', ['--test', NO_DEP, 'tests/acceptance/authorization-surface-union.test.mjs']] },
  { name: 'irval 单源守卫（规范侧 ≡ 运行时侧）',
    cmd: ['node', ['--test', NO_DEP, 'tests/acceptance/irval-single-source.test.mjs']] },
  { name: 'R1~R5 行为一致性（JS 侧 vs irval 词汇）',
    cmd: ['node', ['--test', NO_DEP, 'tests/acceptance/expected-source-parity.test.mjs']] },
  { name: '缺陷对账（双账本/报告落盘/批模式）',
    cmd: ['node', ['--test', NO_DEP, 'tests/acceptance/reconcile-defect-ledgers.test.mjs']] },
  { name: '通知链（事件落库/SSE/游标/回执）',
    cmd: ['node', ['--test', NO_DEP, 'tests/acceptance/capability-events.test.mjs']] },
  { name: 'P1 任务解耦（全局任务/N:1/flow 闸门/迁移幂等）',
    cmd: ['node', ['--test', NO_DEP, 'tests/acceptance/p1-task-decouple.test.mjs']] },
  { name: '每日对账巡检（旁路语义/通知口径/失败隔离）',
    cmd: ['node', ['--test', NO_DEP, 'tests/acceptance/qa-daily-reconcile-sweep.test.mjs']] },
  { name: '引擎边界（267 符号清单/10 引擎模块/单一加载点）',
    cmd: ['node', ['--test', 'tests/acceptance/engine-boundary.test.mjs']] },
  { name: 'P3 地图四实体（stack 标记/四栈解释/iOS 缓建口径/快照形状）',
    cmd: ['node', ['--test', NO_DEP, 'tests/acceptance/p3-map-entities.test.mjs']] },
  // ---- 台账契约 ----
  { name: '工具台账契约（A1 登记/A2 路径/A3 描述/A4 漂移）',
    cmd: ['node', ['scripts/check-tool-contract.mjs']] },
  // ---- 判定链核心脚本语法 ----
  { name: '核心脚本语法（MCP/阶段注册/场景/闸门/对账）',
    cmd: ['node', ['--check', 'scripts/central-mcp.mjs'], ['--check', 'scripts/stage-tool-runtime.mjs'],
                   ['--check', 'scripts/stage-tool-scenarios.mjs'], ['--check', 'scripts/tool-gate.mjs'],
                   ['--check', 'scripts/reconcile-defect-ledgers.mjs'], ['--check', 'scripts/expected-source.mjs']] },
  // ---- Python：irval 用例集 + 冒烟 ----
  { name: 'irval 用例集（123 条，含 V-39/V-40）',
    cmd: [PYTHON, ['-m', 'irval', 'suite']], cwd: 'aitestharness-ir' },
  { name: '判定链冒烟（封顶/确认流/契约适配/归因/授权/基线/工具）',
    cmd: [PYTHON, ['tests/smoke_verdict_cap.py'], ['tests/smoke_expectation_confirm.py'],
                   ['tests/smoke_exec_contract.py'], ['tests/smoke_attribution.py'],
                   ['tests/smoke_authorization.py'], ['tests/smoke_baseline.py'],
                   ['tests/smoke_tools.py']], cwd: 'aitestharness-tools' },
];

const COLOR = !process.env.NO_COLOR && process.stdout.isTTY;
const GREEN = COLOR ? '\x1b[32m' : '';
const RED = COLOR ? '\x1b[31m' : '';
const COLOR_OFF = COLOR ? '\x1b[0m' : '';
const print = text => process.stdout.write(`${text}\n`);

/** 跑一条守卫（可能含多个子命令，全过才算过）。返回结果与失败输出行。 */
function runGuard(guard) {
  const [bin, ...argSets] = guard.cmd;
  const output = [];
  for (const args of argSets) {
    const started = Date.now();
    const result = spawnSync(bin, args, { cwd: resolve(ROOT, guard.cwd ?? '.'), encoding: 'utf8', timeout: 120_000 });
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    if (result.status !== 0) {
      const tail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split('\n').slice(-6);
      output.push(`${bin} ${args.join(' ')}（${seconds}s，退出 ${result.status}）`, ...tail.map(line => `  ${line}`));
      return { name: guard.name, ok: false, output };
    }
  }
  return { name: guard.name, ok: true, output };
}

print(`${'='.repeat(64)}\n合流闸门：P0 施工治理（${GUARDS.length} 条守卫，全部零外部依赖）\n${'='.repeat(64)}`);
const results = [];
for (const guard of GUARDS) {
  const item = runGuard(guard);
  results.push(item);
  print(`${item.ok ? `${GREEN}✔${COLOR_OFF}` : `${RED}✖${COLOR_OFF}`} ${item.name}`);
}

const total = results.length;
const failed = results.filter(item => !item.ok).length;
if (failed === 0) {
  print(`\n${GREEN}合流闸门：${total}/${total} 全绿${COLOR_OFF}——本地守卫全过；依赖 node_modules 的全量（npm test）仍归 CI。`);
  process.exit(0);
}
print(`\n${'='.repeat(64)}\n${RED}合流闸门：${failed}/${total} 红条${COLOR_OFF}\n${'='.repeat(64)}`);
for (const item of results.filter(r => !r.ok)) {
  print(`  ${RED}✖ ${item.name}${COLOR_OFF}`);
  for (const line of item.output) print(`      ${line}`);
}
print(`\n  复跑单条：见上方各条目命令；全量：node scripts/merge-gate.mjs\n`);
process.exit(1);
