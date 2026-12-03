import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweepDailyReconcile } from '../../platform/packages/server/src/services/qa-defect-sweep.ts';

/**
 * P0-3 遗留项接线验收：缺陷对账每日巡检（V3 §6.4"每日定时"的第三个挂点）。
 *
 * 对账三挂点已齐：run 收尾（P0-3）/ CI（merge-gate 守卫）/ 每日定时（本件）。
 * 巡检是审计旁路——永远不拦任何东西；有 findings 通知 owner，失败记 errors。
 *
 * 两条路径都真：
 *   - 成功/通知路径用注入的 fake 对账（strip-types 直连环境 qa-engine 的 require
 *     不可用，生产 CJS 编译不受影响——注入点是给测试的，组件层走缺省真源）；
 *   - 缺省路径在集成未启用时的行为（所有项目 failed + onProjectError）照实断言。
 */

const makeDb = () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-sweep-'));
  const db = new DatabaseSync(join(root, 'web.db'));
  db.exec("CREATE TABLE projects (project_id TEXT PRIMARY KEY, owner_user_id TEXT)");
  return { db, root };
};

const okSummary = (projectId, findings, byKind = {}) => ({
  ok: true, projectId, findings, warnings: 0, reportsWritten: 0, findingsByKind: byKind,
});

test('成功路径：有 findings 通知 owner，0 findings 静默，无 owner 不通知', () => {
  const { db, root } = makeDb();
  try {
    db.prepare("INSERT INTO projects VALUES ('p-a', 'human:owner-a'), ('p-b', 'human:owner-b'), ('p-c', NULL)").run();
    const notifications = [];
    const failures = [];
    const summary = sweepDailyReconcile({
      db,
      projects: [
        { projectId: 'p-a', ownerUserId: 'human:owner-a' },
        { projectId: 'p-b', ownerUserId: 'human:owner-b' },
        { projectId: 'p-c', ownerUserId: null }, // 无 owner：发现也不通知（没处送）
      ],
      notify: (userId, event) => notifications.push({ userId, event }),
      onProjectError: (projectId, error) => failures.push({ projectId, error }),
      reconcile: (db, projectId) => {
        if (projectId === 'p-a') return okSummary(projectId, 2, { missing_session: 1, orphan_defect: 1 });
        return okSummary(projectId, 0);
      },
      now: () => new Date('2026-12-03T08:00:00Z'),
    });
    assert.equal(summary.projects, 3);
    assert.equal(summary.swept, 3, '三个项目全部巡过');
    assert.equal(summary.failed, 0);
    assert.equal(summary.totalFindings, 2, '只有 p-a 有差异');
    assert.equal(summary.notified, 1, '只有 p-a 的 owner 被通知');
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].userId, 'human:owner-a');
    assert.equal(notifications[0].event.type, 'qa_reconcile_findings');
    assert.equal(notifications[0].event.projectId, 'p-a');
    assert.deepEqual(notifications[0].event.findingsByKind, { missing_session: 1, orphan_defect: 1 });
    assert.equal(notifications[0].event.sweptAt, '2026-12-03T08:00:00.000Z', '巡检时间来自注入的时钟');
    assert.equal(failures.length, 0);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('失败路径：单项目对账失败只记该项目的错，旁路语义——不拦其他项目', () => {
  const { db, root } = makeDb();
  try {
    db.prepare("INSERT INTO projects VALUES ('p-ok', 'human:o1'), ('p-bad', 'human:o2')").run();
    const failures = [];
    const notifications = [];
    const summary = sweepDailyReconcile({
      db,
      projects: [
        { projectId: 'p-bad', ownerUserId: 'human:o2' },
        { projectId: 'p-ok', ownerUserId: 'human:o1' },
      ],
      notify: (userId, event) => notifications.push({ userId, event }),
      onProjectError: (projectId, error) => failures.push({ projectId, error }),
      reconcile: (db, projectId) => {
        if (projectId === 'p-bad') return { ok: false, projectId, findings: 0, warnings: 0, reportsWritten: 0, findingsByKind: {}, error: 'engine module exploded' };
        return okSummary(projectId, 1, { orphan_defect: 1 });
      },
    });
    assert.equal(summary.failed, 1, '只有坏项目计失败');
    assert.equal(summary.swept, 1, '好项目照常巡过——旁路不拦旁路');
    assert.equal(summary.totalFindings, 1, '坏项目的 findings 不计入（它没巡成）');
    assert.deepEqual(failures, [{ projectId: 'p-bad', error: 'engine module exploded' }]);
    assert.equal(notifications.length, 1, '好项目照常通知');
    assert.equal(summary.results.find((r) => r.projectId === 'p-bad').error, 'engine module exploded');
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('集成未启用形状（qaEnabled=false 时组件层缺省实现的返回）：如实 failed，不静默吞', () => {
  const { db, root } = makeDb();
  try {
    db.prepare("INSERT INTO projects VALUES ('p-x', 'human:ox')").run();
    const failures = [];
    // 组件层缺省真源在集成未启用时的返回形状（qa-defect-reconcile.ts catch 的产物）：
    // ok=false + error 原样带出。巡检核心对它的处理：计 failed、交 onProjectError、不拦其他项目。
    const disabled = (db, projectId) => ({
      ok: false, projectId, findings: 0, warnings: 0, reportsWritten: 0, findingsByKind: {},
      error: 'AITestHarness integration is disabled',
    });
    const summary = sweepDailyReconcile({
      db,
      projects: [{ projectId: 'p-x', ownerUserId: 'human:ox' }, { projectId: 'p-y', ownerUserId: 'human:oy' }],
      reconcile: disabled,
      onProjectError: (projectId, error) => failures.push({ projectId, error }),
    });
    assert.equal(summary.failed, 2);
    assert.equal(summary.swept, 0);
    assert.equal(summary.notified, 0, '失败的项目不产生通知');
    assert.match(failures[0].error, /AITestHarness/, '失败原因如实带出，不是空串');
    assert.deepEqual(summary.results.map((r) => r.projectId), ['p-x', 'p-y'], '每个项目都有结果行');
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('空项目列表：巡检是 no-op，返回零汇总——不炸不编', () => {
  const { db, root } = makeDb();
  try {
    const summary = sweepDailyReconcile({ db, projects: [], reconcile: () => okSummary('none', 0) });
    assert.equal(summary.projects, 0);
    assert.equal(summary.swept, 0);
    assert.deepEqual(summary.results, []);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});


test('thrown reconcile and notification errors never prevent subsequent projects', () => {
  const {db,root}=makeDb();
  try {
    const errors=[];
    const summary=sweepDailyReconcile({db,
      projects:[{projectId:'throws',ownerUserId:'o'},{projectId:'notify-throws',ownerUserId:'o'},{projectId:'ok',ownerUserId:'o'}],
      reconcile:(_db,id)=>{if(id==='throws')throw new Error('reconcile failed');return okSummary(id,1,{orphan_defect:1});},
      notify:(_user,event)=>{if(event.projectId==='notify-throws')throw new Error('delivery failed');},
      onProjectError:(id)=>{errors.push(id);if(id==='throws')throw new Error('logging failed');},
    });
    assert.equal(summary.failed,1);assert.equal(summary.swept,2);assert.equal(summary.notified,1);
    assert.deepEqual(errors,['throws','notify-throws']);
  } finally {db.close();rmSync(root,{recursive:true,force:true});}
});
