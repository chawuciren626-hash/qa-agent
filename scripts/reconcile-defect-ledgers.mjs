import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, readdirSync, statSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const inside = (root, file) => {
  const rel = relative(root, file);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..\\`) && !rel.startsWith('../') && !isAbsolute(rel));
};
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const readRunObservations = (session, warnings) => {
  const root = resolve(session.workspace);
  const runs = join(root, 'output', 'runs');
  let entries;
  try { entries = readdirSync(runs, { withFileTypes: true }); }
  catch { return []; }
  const observations = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^run-[A-Za-z0-9-]+$/.test(entry.name)) continue;
    const dir = join(runs, entry.name);
    const file = join(dir, 'defects', 'defect-records.json');
    if (!existsSync(file)) continue;
    try {
      if (!inside(realpathSync(root), realpathSync(file))) throw Error('linked outside workspace');
      if (!inside(realpathSync(root), realpathSync(join(dir, 'manifest.json')))) throw Error('linked manifest outside workspace');
      if (statSync(file).size > 4 * 1024 * 1024) throw Error('file too large');
      const manifest = json(join(dir, 'manifest.json'));
      if (manifest.run_id !== entry.name || (manifest.directory_context?.session_id && manifest.directory_context.session_id !== session.session_id)) throw Error('run identity mismatch');
      const data = json(file);
      if (!Array.isArray(data.records) || (data.run_id && data.run_id !== entry.name)) throw Error('invalid defect records');
      for (const record of data.records) {
        if (typeof record.defect_id !== 'string') throw Error('invalid defect id');
        observations.push({ projectId: session.project_id, sessionId: session.session_id, runId: entry.name,
          defectId: record.defect_id, title: record.title ?? '', status: record.lifecycle_status ?? null,
          relatedCases: Array.isArray(record.related_cases) ? record.related_cases : [],
          evidenceRefs: Array.isArray(record.evidence_refs) ? record.evidence_refs : [] });
      }
    } catch (error) { warnings.push({ projectId: session.project_id, sessionId: session.session_id, runId: entry.name, reason: String(error.message) }); }
  }
  return observations;
};

/**
 * Read-only comparison. A mapping is explicit: no title or fingerprint heuristic changes history.
 *
 * db 参数（P0-3）：服务端 finish 路由传入自己已打开的 DatabaseSync 句柄
 * （qaEngineModule 加载同一份实现，避免 TS 侧复制逻辑）；CLI 与测试继续给
 * dbPath（函数自己开 readOnly 连接）。两条路只做 SELECT，谁都不写账本。
 */
export function reconcileDefectLedgers({ db, dbPath, projectId, mapping = [] }) {
  if (!Array.isArray(mapping)) throw Error('mapping must be an array');
  if (!db && !dbPath) throw Error('reconcile needs db or dbPath');
  const openedHere = !db;
  if (openedHere) db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const sessions = db.prepare('SELECT session_id,project_id,workspace FROM sessions WHERE project_id=?').all(projectId);
    const defects = db.prepare('SELECT defect_id,status,title FROM qa_defects WHERE project_id=?').all(projectId);
    const occurrences = db.prepare('SELECT defect_id,session_id,run_id,case_key FROM qa_defect_occurrences WHERE project_id=?').all(projectId);
    const runConflicts = db.prepare('SELECT run_id,COUNT(DISTINCT session_id) AS sessions FROM qa_design_batches WHERE project_id=? GROUP BY run_id HAVING COUNT(DISTINCT session_id)>1').all(projectId);
    const warnings = [];
    const observations = sessions.flatMap(session => readRunObservations(session, warnings));
    const key = row => `${row.sessionId}\u0000${row.runId}\u0000${row.defectId}`;
    const mapKeys = new Set();
    const mappedQaOccurrences = new Set();
    const findings = [];
    for (const item of mapping) {
      if (!item || typeof item !== 'object' || !['sessionId','runId','defectId','qaDefectId'].every(name => typeof item[name] === 'string')) throw Error('invalid mapping entry');
      const id = key(item);
      if (mapKeys.has(id)) { findings.push({ kind: 'duplicate_mapping', key: id }); continue; }
      mapKeys.add(id);
      const observation = observations.find(row => key(row) === id);
      const defect = defects.find(row => row.defect_id === item.qaDefectId);
      if (!observation) { findings.push({ kind: 'missing_run_observation', ...item }); continue; }
      if (!defect) { findings.push({ kind: 'missing_qa_defect', ...item }); continue; }
      const linkedOccurrences = occurrences.filter(row => row.defect_id === item.qaDefectId && row.session_id === item.sessionId && row.run_id === item.runId && (!item.caseKey || row.case_key === item.caseKey));
      if (!linkedOccurrences.length) {
        findings.push({ kind: 'missing_qa_occurrence', ...item });
      } else {
        for (const row of linkedOccurrences) {
          if (mappedQaOccurrences.has(row)) findings.push({ kind: 'duplicate_qa_occurrence_mapping', ...item, caseKey: row.case_key });
          mappedQaOccurrences.add(row);
        }
      }
      if (observation.status && observation.status !== defect.status) findings.push({ kind: 'status_difference', ...item, runStatus: observation.status, currentStatus: defect.status });
    }
    for (const row of observations) if (!mapKeys.has(key(row))) findings.push({ kind: 'unmapped_run_observation', projectId, sessionId: row.sessionId, runId: row.runId, defectId: row.defectId });
    for (const row of occurrences) if (!mappedQaOccurrences.has(row)) findings.push({ kind: 'unmapped_qa_occurrence', projectId, qaDefectId: row.defect_id, sessionId: row.session_id, runId: row.run_id, caseKey: row.case_key });
    for (const row of defects) if (!occurrences.some(item => item.defect_id === row.defect_id)) findings.push({ kind: 'qa_defect_without_occurrence', projectId, qaDefectId: row.defect_id });
    for (const row of runConflicts) findings.push({ kind: 'historical_duplicate_run_id', projectId, runId: row.run_id, sessions: row.sessions });
    return { projectId, readOnly: true, sessions: sessions.length, runObservations: observations.length, qaDefects: defects.length,
      qaOccurrences: occurrences.length, mappings: mapping.length, findings, warnings };
  } finally { if (openedHere) db.close(); }
}

/**
 * P0-3：对账报告落 run 工作区（defects/reconcile-report.json）。
 *
 * 写的是**新产物**，不是改两本账本（qa_defects / defect-records.json 一个字都不动）——
 * "readOnly" 指账本，报告是审计输出。报告按 run 聚合：同一个 run 的 findings 写进
 * 它自己的目录，跑报告的人不用再去全文里捞自己那一行。
 */
export function writeReconcileReport(session, report) {
  if (!session?.workspace || typeof session.workspace !== 'string') throw Error('writeReconcileReport needs session.workspace');
  const root = resolve(session.workspace);
  const byRun = new Map();
  const runScoped = [];
  for (const finding of report.findings || []) {
    if (finding.runId) {
      if (!byRun.has(finding.runId)) byRun.set(finding.runId, []);
      byRun.get(finding.runId).push(finding);
    } else {
      runScoped.push(finding);
    }
  }
  const written = [];
  for (const [runId, findings] of byRun) {
    if (!/^run-[A-Za-z0-9-]+$/.test(runId)) continue;
    const dir = join(root, 'output', 'runs', runId, 'defects');
    mkdirSync(dir, { recursive: true });   // realpathSync 需要目录已存在（符号链接解析）
    if (!inside(realpathSync(root), realpathSync(dir))) continue;
    const payload = {
      generated_at: new Date().toISOString(),
      projectId: report.projectId,
      sessionId: session.session_id,
      runId,
      kind: 'defect-reconcile-report',
      readOnlyLedgers: true,
      findings,
      summary: { findings: findings.length },
    };
    const file = join(dir, 'reconcile-report.json');
    writeFileSyncSafe(file, `${JSON.stringify(payload, null, 2)}\n`);
    written.push(file);
  }
  return { written, projectScopedFindings: runScoped.length };
}

function writeFileSyncSafe(file, text) {
  mkdirSync(dirnameOf(file), { recursive: true });
  writeFileSync(file, text);
}

const dirnameOf = file => join(file, '..');

/**
 * P0-3：全项目对账（每日定时的批模式）。没有 --project 时扫 projects 表逐个跑。
 * 单项目失败不阻断其余项目——对账是审计，审计中断比缺一份更糟。
 */
export function reconcileAllProjects({ dbPath, mapping = [], write = false }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let projectIds;
  try {
    projectIds = db.prepare('SELECT project_id FROM projects').all().map(row => row.project_id);
  } finally { db.close(); }
  const results = [];
  const failures = [];
  for (const projectId of projectIds) {
    try {
      const report = reconcileDefectLedgers({ dbPath, projectId, mapping: mapping.filter(item => item.projectId === projectId) });
      let written = [];
      if (write) {
        const db2 = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const sessions = db2.prepare('SELECT session_id,project_id,workspace FROM sessions WHERE project_id=?').all(projectId);
          for (const session of sessions) written = written.concat(writeReconcileReport(session, report).written);
        } finally { db2.close(); }
      }
      results.push({ projectId, ok: true, findings: report.findings.length, report });
    } catch (error) {
      failures.push({ projectId, ok: false, error: String(error.message) });
    }
  }
  return { projects: projectIds.length, results, failures };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = {};
  for (const part of process.argv.slice(2)) {
    const match = /^--([^=]+)=(.+)$/.exec(part);
    if (match) { args[match[1]] = match[2]; continue; }
    if (/^--[A-Za-z][\w-]*$/.test(part)) { args[part.slice(2)] = true; continue; }   // 布尔开关（--write）
    throw Error('Use --db=PATH [--project=ID] [--mapping=JSON] [--write]');
  }
  if (!args.db) throw Error('Use --db=PATH [--project=ID] [--mapping=JSON] [--write]');
  if (args.project) {
    // 单项目模式（P0-3 起 --write 可选：对账报告落各 run 工作区）
    const report = reconcileDefectLedgers({ dbPath: args.db, projectId: args.project, mapping: args.mapping ? json(args.mapping) : [] });
    let written = [];
    if (args.write !== undefined) {
      const db = new DatabaseSync(args.db, { readOnly: true });
      try {
        for (const session of db.prepare('SELECT session_id,project_id,workspace FROM sessions WHERE project_id=?').all(args.project)) {
          written = written.concat(writeReconcileReport(session, report).written);
        }
      } finally { db.close(); }
    }
    process.stdout.write(`${JSON.stringify({ ...report, reportsWritten: written.length }, null, 2)}\n`);
  } else {
    // 全项目模式（P0-3 每日定时批跑入口）
    process.stdout.write(`${JSON.stringify(reconcileAllProjects({ dbPath: args.db, mapping: args.mapping ? json(args.mapping) : [], write: args.write !== undefined }), null, 2)}\n`);
  }
}
