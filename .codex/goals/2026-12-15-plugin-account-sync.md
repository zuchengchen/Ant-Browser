# Goal: 修复 Ant 插件与 KeyPouch 的账号写回和状态一致性

## Goal Mode Objective

遵循 `/home/czc/projects/working/Ant-Browser/.codex/goals/2026-12-15-plugin-account-sync.md`，完成两仓插件写回修复。所有必验项目通过后才能完成，遇到停止条件先询问用户。

## Full Prompt

### Objective

让经确认的换绑邮箱、GPT 登录结果和 MOFA 调度状态及时、准确地出现在本机账号列表，确保断网、并发和失败时不写错记录、不误报完成。修复 API Keys 测试和隔离自检清空失败误报。

### Context

目标仓库为 `/home/czc/projects/working/Ant-Browser` 的 master 和 `/home/czc/projects/working/KeyPouch` 的 main。讨论基线为 Ant 1.9.8-137、KeyPouch 1.6.63。已在隔离环境复现换绑只改实例缓存、使用旧邮箱回填登录结果、停用账号仍开启调度。执行前复核两仓状态，保护已有 GPT 邮箱登录等未提交工作及用户数据。

### Approved Direction

同时修两仓源码，线上部署另行决定。复用 Ant 加密账号库、事务队列和同步冲突机制。按字段来源处理，调度只通过受支持的在线核验途径更新，禁止用普通记录推送强改远端开关。保留现有配对渠道和退款临时登录边界。

### Discovery Decisions

- 已确认仅离线且本机记录与队列均保存成功时，换绑继续全部步骤。明确冲突时暂停并保留会话。离线后才发现的冲突保留双方信息供核对。
- 正常账号导入 MOFA 成功后开启调度。停用、错误禁用或 401 冷却期间保留原开关并显示未知。API Keys 按实例分批保存。
- 未决项按已接受的假设处理。有效登录结果先写本机，联网后复核再同步。重复邮箱只操作唯一绑定记录。修复隔离自检误报。
- 未决项中的安装、真实账号操作和上线归入范围外。破坏性变更、解除绑定、放宽校验和覆盖他人工作归入停止条件。

### Scope

1. 换绑 Outlook。以官网确认新邮箱为准，单独出现退出登录不足以证明成功。核对站点、实例、记录 ID、稳定标识和原邮箱。已解锁且绑定有效时立即事务写入账号列表和队列，更新实例名与相关缓存，处理部分失败和重试。不得用旧缓存覆盖密码、2FA 或其他新改动。避免重复上传。仅配对的旧路径保持兼容，如实说明保存位置。
2. 区分已保存本机、待同步、已确认、冲突和失败。本机保存失败、身份不确定、冲突或无法判断写入结果时暂停后续操作，保留会话和授权，提供可安全重试的提示。离线完成时明示待同步。
3. 登录 GPT。只对本次确有凭据验证依据的成功或明确拒绝，更新对应账号的「能否登录」。核对实际邮箱、绑定和当前凭据版本，拒绝过期、错配、重复副作用及覆盖较新的手动修改。复用会话、取消、挑战、超时等无结论情况保留原结果。不改手动「已登录」、退款标记及退款实例绑定。
4. MOFA。正常账号开启后回读核实并立即反映到绑定记录。正常关闭可显示关闭，新建及换邮箱默认未知。异常账号不主动切换。临时查询失败保留上次读数并提示。两端统一判断，旧服务无法核实时明示未确认，避免附带修改其他业务字段。
5. 补全 API Keys 测试的会话存储模拟。隔离自检仅在实际清空成功时提示成功，覆盖数据库打开、写入和事务中止失败。更新必要文档和版本，遵守两仓 AGENTS.md。仅暂存本任务改动，通过检查后分别提交并推送到各自现有上游分支。

### Out Of Scope

不安装、不重启、不操作真实账号、不部署服务、不执行线上数据库变更、不打标签或发布。不批量修补旧记录，不自动上传 API 密钥，不改「官key」金额或「API」密钥，不改变代理栈或退款流程。

### Verification

使用当前改动的隔离构建副本、临时加密库、合成账号和本地模拟服务。依赖按锁文件准备。每次使用独占临时目录，记录两仓输入版本和工作区差异，保留脱敏核验记录，按仓库要求清理临时文件。

在 KeyPouch 根目录执行以下命令。

- `bun run typecheck`
- `bun run build`
- `go vet ./internal/store ./internal/server ./internal/sub2api`
- `go test -count=1 -race -json ./internal/store ./internal/server ./internal/sub2api`

在 Ant 根目录执行以下命令。

- `npm --prefix frontend run build`
- `go test -count=1 -json -tags webkit2_41 ./backend -run 'Test(.*Rebind|.*Mofa|.*GPTLogin|.*PluginWriteback|ChatGPTEmailSetupWritesDesktopBeforeSync)'`
- `go test -count=1 -json ./backend/internal/keydesk/...`
- `node --test --test-concurrency=1 backend/internal/browser/{chatgpt-rebind,mofa-import,openai-api-keys-batch,iso-pro}.test.mjs frontend/scripts/test-keypouch-gpt-{local,login,paired,vault}.mjs`
- `bash scripts/test-keypouch-desktop.sh`，指向本次 KeyPouch 构建源码和独占证据目录。
- 两仓分别执行 `git diff --check` 和暂存后的 `git diff --cached --check`，核对提交内容和远端分支提交号。

新增并实际执行回归用例，覆盖本机立即读取、掉线重启及恢复同步、409 与并发修改、同名不同记录、错误绑定、重复回执、旧服务兼容、换绑后登录、无结论登录、退款隔离、正常与异常调度及两项插件测试修复。逐项核对操作结果、账号列表、队列、远端读回及后续操作是否执行。用隔离界面或插件模拟验证成功、待同步、冲突和失败提示。

每条命令及断言均须成功。核实构建产物、预期测试名和实际运行结果，检查当次完整退出状态、Go JSON、Node 测试报告及联调证据。零用例、必验项跳过、报告缺失或过期、截断或解析失败均不得通过。否定断言要证明目标路径确已执行。自制解析器须用真失败和含相似文本的正常样本校准，涵盖适用的多行及转义形式。区分产品错误和验证环境故障，不降低验收要求。

### Risks And Rollout

新旧版本混用时保留兼容路径，不能确认的结果明确提示。敏感信息不进入日志、报告或提交。说明两端后续升级顺序及依赖。回退保留加密数据、同步队列和冲突信息，先在隔离副本验证。交付两仓提交、验证结果和未上线限制。

### Stop Conditions

如必须破坏性迁移、解除已有绑定、放宽身份校验、覆盖无关修改、操作真实数据、改变批准范围或降低验收要求，先停下询问。身份或写入无法确认时，产品应安全暂停相应流程。可修复的测试和环境故障继续排查。

### Subagent Options

- enabled: true
- parallelism: max_available
- model: inherit
- reasoning_effort: inherit
- fallback: serial_if_unavailable

支持 spawn_agent、list_agents、wait_agent 和 followup_task，完整上下文继承设置。讨论时共 4 个名额，主任务占 1 个，其余 3 个先前任务已结束，执行前复核可用名额。按独立任务数和可用名额并行分配换绑、登录回填、MOFA 和插件测试。子任务只交付互不重叠的隔离补丁或审查结果。主任务独占共享源码、目标状态、集成、最终验证和提交。能力不可用时串行，子任务失败须查明并补齐。

## Completion Rule

只有目标达成且全部必验项目通过后才标记完成。更改必验条件须先取得用户对修订目标的明确批准。
