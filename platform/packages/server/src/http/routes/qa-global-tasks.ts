/**
 * P1 全局任务路由（V3 §八 阶段二："不进项目即可建任务"）。
 *
 * 与项目内任务路由（qa-tasks.ts，挂 /api/projects/:projectId/agents/...）的区别是有意的：
 *   - 那套回答"这个会话的任务档案"（按 (projectId, sessionId) 定位，会话驱动）；
 *   - 这套回答"任务本身"（按 taskId 定位，任务驱动）：不进项目就能建任务、看全局清单、
 *     挂会话（N:1）、改 flow。项目归属变成任务的一个可选属性，而不是存在的前提。
 *
 * 权限口径：
 *   - 全局任务（projectId 不传）：任何登录用户可建（owner=创建人）——这是"用助手/
 *     建任务不用先建项目"的产品语义；
 *   - 项目任务（projectId 传了）：创建人必须已有该项目访问权（沿用 access 门）；
 *   - 修改：owner 本人或项目 owner（无项目任务只有 owner 本人）。
 *
 * flow=analysis_only 的行为语义在登记层硬挡（QaTaskRunRegistry.assertRunAllowed）：
 * 这里 PATCH 进去的 flow 是契约本身——写进去的那一刻起该任务不再产 run。
 */
import { Hono } from "hono";
import { Bind, Component, Use } from "@prismshadow/penguin-core/kernel";
import { HttpError } from "../errors.js";
import { readJson } from "../validate.js";
import type { AppEnv } from "../../auth/middleware.js";
import type { Db } from "../../hmr/capabilities.js";
import type { DatabaseSync } from "node:sqlite";
import {
  QaTaskRunRegistry,
  TASK_FLOWS,
  TASK_STATUSES,
  type TaskFlow,
  type TaskStatus,
} from "../../services/qa-task-run-registry.js";
import type { Access } from "../../mechanisms/projects.js";
import type { KnowledgeDb } from "../../services/qa-project-knowledge.js";

const ID = /^[A-Za-z0-9_-]+$/;

@Component({
  contributes: {
    "HttpModule.routes": [
      { id: "QaGlobalTasks.routes", prefix: "/api/qa", auth: "user", order: 48 },
    ],
  },
})
export class QaGlobalTaskRoutes {
  @Use() private readonly db!: Db;
  @Use() private readonly access!: Access;
  @Bind("QaGlobalTasks.routes") routes!: Hono<AppEnv>;

