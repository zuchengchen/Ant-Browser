# Goal: Ant 本机保存优先与 Key 后台同步

## Goal Mode Objective

遵循 `/home/czc/projects/working/Ant-Browser/.codex/goals/2026-12-17-ant-key-local-first.md`，让 Ant 的账号修改先可靠保存到本机，再按需同步到 Key。全部必验项目通过后才能完成，遇到停止条件先询问用户。

## Full Prompt

### Objective

覆盖全部 Ant 入口。普通修改在本机持久保存后立即返回，需要跨端共享的修改自动在后台同步到 Key。纯本机操作产生零额外 Key 请求。两端保留可核对的修改历史，采用有证据可确认的最新版本，无法确认先后时保留双方版本供用户处理。

### Context

主仓为 `/home/czc/projects/working/Ant-Browser`，协作仓为 `/home/czc/projects/working/KeyPouch`。Ant 已有加密账号库、事务队列、增量同步和冲突处理。普通账号编辑已有本机路径，换绑 Outlook、设置 GPT 邮箱登录和 MOFA 导入仍有前台等待 Key 的路径。部分旧配对写回会直接访问 Key。旧实例缓存的待传密码和 2FA 缺少修改基线。

Key 1.6.64 起提供单独核实调度的接口，调查时线上公开版本为 1.6.65。现有服务端核实测试已通过。本次交付仍须用当前改动重新验证。开始前核对两仓工作区，保护现有未提交文件。

### Approved Direction

复用 Ant 的加密账号库、同步队列和冲突机制。将依赖 Key 回执的普通保存改为以本机持久提交为完成条件。需要跨端同步时，业务写入和待传记录一起可靠提交。MOFA 网页状态由 Key 的现有接口后台核实，以保留服务端对调度状态的确认。必要时可修改 Key 源码。

### Discovery Decisions

- 网站登录、撤权、网站密码验证及只有权威服务能完成的实时操作，保留必要的联网步骤。用当前绑定和权限判断访问范围。
- 旧配对实例缺少可写本机绑定时暂停账号写回，并提示从 Ant 账号列表打开对应实例。检查并移除 Ant 前台和后台绕开本机队列的旧写回路径。保留 Key 发起的配对和远程实例操作。
- 换绑 Outlook 和设置 GPT 邮箱登录，须先确认官网变更及本机账号、队列、必要实例缓存均已可靠保存。达到条件后可退出其他会话或撤销应用授权。已知冲突、保存失败、绑定不明或回执不明确时暂停清理并保留当前会话。之后发现的同步冲突交由同步中心处理。
- 以可验证的版本、修改基线与因果顺序判断新旧，保留原有加密历史。旧待传密码或 2FA 已与同一记录一致时可安全收尾。值不同且缺少可靠基线时，在现有加密保护及访问控制内保留双方内容，在同步中心提示核对。用户确认后将选定值写成新版本，记录处理决定，再后台同步。
- 旧 Key 缺少调度核实接口时，保留本机读数并提示网站尚未确认，避免频繁探测。验证更换为受支持的服务后恢复核实。
- 验收使用隔离构建、临时库、合成账号和回环服务。

### Scope

1. 从正常入口清查 Ant 桌面桥、账号与同步中心、插件回执、设备配对兼容路径和 MOFA。核对每个 Key 请求的业务用途。改造可以在本机完成的操作，确保纯本机操作也无需唤醒额外的同步请求。保留双向同步及网页主动发起的必要交互。
2. 覆盖记录、凭据、草稿、分组和邮箱库的普通写入，以及换绑 Outlook、设置 GPT 邮箱登录、登录 GPT 和 MOFA 导入。复用稳定记录标识、账号和站点隔离、实例绑定与版本校验。保护退款临时登录、仅本机的 2FA 失效标记及旧凭据登录结果的有效性边界。
3. MOFA 导入后立即保存经核对的本机读数。由后台以稳定标识、记录版本和邮箱请求 Key 核实调度，支持待传记录先同步及暂时失败后的恢复。网页状态以权威回读为准。验证后台核实不会重复执行 MOFA 调度，也不会附带改写其他字段。
4. 界面准确呈现本机已保存、待同步、网站已确认、冲突及本机保存失败。缓存、账号库和队列发生部分失败时提供可安全重试的状态。更新受影响的文档和仓库规则所需的版本信息。
5. 允许为完成目标修改 Key 的必要源码、测试和文档。遵守两仓 AGENTS.md，仅提交本次变更。检查通过后，Ant 用 `git push origin HEAD`，Key 若有改动则按其规则推送到当前上游分支。

