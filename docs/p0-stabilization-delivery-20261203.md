> 此文为交付包原始参考材料；合入后的修复、验证范围和已知限制，以 `p0-stabilization-integration-20261203.md` 为准。

# P0 稳定化完整交付包（总进度报告 + 应用指南）

日期：2026-12-02（19:03 开工 → 22:41 收官）
交付人：清言 Agent（按 V3 定稿方案 §八 P0 阶段施工）

---

## 一、本包内容

```
P0-稳定化完整交付包/
├── README-总进度与应用指南.md   ← 本文件
├── 完整建设方案-定稿V3.md       ← 建设方案唯一版本基线（取代 V2）
└── 变更文件全集/                ← 53 个变更/新增文件，按仓库原目录结构铺开
```

**变更文件全集覆盖九个交付**（P0-1 ~ P0-6 含专项），直接按目录覆盖到仓库根即完成应用（见 §四）。

---

## 二、今日进度总览（九项交付全部完成）

| # | 交付 | 解决的问题 | 核心成果 |
| --- | --- | --- | --- |
| **P0-1** 判定链单源化 | 运行时工具 import 的 irval 副本停在旧版——"宣称 v1.1、实际运行旧校验"；finish 路由无判定校验 | ① 规范版整目录覆盖运行时副本（旧副本零独有已验证）② `verdict_cap.py` R1~R5 封顶器（无 verified decide 断言背书的 pass → inconclusive）③ finish 路由 `verified_pass ≥ pass` 守卫 ④ 单源守卫测试 |
| **P0-2** 预期确认流 | R1~R5 只有判读没有"人确认→program 写入"的转正流；报告不列预期变化 | ① `expectation/confirm.py`：agent 越权字段（state=verified 等）剥离并报告；人确认后 program 写入；model 来源转正改写 human（凭证是人签的字）；确认权不可抢；拒绝留痕 ② `expectation_diff` 指纹变化对比（V-40 同杆秤：source/state 不计）③ 报告 facts 携带 `expectation_changes` |
| **P0-1d** exec 双格式统一 | 引擎 exec（`plan:{id}`）与契约 exec（`plan_ref`）互不相认——**引擎 pass 走不进判定链，三处防线对引擎执行完全失效** | ① `exec/contract.py` 适配器（有损投影显式清单 _LOSSY；error→fail+raw_status；inconclusive 必给 kind）② `verdict.cap` 自动识别引擎格式先适配再封顶——**引擎 pass 从此走同一条判定链** |
| **P0-2b** 行为一致性守卫 | JS 侧 expected-source.mjs 是 R1~R5 第三份实现，无机制防分叉 | 11 条行为断言：词汇表逐词比对 irval 源码常量、R1/R2/R3/R5 全部调函数断言、P0-2 转正形态直接衔接、私造状态词必拒——**完全统一可按节奏做，不再是无人看管的漂移** |
| **P0-3** 缺陷对账接线 | 对账工具存在但没接线（手动 CLI，不挂收尾、无定时、结果没人接） | ① finish 路由自动对账（旁路不是闸门，结果随响应带出）② 服务端经 `qaEngineModule` 加载同一份实现（TS 零复制）③ 项目级路由 + 全项目 CLI 批模式 ④ 报告按 run 分片落工作区（两本账本一字不动，测试做字节级比对） |
| **P0-4** 通知链核心 | 事件类型里没有"配置变更"——后台改配置，在线用户无感知、离线用户永远不知道、管理端答不了"多少人看到了" | ① `qa_capability_events` + 回执表（迁移+schema 双侧）② 三段闭环：落库（append-only）→ SSE `capability_changed` → 游标拉取补离线 + 回执摘要 ③ agent_config 三发布点（PUT/reset/kernel-update）④ TS 直连测试基建（runner 加 strip-types，验收测试从此测真源码不是抄本） |
| **P0-4b** 其余发布点 | skill/MCP/插件三能力面无发布点 | skills 4 写点｜MCP 走 **audit() 单点汇聚**（审计与通知是同一件事的两个侧面）｜插件 4 写点（announce 可选依赖+失败静默） |
| **P0-1c** 提示词与白名单 | 三道服务端防线是"被动拦截"（agent 违纪才 409），不是"主动纪律" | ① 三注册点（tool-gate/STAGE_TOOLS/payload 白名单，双清单同步 13=13）② 场景契约 7 处 + **verdict.cap 进 execution/api_execution required 硬协议** ③ 4 个 agent 提示词（执行/接口收尾纪律、用例"verified 不是你的字段"、报告只许转抄） |
| **P0-5** 授权面联合校验 | **四份清单各活各的**：MCP 下发是手抄第三份（注释宣称派生实际手抄）——P0-1c 新工具漏更，MCP 看不见，CI 必红 | ① 手抄清单消灭：`TOOL_IDS = [...CALLABLE_STAGE_TOOL_IDS]` 派生 ② 台账登记三新工具（SEED+IMPL_PATHS，A1-A4 实测 39/39）③ **六条联合断言**（纯文本解析任何环境可跑）：①≡②｜③必须派生（手抄不许回来）｜③payload≡运行时 required｜④登记+路径存在｜②source 存在｜④每个可调工具管理端可见 |
| **P0-6** 施工治理 | 跨文件契约靠人记着对齐必然漂移（P0 期间坐实四起） | ① `merge-gate.mjs`：9 条守卫一条命令、零外部依赖、<1 分钟、实测 9/9 绿 ② PR 化规范定稿（分支/提交/本地闸门 vs CI 边界纪律/守卫新增三判据） |

