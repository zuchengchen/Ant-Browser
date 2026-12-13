/** @jsxImportSource preact */
import { desktop } from "../desktop";
import { useEffect, useState } from "preact/hooks";
import { api, errMsg, fmtTime, type BackupResult, type BusinessRole, type BusinessSettings, type Field, type FieldType, type Group, type User } from "../api";
import { recordGroupChoices } from "../biz";
import { AppVersion, Modal, SecretValue, toast } from "./ui";

const TYPE_LABELS: Record<FieldType, string> = {
  text: "单行文本",
  textarea: "多行文本",
  number: "数字",
  date: "日期",
  select: "下拉单选",
  secret: "敏感文本",
};

export function Login(props: { site: string; onLogin: (user: User, csrf: string, antEnabled: boolean) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [needTotp, setNeedTotp] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await api.login(username, password, needTotp ? totp : undefined);
      props.onLogin(r.user, r.csrf, r.ant_enabled);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "totp_required") {
        setNeedTotp(true);
      } else {
        setError(errMsg(err));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="login" onSubmit={submit} data-testid="login-form">
      <h1 class="app-identity">登录 KeyPouch <AppVersion /></h1>
      {props.site && <p class="muted login-origin">{props.site}</p>}
      <label for="login-username">用户名</label>
      <input required id="login-username" data-testid="login-username" autocomplete="username" value={username} onInput={(e) => setUsername((e.currentTarget as HTMLInputElement).value)} />
      <label for="login-password">密码</label>
      <input required id="login-password" data-testid="login-password" type="password" autocomplete="current-password" value={password} onInput={(e) => setPassword((e.currentTarget as HTMLInputElement).value)} />
      {needTotp && (
        <>
          <label for="login-totp">动态码（6 位）</label>
          <input required id="login-totp" type="password" autoFocus data-testid="login-totp" inputMode="numeric" autocomplete="one-time-code" maxLength={6} value={totp} onInput={(e) => setTotp((e.currentTarget as HTMLInputElement).value)} />
        </>
      )}
      {error && <div class="err" data-testid="login-error">{error}</div>}
      <button class="primary" data-testid="login-submit" disabled={busy}>
        {busy ? "正在登录…" : "登录"}
      </button>
      <p class="muted login-disclosure">首次登录需要联网，之后默认自动解锁。共用电脑请在同步中心设置本地密码。</p>
    </form>
  );
}

// Shown instead of the app while the account still has a password someone else set.
export function ForcePasswordChange(props: { me: User; onDone: (user: User) => void; onLogout: () => void }) {
  const [oldPw, setOldPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const problem = newPw.length < 8 ? "新密码至少 8 位" : newPw === oldPw ? "新密码不能和当前密码相同" : again !== newPw ? "两次输入的新密码不一致" : "";

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.changePassword(oldPw, newPw);
      const s = await api.session();
      toast("密码已修改");
      props.onDone(s.user);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="login" onSubmit={submit} data-testid="force-password-form">
      <h1>设置新密码</h1>
      <p class="muted">{props.me.username}，你的密码是别人设置的，请先改成只有你知道的密码再继续使用。</p>
      <label>当前密码</label>
      <input data-testid="force-old" type="password" autocomplete="current-password" value={oldPw} onInput={(e) => setOldPw((e.currentTarget as HTMLInputElement).value)} />
      <label>新密码（至少 8 位）</label>
      <input data-testid="force-new" type="password" autocomplete="new-password" value={newPw} onInput={(e) => setNewPw((e.currentTarget as HTMLInputElement).value)} />
      <label>再输入一次新密码</label>
      <input data-testid="force-again" type="password" autocomplete="new-password" value={again} onInput={(e) => setAgain((e.currentTarget as HTMLInputElement).value)} />
      {(error || (newPw && again && problem)) && (
        <div class="err" data-testid="force-error">
          {error || problem}
        </div>
      )}
      <button class="primary" data-testid="force-submit" disabled={busy || !oldPw || !!problem}>
        修改密码并进入
      </button>
      <button type="button" class="link" data-testid="force-logout" onClick={() => api.logout().catch(() => {}).finally(props.onLogout)}>
        退出登录
      </button>
    </form>
  );
}

