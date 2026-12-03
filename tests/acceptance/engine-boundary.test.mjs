import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * P2 第一项：引擎边界 CI 断言（V3 §八 阶段二验收："边界断言进 CI"）。
 *
 * 背景（DEC-1 / S4）：引擎保留 + 产品自有，上游按节奏合并（0.2.18/0.2.20）。
 * 平台消费引擎有两个面：
 *   ① `@prismshadow/penguin-core` 的具名导入（267 个符号，见 scripts/engine-boundary.json）；
 *   ② qaEngineModule(name) 的引擎模块加载（10 个 scripts/*.mjs）。
 * 上游合并最贵的破坏是"删了/改名了一个平台在用的导出，编译期才发现全站红"——
 * 本守卫把这两个面钉进 CI：**合并前就红在断言上，而不是合并后的类型错误海洋里**。
 *
 * 红的三种情况（都是"边界变了但没人评审"）：
 *   1. 平台新增了清单外的 core 符号导入——先评审（这是边界面扩大），再更新清单；
 *   2. 清单里 core-local 的符号从 core 导出面消失了——上游删了/改名了平台在用的东西；
 *   3. qaEngineModule 加载的引擎模块文件不存在——引擎侧动了脚本而平台没跟上。
 *
 * 为什么是文本解析而不是 import：core-local 的解析形态（kind）必须在**无 node_modules
 * 的环境**也能算出来（tar 环境/打包检查/CI 装依赖前的 lint 阶段都能跑）；外部桶
 * （@prismshadow/amsp）文本不可达，如实标 external-barrel——归 amsp 自己的版本管，
 * 本守卫对它不误报（保守分类：拿不准的标 external，宁可少保护也不错杀）。
 *
 * 清单更新纪律：改边界的 PR 必须带上清单 diff——"边界面变化"本身就是需要评审的事件。
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER_SRC = join(ROOT, 'platform', 'packages', 'server', 'src');
const CORE_SRC = join(ROOT, 'platform', 'packages', 'core', 'src');

/** 递归收集 .ts 文件（跳过测试与产物目录）。 */
function walkTs(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTs(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

const serverFiles = walkTs(SERVER_SRC);
// 慢盘环境（网络挂载/CI 冷缓存）下读一遍用全程：542 个文件读 4 遍 = 28s，读 1 遍 = 7s。
const fileTexts = serverFiles.map((file) => ({ file, text: readFileSync(file, 'utf8') }));

/** 平台从 core 包导入的具名符号：symbol → 文件集合。 */
function collectCoreImports() {
  const imports = new Map();
  for (const { file, text } of fileTexts) {
    const re = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']@prismshadow\/penguin-core["']/gs;
    for (const m of text.matchAll(re)) {
      for (let sym of m[1].split(',')) {
        sym = sym.trim().replace(/^type\s+/, '').trim();
        if (!sym) continue;
        if (!imports.has(sym)) imports.set(sym, new Set());
        imports.get(sym).add(relative(SERVER_SRC, file));
      }
    }
  }
  return imports;
}

/** core 单文件的导出面：具名 + star 目标（多行大括号用 s 旗标）。 */
function exportsOf(path) {
  const text = readFileSync(path, 'utf8');
  const named = new Set();
  const stars = [];
  for (const m of text.matchAll(/export\s+(?:type\s+)?\{([^}]+)\}\s*(?:from\s*["']([^"']+)["'])?;?/gs)) {
    for (let sym of m[1].split(',')) {
      sym = sym.trim().replace(/^type\s+/, '').trim().split(/\s+as\s+/).pop().trim();
      if (sym) named.add(sym);
    }
    if (m[2]) stars.push(m[2]);
  }
  for (const m of text.matchAll(/export\s+\*\s+from\s+["']([^"']+)["']/g)) stars.push(m[1]);
  for (const m of text.matchAll(/export\s+(?:const|function|class|abstract\s+class|let|var)\s+([A-Za-z0-9_]+)/g)) named.add(m[1]);
  for (const m of text.matchAll(/export\s+(?:type|interface|enum)\s+([A-Za-z0-9_]+)/g)) named.add(m[1]);
  return { named, stars };
}

