import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcileDefectLedgers } from '../../scripts/reconcile-defect-ledgers.mjs';

test('read-only ledger comparison requires an explicit mapping and preserves each source', () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-ledger-audit-'));
  try {
    const dbPath = join(root, 'web.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions(session_id TEXT,project_id TEXT,workspace TEXT); CREATE TABLE qa_defects(defect_id TEXT,project_id TEXT,status TEXT,title TEXT); CREATE TABLE qa_defect_occurrences(defect_id TEXT,project_id TEXT,session_id TEXT,run_id TEXT,case_key TEXT); CREATE TABLE qa_design_batches(project_id TEXT,session_id TEXT,run_id TEXT)');
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('session-a','project-a',root);
    db.prepare('INSERT INTO qa_defects VALUES (?,?,?,?)').run('bug-a','project-a','closed','登入失败');
    db.prepare('INSERT INTO qa_defect_occurrences VALUES (?,?,?,?,?)').run('bug-a','project-a','session-a','run-a','case-a');
    db.prepare('INSERT INTO qa_design_batches VALUES (?,?,?)').run('project-a','session-a','run-a');
    db.prepare('INSERT INTO qa_design_batches VALUES (?,?,?)').run('project-a','session-b','run-a');
    db.close();
    const dir = join(root, 'output', 'runs', 'run-a');
    mkdirSync(join(dir, 'defects'), { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ run_id: 'run-a', directory_context: { session_id: 'session-a' } }));
    writeFileSync(join(dir, 'defects', 'defect-records.json'), JSON.stringify({ run_id: 'run-a', records: [{ defect_id: 'D-1', title: '登入失败', lifecycle_status: 'confirmed', related_cases: ['case-a'] }] }));
    const unmapped = reconcileDefectLedgers({ dbPath, projectId: 'project-a' });
    assert.deepEqual(unmapped.findings.map(item => item.kind), ['unmapped_run_observation', 'unmapped_qa_occurrence', 'historical_duplicate_run_id']);
    const mapped = reconcileDefectLedgers({ dbPath, projectId: 'project-a', mapping: [{ sessionId: 'session-a', runId: 'run-a', defectId: 'D-1', qaDefectId: 'bug-a', caseKey: 'case-a' }] });
    assert.deepEqual(mapped.findings.map(item => item.kind), ['status_difference', 'historical_duplicate_run_id']);
    assert.deepEqual(mapped.warnings, []);
    assert.equal(mapped.qaOccurrences, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ledger comparison exposes project-only occurrences and defects without an occurrence', () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-ledger-audit-'));
  try {
    const dbPath = join(root, 'web.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions(session_id TEXT,project_id TEXT,workspace TEXT); CREATE TABLE qa_defects(defect_id TEXT,project_id TEXT,status TEXT,title TEXT); CREATE TABLE qa_defect_occurrences(defect_id TEXT,project_id TEXT,session_id TEXT,run_id TEXT,case_key TEXT); CREATE TABLE qa_design_batches(project_id TEXT,session_id TEXT,run_id TEXT)');
    db.prepare('INSERT INTO qa_defects VALUES (?,?,?,?)').run('project-only','project-a','confirmed','仅项目账本');
    db.prepare('INSERT INTO qa_defects VALUES (?,?,?,?)').run('without-occurrence','project-a','confirmed','无发生记录');
    db.prepare('INSERT INTO qa_defect_occurrences VALUES (?,?,?,?,?)').run('project-only','project-a','session-a','run-a','case-a');
    db.close();
    const result = reconcileDefectLedgers({ dbPath, projectId: 'project-a' });
    assert.deepEqual(result.findings, [
      { kind: 'unmapped_qa_occurrence', projectId: 'project-a', qaDefectId: 'project-only', sessionId: 'session-a', runId: 'run-a', caseKey: 'case-a' },
      { kind: 'qa_defect_without_occurrence', projectId: 'project-a', qaDefectId: 'without-occurrence' },
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ledger comparison flags two run observations mapped to one project occurrence', () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-ledger-audit-'));
  try {
    const dbPath = join(root, 'web.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions(session_id TEXT,project_id TEXT,workspace TEXT); CREATE TABLE qa_defects(defect_id TEXT,project_id TEXT,status TEXT,title TEXT); CREATE TABLE qa_defect_occurrences(defect_id TEXT,project_id TEXT,session_id TEXT,run_id TEXT,case_key TEXT); CREATE TABLE qa_design_batches(project_id TEXT,session_id TEXT,run_id TEXT)');
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('session-a','project-a',root);
    db.prepare('INSERT INTO qa_defects VALUES (?,?,?,?)').run('bug-a','project-a','confirmed','登入失败');
    db.prepare('INSERT INTO qa_defect_occurrences VALUES (?,?,?,?,?)').run('bug-a','project-a','session-a','run-a','case-a');
    db.close();
    const dir = join(root, 'output', 'runs', 'run-a');
    mkdirSync(join(dir, 'defects'), { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ run_id: 'run-a', directory_context: { session_id: 'session-a' } }));
    writeFileSync(join(dir, 'defects', 'defect-records.json'), JSON.stringify({ run_id: 'run-a', records: [{ defect_id: 'D-1' }, { defect_id: 'D-2' }] }));
    const result = reconcileDefectLedgers({ dbPath, projectId: 'project-a', mapping: [
      { sessionId: 'session-a', runId: 'run-a', defectId: 'D-1', qaDefectId: 'bug-a', caseKey: 'case-a' },
      { sessionId: 'session-a', runId: 'run-a', defectId: 'D-2', qaDefectId: 'bug-a', caseKey: 'case-a' },
    ] });
    assert.deepEqual(result.findings.map(item => item.kind), ['duplicate_qa_occurrence_mapping']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/* ── P0-3：接线化改造后的新语义 ─────────────────────────────────── */

test('db 句柄模式：服务端传入已打开的连接，函数不得替调用方关闭', () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-ledger-handle-'));
  try {
    const dbPath = join(root, 'web.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions(session_id TEXT,project_id TEXT,workspace TEXT); CREATE TABLE qa_defects(defect_id TEXT,project_id TEXT,status TEXT,title TEXT); CREATE TABLE qa_defect_occurrences(defect_id TEXT,project_id TEXT,session_id TEXT,run_id TEXT,case_key TEXT); CREATE TABLE qa_design_batches(project_id TEXT,session_id TEXT,run_id TEXT); CREATE TABLE projects(project_id TEXT)');
    db.prepare('INSERT INTO projects VALUES (?)').run('project-a');
    db.close();
    const handle = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const result = reconcileDefectLedgers({ db: handle, projectId: 'project-a' });
      assert.equal(result.projectId, 'project-a');
      assert.equal(result.findings.length, 0);
      // 句柄必须仍然可用（函数没关它）——再跑一次同样的查询证明
      const again = reconcileDefectLedgers({ db: handle, projectId: 'project-a' });
      assert.equal(again.readOnly, true);
    } finally { handle.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('对账报告落 run 工作区：按 run 聚合分片，两本账本一个字不动', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-ledger-report-'));
  try {
    const dbPath = join(root, 'web.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions(session_id TEXT,project_id TEXT,workspace TEXT); CREATE TABLE qa_defects(defect_id TEXT,project_id TEXT,status TEXT,title TEXT); CREATE TABLE qa_defect_occurrences(defect_id TEXT,project_id TEXT,session_id TEXT,run_id TEXT,case_key TEXT); CREATE TABLE qa_design_batches(project_id TEXT,session_id TEXT,run_id TEXT)');
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('session-a', 'project-a', root);
    db.prepare('INSERT INTO qa_defects VALUES (?,?,?,?)').run('bug-a', 'project-a', 'confirmed', '登入失败');
    db.prepare('INSERT INTO qa_defects VALUES (?,?,?,?)').run('project-only', 'project-a', 'confirmed', '仅项目账本');
    db.prepare('INSERT INTO qa_defect_occurrences VALUES (?,?,?,?,?)').run('bug-a', 'project-a', 'session-a', 'run-a', 'case-a');
    db.close();
    const runDir = join(root, 'output', 'runs', 'run-a', 'defects');
    mkdirSync(runDir, { recursive: true });
    const recordFile = join(runDir, 'defect-records.json');
    const recordText = JSON.stringify({ run_id: 'run-a', records: [{ defect_id: 'D-1', title: '登入失败', lifecycle_status: 'confirmed', related_cases: ['case-a'] }] });
    writeFileSync(recordFile, recordText);
    writeFileSync(join(root, 'output', 'runs', 'run-a', 'manifest.json'), JSON.stringify({ run_id: 'run-a', directory_context: { session_id: 'session-a' } }));

    const { reconcileDefectLedgers: reconcile, writeReconcileReport } = await import('../../scripts/reconcile-defect-ledgers.mjs');
    const report = reconcile({ dbPath, projectId: 'project-a' });
    const session = { session_id: 'session-a', project_id: 'project-a', workspace: root };
    const out = writeReconcileReport(session, report);
    assert.equal(out.written.length, 1, 'run-a 有 findings，应写一份报告');
    const written = JSON.parse(readFileSync(out.written[0], 'utf8'));
    assert.equal(written.kind, 'defect-reconcile-report');
    assert.equal(written.runId, 'run-a');
    assert.ok(Array.isArray(written.findings) && written.findings.length > 0);
    assert.ok(written.findings.every(f => f.runId === 'run-a'), '报告只含本 run 的 findings');
    // 两本账本一个字不动
    assert.equal(readFileSync(recordFile, 'utf8'), recordText, 'run 级账本未被改写');
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    const n = db2.prepare('SELECT count(*) AS n FROM qa_defects').get().n;
    db2.close();
    assert.equal(n, 2, '项目级账本未被改写');
    // 项目级 finding（qa_defect_without_occurrence）不落 run 报告，只计数
    assert.equal(out.projectScopedFindings, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('全项目批模式：单项目失败不阻断其余项目', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qa-ledger-all-'));
  try {
    const dbPath = join(root, 'web.db');
    const db = new DatabaseSync(dbPath);
    // 故意缺 qa_defect_occurrences 表：project-a 会在对账时炸
    db.exec('CREATE TABLE projects(project_id TEXT); CREATE TABLE sessions(session_id TEXT,project_id TEXT,workspace TEXT); CREATE TABLE qa_defects(defect_id TEXT,project_id TEXT,status TEXT,title TEXT); CREATE TABLE qa_design_batches(project_id TEXT,session_id TEXT,run_id TEXT)');
    db.prepare('INSERT INTO projects VALUES (?)').run('project-a');
    db.prepare('INSERT INTO projects VALUES (?)').run('project-b');
    db.close();
    const { reconcileAllProjects } = await import('../../scripts/reconcile-defect-ledgers.mjs');
    const out = reconcileAllProjects({ dbPath });
    assert.equal(out.projects, 2);
    assert.equal(out.failures.length, 2, '两项目都缺表，都失败但都未抛出');
    assert.ok(out.failures.every(f => f.projectId && f.error));
    assert.equal(out.results.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
