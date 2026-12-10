# 目标：将 Ant Browser 上游 v1.9.8-beta.1 合入 fork 主线

## Goal 模式目标

按已保存的目标文件 /home/czc/projects/working/Ant-Browser/.codex/goals/2026-12-03-merge-upstream-v1-9-8-beta-1.md，完成 Ant Browser 上游 v1.9.8-beta.1 合并。必需验收通过且同一合并提交已推送到 origin/master 后方可完成。遇到文件列出的停止条件时征询用户。

## 完整任务

### 目标

将上游 `v1.9.8-beta.1` 的完整历史合入 `zuchengchen/Ant-Browser` 的 `master`，形成通过验收的双亲合并提交，fork 版本定为 `1.9.8-1`。本地 `master` 和 GitHub 上的 `origin/master` 最终指向同一个经验证的提交。

### 背景

项目根目录为 `/home/czc/projects/working/Ant-Browser`。规划时本地和远端 `master` 均为 `050a1a24daf8d6034f74b9f96e8b2b45e7d36429`。共同上游基线为 `v1.9.4` 的 `15afd113e2ffbcb711de5cc814477be553eec7cc`。已选上游为 `refs/tags/v1.9.8-beta.1`，对应 `3a82c05a499e4ddfb29172f4570f8e402f08215d`，包含 32 个新提交。预演发现 24 个冲突路径。主要受影响的功能是应用更新、三端发布、代理 DNS、指纹能力表和实例存储。

### 已确认的方案

用户选择预览版，将更新通道、版本选择和 Windows 退出安装一并合入。重新核对远端与本地基线，从 fork 克隆一份干净的 `master`，配置官方 `upstream`，用 `bash scripts/sync-upstream.sh --ref refs/tags/v1.9.8-beta.1` 发起合并。核对 `MERGE_HEAD` 为固定 SHA。逐项整合双方的冲突内容，并检查关键路径上自动合入的改动。合并和验收在隔离副本完成，再将同一个提交快进到原库并推送。

### 已确认的决定

- 沿用仓库的同步脚本、版本和发布约定。上游提交中的 `wails.json` 记录 `1.9.8`，fork 首次采用该版本，修订号取 `1`。本仓没有 Arch 打包清单，该打包项不适用。
- Goal 文件留在原工作区供执行使用。合并提交承载本次产品代码、配置、验收所需的回归测试和配套文档。
- Windows、macOS 的平台代码和构建配置本次检查，实际安装和重启纳入相应平台的后续发布验证。
- Mihomo 执行环境尚待确认。尝试在隔离环境中使用可验证来源的兼容内核，必需的运行证据仍缺失时按停止条件处理。

### 范围

1. **更新器和发布。** 合入更新通道、版本选择、安装包下载和退出安装。兼容已有调用和数据，保留 `zuchengchen/Ant-Browser` 作为默认更新源，核对三端模板和产品链接。正式发布沿用 `czc-vX.Y.Z`、`GH_REPO`、已存在标签与发布门槛，手动触发仍只构建。适配 `update-manifest.json`，用实际 fork 标签生成链接，清单版本、平台产物与 SHA256 一致。保持 `X.Y.Z-N` 的本地修订号语义。核对定时检查与 GitHub API 响应形状、下载失败与重复申请安装的处理，并修复直接影响本次验收的差异。保留三端 `ant-browser://` 注册和现有打包检查。
2. **代理和 DNS。** 合入订阅 DNS 刷新、全局覆盖、桥接配置和复用键更新。对不同内核核对 DNS 格式、诊断和失败行为。启动、测速、真实连通性、IP 健康、预热、订阅拉取和下载均按 `docs/proxy-connector-stacks.md` 选择当前连接栈。`xray` 配置走 Xray + sing-box，`mihomo` 配置走独立 Mihomo。显式选择节点时，失效节点或不支持的协议须返回可诊断错误，禁止自动跨栈或回退直连。
3. **实例和指纹。** 合入单条写入、批量事务和内核能力表。保留多分组关联、KeyPouch、启动和既有前端入口。用旧结构的合成数据和文件模式验证保存、读取及失败行为。核对 Wails Go、JS 和 TS 绑定，保留 fork 功能与新增接口。
4. **版本和历史。** 统一 `wails.json`、`frontend/package.json` 和锁文件的两个应用版本字段为 `1.9.8`。`VERSION` 单独一行写 `1.9.8-1`，README 标明 fork 版本和实际合入的上游标签及提交。保留 `AGENTS.md` 中的 fork 同步规则和合并消息的三个 `Upstream-*` 字段。

### 范围之外

创建 PR、创建或推送标签、发布安装包、向 upstream 推送、改写共享历史、迁移真实用户数据、使用真实账号或代理凭据做实验，以及与本次合并无关的重构。

### 验收

