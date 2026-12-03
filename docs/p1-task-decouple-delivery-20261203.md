> 此文为交付包原始参考材料；合入后的修复、验证范围和已知限制，以 `p0-stabilization-integration-20261203.md` 为准。

# P1-1 任务数据模型解耦（第一批）变更说明

日期：2026-12-03
依据：《AI 测试平台完整建设方案-定稿 V3》§八 阶段二 P1 产品解耦 / §6.1 核心数据模型 / DEC-3
基线：qa-agent-main + P0 稳定化九项全部补丁

---

## 一、范围口径（先说清，避免误解）

V3 阶段表 P1 = **产品解耦**，验收口径三条：
1. **不进项目即可建任务** ✅ 本批全落地（数据模型 + 全局 API）；
2. **flow=analysis_only 不建 run 直出** ✅ 本批落地登记层闸门（"直出"发生在编排层，登记层把漏网的 run 硬挡——两层合起来才是完整语义）；
3. **不进项目即可用助手** ⏸ 属 P1 第二批（涉及 sessions 工作区模型与上游会话生命期，单独成批，见 §五）。

同步说明：本包 README 早前写"P1 资产重构（知识地图/用例库）"不精确——按 V3 阶段表，知识重构是 P3、资产沉淀随编排阶段走，**以方案阶段表为准执行**。

## 二、本批交付（8 个文件）

### 1. 迁移 `2026-12-03-p1-task-decouple.ts`（新增，幂等可回滚）
- **qa_tasks 表重建**（SQLite 不能改列约束，建新→拷→删→重命名，同 origin-enum 手法）：
  - `project_id` 改**可空**：NULL = 全局/系统任务（DEC-3 任务可无项目的数据层形态）；
  - 新增 `flow TEXT CHECK(flow IN ('full','analysis_only'))`：工作流形态，存量回填 'full'；
  - `session_id` 改可空（主会话 legacy 读路径）；
- **qa_task_sessions 关联表**：任务↔会话 N:1（task_id, session_id 主键；attached_at/by 留痕）；
- 存量回填：老 1:1 关系进关联表；**唯一索引 idx_qa_tasks_session 撤除**（它代表被推翻的 1:1 口径，留着就是下一个漂移）；
- down 完整可回滚（关联表随回滚删除，不丢数据）。

### 2. Registry `qa-task-run-registry.ts`（六处扩展）
- `TASK_FLOWS` 词汇表 + `TaskFlow` 类型；`QaTask.projectId: string | null`、`flow` 字段；
- `task()/listTasks()/updateTask()` 全部适配可空项目（`IS NULL` 精确匹配——`project_id = NULL` 永远不成立，SQLite 不兜底）；
- 新增 `createTask()`：**独立建任务**（不依赖会话——"不进项目即可建任务"的服务层入口）；
- 新增 `listGlobalTasks()`：全局清单（跨项目 + 系统任务，flow/状态/负责人过滤）；
- 新增 `updateTaskById()`：按任务 ID 写（全局任务无会话，只能按 ID 定位；存量会话路径不受影响）；
- 新增 `attachSession/detachSession/listTaskSessions`：N:1 关联管理。**三条业务口径不变且两代同守**：一会话至多一任务（legacy 主会话列 + 关联表都查）、会话必须真实存在、项目任务只能挂本项目会话（全局任务挂任意会话，但不改写会话的项目归属——会话行是上游模型的事实）；
- **flow 闸门 `assertRunAllowed`**：三个 run 登记入口（observeRun/createPlannedRun/startRun）全部过闸——
  - `analysis_only` → 拒，`code=flow_analysis_only`（路由翻译 409）；
  - **全局任务（未挂项目）即使 flow=full 也拒**，`code=task_project_required`：run 是项目作用域产物（run_id 项目内唯一、qa_runs.project_id NOT NULL），执行要占资源池/写项目工作区，"属于谁"必须在场。这不是限制是口径。

