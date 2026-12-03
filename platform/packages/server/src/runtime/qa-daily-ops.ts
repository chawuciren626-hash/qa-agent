/**
 * P0-3 遗留项接线：缺陷对账每日巡检（V3 §6.4"每日定时"）。
 *
 * 对账的三个挂点，本组件补齐最后一个：
 *   ① run 收尾（finishRun 路由，随响应带出）——已接；
 *   ② CI（merge-gate / engineering-tests 的对账守卫）——已接；
 *   ③ 每日定时 —— 本组件。
 *
 * 为什么是平台级组件而不是 schedules 文件域：巡检是**跨项目、无会话、无执行**的
 * 平台级动作，scheduler 的文件域/状态行/无人值守账本全带 project_id——塞进去要么
 * 每个项目放一份（重复、漂移），要么发明全局项目（假项目反模式）。与
 * ExchangeOutboxScheduler 同一形态：内核组件 + 常量间隔 + 启动首跑。
 *
 * 巡检核心是纯函数（sweepDailyReconcile，见 qa-defect-reconcile.ts），本组件只做
 * 内核胶水：依赖装配、间隔、旁路语义（对账失败只记 errors，永不拦任何东西）。
 */
import { Component, Interface, Use } from "@prismshadow/penguin-core/kernel";
import type { ClassCtx } from "@prismshadow/penguin-core/kernel";
import type { DatabaseSync } from "node:sqlite";
import { qaEnabled } from "../services/qa-engine.js";
import { reconcileProjectDefectsReadonly } from "../services/qa-defect-reconcile.js";
import { sweepDailyReconcile, type DailySweepSummary } from "../services/qa-defect-sweep.js";
import { userChannelKey } from "../http/routes/events.js";
import type { Channels, Clock, Db } from "../hmr/capabilities.js";
import type { Projects } from "../mechanisms/projects.js";
import type { Errors } from "../mechanisms/observability.js";

/** 缺省 24h；QA_DAILY_RECONCILE_MS 可调（测试/演示用小间隔）。 */
const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 启动首跑延迟：避开启动竞争（迁移/装配），也不至于"重启必跑"打满日志。 */
const FIRST_SWEEP_DELAY_MS = 30_000;

@Interface()
export abstract class QaDailyOps {
  abstract start(): void;
}

@Component()
export class QaDailyOpsTicker implements QaDailyOps {
  @Use() private readonly db!: Db;
  @Use() private readonly projects!: Projects;
  @Use() private readonly channels!: Channels;
  @Use() private readonly clock!: Clock;
  @Use() private readonly errors!: Errors;
  private timer: ReturnType<typeof setInterval> | null = null;
  private firstTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  setup({ effect }: ClassCtx): void {
    // 只活在这个 App 的生命周期里；后继进程的启动首跑会接上（对账是幂等只读，无需补偿）。
    effect(() => this.stop());
  }

  start(): void {
    if (!qaEnabled) return; // 未启用 AITestHarness 集成：组件照常注册，但一个定时器都不起
    this.firstTimer = setTimeout(() => {
      this.firstTimer = null;
      void this.sweepOnce();
    }, FIRST_SWEEP_DELAY_MS);
    this.firstTimer.unref?.();
    const intervalMs = Number(process.env.QA_DAILY_RECONCILE_MS ?? 0) || DEFAULT_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
    this.timer = null;
    this.firstTimer = null;
  }

  /** 一次巡检（并发安全：上一轮没跑完就跳过本轮——对账不追赶，下一轮再看）。 */
  async sweepOnce(): Promise<DailySweepSummary | null> {
    if (this.running || !qaEnabled) return null;
    this.running = true;
    try {
      const db = this.db as unknown as DatabaseSync;
      const projects = this.projects.listAll().map((p) => ({
        projectId: p.projectId,
        ownerUserId: p.ownerUserId,
      }));
      return await sweepDailyReconcile({
        db,
        projects,
        reconcile: (sweepDb, projectId) => reconcileProjectDefectsReadonly(sweepDb, projectId),
        notify: (userId, event) => {
          this.channels.get(userChannelKey(userId)).publish(event, "server_event");
        },
        onProjectError: (projectId, error) => {
          this.errors.record({
            source: "schedule",
            err: new Error(`daily reconcile failed for ${projectId}: ${error}`),
            code: "qa_daily_reconcile_failed",
            ctx: { projectId },
          });
        },
        now: () => this.clock.now(),
      });
    } catch (err) {
      // 巡检本身的意外失败（不是单项目失败）：照实记录，旁路语义不变。
      this.errors.record({ source: "schedule", err: err as Error, code: "qa_daily_sweep_failed" });
      return null;
    } finally {
      this.running = false;
    }
  }
}