export function GroupsPage(props: { groups: Group[] }) {
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  return (
    <div class="page" data-testid="groups-page">
      <div class="row">
        <h2>分组管理</h2>
        <span class="spacer" />
        <button type="button" class="primary" data-testid="open-new-group" onClick={() => { setError(""); setCreating(true); }}>新建分组</button>
      </div>
      <section>
        {creating && <Modal title="新建分组" testid="create-group-dialog" onClose={() => setCreating(false)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                await api.createGroup(name);
                setName("");
                setCreating(false);
                toast("分组已创建");
              });
            }}
          >
            <div class="row">
              <input autoFocus aria-label="分组名称" data-testid="new-group-name" placeholder="新分组名称" value={name} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
              <button class="primary" data-testid="create-group" disabled={!name.trim()}>
                新建分组
              </button>
            </div>
            {error && <div class="err" role="alert">{error}</div>}
            <div class="actions"><button type="button" onClick={() => setCreating(false)}>取消</button></div>
          </form>
        </Modal>}
        {error && <div class="err" data-testid="groups-error">{error}</div>}
        <table>
          <tbody>
            {recordGroupChoices(props.groups).map(({ id, name, count }) => (
              <tr key={id} data-testid="group-row">
                <td>{name}</td>
                <td class="muted">{count} 条</td>
                <td style="text-align:right">
                  {id === "deleted" ? <span class="muted">系统分组</span> : (
                    <>
                      <button
                        class="small"
                        onClick={() => {
                          const n = prompt("新的分组名称", name);
                          if (n && n.trim() && n !== name) run(() => api.updateGroup(id, { name: n }));
                        }}
                      >
                        改名
                      </button>{" "}
                      <button class="small danger" data-testid="delete-group" onClick={() => confirm(`删除分组「${name}」？`) && run(() => api.deleteGroup(id))}>
                        删除
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

export function BusinessPage(props: { settings: BusinessSettings; users: User[]; onSaved: (s: BusinessSettings) => void }) {
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const partnerKey = props.settings.partners.map((p) => p.id).join(",");
  useEffect(() => {
    setFirst(String(props.settings.partners[0]?.id ?? ""));
    setSecond(String(props.settings.partners[1]?.id ?? ""));
  }, [partnerKey]);
  const options = props.users.map((u) => <option value={String(u.id)}>{u.username}{u.disabled ? "（已停用）" : ""}</option>);
  return (
    <div class="page" data-testid="business-page">
      <h2>业务设置</h2>
      <section>
        <h3>分成合伙人</h3>
        <p>固定两位合伙人，五五分成。新增或停用登录账号不会自动更换合伙人。</p>
        <p class="muted">盈利和分成保留一位小数，汇总累加逐条结果。更换合伙人会改变当前分成展示。</p>
        <form onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true); setError("");
          try {
            props.onSaved(await api.setProfitPartners([Number(first), Number(second)]));
            toast("分成合伙人已保存");
          } catch (e) { setError(errMsg(e)); }
          finally { setBusy(false); }
        }}>
          <label for="profit-partner-first">第一位合伙人</label>
          <select id="profit-partner-first" data-testid="partner-first" value={first} onChange={(e) => setFirst(e.currentTarget.value)}>
            <option value="">请选择</option>{options}
          </select>
          <label for="profit-partner-second">第二位合伙人</label>
          <select id="profit-partner-second" data-testid="partner-second" value={second} onChange={(e) => setSecond(e.currentTarget.value)}>
            <option value="">请选择</option>{options}
          </select>
          {first && first === second && <p class="err">请选择两位不同的合伙人</p>}
          {error && <p class="err" data-testid="business-error">{error}</p>}
          <div class="actions"><button class="primary" data-testid="save-partners" disabled={busy || !first || !second || first === second}>保存合伙人</button></div>
        </form>
      </section>
    </div>
  );
}

export function FieldsPage(props: { rev: number; roles: BusinessRole[] }) {
  const [fields, setFields] = useState<Field[]>([]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [type, setType] = useState<FieldType>("text");
  const [options, setOptions] = useState("");
  const [error, setError] = useState("");
  const reload = () => api.fields(true).then(setFields).catch((e) => setError(errMsg(e)));
  useEffect(() => {
    reload();
  }, [props.rev]);
  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try {
      await fn();
      await reload();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const splitOpts = (s: string) => s.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
  const swap = (i: number, j: number) =>
    run(async () => {
      await api.updateField(fields[i].id, { sort: fields[j].sort });
      await api.updateField(fields[j].id, { sort: fields[i].sort === fields[j].sort ? fields[j].sort + (i < j ? 1 : -1) : fields[i].sort });
    });
  return (
    <div class="page" data-testid="fields-page">
      <div class="row">
        <h2>字段设置（全站统一）</h2>
        <span class="spacer" />
        <button type="button" class="primary" data-testid="open-new-field" onClick={() => { setError(""); setCreating(true); }}>新建字段</button>
      </div>
      <section>
        {creating && <Modal title="新建字段" testid="create-field-dialog" onClose={() => setCreating(false)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                await api.createField(name, type, splitOpts(options));
                setName("");
                setOptions("");
                setCreating(false);
                toast("字段已创建");
              });
            }}
          >
            <div class="row">
              <input autoFocus aria-label="字段名称" data-testid="new-field-name" placeholder="字段名称" value={name} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
              <select data-testid="new-field-type" value={type} onChange={(e) => setType((e.currentTarget as HTMLSelectElement).value as FieldType)}>
                {Object.entries(TYPE_LABELS).map(([k, v]) => (
                  <option value={k}>{v}</option>
                ))}
              </select>
              <button class="primary" data-testid="create-field" disabled={!name.trim()}>
                新建字段
              </button>
            </div>
            {type === "select" && <input style="margin-top:8px" placeholder="选项，用逗号分隔" value={options} onInput={(e) => setOptions((e.currentTarget as HTMLInputElement).value)} />}
            {error && <div class="err" role="alert">{error}</div>}
            <div class="actions"><button type="button" onClick={() => setCreating(false)}>取消</button></div>
          </form>
        </Modal>}
        <p class="muted">字段类型创建后不能修改；删除字段即“归档”，已有数据会保留，可随时恢复。</p>
        <p class="muted">计算、单位和默认值跟随字段用途，改名不会改变用途。每种用途只能绑定一个字段；更换绑定时先解除原字段的用途。</p>
        {error && <div class="err">{error}</div>}
        <table>
          <tbody>
            {fields.map((f, i) => (
              <tr data-testid="field-row" style={f.archived ? "opacity:.55" : ""}>
                <td>
                  {f.name}
                  {f.archived && " （已归档）"}
                  {f.hidden && !f.archived && " （列表中隐藏）"}
                </td>
                <td class="muted">
                  {TYPE_LABELS[f.type]}
                  {f.type === "select" && `：${f.options.join(" / ")}`}
                </td>
                <td>
                  <select aria-label={`${f.name}的用途`} data-testid={`field-role-${f.id}`} value={f.role} onChange={(e) => run(() => api.updateField(f.id, { role: e.currentTarget.value }))}>
                    <option value="">普通字段</option>
                    {props.roles.map((r) => (
                      <option value={r.key} disabled={!r.types.includes(f.type) || (f.archived && f.role !== r.key) || fields.some((other) => other.id !== f.id && other.role === r.key)}>{r.label}</option>
                    ))}
                  </select>
                </td>
                <td style="text-align:right">
                  <button class="small" disabled={i === 0} onClick={() => swap(i, i - 1)}>
                    上移
                  </button>{" "}
                  <button class="small" disabled={i === fields.length - 1} onClick={() => swap(i, i + 1)}>
                    下移
                  </button>{" "}
                  <button
                    class="small"
                    onClick={() => {
                      const n = prompt("新的字段名称", f.name);
                      if (n && n.trim() && n !== f.name) run(() => api.updateField(f.id, { name: n }));
                    }}
                  >
                    改名
                  </button>{" "}
                  {f.type === "select" && (
                    <>
                      <button
                        class="small"
                        onClick={() => {
                          const n = prompt("选项（用逗号分隔）", f.options.join(","));
                          if (n !== null) run(() => api.updateField(f.id, { options: splitOpts(n) }));
                        }}
                      >
                        选项
                      </button>{" "}
                    </>
                  )}
                  <button class="small" onClick={() => run(() => api.updateField(f.id, { hidden: !f.hidden }))}>
                    {f.hidden ? "显示" : "隐藏"}
                  </button>{" "}
                  <button class="small" onClick={() => run(() => api.updateField(f.id, { archived: !f.archived }))}>
                    {f.archived ? "恢复" : "归档"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

export function UsersPage(props: { me: User; rev: number }) {
  const [reset, setReset] = useState<User | null>(null);
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const closeReset = () => { setPassword(""); setReset(null); };
  const [users, setUsers] = useState<User[]>([]);
  const [error, setError] = useState("");
  const reload = () => api.users().then(setUsers).catch((e) => setError(errMsg(e)));
  useEffect(() => {
    reload();
  }, [props.rev]);
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setError("");
    try {
      await fn();
      if (ok) toast(ok);
      await reload();
    } catch (e) {
      setError(errMsg(e));
    }
  };
  return (
    <div class="page" data-testid="users-page">
      <h2>账号管理</h2>
      {reset && <Modal title={`为 ${reset.username} 重置密码`} onClose={() => { if (!saving) closeReset(); }}>
        <form onSubmit={(e) => {
          e.preventDefault();
          if (saving || password.length < 8) return;
          setSaving(true);
          void run(async () => {
            await api.resetUserPassword(reset.id, password);
            closeReset();
          }, reset.id === props.me.id ? "密码已重置" : "密码已重置，对方下次登录时需要修改密码").finally(() => setSaving(false));
        }}>
          <label for="reset-password">新密码（至少 8 位）</label>
          <input id="reset-password" autoFocus type="password" autocomplete="new-password" value={password} onInput={(e) => setPassword(e.currentTarget.value)} />
          {error && <div class="err" role="alert">{error}</div>}
          <div class="actions">
            <button type="submit" class="primary" disabled={saving || password.length < 8}>重置密码</button>
            <button type="button" disabled={saving} onClick={closeReset}>取消</button>
          </div>
        </form>
      </Modal>}
      <p class="muted">启用、停用账号和重置密码需要联网。</p>
      <section>
        <p class="muted" data-testid="users-locked">新增账号已关闭，仅可管理现有账号。</p>
        {error && <div class="err" data-testid="users-error">{error}</div>}
        <table>
          <tbody>
            {users.map((u) => (
              <tr data-testid="user-row">
                <td>
                  {u.username}
                  {u.id === props.me.id && " （我）"}
                </td>
                <td class="muted">
                  {u.disabled ? "已禁用" : u.must_change_password ? "待修改密码" : "正常"}
                  {u.totp_enabled && " · 已开启二次验证"}
                </td>
                <td style="text-align:right">
                  <button class="small" onClick={() => run(() => api.setUserDisabled(u.id, !u.disabled), u.disabled ? "已启用" : "已禁用")}>
                    {u.disabled ? "启用" : "禁用"}
                  </button>{" "}
                  <button
                    class="small"
                    onClick={() => { setError(""); setReset(u); }}
                  >
                    重置密码
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

export function AccountPage(props: { me: User; onChanged: () => void }) {
  const [oldPw, setOldPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [setup, setSetup] = useState<{ secret: string; otpauth_url: string } | null>(null);
  const [code, setCode] = useState("");
  const [disablePw, setDisablePw] = useState("");
  const [error, setError] = useState("");
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setError("");
    try {
      await fn();
      toast(ok);
    } catch (e) {
      setError(errMsg(e));
    }
  };
  return (
    <div class="page" data-testid="account-page">
      <h2>我的账号：{props.me.username}</h2>
      <p class="muted">更改密码与二次验证需要联网。</p>
      {error && <div class="err" data-testid="account-error">{error}</div>}
      <section>
        <h3>修改密码</h3>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              await api.changePassword(oldPw, newPw);
              setOldPw("");
              setNewPw("");
            }, "密码已修改");
          }}
        >
          <label>当前密码</label>
          <input type="password" autocomplete="current-password" value={oldPw} onInput={(e) => setOldPw((e.currentTarget as HTMLInputElement).value)} />
          <label>新密码（至少 8 位）</label>
          <input type="password" autocomplete="new-password" value={newPw} onInput={(e) => setNewPw((e.currentTarget as HTMLInputElement).value)} />
          <div class="actions">
            <button class="primary" disabled={!oldPw || newPw.length < 8}>
              修改密码
            </button>
          </div>
        </form>
      </section>
      <section>
        <h3>登录二次验证（TOTP）</h3>
        {props.me.totp_enabled ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                await api.totpDisable(disablePw);
                setDisablePw("");
                props.onChanged();
              }, "已关闭二次验证");
            }}
          >
            <p class="ok" data-testid="totp-status">已开启</p>
            <label>输入登录密码以关闭</label>
            <input type="password" data-testid="totp-disable-password" value={disablePw} onInput={(e) => setDisablePw((e.currentTarget as HTMLInputElement).value)} />
            <div class="actions">
              <button class="danger" data-testid="totp-disable" disabled={!disablePw}>
                关闭二次验证
              </button>
            </div>
          </form>
        ) : setup ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                await api.totpEnable(code);
                setSetup(null);
                setCode("");
                props.onChanged();
              }, "已开启二次验证");
            }}
          >
            <p>在验证器 App（如 Google Authenticator）中手动添加以下密钥，或复制链接导入：</p>
            <SecretValue what="密钥" testid="totp-setup-secret" value={setup.secret} />
            <SecretValue what="链接" testid="totp-setup-link" value={setup.otpauth_url} />
            <label>输入 App 显示的 6 位动态码确认</label>
            <input data-testid="totp-setup-code" type="password" inputMode="numeric" maxLength={6} value={code} onInput={(e) => setCode((e.currentTarget as HTMLInputElement).value)} />
            <div class="actions">
              <button class="primary" data-testid="totp-enable" disabled={code.length !== 6}>
                确认开启
              </button>
              <button type="button" onClick={() => setSetup(null)}>
                取消
              </button>
            </div>
          </form>
        ) : (
          <>
            <p class="muted" data-testid="totp-status">未开启。开启后登录时需要输入验证器 App 中的动态码。</p>
            <button class="primary" data-testid="totp-setup" onClick={() => run(async () => setSetup(await api.totpSetup()), "已生成密钥")}>
              开启二次验证
            </button>
          </>
        )}
      </section>
    </div>
  );
}

