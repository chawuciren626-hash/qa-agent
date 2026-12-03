import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { p1TaskDecouple } from '../../platform/packages/server/src/db/migrations/steps/2026-12-03-p1-task-decouple.ts';
import { QaTaskRunRegistry, TASK_FLOWS } from '../../platform/packages/server/src/services/qa-task-run-registry.ts';

/**
 * P1 产品解耦验收（V3 §八 阶段二）：任务数据模型三处解耦。
 *
 * 验收口径：
 *   1. **不进项目即可建任务**——project_id 可空，NULL = 全局/系统任务；
 *   2. **任务↔会话 N:1**——qa_task_sessions 关联表，一会话仍至多一任务（业务口径不变）；
 *   3. **flow=analysis_only 不建 run**——登记层 assertRunAllowed 硬挡（编排层负责直出）。
 *
 * 两条配套口径（同样是契约）：
 *   - run 是项目作用域的产物：全局任务（未挂项目）即使 flow=full 也产不了 run（先落项目）；
 *   - 迁移幂等 + 存量回填：老 1:1 关系进关联表，唯一索引（被推翻的口径）必须消失。
 */

const makeDb = () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-p1-'));
  const db = new DatabaseSync(join(root, 'web.db'));
  // 基座表：迁移与 registry 依赖的最小集（projects / 旧形 qa_tasks / qa_runs / sessions）
  db.exec(`
    CREATE TABLE projects (project_id TEXT PRIMARY KEY, owner_user_id TEXT, name TEXT);
    INSERT INTO projects (project_id, owner_user_id, name) VALUES ('proj-a', 'human:u1', 'A 项目'), ('proj-b', 'human:u2', 'B 项目');
    CREATE TABLE qa_tasks (
      task_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      env TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('draft','active','blocked','done','archived')),
      owner_user_id TEXT,
      scope_json TEXT NOT NULL DEFAULT '{}',
      sut_version TEXT,
      context_snapshot_id TEXT,
      origin TEXT NOT NULL DEFAULT 'created' CHECK(origin IN ('created','backfill','assistant','environment')),
      created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX idx_qa_tasks_session ON qa_tasks(session_id);
    CREATE INDEX idx_qa_tasks_project ON qa_tasks(project_id, status, updated_at DESC);
    CREATE TABLE qa_runs (
      run_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES qa_tasks(task_id) ON DELETE CASCADE,
      project_id TEXT NOT NULL, session_id TEXT NOT NULL, env TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL, status TEXT NOT NULL, run_index INTEGER NOT NULL,
      manifest_path TEXT NOT NULL DEFAULT '', manifest_sha256 TEXT NOT NULL DEFAULT '',
      manifest_version INTEGER, sut_version TEXT, baseline_hash TEXT,
      resource_pool TEXT, device_id TEXT, batch_id TEXT,
      counts_json TEXT NOT NULL DEFAULT '{}', dispatch_json TEXT NOT NULL DEFAULT '{}',
      started_at TEXT, finished_at TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, run_id)
    );
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT 'test_agent');
    INSERT INTO sessions (session_id, project_id) VALUES ('sess-legacy', 'proj-a');
  `);
  // 存量：项目会话任务（老 1:1 口径）
  db.prepare(`INSERT INTO qa_tasks (task_id, project_id, session_id, title, created_at, created_by, updated_at)
              VALUES ('task_legacy', 'proj-a', 'sess-legacy', '存量任务', '2026-12-01T00:00:00Z', 'human:u1', '2026-12-01T00:00:00Z')`).run();
  p1TaskDecouple.up(db);
  return { db, root };
};

