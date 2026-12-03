# P0 稳定化实际部署记录

日期：2026-12-03（Asia/Shanghai）

## 已部署版本与入口

- 合入主分支代码：`4cf2414`（交付包审查与修复），补充校验/隔离测试修复：`b2afc715c39815b09762086ec2de3492020ec637`。
- 中央运行副本：`E:/BS/releases/p0-stabilization-20261203`。
- 中央后台：`http://localhost:7378/admin/login`；用户登录入口：`http://localhost:7378/user/login`。
- 本机安装：`D:/AITestHarness`，继续使用受管理 PenguinHarness 宿主，远程模式指向 7378；没有制作安装包或让上游安装器覆盖宿主。
- 桌面日志确认 `local business server disabled`，本机执行器记录 `execution-ready`。执行器不是第二套账号/业务服务。

## 实际完成的操作

1. 交付包严格解包、逐项比对，在独立分支审查修复后快进合入本地 main。原始压缩包不提交。
2. 服务端完整类型声明构建、桌面构建和网页构建完成；发布白名单补全。独立暂存副本验证 1134 个 app 文件、479 个 engine 资源。
3. 在真实库副本先演练 3 条新增迁移，再用独立 7379 服务核验登录页、任务接口、通知接口及维护协议正常停机，退出码为 0；临时服务已停止。
4. 确认正式库没有会话与运行任务后，经旧 Node 的本机 inspector 向既有处理器发送 SIGTERM，旧服务 PID 19012 正常退出，未强制终止任务。临时 inspector 随旧进程退出。
5. 停机时另存最终数据库快照，执行正式库迁移：账本 47 → 50。启动新版本 PID 3096，7378 就绪。
6. 确认已安装客户端未运行后，以相邻暂存目录切换 app；只覆盖 manifest 指定的 engine 程序资源，保留依赖、用户数据、工作区及 installation.json。
7. 实测实际客户端的统一应用账号登录页（左右分栏的账号中心样式），没有填写用户名或密码。安装副本自身 doctor=ready，9 项检查均就绪；客户端与中央 server.js 哈希一致。

## 正式环境验收结果

- 后台登录页、用户登录页、认证版本接口、全局任务接口、项目通知接口均 HTTP 200；未认证访问任务接口 HTTP 401。
- 中央及客户端 source-runtime 清单校验均通过：app 1134 文件、engine 479 资源。
- 正式库 integrity_check=ok，foreign_key_check 为空，5 个用户保留，无业务任务/运行记录丢失；sessions/tasks/runs 在验收快照时均为 0。
- 停机前 3 个项目均保留。客户端连接后的验收期间另出现 1 个符合 userAssistantProjectId 命名规则的用户助手系统容器，最终 4 个项目；未把它误当演示任务删除。
- installation.json 与升级前备份字节完全一致，继续是 remote 模式。没有恢复或移植任何演示业务数据。
- 实际账号登录、创建真实任务及长流程执行没有代替用户操作；上述合成回归不能当作真实业务任务执行成功证明。

## 备份与回退

- 中央升级前数据：`E:/BS/backups/before-p0-stabilization-20261203/central-data`。
- 停机时最终数据库：上述目录 `host/web-at-switch.db`；同组配置与密钥在备份目录，本文不记录其内容。
- 客户端程序及配置：`D:/backups/before-p0-stabilization-20261203`，精确保留的旧 app 位于 `original-app`。
- 旧中央代码仍在 `E:/BS/releases/main-e302963-20261202`，未删除。
- P1 的全局任务/多会话关系不能无损删列降级。若后续已经产生新业务数据，先保全新库再决定恢复方案；不能直接用旧迁移删除新数据。

## 测试限制与证据

- 完整测试结果、基线对比和未完成建设边界，见 `p0-stabilization-integration-20261203.md`。不宣称完整 CI 全绿。
- 核心服务端回归 48/48；通知/账号前端专项 10/10；13 项本地守卫通过。修复全量中两处本次问题后的定向工程复测 24 通过、5 显式跳过、0 失败。
- 网页全量的失败已保留对比日志；项目切换路由识别问题修复后，仅剩基线 UsagePage 缺 AuthProvider 的同名失败。机器通知测试自身有时序不稳定，不作为本次功能通过证明。
- 本机内置 isolated Python 通过受控 sys.path 启动方式验证新增模块导入及空确认提案调用；新增模块没有额外第三方 Python 依赖。
- 本地详细证据：`output/integration/p0-stabilization-20261203`（日志、迁移结果、哈希、doctor、截图），以及 `output/engineering-tests`；这些产物不提交 Git。
