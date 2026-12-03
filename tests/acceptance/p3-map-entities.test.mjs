import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { p3MapEntities } from '../../platform/packages/server/src/db/migrations/steps/2026-12-03-p3-map-entities.ts';
import {
  MAP_STACKS, STACK_L1_SDK, resolveL1, validateAttrsSnapshot,
} from '../../platform/packages/server/src/services/qa-map-model.ts';

/**
 * P3 知识重构 · 地图四实体验收（V3 §6.2 / §八 阶段三，数据层第一批）。
 *
 * 要守住的：
 *   1. 四实体表（Page/Element/Transition/BindingVersion）+ stack 标记落在元素上；
 *   2. 候选链按栈解释 = V3 拍板的四栈优先序原样生效（web: testid→role→css→text→xpath；
 *      android: resource-id→accessibility→text→xpath；小程序: selector）；
 *   3. iOS 缓建是**如实拒绝**（stack_not_built），不是空候选——"没建"与"没候选"分得开；
 *   4. attrs_snapshot 宽松校验：没观察不是错，写了的必须是那个形状；
 *   5. BindingVersion 版本链唯一（element_id, version）——heal 追加不改历史；
 *   6. 迁移幂等。
 */

const makeDb = () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-p3-'));
  const db = new DatabaseSync(join(root, 'web.db'));
  db.exec("CREATE TABLE projects (project_id TEXT PRIMARY KEY, owner_user_id TEXT)");
  db.prepare("INSERT INTO projects VALUES ('proj-a', 'human:u1')").run();
  p3MapEntities.up(db);
  return { db, root };
};

const T = '2026-12-03T00:00:00Z';
const insertPage = (db, pageId, stack, route) =>
  db.prepare(`INSERT INTO qa_map_pages (page_id, project_id, stack, name, route, created_at, created_by, updated_at)
              VALUES (?,?,?,?,?,?,?,?)`).run(pageId, 'proj-a', stack, route, route, T, 'human:u1', T);