test('迁移：flow 列就位、project 可空、唯一索引（1:1 口径）消失、存量回填进关联表、幂等', () => {
  const { db, root } = makeDb();
  try {
    const cols = db.prepare("SELECT name FROM pragma_table_info('qa_tasks')").all().map((r) => r.name);
    assert.ok(cols.includes('flow'), 'flow 列必须存在');
    assert.ok(!db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_qa_tasks_session'").get(),
      '唯一索引必须消失——它代表被推翻的 1:1 口径');
    const linked = db.prepare("SELECT COUNT(*) AS n FROM qa_task_sessions WHERE task_id='task_legacy'").get();
    assert.equal(linked.n, 1, '存量 1:1 关系必须回填进关联表');
    p1TaskDecouple.up(db); // 重复执行不炸、不重放重建（flow 已存在即跳过）
    const again = db.prepare("SELECT COUNT(*) AS n FROM qa_task_sessions").get();
    assert.equal(again.n, 1, '重复迁移不得产生重复回填');
    assert.deepEqual([...TASK_FLOWS].sort(), ['analysis_only', 'full'], 'flow 词汇表两值起步（P4 再扩）');
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('不进项目即可建任务（全局任务）：createTask(projectId=null) + 全局清单可见', () => {
  const { db, root } = makeDb();
  try {
    const reg = new QaTaskRunRegistry(db);
    const task = reg.createTask({ projectId: null, title: '全局分析任务', flow: 'analysis_only', userId: 'human:u9' });
    assert.match(task.taskId, /^task_/);
    assert.equal(task.projectId, null, '全局任务 project_id 为 NULL');
    assert.equal(task.flow, 'analysis_only');
    assert.equal(task.sessionId, null, '独立建的任务没有主会话——会话后挂（N:1）');
    const list = reg.listGlobalTasks({ flow: 'analysis_only' });
    assert.ok(list.some((t) => t.taskId === task.taskId), '全局清单按 flow 过滤可见');
    const projectTask = reg.createTask({ projectId: 'proj-a', title: '项目任务', userId: 'human:u1' });
    assert.equal(projectTask.flow, 'full', 'flow 缺省 full');
    assert.equal(reg.listGlobalTasks({}).length, 3, '全局清单含存量任务（legacy + 两个新建）');
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('任务↔会话 N:1：同一任务可挂多个会话；一会话仍至多一任务（两代口径都守）', () => {
  const { db, root } = makeDb();
  try {
    const reg = new QaTaskRunRegistry(db);
    db.prepare("INSERT INTO sessions (session_id, project_id) VALUES ('sess-a1', 'proj-a'), ('sess-a2', 'proj-a'), ('sess-b1', 'proj-b')").run();
    const task = reg.createTask({ projectId: 'proj-a', title: 'N:1 任务', userId: 'human:u1' });
    const first = reg.attachSession(task.taskId, 'sess-a1', 'human:u1');
    assert.equal(first.attached, true);
    const second = reg.attachSession(task.taskId, 'sess-a2', 'human:u1');
    assert.deepEqual(second.sessions, ['sess-a1', 'sess-a2'], '同一任务挂第二个会话——N:1 成立');
    // 重复挂同一会话：幂等
    const repeat = reg.attachSession(task.taskId, 'sess-a1', 'human:u1');
    assert.equal(repeat.attached, false, '重复挂是幂等的，不是新关联');
    // 会话已被别的任务占用：409 语义（这里以 Error 表达，路由翻译）
    const other = reg.createTask({ projectId: 'proj-a', title: '抢会话的任务', userId: 'human:u1' });
    assert.throws(() => reg.attachSession(other.taskId, 'sess-a1', 'human:u1'), /already belongs/, '一会话至多一任务');
    // 项目归属不一致：409 语义
    assert.throws(() => reg.attachSession(task.taskId, 'sess-b1', 'human:u1'), /belongs to project/, '项目任务挂别项目会话必须拒');
    // 会话不存在
    assert.throws(() => reg.attachSession(task.taskId, 'sess-none', 'human:u1'), /does not exist/, '挂不存在的会话必须拒');
    // legacy 口径也守：老任务的主会话不能再被新任务挂走
    assert.throws(() => reg.attachSession(task.taskId, 'sess-legacy', 'human:u1'), /already belongs/, 'legacy 主会话列同守一会话一任务');
    // 卸载后再挂可行
    reg.detachSession(task.taskId, 'sess-a2', 'human:u1');
    assert.deepEqual(reg.listTaskSessions(task.taskId), ['sess-a1']);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('flow=analysis_only 不建 run：三个登记入口全被闸门挡下，错误带 code', () => {
  const { db, root } = makeDb();
  try {
    const reg = new QaTaskRunRegistry(db);
    db.prepare("INSERT INTO sessions (session_id, project_id) VALUES ('sess-ex', 'proj-a')").run();
    const task = reg.ensureTask({ projectId: 'proj-a', sessionId: 'sess-ex', userId: 'human:u1', flow: 'analysis_only' });
    const facts = { runId: 'run-x1', manifestVersion: 1, status: 'planned', resourcePool: null, sutVersion: null, baselineHash: null };
    const manifest = { manifestPath: '/tmp/manifest.json', manifestSha256: 'a'.repeat(64) };
    assert.throws(
      () => reg.observeRun({ projectId: 'proj-a', sessionId: 'sess-ex', userId: 'human:u1', facts, ...manifest }),
      (err) => err.code === 'flow_analysis_only' && /分析型任务/.test(err.message),
      '观察登记入口被挡',
    );
    assert.throws(
      () => reg.createPlannedRun({ projectId: 'proj-a', sessionId: 'sess-ex', userId: 'human:u1', kind: 'execution' }),
      (err) => err.code === 'flow_analysis_only',
      '计划登记入口被挡',
    );
    // 流程合法性核对：闸门只挡 run，不动任务本身
    assert.equal(reg.task('proj-a', 'sess-ex').flow, 'analysis_only');
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('全局任务（未挂项目）即使 flow=full 也产不了 run：run 是项目作用域产物（先落项目）', () => {
  const { db, root } = makeDb();
  try {
    const reg = new QaTaskRunRegistry(db);
    db.prepare("INSERT INTO sessions (session_id, project_id) VALUES ('sess-g', 'proj-a')").run();
    const task = reg.createTask({ projectId: null, title: '全局 full 任务', userId: 'human:u9' });
    assert.throws(
      () => reg.createPlannedRun({ projectId: null, sessionId: 'sess-g', userId: 'human:u9', kind: 'run' }),
      (err) => err.code === 'task_project_required' && /项目为作用域/.test(err.message),
      '全局任务的 run 请求被口径挡下',
    );
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('flow 可改（updateTaskById）：写进去那一刻起不产 run；存量路径 updateTask 不受影响', () => {
  const { db, root } = makeDb();
  try {
    const reg = new QaTaskRunRegistry(db);
    db.prepare("INSERT INTO sessions (session_id, project_id) VALUES ('sess-p', 'proj-a')").run();
    const task = reg.ensureTask({ projectId: 'proj-a', sessionId: 'sess-p', userId: 'human:u1' });
    assert.equal(task.flow, 'full');
    const patched = reg.updateTaskById(task.taskId, { flow: 'analysis_only', title: '改成分析型' }, 'human:u1');
    assert.equal(patched.flow, 'analysis_only');
    assert.equal(patched.title, '改成分析型');
    const facts = { runId: 'run-y1', manifestVersion: 1, status: 'planned', resourcePool: null, sutVersion: null, baselineHash: null };
    assert.throws(
      () => reg.observeRun({ projectId: 'proj-a', sessionId: 'sess-p', userId: 'human:u1', facts, manifestPath: '/tmp/m.json', manifestSha256: 'b'.repeat(64) }),
      (err) => err.code === 'flow_analysis_only',
      'flow 改写后 run 立即被挡',
    );
    // 存量路径：ensureTask/updateTask（会话驱动）在解耦后照常工作
    const again = reg.updateTask('proj-a', 'sess-p', { status: 'blocked' }, 'human:u1');
    assert.equal(again.status, 'blocked');
    assert.equal(reg.task('proj-a', 'sess-p').sessionId, 'sess-p');
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('任务落项目（全局→项目，单向）：容器派生字段、已落拒重落、会话归属冲突整单拒', () => {
  const { db, root } = makeDb();
  try {
    const reg = new QaTaskRunRegistry(db);
    // 全局任务：container=system；落进项目后 container=project（派生不落库）
    const global = reg.createTask({ projectId: null, title: '待落项目', userId: 'human:u9' });
    assert.equal(global.container, 'system');
    // 目标项目不存在：404 语义
    assert.throws(() => reg.assignProject(global.taskId, 'proj-none', 'human:u9'),
      (err) => err.code === 'project_not_found', '不存在的项目不能落');
    // 落项目成功：单向
    const assigned = reg.assignProject(global.taskId, 'proj-a', 'human:u9');
    assert.equal(assigned.projectId, 'proj-a');
    assert.equal(assigned.container, 'project');
    // 已落项目再落：409 语义（单向，不迁移）
    assert.throws(() => reg.assignProject(global.taskId, 'proj-b', 'human:u9'),
      (err) => err.code === 'task_already_assigned', '已归属项目的任务不能再次落（不跨项目迁移）');
    // 落项目后 run 口径恢复：不再被 task_project_required 挡（闸门只在全局任务上生效）
    db.prepare("INSERT INTO sessions (session_id, project_id) VALUES ('sess-asg', 'proj-a')").run();
    // 落项目前挂的跨项目会话：整单拒绝
    const mixed = reg.createTask({ projectId: null, title: '挂着 B 项目会话的全局任务', userId: 'human:u9' });
    db.prepare("INSERT INTO sessions (session_id, project_id) VALUES ('sess-mix-b', 'proj-b')").run();
    reg.attachSession(mixed.taskId, 'sess-mix-b', 'human:u9');
    assert.throws(() => reg.assignProject(mixed.taskId, 'proj-a', 'human:u9'),
      (err) => err.code === 'project_mismatch' && /proj-b/.test(err.message), '跨项目会话必须先处理，不做部分成功');
    // 同项目会话挂载后落项目成功
    const clean = reg.createTask({ projectId: null, title: '干净的全局任务', userId: 'human:u9' });
    db.prepare("INSERT INTO sessions (session_id, project_id) VALUES ('sess-clean', 'proj-a')").run();
    reg.attachSession(clean.taskId, 'sess-clean', 'human:u9');
    const done = reg.assignProject(clean.taskId, 'proj-a', 'human:u9');
    assert.equal(done.projectId, 'proj-a');
    assert.deepEqual(reg.listTaskSessions(clean.taskId), ['sess-clean'], '落项目不丢会话关联');
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
