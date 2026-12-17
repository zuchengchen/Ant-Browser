const messages = {
  local_storage: "无法读取此实例的 GPT 凭据，请从 Ant 本机账号列表重新打开实例。",
  local_changed: "此实例的 GPT 凭据已变更，请重新点击「登录 GPT」。",
  login_request: "无法确认本次 GPT 登录请求，请从 Ant 本机账号列表重试。",
  invalid_site: "本机记录的来源标识无效。",
};

export class VaultError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "VaultError";
    this.code = code;
  }
}

// Site is part of the local record identity only. It is never a request destination.
export function normalizeVaultSite(raw) {
  const site = typeof raw === "string" ? raw.trim() : "";
  // Validate the original authority before URL can normalize away userinfo, a
  // path (e.g. /..), an empty query/fragment, backslashes or control characters.
  const authority = /^https?:\/\/([^\s/\\@?#]+)\/*$/i.exec(site);
  if (!authority || authority[1].endsWith(":") || /[\u0000-\u001f\u007f]/.test(site)) {
    throw new VaultError("invalid_site");
  }
  let url;
  try {
    url = new URL(site);
  } catch {
    throw new VaultError("invalid_site");
  }
  const host = url.hostname;
  const loopback = host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host) ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);
  if (host.includes("*") || url.port === "0" || (url.protocol === "http:" && !loopback)) throw new VaultError("invalid_site");
  return url.origin;
}

export function accountEmail(value) {
  const email = typeof value === "string" ? value.trim() : "";
  const parts = email.split("@");
  if (email.length > 254 || parts.length !== 2) return "";
  const [local, domain] = parts;
  const domainLabels = domain.split(".");
  if (!local || local.length > 64 || domainLabels.length < 2) return "";
  // Dot-separated atoms allow ordinary plus aliases while excluding display
  // names, addresses embedded in URLs and free-form record usernames.
  if (!local.split(".").every(atom => /^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~-]+$/u.test(atom))) return "";
  if (!domainLabels.every(label => /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,61}[\p{L}\p{M}\p{N}])?$/u.test(label))) return "";
  return email;
}