  setup() {
    const db = this.db as unknown as DatabaseSync;
    const registry = new QaTaskRunRegistry(db as unknown as KnowledgeDb);

    /** 项目任务要求访问权；全局任务只要登录。返回解析后的 projectId。 */
    const projectScope = (c: { var: { user: { userId: string } } }, raw: unknown): string | null => {
      if (raw === undefined || raw === null || raw === "") return null;
      if (typeof raw !== "string" || !ID.test(raw)) throw new HttpError(400, "invalid_task", "projectId 格式无效。");
      this.access.requireProjectAccess(c.var.user.userId, raw);
      return raw;
    };

    const ownerCheck = (c: { var: { user: { userId: string } } }, task: { projectId: string | null; ownerUserId: string | null; createdBy?: string }): void => {
      if (task.projectId !== null) this.access.requireProjectAccess(c.var.user.userId, task.projectId);
      if (task.ownerUserId === c.var.user.userId || task.createdBy === c.var.user.userId) return;
      if (task.projectId !== null) {
        const access = this.access.requireProjectAccess(c.var.user.userId, task.projectId);
        if (access.role === "owner") return;
      }
      throw new HttpError(403, "task_owner_required", "仅任务负责人或项目所有者可以修改任务。");
    };

    const app = new Hono<AppEnv>();

    /** 全局任务清单：不进项目看任务（P1 验收口径）。过滤：flow/status/owner。 */
    app.get("/tasks", (c) => {
      const flow = c.req.query("flow");
      const status = c.req.query("status");
      const limitRaw = c.req.query("limit");
      const limit = limitRaw === undefined ? 50 : Number(limitRaw);
      if (!Number.isSafeInteger(limit) || limit < 1) throw new HttpError(400, "invalid_task", "limit 必须是正整数。");
      const tasks = registry.listGlobalTasks({
        flow: flow !== undefined ? (assertFlow(flow), flow as TaskFlow) : undefined,
        status: status !== undefined ? (assertStatus(status), status as TaskStatus) : undefined,
        ownerUserId: c.req.query("owner") || undefined,
        visibleTo: { userId: c.var.user.userId, projectIds: this.access.accessibleProjectIds(c.var.user.userId) },
        limit,
      });
      return c.json({ tasks });
    });

    /** 独立建任务：会话可以没有、项目可以不进——任务先存在，会话后挂（N:1）。 */
    app.post("/tasks", async (c) => {
      const body = await readJson(c);
      if (!body.title || typeof body.title !== "string" || body.title.length > 200) {
        throw new HttpError(400, "invalid_task", "任务标题必填（≤200 字）。");
      }
      const projectId = projectScope(c, body.projectId);
      const flow = body.flow === undefined ? "full" : (assertFlow(String(body.flow)), body.flow as TaskFlow);
      if (body.scope !== undefined && (!body.scope || typeof body.scope !== "object" || Array.isArray(body.scope))) {
        throw new HttpError(400, "invalid_task", "任务范围必须是对象。");
      }
      const task = registry.createTask({
        projectId,
        title: body.title,
        flow,
        env: typeof body.env === "string" ? body.env.slice(0, 64) : undefined,
        scope: body.scope as Record<string, unknown> | undefined,
        userId: c.var.user.userId,
      });
      return c.json({ task, sessions: registry.listTaskSessions(task.taskId) }, 201);
    });

    const taskOf = (c: { req: { param: (k: string) => string | undefined } }): { taskId: string } => {
      const taskId = c.req.param("taskId") ?? "";
      if (!ID.test(taskId)) throw new HttpError(404, "task_not_found", "任务不存在。");
      return { taskId };
    };

    app.get("/tasks/:taskId", (c) => {
      const { taskId } = taskOf(c);
      const task = registry.taskById(taskId);
      if (!task) throw new HttpError(404, "task_not_found", "任务不存在。");
      if (task.projectId !== null) this.access.requireProjectAccess(c.var.user.userId, task.projectId);
      else ownerCheck(c, task);
      return c.json({ task, sessions: registry.listTaskSessions(taskId) });
    });

    /** 改任务（含 flow）：owner 本人或项目 owner。 */
    app.patch("/tasks/:taskId", async (c) => {
      const { taskId } = taskOf(c);
      const task = registry.taskById(taskId);
      if (!task) throw new HttpError(404, "task_not_found", "任务不存在。");
      ownerCheck(c, { ...task, createdBy: task.createdBy });
      const body = await readJson(c);
      const patch: Parameters<QaTaskRunRegistry["updateTaskById"]>[1] = {};
      if (body.flow !== undefined) { assertFlow(String(body.flow)); patch.flow = body.flow as TaskFlow; }
      if (body.status !== undefined) { assertStatus(String(body.status)); patch.status = body.status as TaskStatus; }
      if (body.title !== undefined) {
        if (typeof body.title !== "string" || body.title.length > 200) throw new HttpError(400, "invalid_task", "任务标题格式无效。");
        patch.title = body.title;
      }
      if (body.env !== undefined) {
        if (typeof body.env !== "string" || body.env.length > 64) throw new HttpError(400, "invalid_task", "环境名格式无效。");
        patch.env = body.env;
      }
      if (body.scope !== undefined) {
        if (!body.scope || typeof body.scope !== "object" || Array.isArray(body.scope)) throw new HttpError(400, "invalid_task", "任务范围必须是对象。");
        patch.scope = body.scope as Record<string, unknown>;
      }
      if (body.ownerUserId !== undefined) {
        if (body.ownerUserId !== null && (typeof body.ownerUserId !== "string" || !ID.test(body.ownerUserId))) {
          throw new HttpError(400, "invalid_task", "负责人标识格式无效。");
        }
        patch.ownerUserId = body.ownerUserId as string | null;
      }
      const next = registry.updateTaskById(taskId, patch, c.var.user.userId);
      return c.json({ task: next, sessions: registry.listTaskSessions(taskId) });
    });

    /** 挂会话（N:1）：会话必须存在、至多属于一个任务、项目归属一致。 */
    app.post("/tasks/:taskId/sessions", async (c) => {
      const { taskId } = taskOf(c);
      const task = registry.taskById(taskId);
      if (!task) throw new HttpError(404, "task_not_found", "任务不存在。");
      ownerCheck(c, task);
      const body = await readJson(c);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
      if (!ID.test(sessionId)) throw new HttpError(400, "invalid_task", "sessionId 格式无效。");
      const session = db.prepare("SELECT project_id FROM sessions WHERE session_id = ?").get(sessionId) as { project_id: string } | undefined;
      if (!session) throw new HttpError(404, "session_not_found", "会话不存在。");
      this.access.requireProjectAccess(c.var.user.userId, session.project_id);
      try {
        const result = registry.attachSession(taskId, sessionId, c.var.user.userId);
        return c.json(result, 201);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("does not exist")) throw new HttpError(404, "session_not_found", message);
        if (message.includes("already belongs")) throw new HttpError(409, "session_taken", message);
        if (message.includes("belongs to project")) throw new HttpError(409, "project_mismatch", message);
        throw err;
      }
    });