/** core 相对引用 → 真实文件（.js → .ts / 目录 index.ts；外部包返回 null）。 */
function coreFile(rel) {
  if (rel.startsWith('@')) return null;
  let p = join(CORE_SRC, rel);
  if (existsSync(p)) return p;
  if (rel.endsWith('.js')) {
    p = join(CORE_SRC, rel.slice(0, -3) + '.ts');
    if (existsSync(p)) return p;
    p = join(CORE_SRC, rel.slice(0, -3), 'index.ts');
    if (existsSync(p)) return p;
  }
  return null;
}

/** core 局部导出面（从 index.ts 传递展开 star，深度 8）。 */
function coreSurface() {
  const seen = new Set();
  const surface = new Set();
  const visit = (rel, depth) => {
    if (depth > 8 || seen.has(rel)) return;
    seen.add(rel);
    const file = coreFile(rel);
    if (!file) return;
    const { named, stars } = exportsOf(file);
    for (const n of named) surface.add(n);
    for (const s of stars) visit(s, depth + 1);
  };
  visit('index.ts', 0);
  return surface;
}

/** qaEngineModule 加载的引擎模块名集合。 */
function collectEngineModules() {
  const names = new Set();
  for (const { file, text } of fileTexts) {
    for (const m of text.matchAll(/qaEngineModule\(\s*["']([a-z-]+)["']\s*\)/g)) names.add(m[1]);
  }
  return names;
}

test('① 平台导入的每个 core 符号都在边界清单里（新增导入必须先评审）', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'scripts', 'engine-boundary.json'), 'utf8'));
  const imports = collectCoreImports();
  const unknown = [...imports.keys()].filter((s) => !(s in manifest.symbols));
  assert.deepEqual(unknown, [],
    `发现清单外的 core 符号导入：${unknown.join(', ')}——边界面扩大了，先评审再更新 scripts/engine-boundary.json（清单 diff 与使用进同一次 PR）`);
});

test('① 清单里 core-local 的符号仍存在于 core 导出面（上游删改平台在用的导出 → 合并前红）', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'scripts', 'engine-boundary.json'), 'utf8'));
  const surface = coreSurface();
  const lost = Object.entries(manifest.symbols)
    .filter(([, kind]) => kind === 'core-local')
    .map(([s]) => s)
    .filter((s) => !surface.has(s));
  assert.deepEqual(lost, [],
    `core 导出面不再包含平台在用的符号：${lost.join(', ')}——上游合并删改了边界，恢复符号或显式评审迁移方案后更新清单`);
});

test('② qaEngineModule 加载的每个引擎模块文件真实存在（引擎动了脚本 → 平台先知道）', () => {
  const names = collectEngineModules();
  assert.ok(names.size >= 5, `引擎模块加载点过少（${names.size}）——扫描逻辑或边界形态变了，人工核对`);
  const missing = [...names].filter((n) => !existsSync(join(ROOT, 'scripts', `${n}.mjs`)));
  assert.deepEqual(missing, [],
    `qaEngineModule 加载的模块缺文件：${missing.map((n) => `${n}.mjs`).join(', ')}——引擎侧已动，平台侧要么跟进要么下线调用`);
});

test('② 引擎模块只经 qa-engine.ts 单一加载点（第二份加载通道 = 下一处"宣称 v1.1 运行旧校验"）', () => {
  const offenders = [];
  for (const { file, text } of fileTexts) {
    const rel = relative(SERVER_SRC, file).replaceAll('\\', '/');
    if (rel === 'services/qa-engine.ts') continue; // 单一加载点本体
    // 直连 scripts/*.mjs 的 import/require（qaEngineModule 之外的通道）
    if (/(?:from\s*|require\(\s*)["'][^"']*scripts\/[a-z-]+\.mjs["']/.test(text)) offenders.push(rel);
    // 绕过 qaEngineModule 拼路径再 import 的（resolve(root, "scripts", ...) 模式出逃）
    if (/["']scripts["']\s*,\s*\$\{|scripts\/(?!\.)/.test(text) && /import\(/.test(text) && rel !== 'services/qa-engine.ts') {
      if (/import\s*\(\s*resolve\(/.test(text)) offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, [],
    `引擎模块被 qa-engine.ts 之外直接加载：${offenders.join(', ')}——单源加载点是授权/启停/指纹的枢纽，绕过即失控`);
});
