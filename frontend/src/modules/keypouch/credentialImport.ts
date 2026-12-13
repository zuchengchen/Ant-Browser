import { base32Decode } from "./totp";

export interface CredentialImportData {
  username: string;
  password?: string;
  totp_secret?: string;
  email_code_url?: string;
  raw_info?: string;
}

const SEPARATOR = "----";
const LINE_BREAK = /\r\n?|\n/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LABELED_LINE = /^\s*(用户名|Email|密码|Pass|2FA)\s*[:：][ \t]?([^\r\n]*)$/i;
const LABEL_ALIASES = new Map([
  ["EMAIL", "用户名"],
  ["PASS", "密码"],
]);
const FORMAT_ERROR = "格式不正确。请按用户名、密码、2FA 种子的顺序各填一行，或使用邮箱----密码----2FA种子、邮箱----邮箱接码网址、邮箱|密码|令牌|客户端 ID。";
const EMAIL_ERROR = "邮箱格式不正确，请检查后重试。";
const SECRET_ERROR = "2FA 种子无效，请填写完整的 Base32 密钥。";
const CONFLICT_ERROR = "重复字段的内容不一致，请检查后重试。";

type ImportResult = { data: CredentialImportData } | { error: string };

function nonBlankLines(text: string): string[] {
  return text.split(LINE_BREAK).filter((line) => line.trim());
}

function startsDelimitedCredentials(line: string): boolean {
  const first = line.indexOf(SEPARATOR);
  return first > 0 && EMAIL.test(line.slice(0, first).trim());
}

function startsPipeCredentials(line: string): boolean {
  const first = line.indexOf("|");
  if (first < 1) return false;
  const username = line.slice(0, first);
  // A password or URL in an existing ---- format can itself contain pipes.
  // Intercept a malformed address too, so the full line never becomes the email to check.
  return username.includes("@") && !startsDelimitedCredentials(username);
}

/** Intercept credential blocks before a username input flattens pasted newlines. */
export function hasCredentialPrefix(text: string): boolean {
  const lines = nonBlankLines(text);
  if (!lines.length) return false;
  return lines.length === 3 || (lines.length > 1 && LABELED_LINE.test(lines[0]))
    || startsDelimitedCredentials(lines[0]) || startsPipeCredentials(lines[0]);
}

function parseLabeledCredentials(lines: string[]): ImportResult {
  const values = new Map<string, string>();
  for (const line of lines) {
    const match = LABELED_LINE.exec(line);
    if (!match) return { error: FORMAT_ERROR };
    const sourceLabel = match[1].toUpperCase();
    const label = LABEL_ALIASES.get(sourceLabel) ?? sourceLabel;
    // The colon can be followed by one formatting space. Keep the rest of the password verbatim.
    const value = label === "密码" ? match[2] : match[2].trim();
    if (values.has(label) && values.get(label) !== value) return { error: CONFLICT_ERROR };
    values.set(label, value);
  }
  const username = values.get("用户名");
  const password = values.get("密码");
  const secret = values.get("2FA");
  if (!username || !password?.trim() || !secret) return { error: "请完整填写用户名、密码和 2FA，每项各占一行。" };
  if (!EMAIL.test(username)) return { error: EMAIL_ERROR };
  if (!base32Decode(secret)?.length) return { error: SECRET_ERROR };
  return { data: { username, password, totp_secret: secret } };
}

/** Preserve existing notes and the exact content of each new, non-blank source line. */
export function appendCredentialNotes(notes: string, text: string): string {
  const seen = new Set(notes.split(LINE_BREAK));
  const added = nonBlankLines(text).filter((line) => {
    if (seen.has(line)) return false;
    seen.add(line);
    return true;
  });
  if (!added.length) return notes;
  return notes + (notes && !/[\r\n]$/.test(notes) ? "\n" : "") + added.join("\n");
}

/** Parse pasted credentials locally; a malformed or conflicting line rejects the whole input. */
export function parseCredentialImport(text: string): ImportResult | null {
  const lines = nonBlankLines(text);
  if (!lines.length) return null;
  if (LABELED_LINE.test(lines[0])) return parseLabeledCredentials(lines);
  if (startsPipeCredentials(lines[0])) {
    if (lines.length !== 1) return { error: "竖线分隔的邮箱信息请每次识别一行。" };
    const parts = lines[0].split("|");
    if (parts.length !== 4 || parts.some((part) => !part.trim())) {
      return { error: "请完整填写邮箱|密码|令牌|客户端 ID。" };
    }
    const username = parts[0].trim();
    if (!EMAIL.test(username)) return { error: EMAIL_ERROR };
    // Only the email belongs to the login fields. Keep the entire mailbox line verbatim.
    return { data: { username, raw_info: lines[0] } };
  }
  if (lines.length === 3 && !startsDelimitedCredentials(lines[0])) {
    const [username, password, seed] = lines;
    const secret = seed.trim();
    if (!base32Decode(secret)?.length) return { error: SECRET_ERROR };
    return { data: { username: username.trim(), password, totp_secret: secret } };
  }

  let data: CredentialImportData | null = null;
  for (const line of lines) {
    const first = line.indexOf(SEPARATOR);
    if (first < 1) return { error: FORMAT_ERROR };
    const username = line.slice(0, first).trim();
    if (!EMAIL.test(username)) {
      return { error: EMAIL_ERROR };
    }
    if (data && data.username !== username) {
      return { error: "多行内容的邮箱必须一致，请分开识别。" };
    }

    const rest = line.slice(first + SEPARATOR.length);
    const value = rest.trim();
    const parsed: CredentialImportData = { username };
    if (/^https?:\/\//i.test(value)) {
      try {
        const url = new URL(value);
        if (!url.hostname || (url.protocol !== "http:" && url.protocol !== "https:")) {
          return { error: "邮箱接码网址必须是有效的 http 或 https 网址。" };
        }
      } catch {
        return { error: "邮箱接码网址必须是有效的 http 或 https 网址。" };
      }
      parsed.email_code_url = value;
    } else {
      const parts = rest.split(SEPARATOR);
      let credentials = rest;
      // A password can contain ----. Stop at the first complete seed, or before a URL whose contents are only notes.
      for (let seedIndex = 1; seedIndex < parts.length - 1; seedIndex++) {
        if (base32Decode(parts[seedIndex])?.length || /^https?:\/\//i.test(parts[seedIndex + 1].trimStart())) {
          credentials = parts.slice(0, seedIndex + 1).join(SEPARATOR);
          break;
        }
      }
      // Splitting this prefix from the right also preserves a trailing hyphen in the password.
      const last = credentials.lastIndexOf(SEPARATOR);
      if (last < 1) return { error: FORMAT_ERROR };
      const secret = credentials.slice(last + SEPARATOR.length).trim();
      if (!base32Decode(secret)?.length) return { error: SECRET_ERROR };
      parsed.password = credentials.slice(0, last);
      parsed.totp_secret = secret;
    }

    if (!data) data = { username };
    for (const key of ["password", "totp_secret", "email_code_url"] as const) {
      const incoming = parsed[key];
      if (incoming === undefined) continue;
      if (data[key] !== undefined && data[key] !== incoming) {
        return { error: CONFLICT_ERROR };
      }
      data[key] = incoming;
    }
  }
  return data ? { data } : null;
}