1. 在同一个已暂存的合并候选上运行以下命令。记录候选树 SHA、各工具的退出状态和此次运行的完整结果。变更候选源码或配置后重跑受影响的验收，并核对最终树与测试过的树一致。

   ```bash
   (cd frontend && npm ci && npm run build:clean && node --test scripts/test-*.mjs)
   go test -count=1 -json -tags webkit2_41 ./...
   python3 -m unittest discover -s scripts/tests -v
   python3 scripts/resolve-release-version.py --ref-type tag --ref-name czc-v1.9.8
   git diff --check
   git diff --cached --check
   git ls-files -u
   git write-tree
   ```

2. 前端须生成本轮可读、非空的 `frontend/dist/index.html` 及其本地入口资源。前端与 Python 测试须实际执行实例、KeyPouch 和发布相关用例，各自按适用范围核对。Go JSON 报告须显示实际运行并通过更新版本及校验、桥接 DNS 及连接栈、指纹能力、实例写入与分组兼容用例，例子包括 `TestFetchAppUpdateInfoSelectsRequestedVersion`、`TestDownloadUpdatePackageRejectsSHA256Mismatch`、`TestComputeBridgeKeyIncludesDNSForEveryEngine` 和 `TestInstanceGroupsUpsertFailureLeavesProfileAndRelationshipsUnchanged`。版本解析器输出须为 `1.9.8`，未合并索引须为空。用当前候选的新日志和结构化结果区分通过、产品故障和环境故障。新增自定义解析器时用代表性的真实失败和含相似文本的良性样本校准，兼顾多行与转义。
3. 用本地模拟 Release 与安装包覆盖 `czc-v` 标签、同主版本不同本地修订号、正式和预览筛选、手动及定时检查、代理配置错误、有效与错误 SHA256、下载失败的清理和重启后恢复。用临时产物和模拟 gh 校验清单的各平台文件、实际标签链接、构建及发布门槛。人工核对正常 Wails 入口、Windows 安装等待及重启路径、三端打包配置与协议注册。
4. 在受控代理和临时数据目录验证两套栈。覆盖 Xray 节点、组合栈中的 sing-box 协议和独立 Mihomo 节点，记录实际内核与请求结果。检查 DNS 更新生成的桥接配置、两栈选择及失败时的行为。通过现有或补充的测试、受控运行和调用链核对覆盖上述各代理入口。用临时库确认旧实例和分组可读写、写入失败一致回滚、批量保存保留关系，并检查能力表和 fork 前端入口。
5. 验收通过后用 `git commit --no-edit` 完成合并。用 `git rev-list --parents -n 1 HEAD` 校验双亲和顺序，核对 `git rev-parse 'HEAD^{tree}'` 等于验收树。用 `git merge-base --is-ancestor 3a82c05a499e4ddfb29172f4570f8e402f08215d HEAD` 验证上游祖先关系。将该提交快进到原仓库的 `master`，执行 `git push origin master`。用 `git ls-remote --exit-code origin refs/heads/master` 确认远端的完整 SHA 等于本地提交。检查原工作区只新增了已批准的 Goal 文件。

### 风险与回退

以隔离克隆、临时合成数据库、受控代理和模拟发布服务验证。保留旧数据格式、现有入口和三端打包约定。合并提交前可在隔离副本执行 `git merge --abort`，存在未解决问题时保留副本和诊断证据。推送后的回退需要另行确定，通过正常的 Git 回退提交处理。

### 停止条件

固定标签的提交、原库基线或远端 `master` 发生意外变化，工作区改动会被覆盖，冲突语义或数据兼容性无法从代码及测试确定，或排障后必需的验收仍失败、缺失、跳过、零用例或无法判定时，保留现场并指出需要决策的事项。远端推送遭拒时核对远端状态和原因，按可安全重试的范围处理。对无法安全继续的情况停止。未通过的验收、旧产物和不完整的日志均不能证明完成。

### 子代理设置

`enabled: true`，`parallelism: max_available`，`model: inherit`，`reasoning_effort: inherit`，`fallback: serial_if_unavailable`。当前总共 4 个名额，主代理占 1 个，3 个历史子任务已结束。激活后通过 `list_agents` 重核容量，使用 `spawn_agent` 或 `followup_task` 派发，并用 `list_agents`、`wait_agent` 收齐结果。继承完整上下文与主代理模型、推理设置。

可并行核对三项工作，各自以固定双亲和共同基线为输入：更新器与发布门槛；代理 DNS、配置和连接栈；实例存储、指纹和前端入口。子代理交付核对结果、测试证据或隔离补丁。主代理独自应用补丁、处理共享配置和绑定、维护索引、验证产物、提交和推送，并管理 Goal 状态。遇到调度不可用时串行执行同一验收。

## 完成条件

只有在要求的验收全部通过，同一个双亲合并提交位于本地和远端 `master`，且版本与源记录核对一致时，才标记 Goal 完成。最终报告目标文件绝对路径、合并 SHA、版本、实际验收结果和后续平台发布验证事项。
