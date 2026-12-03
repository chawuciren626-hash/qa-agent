/**
 * P0-3 遗留项接线：缺陷对账每日巡检核心（纯函数，零依赖）。
 *
 * 对账的三个挂点（V3 §6.4），本件补齐最后一个：
 *   ① run 收尾（finishRun 路由，随响应带出）——已接；
 *   ② CI（merge-gate / engineering-tests 的对账守卫）——已接；
 *   ③ 每日定时 —— qa-daily-ops.ts 组件调用本件。
 *
 * 为什么是独立零依赖文件：验收测试以 strip-types 直连真源码，而 qa-defect-reconcile.ts
 * 静态依赖 qa-engine（引擎模块加载），其 .js 后缀 import 在 strip 直连下无法解析。
 * 巡检核心不 import 任何重依赖——对账实现由调用方注入（组件层接缺省真源
 * reconcileProjectDefectsReadonly，测试注入 fake），两条路径都可真测。
 *
 * 为什么是平台级组件而不是 schedules 文件域：巡检是**跨项目、无会话、无执行**的平台级
 * 动作（文件域/状态行/无人值守账本全带 project_id）——塞进 per-project 的 schedules 要么
 * 每个项目放一份（重复、漂移），要么发明全局项目（假项目反模式）。
 */
import type { DatabaseSync } from "node:sqlite";

/** 对账摘要（与 qa-defect-reconcile.ts 的 DefectReconcileSummary 同形，这里只依赖形状）。 */
export interface SweepableReconcileSummary {
  ok: boolean;
  projectId: string;
  findings: number;
  warnings: number;
  reportsWritten: number;
  findingsByKind: Record<string, number>;
  error?: string;
}

/** 一次全项目巡检的汇总：给测试与调用方观测，不落库（findings 的持久化在通知与项目侧）。 */
export interface DailySweepSummary {
  startedAt: string;
  projects: number;
  swept: number;
  failed: number;
  notified: number;
  totalFindings: number;
  results: Array<{ projectId: string; ok: boolean; findings: number; error?: string }>;
}

/**
 * 每日缺陷对账巡检：全项目 readonly 对账——不写报告（run 收尾已写过最新的），只数
 * findings；有差异就通知项目 owner（server_event: qa_reconcile_findings），失败交
 * onProjectError（组件层接 errors.record，recorder 自带短窗去重）。
 * 对账是审计旁路：巡检永远不拦任何东西；单项目失败不拦其他项目。
 */
export function sweepDailyReconcile(input: {
  db: DatabaseSync;
  projects: Array<{ projectId: string; ownerUserId?: string | null }>;
  /** 对账实现（readonly 语义：不建缺陷、不改账本）。组件层接引擎真源，测试注入 fake。 */
  reconcile: (db: DatabaseSync, projectId: string) => SweepableReconcileSummary;
  /** 有 findings 时通知项目 owner（组件层接 channels；测试给 fake）。 */
  notify?: (userId: string, event: Record<string, unknown>) => void;
  /** 单项目巡检失败（组件层接 errors.record；测试给 fake 收集）。 */
  onProjectError?: (projectId: string, error: string) => void;
  now?: () => Date;
}): DailySweepSummary {
  const now = input.now ?? (() => new Date());
  const summary: DailySweepSummary = {
    startedAt: now().toISOString(),
    projects: input.projects.length,
    swept: 0,
    failed: 0,
    notified: 0,
    totalFindings: 0,
    results: [],
  };
  for (const project of input.projects) {
    let result: SweepableReconcileSummary;
    try { result = input.reconcile(input.db, project.projectId); }
    catch (error) {
      result = { ok: false, projectId: project.projectId, findings: 0, warnings: 0, reportsWritten: 0, findingsByKind: {}, error: String(error) };
    }
    summary.results.push({
      projectId: project.projectId,
      ok: result.ok,
      findings: result.findings,
      ...(result.error ? { error: result.error } : {}),
    });
    if (!result.ok) {
      summary.failed += 1;
      try { input.onProjectError?.(project.projectId, result.error ?? "unknown"); } catch { /* reporting must not stop other projects */ }
      continue;
    }
    summary.swept += 1;
    summary.totalFindings += result.findings;
    if (result.findings > 0 && project.ownerUserId) {
      try {
      input.notify?.(project.ownerUserId, {
        type: "qa_reconcile_findings",
        projectId: project.projectId,
        findings: result.findings,
        findingsByKind: result.findingsByKind,
        sweptAt: now().toISOString(),
      });
      if (input.notify) summary.notified += 1;
      } catch (error) {
        try { input.onProjectError?.(project.projectId, String(error)); } catch { /* best effort */ }
      }
    }
  }
  return summary;
}