### 3. 全局任务路由 `qa-global-tasks.ts`（新增 @Component，`/api/qa`，auth: user）
- `GET  /api/qa/tasks`：全局清单（不进项目看任务）；
- `POST /api/qa/tasks`：独立建任务（projectId 可不传；传了则过项目访问校验；flow 可选）；
- `GET/PATCH /api/qa/tasks/:taskId`：详情 / 修改（含 flow——**写进去那一刻起该任务不再产 run**）；
- `POST/GET/DELETE /api/qa/tasks/:taskId/sessions`：N:1 会话挂载管理；
- 权限：全局任务任何登录用户可建（owner=创建人）；修改限 owner 本人或项目 owner；错误码齐全（invalid_flow/session_taken/project_mismatch/session_not_found/task_owner_required）。

### 4. 配套
- `schema.ts`：规范 DDL 同步（新装库直接建对，不靠迁移补丁）；
- `migrations/index.ts`：p1TaskDecouple 注册；
- `platform.ts`：QaGlobalTaskRoutes 进 AgentsModule；
- `merge-gate.mjs`：**P1 守卫入闸**（10 条守卫）。

## 三、设计取舍（值得记下的三点）

1. **flow 在登记层硬挡而不是靠编排层自觉**：编排层负责"analysis_only 不发起执行、结论直出"，但编排层是将来 agent-company 改造的对象（P4）——登记层闸门保证无论编排怎么改，漏网的 run 进不了账本。
2. **全局任务产 run 被口径挡而不是放行**：可以给 qa_runs.project_id 放开可空来"支持"全局 run，但 run_id 项目内唯一、资源池租约、工作区落盘全部以项目为锚——放开一个 NOT NULL 会撕开一串口径。全局任务要执行，先落项目（后续可加"任务落项目"操作）。
3. **registry 构造器去 TS 参数属性**：参数属性（constructor(private ...)）是 strip-only 不支持的语法——P0-4 建立的"验收测试直连真源码"基建要求服务可被 strip-types import。显式字段 + 显式赋值语义完全一致，测试基建不受损。

## 四、验证记录

| 验证项 | 结果 |
| --- | --- |
| P1 验收测试（6 条：迁移幂等/全局建任务/N:1 口径×6 断言/flow 闸门/作用域口径/flow 改写） | 6/6 |
| merge gate 全量（含新 P1 守卫） | **10/10 绿，exit 0** |
| 存量路径回归（ensureTask/updateTask/listRuns 经 P1 测试第 6 条覆盖） | 通过 |
| strip-types 直连（CI runner 同旗标） | 通过（构造器改造后） |

## 五、P1 第二批（待续，不静默）

1. **助手无项目会话**：sessions.project_id 可空（上游表重建需评估会话生命期/工作区解析连锁）+ 助手入口不强制选项目——涉及上游 sessionsRepo 的类型涟漪，单独成批做完整回归；
2. **定时全局化**：scheduler 当前按 (projectId, agentId) 读文件；全局定时 = scheduler 服务扩展 + 全局日程文件域（与系统容器一起做，避免两改文件布局）；
3. **系统容器（DEC-2）**：本批以"全局任务（project_id NULL）"承担系统容器的任务侧数据形态；容器作为完整产品概念（独立工作区/日程/助手入口）随第二批落地；
4. **任务落项目**操作（全局任务→项目任务的迁移语义）——需求确认后补。

## 六、第二批追加（2026-12-03 同日）：任务落项目 + 系统容器派生视图

### 交付
- **`assignProject(taskId, projectId, userId)`**（registry + `POST /api/qa/tasks/:taskId/assign`）：
  全局任务落项目，**单向**（全局→项目；项目间不迁移，跨项目引用走 scope_json）。硬约束：
  已挂会话必须全部属于目标项目，否则整单拒绝（`code=project_mismatch`）——不做"部分成功"
  的半吊子迁移；落项目后 run 作用域闸门自动解除（全局任务产不了 run 的口径只在未挂项目时生效）。
- **`QaTask.container` 派生字段**（system | project，不落库）：DEC-2 双容器的数据层视图——
  `project_id NULL = system 容器`；上游既有 `admin_agent_catalog`（管理助手专用项目）是
  系统容器的助手侧载体，本字段让前端无需新表即可区分两个容器。

### 验证
- P1 验收测试扩至 **7/7**（新增：落项目单向/已落拒重落/不存在项目拒/跨项目会话整单拒/落后 run 闸门解除/容器字段）；
- merge gate **10/10 绿**。

