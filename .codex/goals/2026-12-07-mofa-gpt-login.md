# Goal: 在 MOFA 认证页登录当前实例的 GPT 账号

## Goal Mode Objective

按 `/home/czc/projects/working/Ant-Browser/.codex/goals/2026-12-07-mofa-gpt-login.md` 完成「导入到 MOFA」的原页登录与导入。所有必验项通过后完成，遇到列明的停止条件时询问用户。

## Full Prompt

### Objective

用户点击一次「导入到 MOFA」后，若 GPT 已退出或本次 OpenAI 授权要求重新登录，插件在本次认证页填写当前实例已同步的邮箱和密码。网站要求验证器时，再填写当期 2FA 验证码。用户完成网站要求的授权确认后，同一次导入核对实际账号并返回 MOFA 的处理结果。

### Context

Ant-Browser 的工具栏和实例列表共用 `backend/app_mofa_import.go`。现有预检读不到已登录邮箱时会结束导入。进入 OAuth 登录页后，现有流程依赖浏览器预填的密码，验证器通常交给用户。内置 `backend/internal/browser/builtinassets/keypouch-gpt/` 已有实例绑定、登录表单识别和验证器处理。

### Approved Direction

复用「登录 GPT」适用的实例凭据和登录逻辑，把操作限定到本次导入所属实例和 OpenAI 原认证页的主文档。绑定邮箱用来确定目标，实际登录或授权返回的邮箱用来核验身份。明确区分未登录、账号不匹配和网络故障。

### Discovery Decisions

- 已确认。GPT 已退出且当前实例没有同步账号时，提示先同步。已有可用登录会话的实例沿用现有导入入口。
- 未明确 → 已接受的假设。实例有绑定记录但缺少某项凭据时，仅在网站要求该项时转到原页手动完成，随后继续同一次导入。
- 未明确 → 已接受的验收边界。使用合成凭据、受控认证页面和本地模拟 MOFA 服务，交付证据标明为本地验证。

### Scope

调整导入预检、原页登录、工具栏与实例入口的进度提示、相关回归测试及使用说明。GPT 密码和 2FA 种子仅由本机登录组件处理，官方认证页只接收当前步骤所需的内容。进度、日志和报告只记录阶段与脱敏结果。沿用现有并发控制、取消、授权回调校验和 MOFA 的新增、重新授权、补分组、跳过规则。

### Out Of Scope

跨实例选取凭据、批量登录、账号库迁移、MOFA 服务端改造、生产账号写入测试、打标签和发布发行包。

### Verification

1. 从正常导入入口贯通未登录场景。测试页面须实际收到预期邮箱和密码，并独立核对当期验证器动态码。完成模拟用户授权后，须从 MOFA 测试服务读回同一账号及目标分组，且导入界面收到对应结果。
2. 覆盖已登录直通、授权页再次要求登录、网站未要求 2FA、无绑定提示同步、缺项转人工后继续、身份或回调不匹配、取消和重复点击。对失败场景同时断言其实际触发原因和 MOFA 写入结果，对取消或拒绝场景确认没有后续误提交。
3. 在仓库根目录分别运行以下命令。Go JSON 和 Node JUnit 报告须完整、来自本轮、含必验用例的运行及通过记录，且运行器退出码为零。缺失、跳过、零用例和不可解析的必验结果需要补验。

```sh
go test -count=1 -json -run 'Test(Mofa|KeyPouchGPTLogin|LocalGPTCredential|GPTCredentialDestination|SyncBuiltinExtensions|SyncRepairsIncompleteMofa)' ./backend ./backend/internal/browser ./backend/internal/keypouch
node --test --test-reporter=junit backend/mofa_oauth_login.test.mjs backend/mofa_oauth_account_chooser.test.mjs backend/internal/browser/mofa-import.test.mjs frontend/scripts/test-keypouch-gpt-login.mjs frontend/scripts/test-keypouch-gpt-local.mjs
git diff --check
```

4. 若修改 `frontend/src`，运行 `npm --prefix frontend run build`，核对本轮生成的入口及其资源可读。就界面而言，一次点击应启动登录，需要用户操作时能回到原认证页，完成后能看到与 MOFA 回读一致的结果。

### Risks And Rollout

OpenAI 表单可能变化。邮箱验证码、人机验证、工作区选择和授权确认交给用户在原页处理。账号不匹配或凭据被拒绝时显示原因，避免重复提交。按仓库规则更新受影响的内置扩展版本和版本化入口，将 `VERSION` 的本地修订号递增一次并同步 `README.md`。检查通过后只暂存本任务改动，提交并执行 `git push origin HEAD`，记录提交号与推送结果。需要回退时用 `git revert` 撤销本次变更。

### Stop Conditions

执行中若无法可靠核验当前实例、认证主文档、账号或授权回调，或完成目标必须改用其他凭据来源、修改 MOFA 授权协议或操作真实账号，说明具体缺口并询问用户。可修复的实现或测试环境故障先修复，再重跑受影响的验证。

### Subagent Options

- `enabled: true`
- `parallelism: max_available`
- `model: inherit`
- `reasoning_effort: inherit`
- `fallback: serial_if_unavailable`

支持 `spawn_agent`、`list_agents` 和 `wait_agent`，使用 `fork_turns="all"` 继承模型与推理强度。规划时共 4 个名额，主代理占 1 个，可用 3 个。启动时复核容量，按独立任务数和空位分派。子代理分别核对登录逻辑复用、MOFA 身份与写入校验、扩展升级与测试覆盖，交回独立结论或隔离补丁。主代理负责共享文件、集成、最终验收和目标状态。

## Completion Rule

仅在目标行为实现、所有必验项取得本轮通过证据，且本次提交已推送后标记完成。验收标准的变更由用户明确确认。
