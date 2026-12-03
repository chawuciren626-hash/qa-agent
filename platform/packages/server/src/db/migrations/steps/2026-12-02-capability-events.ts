import type { Migration } from "../migration.js";

/**
 * P0-4 通知链：能力变更事件表 + 到达回执表。
 *
 * 背景（闭环缺口审查）：管理端改了 agent 参数 / skill / MCP / 插件，
 * 用户端毫无感知——事件类型里没有"配置变更"，SSE 只推给了恰好在线的人，
 * 离线的人永远不知道。事件必须**先落库再推送**：拉取（since 游标）补离线，
 * 回执回答"到底有多少人看到了"。
 *
 * 幂等：CREATE IF NOT EXISTS（迁移可重复执行）。
 */
export const capabilityEvents: Migration = {
  name: "2026-12-02-capability-events",
  swapSafe: true,
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS qa_capability_events (     -- append-only 能力变更事件（发布方写，消费方拉）
        event_id     TEXT PRIMARY KEY,                      -- cevt-<uuid>：拉取游标的排序键
        event_type   TEXT NOT NULL,                         -- agent_config|skill|mcp_catalog|plugin|model|other
        scope        TEXT NOT NULL CHECK(scope IN ('project','global')),
        project_id   TEXT,                                  -- global 事件为 NULL
        agent_id     TEXT,
        capability_id TEXT NOT NULL,                        -- agent id / skill id / MCP server 名 / 插件名
        version_from TEXT,
        version_to   TEXT,
        summary      TEXT NOT NULL,                         -- 变更摘要（人读；详情回原管理页看）
        changed_by   TEXT NOT NULL,                         -- actor（human:<id>）
        occurred_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_qa_capability_events_scope
        ON qa_capability_events(project_id, event_type, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS idx_qa_capability_events_time
        ON qa_capability_events(occurred_at DESC);
      CREATE TABLE IF NOT EXISTS qa_capability_event_receipts ( -- 到达回执：谁在什么时候看到过这条事件
        event_id  TEXT NOT NULL REFERENCES qa_capability_events(event_id) ON DELETE CASCADE,
        user_id   TEXT NOT NULL,
        seen_at   TEXT NOT NULL,                            -- 首次到达时间（重复到达不覆盖）
        PRIMARY KEY (event_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_qa_capability_receipts_user
        ON qa_capability_event_receipts(user_id, seen_at DESC);
    `);
  },
  down(db) {
    db.exec(`
      DROP TABLE IF EXISTS qa_capability_event_receipts;
      DROP TABLE IF EXISTS qa_capability_events;
    `);
  },
};