const insertElement = (db, elementId, pageId, stack, name, chainJson) =>
  db.prepare(`INSERT INTO qa_map_elements (element_id, page_id, stack, semantic_name, candidate_chain_json,
              created_at, created_by, updated_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run(elementId, pageId, stack, name, chainJson, T, 'human:u1', T);

test('迁移：四表就位、唯一约束生效、幂等', () => {
  const { db, root } = makeDb();
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'qa_map_%'").all().map((r) => r.name);
    for (const t of ['qa_map_pages', 'qa_map_elements', 'qa_map_transitions', 'qa_map_bindings']) {
      assert.ok(tables.includes(t), `${t} 必须存在`);
    }
    // 页面唯一：(project, stack, route)——同路由不同栈是不同页面（小程序路径 ≠ web 路由）
    insertPage(db, 'pg-web', 'web', '/orders');
    insertPage(db, 'pg-mini', 'miniprogram', '/orders');
    assert.throws(() => insertPage(db, 'pg-dup', 'web', '/orders'), /UNIQUE/, '同栈同路由必须拒');
    // 元素唯一：(page, semantic_name)
    insertElement(db, 'el-1', 'pg-web', 'web', '下单按钮', '[]');
    assert.throws(() => insertElement(db, 'el-dup', 'pg-web', 'web', '下单按钮', '[]'), /UNIQUE/, '同页同语义名必须拒');
    // BindingVersion 唯一：(element, version)——heal 追加新版本，版本号不重号
    db.prepare(`INSERT INTO qa_map_bindings (binding_id, element_id, version, selector_kind, selector_value, evidence_json, recorded_at, recorded_by)
                VALUES ('b1','el-1',1,'testid','submit-order','{}',?,?)`).run(T, 'human:u1');
    assert.throws(() => db.prepare(`INSERT INTO qa_map_bindings (binding_id, element_id, version, selector_kind, selector_value, evidence_json, recorded_at, recorded_by)
                VALUES ('b2','el-1',1,'testid','submit-order','{}',?,?)`).run(T, 'human:u1'), /UNIQUE/, '同元素同版本必须拒');
    // 级联：删页面 → 元素/绑定跟着走（bindings FK 到 element，element FK 到 page）
    db.prepare("DELETE FROM qa_map_pages WHERE page_id='pg-web'").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM qa_map_elements").get().n, 0, '删页级联删元素');
    p3MapEntities.up(db); // 幂等
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('定位候选链按栈解释：四栈优先序 = V3 表原样生效，跨栈 kind 被滤掉', () => {
  const { root } = { root: undefined };
  try {
    // web：testid 最优先（V3 表），链里混进 resource-id（安卓 kind）被滤掉
    const web = resolveL1('web', [
      { rank: 1, kind: 'css', value: '.btn-order' },
      { rank: 2, kind: 'resource-id', value: 'com.a:id/order' },   // 非本栈 kind → 滤
      { rank: 3, kind: 'testid', value: 'order-submit' },
      { rank: 4, kind: 'text', value: '下单' },
    ]);
    assert.equal(web.ok, true);
    assert.equal(web.sdk, 'playwright');
    assert.deepEqual(web.candidates.map((c) => c.kind), ['testid', 'css', 'text'],
      '排序听 V3 表（testid 优先），链内 rank 只作同 kind 次序');
    assert.equal(web.first.value, 'order-submit');

    // android：resource-id 最优先
    const android = resolveL1('android', [
      { rank: 1, kind: 'text', value: '下单' },
      { rank: 2, kind: 'resource-id', value: 'com.a:id/order' },
      { rank: 3, kind: 'accessibility', value: '提交订单' },
      { rank: 4, kind: 'testid', value: 'order-submit' },   // web kind → 滤
    ]);
    assert.equal(android.ok, true);
    assert.equal(android.sdk, 'uiautomator2/appium');
    assert.deepEqual(android.candidates.map((c) => c.kind), ['resource-id', 'accessibility', 'text']);

    // 小程序：selector 一档（页面路径在 page.route 上，不在链里）
    const mini = resolveL1('miniprogram', [
      { rank: 1, kind: 'selector', value: '.order-btn' },
      { rank: 2, kind: 'css', value: '.x' },   // 非本栈 kind → 滤
    ]);
    assert.equal(mini.ok, true);
    assert.equal(mini.sdk, 'miniprogram-automator');
    assert.deepEqual(mini.candidates.map((c) => c.kind), ['selector']);

    // 全部候选不可用：如实 no_valid_candidates，不编造
    const none = resolveL1('web', [{ rank: 1, kind: 'resource-id', value: 'x' }]);
    assert.equal(none.ok, false);
    assert.equal(none.reason, 'no_valid_candidates');
  } finally { if (root) rmSync(root, { recursive: true, force: true }); }
});

test('iOS 缓建 = 如实拒绝（stack_not_built），"没建"与"没候选"分得开；SDK 表里 ios 是 null', () => {
  assert.equal(STACK_L1_SDK.ios, null, '缓建是"没有"，不是"有但没配"');
  const deep = resolveL1('ios', [{ rank: 1, kind: 'accessibility-id', value: 'order-submit' }]);
  assert.equal(deep.ok, false);
  assert.equal(deep.reason, 'stack_not_built', '链里明明有 iOS 候选也拒绝——缓建是拍的板（DEC-12）');
  assert.match(deep.message, /缓建|手工/);
  assert.deepEqual([...MAP_STACKS].sort(), ['android', 'ios', 'miniprogram', 'web']);
});

test('attrs_snapshot 三栈通用形状：没观察不是错，写了的必须是那个形状', () => {
  assert.equal(validateAttrsSnapshot(null), null, '快照缺失 = 没观察，不是错');
  assert.equal(validateAttrsSnapshot({}), null, '空对象 = 观察到但没写分区，合法');
  assert.equal(validateAttrsSnapshot({
    anchor: { neighbor: '订单编号', direction: 'inside' },
    rowScope: { keyField: 'order_id' },
    stateVariants: [{ state: 'disabled', attrs: { disabled: true } }],
  }), null, '三分区全写且形状正确');
  assert.match(validateAttrsSnapshot([]), /对象/, '数组不是快照');
  assert.match(validateAttrsSnapshot({ anchor: { direction: 'beside' } }), /before|after|inside/, '方向词出圈必须拒');
  assert.match(validateAttrsSnapshot({ stateVariants: [{ nope: 1 }] }), /state/, '状态变体缺 state 必须拒');
});