### 第二批剩余（依赖上游会话面，如实记录阻塞原因）
1. **助手无项目会话**：sessions 写入在 core（agent.createSession），本环境无法可靠定位该
   路径（文件系统检索受限），盲改上游会话生命期风险大。实施路径（有 node_modules 环境先做）：
   core createSession 支持无项目会话（workspace 用系统容器区）→ sessionsRepo 类型涟漪评估 →
   助手入口不强制选项目；
2. **定时全局化**：scheduler 全链路绑项目（tick 遍历 projects.listAll → 文件域/状态行/无人值守
   账本/会话创建全带 project_id），且依赖"无项目会话"（定时开新会话）。实施路径：无项目会话
   先行 → scheduler 加全局日程域（tick 增补 system 容器分支）→ 状态行 schema 扩展；
3. 依赖关系明确：**定时全局化 ⊂ 助手无项目会话**——第二批的真正第一刀是 core 会话面。

## 七、每日对账巡检接线（P0-3 遗留项，2026-12-03 补齐）

对账三挂点至此全部就位：**run 收尾（P0-3）✅ / CI 守卫 ✅ / 每日定时 ✅**。

- `qa-defect-sweep.ts`（新增，**零依赖纯函数**）：sweepDailyReconcile——全项目 readonly 对账，
  有 findings 通知项目 owner（server_event: qa_reconcile_findings），失败交 onProjectError
  （errors sink，短窗去重）；单项目失败不拦其他项目（旁路语义）；
- `qa-daily-ops.ts`（新增内核组件）：24h 常量间隔 + 启动 30s 首跑 + 并发防重入；
  QA_DAILY_RECONCILE_MS 可调；qaEnabled=false 时一个定时器都不起；
  **为什么是平台级组件而不是 schedules 文件域**：巡检是跨项目/无会话/无执行的平台级动作，
  scheduler 文件域全带 project_id——塞进去要么每项目一份（重复漂移），要么发明全局项目
  （假项目反模式）；与 ExchangeOutboxScheduler 同一形态；
- 结构取舍：巡检核心独立成零依赖文件（reconcile 实现为必传参数，组件层接引擎真源）——
  验收测试以 strip-types 直连时 qa-engine 的 .js 后缀 import 无法解析，核心与引擎解耦后
  成功/失败两条路径都可用注入真测；
- 验收：`qa-daily-reconcile-sweep.test.mjs` **4/4**（成功通知/失败隔离/未启用形状/空列表）；
  merge gate 扩至 **11 条守卫全绿**。

## 八、P2 第一项：引擎边界 CI 断言（2026-12-03，验收口径"边界断言进 CI"）

V3 §八 阶段二（P2 边界与升级）的第一项——上游 0.2.18/0.2.20 合并前先把边界钉进 CI：
**合并前红在断言上，而不是合并后的类型错误海洋里**。

- `scripts/engine-boundary.json`（新增清单）：平台消费 core 包的 **267 个具名符号**
  （kind=core-local 57 个受完整保护 / external-barrel 210 个经 amsp 桶、归 amsp 版本管，
  保守分类不误报）+ 10 个引擎模块加载点；
- `tests/acceptance/engine-boundary.test.mjs`（新增守卫，4 断言）：
  ① 新增清单外 core 导入 → 红（边界面扩大必须评审）；
  ② core-local 符号从 core 导出面消失 → 红（上游删改平台在用的导出，合并前拦下）；
  ③ qaEngineModule 加载的模块文件缺失 → 红（引擎动了脚本平台先知道）；
  ④ 引擎模块只经 qa-engine.ts 单一加载点（第二份加载通道 = 下一处"宣称 v1.1 运行旧校验"）；
- 守卫自检：故意从清单删一个符号 → 红 ✓ 恢复 → 绿 ✓（保护是真实的）；
- 慢盘优化：542 文件读一遍用全程（28s → 9.5s，CI 环境预计 ~2s）；
- 清单更新纪律：改边界的 PR 必须带清单 diff——"边界面变化"本身就是要评审的事件；
- merge gate 扩至 **12 条守卫全绿**。

P2 剩余（按阶段表）：上游 0.2.18/0.2.20 合并演练（需有 node_modules 的完整环境）；
0.2.19 迁移演练（同）。

## 九、P0-4c web 端消费（2026-12-03 补齐，通知链前端最后一环）