export function StatusPage() {
  const [st, setSt] = useState<{ version: string; last_backup: BackupResult | null } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api.status().then(setSt).catch((e) => setError(errMsg(e)));
  }, []);
  const b = st?.last_backup;
  return (
    <div class="page" data-testid="status-page">
      <h2>系统状态</h2>
      <p class="muted">查看网站状态和执行网站备份需要联网。</p>
      {error && <div class="err">{error}</div>}
      {st && (
        <section>
          <dl class="kv">
            <dt>版本</dt>
            <dd data-testid="status-version">{st.version}</dd>
            <dt>最近备份</dt>
            <dd data-testid="backup-status">
              {!b ? (
                <span class="muted">尚未备份</span>
              ) : b.ok ? (
                <span class="ok">
                  成功 · {fmtTime(b.at)} · {b.file}
                  {b.pushed ? " · 已推送到 GitHub" : " · 仅本地"}
                </span>
              ) : (
                <span class="err">
                  失败 · {fmtTime(b.at)} · {b.error}
                </span>
              )}
            </dd>
          </dl>
        </section>
      )}
    </div>
  );
}

export function ExportDialog(props: { deleted: boolean; onClose: () => void }) {
  const [pw, setPw] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const resp = await api.exportCsv(pw, props.deleted);
      await desktop().KeyDesktopExport("keymemo.csv", resp);
      props.onClose();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={props.deleted ? "导出「已删除」CSV" : "导出 CSV"} onClose={props.onClose} testid="export-dialog">
      <form onSubmit={submit}>
        <p class="notice">导出范围为{props.deleted ? "「已删除」分组" : "所有未删除记录"}。文件含明文密码和 2FA 密钥，请妥善保管。本次导出会记入操作历史。</p>
        <label>请输入你的登录密码</label>
        <input type="password" data-testid="export-password" autocomplete="current-password" value={pw} onInput={(e) => setPw((e.currentTarget as HTMLInputElement).value)} />
        {error && <div class="err" data-testid="export-error">{error}</div>}
        <div class="actions">
          <button class="primary" data-testid="export-submit" disabled={!pw || busy}>
            导出
          </button>
          <button type="button" onClick={props.onClose}>
            取消
          </button>
        </div>
      </form>
    </Modal>
  );
}
