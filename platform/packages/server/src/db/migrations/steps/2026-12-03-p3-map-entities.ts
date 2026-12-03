import type { Migration } from "../migration.js";

/**
 * P3 知识重构 · 地图四实体（V3 §6.2 / §八 阶段三）：
 *
 *   四实体：PageNode / ElementNode（语义名·定位候选链·attrs_snapshot·visibility·
 *   data_binding·provenance）/ TransitionNode / BindingVersion（heal 含证据）。
 *   多技术栈适配：ElementNode 加"技术栈类型"标记，定位链按栈解释。
 *
 * 建模范式（与 qa_tasks 解耦同一纪律）：
 *   - **stack 标记落在 element 上**（计划原文）——同一个语义元素在不同栈下的定位候选
 *     链 kind 集合不同，解释是元素自己的事；
 *   - **candidate_chain 是有序候选**（rank 升序 = 优先级），不是单一定位器——解析自愈
 *     （L1 失败 → L2 重识别）的本质是换下一档候选，链是自愈的物料；
 *   - **BindingVersion 是版本化的绑定事实**：每次 heal 追加一行带证据，不改历史——
 *     "为什么这次没找着"的答案在版本链里，不在覆盖里；
 *   - **不 backfill**：旧 maps/环境知识四层是探索侧 markdown 链路（§9.3 收编后删旧），
 *     数据形态要在探索落点改造时确认，现在盲导等于把旧口径焊进新模型；
 *   - project_id NOT NULL：地图是项目资产（项目知识页四分区里的"系统地图"）。
 *
 * 幂等：表 IF NOT EXISTS；down 可回滚（地图数据是派生物——从执行/探索可再生，回滚即弃）。
 */
export const p3MapEntities: Migration = {
  name: "2026-12-03-p3-map-entities",
  swapSafe: true,
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS qa_map_pages (
        page_id      TEXT PRIMARY KEY,
        project_id   TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        stack        TEXT NOT NULL CHECK(stack IN ('web','android','miniprogram','ios')),
        name         TEXT NOT NULL DEFAULT '',
        route        TEXT NOT NULL DEFAULT '',            -- web=路由 / android=Activity·Fragment / 小程序=页面路径
        status       TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','stale','retired')),
        last_seen_at TEXT,                                -- NULL = 建档后未再被看见（健康度"未建档页/失访页"的原料）
        provenance_json TEXT NOT NULL DEFAULT '{}',       -- 探索来源（session/run/手工），事实不是命令
        created_at   TEXT NOT NULL,
        created_by   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_map_pages_route ON qa_map_pages(project_id, stack, route);
      CREATE INDEX IF NOT EXISTS idx_map_pages_project ON qa_map_pages(project_id, stack, status);

      CREATE TABLE IF NOT EXISTS qa_map_elements (
        element_id     TEXT PRIMARY KEY,
        page_id        TEXT NOT NULL REFERENCES qa_map_pages(page_id) ON DELETE CASCADE,
        stack          TEXT NOT NULL CHECK(stack IN ('web','android','miniprogram','ios')),  -- 技术栈标记（V3 新增，落在元素上）
        semantic_name  TEXT NOT NULL DEFAULT '',          -- 语义名（人类可读，任务/用例引用它而不是选择器）
        candidate_chain_json TEXT NOT NULL DEFAULT '[]',  -- 定位候选链：[{rank,kind,value,confidence?}]，rank 升序=优先级
        attrs_snapshot_json  TEXT NOT NULL DEFAULT '{}',  -- 锚邻居/行作用域/状态变体（三栈通用）
        visibility     TEXT NOT NULL DEFAULT 'visible' CHECK(visibility IN ('visible','hidden','conditional')),
        data_binding   TEXT,                              -- 绑定的业务字段（NULL=未知，绝不写 ''）
        provenance_json TEXT NOT NULL DEFAULT '{}',
        status         TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','stale','retired')),
        healed_at      TEXT,                              -- 最近一次 heal（L2 重识别）时刻；NULL=从未
        created_at     TEXT NOT NULL,
        created_by     TEXT NOT NULL,
        updated_at     TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_map_elements_name ON qa_map_elements(page_id, semantic_name);
      CREATE INDEX IF NOT EXISTS idx_map_elements_stack ON qa_map_elements(stack, status);

      CREATE TABLE IF NOT EXISTS qa_map_transitions (
        transition_id  TEXT PRIMARY KEY,
        project_id     TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
        from_page_id   TEXT NOT NULL REFERENCES qa_map_pages(page_id) ON DELETE CASCADE,
        to_page_id     TEXT REFERENCES qa_map_pages(page_id) ON DELETE SET NULL,   -- 页内跳转/弹层为 NULL
        trigger_kind   TEXT NOT NULL CHECK(trigger_kind IN ('click','fill','navigate','swipe','keyboard','other')),
        trigger_value  TEXT NOT NULL DEFAULT '',          -- 触发物（元素语义名/URL/手势描述）
        status         TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','stale','retired')),
        provenance_json TEXT NOT NULL DEFAULT '{}',
        created_at     TEXT NOT NULL,
        created_by     TEXT NOT NULL,
        updated_at     TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_map_transitions_from ON qa_map_transitions(project_id, from_page_id);

      CREATE TABLE IF NOT EXISTS qa_map_bindings (
        binding_id     TEXT PRIMARY KEY,
        element_id     TEXT NOT NULL REFERENCES qa_map_elements(element_id) ON DELETE CASCADE,
        version        INTEGER NOT NULL,                  -- 每元素单调递增（1 起）；heal = 追加新版本
        selector_kind  TEXT NOT NULL,
        selector_value TEXT NOT NULL,
        source         TEXT NOT NULL DEFAULT 'observed' CHECK(source IN ('observed','healed','manual')),
        healed_from_version INTEGER,                      -- heal 的父版本；observed/manual 为 NULL
        evidence_json  TEXT NOT NULL DEFAULT '{}',        -- heal 含证据：run/截图/DOM diff 指纹（§7-5 证据链）
        recorded_at    TEXT NOT NULL,
        recorded_by    TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_map_bindings_version ON qa_map_bindings(element_id, version);
    `);
  },
  down(db) {
    db.exec(`
      DROP TABLE IF EXISTS qa_map_bindings;
      DROP TABLE IF EXISTS qa_map_transitions;
      DROP TABLE IF EXISTS qa_map_elements;
      DROP TABLE IF EXISTS qa_map_pages;
    `);
  },
};
