/** 对邮箱进行展示脱敏（保留前后缀，中间隐藏），严禁对外返回或记录明文。 */
export function maskEmail(rawEmail: string): string {
  const norm = rawEmail.trim().toLowerCase();
  const at = norm.indexOf("@");
  if (at <= 0) return "";
  const user = norm.slice(0, at);
  const domain = norm.slice(at + 1);
  if (!domain) return "";
  const len = user.length;
  let pre = 1;
  let suf = 0;
  if (len >= 9) {
    pre = 4;
    suf = 2;
  } else if (len >= 7) {
    pre = 3;
    suf = 2;
  } else if (len >= 5) {
    pre = 2;
    suf = 1;
  }
  const tail = suf > 0 ? user.slice(-suf) : "";
  return `${user.slice(0, pre)}***${tail}@${domain}`;
}

/** 仅在校验通过时提取官方 Google OAuth 登录链接。 */
export function extractValidGoogleAuthUrl(text: string): string | null {
  const matches = text.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+/g);
  if (!matches) return null;
  for (const candidate of matches) {
    try {
      const parsed = new URL(candidate);
      if (
        parsed.protocol === "https:" &&
        parsed.hostname === "accounts.google.com" &&
        parsed.pathname.startsWith("/o/oauth2/")
      ) {
        return parsed.toString();
      }
    } catch {
      // 忽略无法解析的 URL 片段
    }
  }
  return null;
}

/** 从用户输入（纯授权码或完整回调 URL）中安全提取单行授权码。 */
export function extractAuthCode(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const queryCode = parsed.searchParams.get("code")?.trim();
      if (queryCode) {
        candidate = queryCode;
      }
    } catch {
      return null;
    }
  }
  const cleaned = candidate.trim();
  if (!cleaned || /[\r\n]/.test(cleaned)) return null;
  return cleaned;
}

function formatUsageGroup(groupRaw: string): string {
  if (/gemini/i.test(groupRaw)) return "Gemini";
  if (/claude|gpt/i.test(groupRaw)) return "Claude/GPT";
  return groupRaw.trim() || "未知模型组";
}

function formatUsagePeriod(periodRaw: string): string {
  if (/five\s*hour|5\s*hour|^5h$/i.test(periodRaw.trim())) return "5 小时";
  if (/week/i.test(periodRaw)) return "每周";
  if (/day|daily|24\s*h/i.test(periodRaw)) return "每天";
  return periodRaw.trim() || "当前周期";
}

function formatUsageSummaryLine(groupRaw: string, periodRaw: string, remainingPct: number): string {
  const clamped = Math.max(0, Math.min(100, remainingPct));
  const remaining = Math.round(clamped);
  const used = Math.max(0, Math.min(100, 100 - remaining));
  return `${formatUsageGroup(groupRaw)} · ${formatUsagePeriod(periodRaw)}：剩余 ${remaining}%（已用 ${used}%）`;
}

/** 解析 `agy -p /usage` 的制表符输出为紧凑可读的中文额度摘要行。 */
export function parseUsageOutput(stdout: string): string[] {
  const lines: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t").map((p) => p.trim());
    if (parts.length >= 3) {
      const groupRaw = parts[0] ?? "";
      const periodRaw = parts[1] ?? "";
      const pctRaw = parts[2] ?? "";
      const pctMatch = pctRaw.match(/([\d.]+)\s*%/);
      if (pctMatch) {
        const remaining = Number(pctMatch[1]);
        if (Number.isFinite(remaining)) {
          lines.push(formatUsageSummaryLine(groupRaw, periodRaw, remaining));
          continue;
        }
      }
    }
    if (!/^fetching\s/i.test(trimmed)) {
      lines.push(trimmed);
    }
  }
  return lines;
}

/** 解析 `agy usage --json`（1.5.22+）的结构化输出为紧凑可读的中文额度摘要行。 */
export function parseUsageJsonOutput(stdout: string): string[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) return [];
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return [];
    }
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  const root = parsed as Record<string, unknown>;
  if (typeof root.status === "string" && root.status.toUpperCase() !== "SUCCESS") {
    return [];
  }

  const command =
    typeof root.command === "object" && root.command !== null && !Array.isArray(root.command)
      ? (root.command as Record<string, unknown>)
      : null;
  const data =
    command && typeof command.data === "object" && command.data !== null && !Array.isArray(command.data)
      ? (command.data as Record<string, unknown>)
      : null;
  const groups = data && Array.isArray(data.groups) ? data.groups : [];

  const lines: string[] = [];
  for (const rawGroup of groups) {
    if (typeof rawGroup !== "object" || rawGroup === null || Array.isArray(rawGroup)) continue;
    const group = rawGroup as Record<string, unknown>;
    const groupName = typeof group.name === "string" ? group.name : "";
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const rawBucket of buckets) {
      if (typeof rawBucket !== "object" || rawBucket === null || Array.isArray(rawBucket)) continue;
      const bucket = rawBucket as Record<string, unknown>;
      const frac = bucket.remaining_fraction;
      if (typeof frac !== "number" || !Number.isFinite(frac)) continue;
      const periodRaw =
        typeof bucket.window === "string" && bucket.window.trim().length > 0
          ? bucket.window
          : typeof bucket.name === "string"
            ? bucket.name
            : "";
      lines.push(formatUsageSummaryLine(groupName, periodRaw, frac * 100));
    }
  }

  if (lines.length > 0) {
    return lines;
  }
  if (typeof root.response === "string" && root.response.trim().length > 0) {
    return parseUsageOutput(root.response);
  }
  return [];
}