### Out Of Scope

生产部署、安装、打标签、发布、真实账号操作、生产数据迁移、无关功能重构和代理连接栈修改。

### Verification

在独占的磁盘临时目录准备当前源码副本和锁定依赖。记录两仓输入提交、任务差异及产物来源。执行以下命令并保存当次退出状态、完整输出和结构化报告。

- Ant 根目录执行 `npm --prefix frontend run build:clean`。
- Ant 根目录执行 `go test -count=1 -json -tags webkit2_41 ./backend -run 'Test(.*Rebind|.*EmailSetup|.*GPTLogin|.*Mofa|KeyDesktop.*)'` 和 `go test -count=1 -race -json ./backend/internal/keydesk/...`。
- Ant 根目录执行 `node --test --test-concurrency=1 backend/internal/browser/{chatgpt-rebind,chatgpt-email-setup,chatgpt-email-save-status,mofa-import}.test.mjs frontend/scripts/test-keypouch-gpt-{local,login,vault}.mjs`。
- Key 根目录执行 `bun run typecheck`、`bun run build` 和 `go test -count=1 -json -run '^TestMofaSchedulingRefresh$' ./internal/server`。若修改 Key 源码，另执行 `go vet ./...` 和 `go test -count=1 -race -json ./...`。
- 用当次两仓前端产物和 Key 源码，在 Ant 根目录执行 `bash scripts/test-keypouch-desktop.sh`，将 `KEYPOUCH_DIR` 和 `DESKTOP_EVIDENCE_ROOT` 指向本次对应目录。确认 `PluginWriteback`、`Offline`、`Interrupted`、`Conflicts` 和其他脚本规定的场景实际运行。
- 核对两仓 `git diff --check`。实际有改动的仓在暂存后再执行 `git diff --cached --check`，并核验推送后远端分支提交号。

补齐针对性回归。通过正常入口实际保存并读回本机结果，用受控网络阻塞证明保存先于远端应答。用本地请求记录证明纯本机路径成功执行且产生零额外 Key 请求，另走一条已知需要 Key 的路径验证记录器能捕获请求。测试慢服务、暂停或断网后重启、丢失回执、重试幂等、并发编辑、重新绑定、写盘失败和部分成功。核对远端最终值、操作次数和加密历史，对版本不明的旧凭据验证双方保留、用户选择及审计记录。通过插件模拟或隔离界面实际核对会话清理的继续和暂停条件。验证 MOFA 使用后台核实、旧 Key 兼容、身份变化和正常、关闭、未知三种结果。

要求命令成功退出，预期测试全部发现并执行，报告和构建产物来自本次输入。必验项跳过、零执行、证据缺失、陈旧、截断或不可解析均视为未通过。自定义检查器用真实失败和带相似文本的正常输出校准，适用时覆盖多行与转义。区分产品失败与环境故障，修复后重新执行对应检查。

### Risks And Rollout

关注尚未上传的密码和 2FA、重放、记录身份复用及服务端版本差异。迁移采用追加式变更，回滚验证使用隔离副本，保留原有加密库、待传队列、冲突和历史。保护测试报告中的敏感信息。核验正式交付和证据后，等待子进程退出，只清理已记录且可重建的本次临时目录。报告实际检查结果及需要保留的现场。

### Stop Conditions

遇到必须破坏性迁移、放宽身份或权限校验、覆盖既有工作、操作生产数据、改变已批准范围或降低验收门槛的情况，先询问用户。程序处理无法确定归属或先后的旧凭据时，保留数据并请求持有人核对。可修复的构建、测试和环境故障继续排查。

### Subagent Options

- enabled: true
- parallelism: max_available
- model: inherit
- reasoning_effort: inherit
- fallback: serial_if_unavailable

支持 `spawn_agent`、`list_agents`、`wait_agent` 和 `followup_task`。默认继承完整上下文、模型和推理设置，派发时省略覆盖参数。调查时共四个名额，主任务占一个，其余三个可用，执行前复核。按实际可用名额并行分派桌面入口与请求范围审查、插件回执与旧凭据迁移验证、MOFA 与 Key 兼容性审查。子任务交付独立审查结果或隔离补丁。主任务独占共享源码、Goal 状态、集成、最终验证和提交。工具能力不可用时串行，子任务失败须查明并补齐。

## Completion Rule

目标达成且全部必验项目通过后才标记完成。修改完成标准须先取得用户对修订目标的明确批准。