后台发布 3 秒内用户端可见——SSE 后端已就位，但坐实了一个**真回归**：`publishCapabilityEvent`
的 SSE 帧名用了 `capability_changed`，而前端 `onServerEvent` 只收 `server_event` 帧——
事件落进 onRecord 被静默丢弃，toast 永远不会响。**修复 + 补齐前端**：

1. **帧名修正**（`qa-capability-events.ts`）：SSE 帧名改 `server_event`（既定模式，同
   schedule_fired/credentials_updated）；类型判别在 data.type——契约测试同步更新并新增
   P0-4c 断言（帧名回归点钉死）；
2. **ServerEvent 联合扩展**（`api/types.ts`）：`capability_changed` 成员（事件事实结构：
   eventId/eventType/scope/projectId/agentId/capabilityId/versionFrom/versionTo/summary/occurredAt）；
3. **在线实时**（`state/sessions.tsx` applyUserEvent 分支）：scope=project 且非本项目静默
   （别家项目配置变化不打扰本页），global 全员 toast；事件是事实不是命令——toast 摘要原文；
4. **离线补齐**（`features/capability/use-capability-events.ts` 新 hook，挂项目壳）：
   进项目页按 localStorage 游标拉 `?since=`，漏掉摘要逐条 toast；拉取路径服务端记到达回执；
   游标指向已清理事件（invalid_cursor）→ 从头拉（宁多不漏）；拉取失败静默；
5. 前端无法在沙箱构建验证（无 node_modules）：TSX 结构平衡已查，**CI 构建首跑关注**；
   服务端契约 5/5 全测。

**通知链全链路至此闭环**：管理端发布点（8 处）→ 落库 → SSE 实时 toast + 游标拉取补离线
→ 回执（"多少人看到了"）→ 前端消费（在线 + 离线）。

## 十、P3-1 地图四实体数据模型（2026-12-03，知识重构第一批）

按 V3 §6.2 建四实体×端×技术栈标记的数据层底座（P3 阶段 6-10 周的第一刀，纯自包含、可先走）：

- **迁移 `2026-12-03-p3-map-entities.ts`**（幂等可回滚）：qa_map_pages（PageNode，同栈同路由唯一）/
  qa_map_elements（ElementNode，**stack 标记落在元素上**、候选链有序、attrs_snapshot 三栈通用、
  visibility/data_binding/provenance） / qa_map_transitions（TransitionNode，页内跳转 to_page 可空）/
  qa_map_bindings（BindingVersion 版本链，(element,version) 唯一——**heal 追加不改历史**，
  evidence_json 带证据引用 §7-5）；
- **`qa-map-model.ts` 纯函数**（零依赖）：resolveL1 按 V3 拍板表解释四栈优先序（web:
  testid→role→css→text→xpath；android: resource-id→accessibility→text→xpath；小程序: selector；
  iOS: accessibility-id→label→predicate）+ STACK_L1_SDK + validateAttrsSnapshot（宽松校验：
  没观察不是错，写了的必须是形状）；
- **两条如实口径**：① 不 backfill——旧 maps/环境知识四层是探索侧 markdown 链路，数据形态要
  在探索落点改造时确认，盲导等于把旧口径焊进新模型（收编/删旧随 P3 探索改造走）；
  ② iOS 缓建是 stack_not_built 如实拒绝，不是空候选——"没建"与"没候选"混在一起就是谎报；
- 验收 `p3-map-entities.test.mjs` **4/4**（四表唯一约束/级联/四栈解释排序听表不听链内 rank/
  iOS 口径/快照形状/迁移幂等）；merge gate 扩至 **13 条守卫全绿**。

P3 剩余（按阶段表，需完整环境或探索管线改造）：探索落点改造（采集写四实体）→ L1/L2 解析
自愈（多栈 SDK 一并建模）→ 项目知识页四分区 → 删旧双写。

## 十一、施工治理记录

- 守卫新增遵循三判据（零依赖/跨文件契约/快）——P1 测试 6 条 <1s，已入闸；
- 本批变更遵守 PR 化规范：`feature/p1-1-task-decouple` 分支、单交付物、验证记录齐（本地 10/10 + 本测试 6/6；CI 全量待 node_modules 环境）。
