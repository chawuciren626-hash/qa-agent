/**
 * P0-4 通知链：能力变更事件（capability_changed）。
 *
 * 背景（闭环缺口审查结论）：后台改了 agent 参数 / skill / MCP / 插件，
 * 用户端毫无感知——SSE 只能推给"恰好在线的人"，离线的人永远不知道，
 * 管理端也回答不了"这个发布到底有多少人看到了"。
 *
 * 三段闭环：
 *   ① 发布点（管理端写操作）→ recordCapabilityEvent：**先落库**（append-only，
 *      事件不会因为没人在线而消失）；
 *   ② publishCapabilityEvent：ChannelHub.broadcast("user:") 推给在线客户端
 *      （SSE 事件名 capability_changed；客户端 toast + 版本对比）；
 *   ③ 消费：GET /qa/capability-events?since=<event_id> 拉补离线（游标式），
 *      markCapabilityEventReceived 记到达回执（首次到达时间，重复不覆盖），
 *      receiptSummary 回答"到达 N 客户端 / 最近同步时间"。
 *
 * 纪律：
 *   - 事件是**事实**不是命令：摘要写"什么变了"，不写"请立即重载"——
 *     客户端怎么反应（toast/静默刷新）是客户端的事；
 *   - 推送失败不影响落库（broadcast 只达在线者，本来就是尽力而为）；
 *   - scope=project 的事件按项目拉取；global（模型配置等）全员可见；
 *   - 回执是"到达"不是"已读已处理"——读了没读懂不算到达失败。
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ChannelHub } from "../runtime/channel.js";

export const CAPABILITY_EVENT_TYPES = [
  "agent_config",   // 系统配置/提示词（agentsMd / config 字段 / hooks / MCP servers 条目）
  "skill",          // 技能发布/停用/绑定变更
  "mcp_catalog",    // MCP server 目录（登记/下发/撤销）
  "plugin",         // 插件安装/启停
  "model",          // 模型配置（全局）
  "other",
] as const;
export type CapabilityEventType = (typeof CAPABILITY_EVENT_TYPES)[number];

export const CAPABILITY_SCOPES = ["project", "global"] as const;
export type CapabilityScope = (typeof CAPABILITY_SCOPES)[number];

export interface CapabilityEventRow {
  event_id: string;
  event_type: string;
  scope: string;
  project_id: string | null;
  agent_id: string | null;
  capability_id: string;
  version_from: string | null;
  version_to: string | null;
  summary: string;
  changed_by: string;
  occurred_at: string;
}

/** 发布点输入：who 改了 what 的什么（版本信息有就给，没有不编）。 */
export interface RecordCapabilityEventInput {
  eventType: CapabilityEventType;
  scope?: CapabilityScope;
  projectId?: string | null;
  agentId?: string | null;
  capabilityId: string;
  versionFrom?: string | null;
  versionTo?: string | null;
  summary: string;
  changedBy: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** ① 落库（append-only）。返回完整事件行（含生成的 event_id）。 */
export function recordCapabilityEvent(
  db: Pick<DatabaseSync, "prepare">,
  input: RecordCapabilityEventInput,
): CapabilityEventRow {
  if (!CAPABILITY_EVENT_TYPES.includes(input.eventType)) {
    throw new Error(`invalid capability event type: ${input.eventType}`);
  }
  const scope: CapabilityScope = input.scope ?? (input.projectId ? "project" : "global");
  if (scope === "project" && !input.projectId) {
    throw new Error("project-scoped capability event needs projectId");
  }
  if (!input.capabilityId || typeof input.capabilityId !== "string") {
    throw new Error("capability event needs capabilityId");
  }
  if (!input.summary || !input.summary.trim()) {
    throw new Error("capability event needs a summary");
  }
  const row: CapabilityEventRow = {
    event_id: `cevt-${randomUUID()}`,
    event_type: input.eventType,
    scope,
    project_id: input.projectId ?? null,
    agent_id: input.agentId ?? null,
    capability_id: input.capabilityId,
    version_from: input.versionFrom ?? null,
    version_to: input.versionTo ?? null,
    summary: input.summary.trim().slice(0, 500),
    changed_by: input.changedBy,
    occurred_at: nowIso(),
  };
  db.prepare(
    `INSERT INTO qa_capability_events
       (event_id, event_type, scope, project_id, agent_id, capability_id,
        version_from, version_to, summary, changed_by, occurred_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    row.event_id, row.event_type, row.scope, row.project_id, row.agent_id,
    row.capability_id, row.version_from, row.version_to, row.summary,
    row.changed_by, row.occurred_at,
  );
  return row;
}

/** ② SSE 推送（只达在线者，尽力而为）。事件名固定 capability_changed。 */
export function publishCapabilityEvent(channels: Pick<ChannelHub, "broadcast"> & Partial<Pick<ChannelHub, "get">>, row: CapabilityEventRow, db?: QueryDb): void {
  // 推送失败不抛（调用方已落库，事实不丢；broadcast 只达在线者，本来就是尽力而为）
  try {
    const payload = {
    type: "capability_changed",
    eventId: row.event_id,
    eventType: row.event_type,
    scope: row.scope,
    projectId: row.project_id,
    agentId: row.agent_id,
    capabilityId: row.capability_id,
    versionFrom: row.version_from,
    versionTo: row.version_to,
    summary: row.summary,
    occurredAt: row.occurred_at,
    // SSE 帧名必须是 server_event（前端 onServerEvent 只收这个帧名，既定模式同
    // schedule_fired/credentials_updated）；类型判别在 data.type 里。
    };
    if (row.scope === "global") channels.broadcast("user:", payload, "server_event");
    else if (db && channels.get && row.project_id) {
      const recipients = db.prepare("SELECT owner_user_id AS user_id FROM projects WHERE project_id = ? UNION SELECT user_id FROM project_members WHERE project_id = ?").all(row.project_id, row.project_id) as { user_id: string }[];
      for (const { user_id } of recipients) channels.get(`user:${user_id}`).publish(payload, "server_event");
    }
  } catch {
    // broadcast 炸了不拦业务路径：事件已在库里，离线者走拉取补齐
  }
}

type QueryDb = Pick<DatabaseSync, "prepare">;

/**
 * ③ 拉取（离线补齐 + 客户端主动对账）。`since` 是上一条已见事件 id
 * （游标式：不按时间戳，事件 id + occurred_at 双键保序）；不传 = 最近 limit 条。
 */
export function listCapabilityEvents(
  db: QueryDb,
  opts: { projectId?: string | null; since?: string | null; limit?: number } = {},
): CapabilityEventRow[] {
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 50)), 200);
  const where: string[] = [];
  const args: Array<string | number> = [];
  // 可见性：项目成员看本项目 + 全局；未指定项目时只给全局——
  // 消费接口不提供跨项目视图（那是管理端的事），不给"忘了过滤"留后门。
  if (opts.projectId) {
    where.push("(project_id = ? OR project_id IS NULL)");
    args.push(opts.projectId);
  } else {
    where.push("project_id IS NULL");
  }
  if (opts.since) {
    const anchor = db
      .prepare("SELECT rowid AS sequence FROM qa_capability_events WHERE event_id = ?")
      .get(opts.since) as { sequence: number } | undefined;
    if (!anchor) throw new Error(`unknown capability event cursor: ${opts.since}`);
    where.push("rowid > ?");
    args.push(anchor.sequence);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM qa_capability_events ${whereSql}
              ORDER BY rowid ASC LIMIT ?`)
    .all(...args, limit) as unknown as CapabilityEventRow[];
  return rows;
}

/** ③ 回执：首次到达时间（INSERT OR IGNORE——重复到达不覆盖首达）。 */
export function markCapabilityEventReceived(db: QueryDb, eventId: string, userId: string): boolean {
  const result = db
    .prepare("INSERT OR IGNORE INTO qa_capability_event_receipts(event_id, user_id, seen_at) VALUES (?,?,?)")
    .run(eventId, userId, nowIso());
  return Number((result as { changes?: number }).changes ?? 0) > 0;
}

/** ③ 到达摘要：发布治理页回答"到底有多少人看到了"。 */
export function capabilityEventReceiptSummary(
  db: QueryDb,
  eventId: string,
): { eventId: string; received: number; lastSeenAt: string | null } {
  const row = db
    .prepare(
      "SELECT count(*) AS received, max(seen_at) AS last_seen_at FROM qa_capability_event_receipts WHERE event_id = ?",
    )
    .get(eventId) as { received: number; last_seen_at: string | null } | undefined;
  return {
    eventId,
    received: Number(row?.received ?? 0),
    lastSeenAt: row?.last_seen_at ?? null,
  };
}
