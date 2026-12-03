/**
 * P0-3：缺陷双账本自动对账（服务端接线）。
 *
 * 两本账本：
 *   运行级 —— run 工作区 output/runs/<run_id>/defects/defect-records.json（执行器写）
 *   项目级 —— 平台 DB qa_defects / qa_defect_occurrences（按指纹聚合 + 发生记录）
 *
 * 实现单一真源：对账逻辑在引擎根 scripts/reconcile-defect-ledgers.mjs，
 * 本服务经 qaEngineModule 加载（与 host-observability 同一加载模式），不在
 * TS 侧复制第二份规则——规则两处实现就是下一次"宣称 v1.1、运行时旧校验"。
 *
 * 挂点（V3 §6.4）：
 *   ① run 收尾：finishRun 路由结算后调用（本文件 reconcileProject），
 *      失败不拦收尾（对账是审计旁路，不是闸门）——结论照常返回，
 *      对账结果作为附加段（defectReconcile）随响应带出；
 *   ② 每日定时 / 手动：项目级路由 + CLI 全项目模式（reconcileAllProjects）。
 *
 * 纪律：
 *   - read-only 对账不建缺陷、不改账本：findings 是"待人工处理"清单，
 *     自动建缺陷 = 替人拍板；
 *   - 报告写的是新产物（defects/reconcile-report.json，按 run 聚合分片），
 *     两本账本一个字不动；
 *   - 无映射自动模式：不做标题/指纹启发式合并——启发式改历史。
 */
import type { DatabaseSync } from "node:sqlite";
import { qaEnabled, qaEngineModule } from "./qa-engine.js";
import type { KnowledgeDb } from "./qa-project-knowledge.js";

export interface DefectReconcileSummary {
  ok: boolean;
  projectId: string;
  findings: number;
  warnings: number;
  reportsWritten: number;
  findingsByKind: Record<string, number>;
  error?: string;
}

function loadReconcileModule(): {
  reconcileDefectLedgers: (input: { db: unknown; projectId: string; mapping?: unknown[] }) => {
    projectId: string; sessions: number; runObservations: number; qaDefects: number;
    qaOccurrences: number; mappings: number;
    findings: { kind: string; runId?: string }[];
    warnings: unknown[];
  };
  writeReconcileReport: (session: { session_id: string; project_id: string; workspace: string }, report: unknown) => { written: string[]; projectScopedFindings: number };
} {
  if (!qaEnabled) throw new Error("AITestHarness integration is disabled");
  return qaEngineModule("reconcile-defect-ledgers") as never;
}

/**
 * 对一个项目做全量对账并把报告写进各 run 工作区。
 *
 * sessions 由调用方查询传入（route 层有 sessionsRepo；本服务不做权限判断——
 * 那是 route 的 scope 职责，服务层只算事实）。
 */
export function reconcileProjectDefects(
  db: DatabaseSync,
  projectId: string,
  sessions: { sessionId: string; workspace: string }[],
): DefectReconcileSummary {
  try {
    const { reconcileDefectLedgers, writeReconcileReport } = loadReconcileModule();
    const report = reconcileDefectLedgers({ db, projectId });
    let reportsWritten = 0;
    for (const session of sessions) {
      if (!session.workspace) continue;
      // reconcileDefectLedgers 自己按 project 过滤会话；报告写入侧只负责落盘位置，
      // 传入的 session 必须属于本项目（route 层已按 projectId 过滤）。
      reportsWritten += writeReconcileReport(
        { session_id: session.sessionId, project_id: projectId, workspace: session.workspace },
        report,
      ).written.length;
    }
    const findingsByKind: Record<string, number> = {};
    for (const finding of report.findings) {
      findingsByKind[finding.kind] = (findingsByKind[finding.kind] ?? 0) + 1;
    }
    return {
      ok: true, projectId,
      findings: report.findings.length,
      warnings: report.warnings.length,
      reportsWritten,
      findingsByKind,
    };
  } catch (error) {
    // 对账失败不拦收尾：结论返回一个如实说明失败原因的摘要，不静默吞掉。
    return {
      ok: false, projectId, findings: 0, warnings: 0, reportsWritten: 0,
      findingsByKind: {}, error: String((error as Error).message),
    };
  }
}

/** 只跑对账不写报告（读侧：管理端/定时任务只想要 findings 清单时用）。 */
export function reconcileProjectDefectsReadonly(db: DatabaseSync, projectId: string): DefectReconcileSummary {
  try {
    const { reconcileDefectLedgers } = loadReconcileModule();
    const report = reconcileDefectLedgers({ db, projectId });
    const findingsByKind: Record<string, number> = {};
    for (const finding of report.findings) {
      findingsByKind[finding.kind] = (findingsByKind[finding.kind] ?? 0) + 1;
    }
    return { ok: true, projectId, findings: report.findings.length, warnings: report.warnings.length, reportsWritten: 0, findingsByKind };
  } catch (error) {
    return { ok: false, projectId, findings: 0, warnings: 0, reportsWritten: 0, findingsByKind: {}, error: String((error as Error).message) };
  }
}

export type { KnowledgeDb };
