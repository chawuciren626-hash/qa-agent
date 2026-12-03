import type { Migration } from "../migration.js";

/**
 * P1 产品解耦 · 任务数据模型（V3 §八 阶段二 / §6.1）：
 *
 *   任务（project_id 可空、flow、scope）/ 任务↔会话 N:1
 *
 * 三处解耦，一次重建：
 * 1. **project_id 可空**——"不进项目即可建任务"：NULL = 全局/系统任务（系统容器的
 *    数据层形态；DEC-2 双容器里系统容器的任务不挂任何项目）。SQLite 不能改列约束，
 *    走建新表→拷数据→删旧→重命名的标准路子（同 origin-enum 迁移）。
 * 2. **flow 字段**——任务的工作流形态：'full'（默认，全流程，产 run）/ 'analysis_only'
 *    （只做分析，不建 run、直出结论）。run 登记处在服务层按 flow 拒绝（这是行为闸门，
 *    不是约束就能拦的——analysis_only 的"直出"发生在编排层，登记层必须挡住漏网的 run）。
 * 3. **任务↔会话 N:1**——qa_task_sessions 关联表接替 session_id 唯一索引：
 *    一个任务可以在多个会话里推进（主会话+后续会话/换会话续做），一个会话仍只归属
 *    一个任务（业务口径不变）。旧列 session_id 保留为"主会话"（老读路径兼容），
 *    存量行回填进关联表，此后新增关联以关联表为准。
 *
 * 幂等：CREATE TABLE IF NOT EXISTS + 条件重建（列已存在则跳过），重复执行不炸。
 */
export const p1TaskDecouple: Migration = {
  name: "2026-12-03-p1-task-decouple",
  swapSafe: true,
  foreignKeysOff: true,
  up(db) {
    // flow 列是否已存在 = 迁移是否已应用（sqlite_master 不撒谎）
    const columns = db.prepare("SELECT name FROM pragma_table_info('qa_tasks')").all() as { name: string }[];
    const hasFlow = columns.some((c) => c.name === "flow");
    if (!hasFlow) {
      db.exec(`
        CREATE TABLE qa_tasks_p1_new (
          task_id        TEXT PRIMARY KEY,
          project_id     TEXT REFERENCES projects(project_id) ON DELETE CASCADE,  -- P1：可空；NULL=全局/系统任务
          session_id     TEXT,                                                    -- 主会话（legacy 读路径）；N:1 走 qa_task_sessions
          flow           TEXT NOT NULL DEFAULT 'full' CHECK(flow IN ('full','analysis_only')),
          env            TEXT NOT NULL DEFAULT '',
          title          TEXT NOT NULL DEFAULT '',
          status         TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('draft','active','blocked','done','archived')),
          owner_user_id  TEXT,
          scope_json     TEXT NOT NULL DEFAULT '{}',
          sut_version    TEXT,
          context_snapshot_id TEXT,
          origin         TEXT NOT NULL DEFAULT 'created' CHECK(origin IN ('created','backfill','assistant','environment')),
          created_at     TEXT NOT NULL,
          created_by     TEXT NOT NULL,
          updated_at     TEXT NOT NULL
        );
        INSERT INTO qa_tasks_p1_new
          (task_id, project_id, session_id, flow, env, title, status, owner_user_id, scope_json,
           sut_version, context_snapshot_id, origin, created_at, created_by, updated_at)
        SELECT task_id, project_id, session_id, 'full', env, title, status, owner_user_id, scope_json,
               sut_version, context_snapshot_id, origin, created_at, created_by, updated_at
        FROM qa_tasks;
        DROP TABLE qa_tasks;
        ALTER TABLE qa_tasks_p1_new RENAME TO qa_tasks;
        CREATE INDEX IF NOT EXISTS idx_qa_tasks_project ON qa_tasks(project_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_qa_tasks_flow ON qa_tasks(flow, status, updated_at DESC);
      `);
    }
    // 任务↔会话 N:1 关联表（独立于重建：老库只补关联表也成立）
    db.exec(`
      CREATE TABLE IF NOT EXISTS qa_task_sessions (
        task_id    TEXT NOT NULL REFERENCES qa_tasks(task_id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        attached_at TEXT NOT NULL,
        attached_by TEXT NOT NULL,
        PRIMARY KEY (task_id, session_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_sessions_session ON qa_task_sessions(session_id);
    `);
    // 存量回填：旧 1:1 关系进关联表（幂等：PRIMARY KEY 冲突即跳过）
    db.exec(`
      INSERT OR IGNORE INTO qa_task_sessions (task_id, session_id, attached_at, attached_by)
      SELECT task_id, session_id, updated_at, created_by FROM qa_tasks WHERE session_id IS NOT NULL;
    `);
    // 唯一索引必须撤掉：它代表已被推翻的 1:1 口径（重建后不在新表上，防御性再删一次）
    db.exec("DROP INDEX IF EXISTS idx_qa_tasks_session;");
    db.exec("CREATE INDEX IF NOT EXISTS idx_qa_tasks_flow ON qa_tasks(flow, status, updated_at DESC);");
  },
  // Global tasks and multi-session links cannot be represented by the old schema.
  // Recover a pre-upgrade backup instead of silently deleting those records.
  down: null,
};