### 施工中坐实并根治的漂移（全部有守卫钉住）

1. irval 两副本漂移（宣称 v1.1 实际旧校验）→ 单源守卫
2. MCP 手抄清单漏更三工具 → 联合校验（手抄清单已消灭）
3. JS 第三份规则实现 → 行为一致性守卫
4. 引擎/契约双 exec 格式 → 适配器 + 冒烟
5. V-05 口令启发式误伤确认记录 ref → 修 ref 格式（过程问题）
6. 服务端 import scripts 跨包层 → qaEngineModule 加载先例（过程弯路，已记录）

### 验证记录汇总（全部实测）

| 验证 | 结果 |
| --- | --- |
| irval 用例集 | 123/123（反例拦截率 100%） |
| merge-gate 全量 | 9/9 绿，exit 0，<1 分钟 |
| P0 全部守卫测试 | 30/30（联合 6+通知 4+对账 6+词汇 11+单源 3） |
| Python 冒烟 | 7/7（封顶/确认流/契约适配/归因/授权/基线/工具） |
| 台账契约 A1-A4 | 39/39 |
| CLI 端到端 | verdict.cap（引擎+契约格式）/ expectation.confirm（含越权剥离）/ expectation.diff / 对账单项目--write / 全项目模式 全通 |
| 阶段场景覆盖矩阵 | 0 缺口 |

---

## 三、远端推送说明（如实）

应你要求尝试推送到 GitHub 远端仓库，**未成功**——沙箱到 GitHub 的 git 传输通道超时（curl HTTPS 探活正常但 git clone 被断，会话网关 504）。本包即为替代交付：**变更文件全集按仓库结构完整铺开 + 本报告 + V3 方案**，应用方式见下节。待有可用的网络通道或你在本地操作时，按 §四 应用后推一条 `feature/p0-stabilization` 分支即可。

---

## 四、应用指南（三步）

```bash
# 1. 覆盖：把"变更文件全集"按目录结构覆盖到仓库根（53 个文件，其中新增约 20 个、修改约 33 个）
cp -r P0-稳定化完整交付包/变更文件全集/* /path/to/qa-agent/

# 2. 安装 python 依赖（irval 需要 pyyaml；沙箱已预装，本地如缺则装）
pip install pyyaml   # requirements-ci.txt 里若有则以它为准

# 3. 跑合流闸门（9 条守卫，零外部依赖，<1 分钟）
node scripts/merge-gate.mjs
# 期望：9/9 全绿 exit 0
# 然后跑 CI 全量（需要 node_modules）：npm install && npm test
```

**覆盖后的 git 提交建议**（按施工治理规范，一个分支九个提交，或按团队习惯压为一个）：
`feature/p0-stabilization` ← P0-1 判定链单源化 → P0-2 预期确认流 → P0-1d exec 格式统一 → P0-3 缺陷对账 → P0-4 通知链核心 → P0-4b 其余发布点 → P0-1c 提示词接线 → P0-5 授权面联合校验 → P0-6 施工治理

**各交付的详细设计取舍**见各 P0 包的《变更说明.md》（此前已分别发送，含未完事项清单）。

---

## 五、P1 产品解耦第一批（2026-12-03 追加，已入本包）

按 V3 阶段表 P1 = **产品解耦**（知识重构是 P3，以方案阶段表为准）。本批交付任务数据模型三处解耦：

| 验收口径 | 状态 |
| --- | --- |
| 不进项目即可建任务 | ✅ 数据模型（project_id 可空）+ 全局 API（`/api/qa/tasks` CRUD） |
| flow=analysis_only 不建 run | ✅ 登记层闸门（三个 run 登记入口全挡，code=flow_analysis_only） |
| 任务↔会话 N:1 | ✅ qa_task_sessions 关联表 + attach/detach/list |
| 不进项目即可用助手 | ⏸ P1 第二批（sessions 工作区模型连锁，见变更说明 §五） |

**新增文件**：迁移 `2026-12-03-p1-task-decouple.ts` / 全局路由 `qa-global-tasks.ts` / 验收测试 `p1-task-decouple.test.mjs`（已入 merge gate，现 **10 条守卫**）。详见包内《P1-1-任务数据模型解耦-变更说明.md》。

验证：P1 验收 6/6 + merge gate **10/10 绿**。

---

## 六、下一步

1. **P1 第二批**：助手无项目会话 / 定时全局化 / 系统容器（DEC-2 完整形态）/ 任务落项目操作——见 P1 变更说明 §五；
2. **P2 边界与升级**（按阶段表）：引擎边界 CI 断言；上游 0.2.18/0.2.20 合并；0.2.19 迁移演练；
3. P0 遗留小项（已记入各变更说明 §五）：exec 契约产物入库关联（P0-3）、每日定时调度接线、web 端 toast UI（P0-4c）、CI 首跑关注 ajv 依赖型测试。

施工沿用 PR 化流程与 merge gate。