    /** 任务落项目（全局 → 项目，单向）：调用方须有目标项目访问权；会话归属冲突整单拒绝。 */
    app.post("/tasks/:taskId/assign", async (c) => {
      const { taskId } = taskOf(c);
      const task = registry.taskById(taskId);
      if (!task) throw new HttpError(404, "task_not_found", "任务不存在。");
      ownerCheck(c, task);
      const body = await readJson(c);
      const projectId = projectScope(c, body.projectId);
      if (projectId === null) throw new HttpError(400, "invalid_task", "projectId 必填：落项目的目标项目。");
      try {
        const next = registry.assignProject(taskId, projectId, c.var.user.userId);
        return c.json({ task: next, sessions: registry.listTaskSessions(taskId) });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.startsWith("task_already_assigned")) throw new HttpError(409, "task_already_assigned", message);
        if (message.startsWith("project_not_found")) throw new HttpError(404, "project_not_found", message);
        if (message.startsWith("project_mismatch")) throw new HttpError(409, "project_mismatch", message);
        throw err;
      }
    });

    app.get("/tasks/:taskId/sessions", (c) => {
      const { taskId } = taskOf(c);
      const task = registry.taskById(taskId);
      if (!task) throw new HttpError(404, "task_not_found", "任务不存在。");
      if (task.projectId !== null) this.access.requireProjectAccess(c.var.user.userId, task.projectId);
      else ownerCheck(c, task);
      return c.json({ sessions: registry.listTaskSessions(taskId) });
    });

    app.delete("/tasks/:taskId/sessions/:sessionId", (c) => {
      const { taskId } = taskOf(c);
      const task = registry.taskById(taskId);
      if (!task) throw new HttpError(404, "task_not_found", "任务不存在。");
      ownerCheck(c, task);
      const sessionId = c.req.param("sessionId") ?? "";
      if (!ID.test(sessionId)) throw new HttpError(400, "invalid_task", "sessionId 格式无效。");
      return c.json(registry.detachSession(taskId, sessionId, c.var.user.userId));
    });

    this.routes = app;
  }
}

function assertFlow(value: string): void {
  if (!(TASK_FLOWS as readonly string[]).includes(value)) {
    throw new HttpError(400, "invalid_flow", `flow 必须是 ${TASK_FLOWS.join(" / ")}。`);
  }
}

function assertStatus(value: string): void {
  if (!(TASK_STATUSES as readonly string[]).includes(value)) {
    throw new HttpError(400, "invalid_task", "任务状态无效。");
  }
}
