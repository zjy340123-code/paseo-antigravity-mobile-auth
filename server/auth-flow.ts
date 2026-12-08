import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  type PluginHandlerContext,
  execCommand,
  spawnProcess,
  terminateProcess,
} from "@getpaseo/plugin/server";
import type {
  LoginJob,
  QuotaAccount,
  QuotaWindow,
  ReloadAgentsSummary,
  ReloadFailedAgent,
  authStatusRpc,
  cancelLoginRpc,
  logoutRpc,
  refreshDashboardRpc,
  reloadIdleAgentsRpc,
  startLoginRpc,
  submitCodeRpc,
} from "../shared/contracts";
import { getRuntimeConfig } from "./config";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoListedAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];

const RUNTIME_CONFIG = getRuntimeConfig();
const AGY_EXE = RUNTIME_CONFIG.agyExe;
const AGY_TEMP_DIR = RUNTIME_CONFIG.agyTempDir;
const AUTH_CWD = RUNTIME_CONFIG.authCwd;
const PYTHON_EXE = RUNTIME_CONFIG.pythonExe;
const PTY_HELPER_SCRIPT = RUNTIME_CONFIG.ptyHelperScript;
const SNAPSHOT_PATH = RUNTIME_CONFIG.snapshotPath;
const DESKTOP_PORT_PATH = RUNTIME_CONFIG.desktopPortPath;
const PASEO_CONFIG_PATH = RUNTIME_CONFIG.paseoConfigPath;
const CLI_LOG_DIR = RUNTIME_CONFIG.cliLogDir;

const OAUTH_START_TIMEOUT_MS = 20_000;
const OAUTH_TTL_MS = 300_000;
const PROCESS_HARD_TTL_MS = 320_000;
const SUBMIT_FAST_WAIT_MS = 5_000;
const RESULT_RETENTION_MS = 120_000;
const PROBE_TIMEOUT_MS = 10_000;
const USAGE_JSON_TIMEOUT_MS = 15_000;
const LOGOUT_HELPER_TIMEOUT_MS = 28_000;
const AGENT_RELOAD_TIMEOUT_MS = 25_000;
const AGENT_RELOAD_CONCURRENCY = 2;
const MAX_AGENT_LIST_PAGES = 10;

interface HelperEvent {
  event?: string;
  auth_url?: string;
  reason?: string;
}

interface FinalLoginOutcome {
  ok: boolean;
  account: string | null;
  usageLines: string[];
  reloadSummary?: ReloadAgentsSummary;
  message: string;
}

interface ActiveLoginSession {
  loginId: string;
  phase: "awaiting_code" | "submitting";
  statusMessage?: string;
  child: ChildProcessWithoutNullStreams;
  authUrl: string;
  expiresAtMs: number;
  startedAtMs: number;
  updatedAtMs: number;
  exited: boolean;
  timer: ReturnType<typeof setTimeout>;
  waitForNextEvent: (timeoutMs: number) => Promise<HelperEvent | null>;
  finalizePromise?: Promise<FinalLoginOutcome>;
}

let activeLogin: ActiveLoginSession | null = null;
let lastLoginResult: LoginJob | null = null;
let cachedMaskedSshAccount: string | null = null;
let logoutInFlight: Promise<RpcOutput<typeof logoutRpc>> | null = null;
let reloadInFlight: Promise<ReloadAgentsSummary> | null = null;

function extractErrorCombinedText(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  const stderrText =
    error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string"
      ? error.stderr
      : "";
  return `${msg}\n${stderrText}`;
}

function isSignInRequiredError(error: unknown): boolean {
  return /please sign in/i.test(extractErrorCombinedText(error));
}

interface HelperEventStream {
  waitForNextEvent: (timeoutMs: number) => Promise<HelperEvent | null>;
  isExited: () => boolean;
}

/** 为 Python ConPTY 辅助进程挂载单行 JSON 事件读取与退出通知。 */
function attachHelperEventStream(
  child: ChildProcessWithoutNullStreams,
  onExited?: () => void,
): HelperEventStream {
  let stdoutLineBuf = "";
  const eventQueue: HelperEvent[] = [];
  let waitingResolver: ((evt: HelperEvent | null) => void) | null = null;
  let exited = false;

  const pushEvent = (evt: HelperEvent | null) => {
    if (waitingResolver) {
      const resolve = waitingResolver;
      waitingResolver = null;
      resolve(evt);
      return;
    }
    if (evt !== null) {
      eventQueue.push(evt);
    }
  };

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutLineBuf += chunk.toString("utf8");
    const lines = stdoutLineBuf.split(/\r?\n/);
    stdoutLineBuf = lines.pop() ?? "";
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        pushEvent(JSON.parse(trimmed) as HelperEvent);
      } catch {
        // 忽略非 JSON 行
      }
    }
  });

  const handleExit = () => {
    if (exited) return;
    exited = true;
    onExited?.();
    pushEvent(null);
  };

  child.once("error", handleExit);
  child.once("close", handleExit);

  return {
    isExited: () => exited,
    waitForNextEvent: (timeoutMs: number): Promise<HelperEvent | null> => {
      if (eventQueue.length > 0) {
        return Promise.resolve(eventQueue.shift() ?? null);
      }
      if (exited) {
        return Promise.resolve(null);
      }
      return new Promise((resolve) => {
        const t = setTimeout(() => {
          if (waitingResolver === onEvent) {
            waitingResolver = null;
          }
          resolve(null);
        }, timeoutMs);
        const onEvent = (evt: HelperEvent | null) => {
          clearTimeout(t);
          resolve(evt);
        };
        waitingResolver = onEvent;
      });
    },
  };
}

/** 构造官方 Remote SSH OAuth 隔离环境变量，不读取或篡改系统凭据。 */
function buildSshEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SSH_CONNECTION: "paseo",
    SSH_TTY: "/dev/pts/0",
    TEMP: AGY_TEMP_DIR,
    TMP: AGY_TEMP_DIR,
  };
}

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
  if (/day|24\s*h/i.test(periodRaw)) return "每天";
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

/** 仅扫描近期 CLI 日志中与 AUTH_CWD 匹配的记录，获取当前 SSH 通道的脱敏账号。 */
async function readLatestSshMaskedEmail(minMtimeMs = 0): Promise<string | null> {
  try {
    const entries = await readdir(CLI_LOG_DIR);
    const cliLogs = entries.filter((name) => /^cli-.*\.log$/i.test(name));
    const withStats = await Promise.all(
      cliLogs.map(async (name) => {
        const fullPath = join(CLI_LOG_DIR, name);
        try {
          const info = await stat(fullPath);
          return { fullPath, mtimeMs: info.mtimeMs };
        } catch {
          return null;
        }
      }),
    );
    const sorted = withStats
      .filter((item): item is { fullPath: string; mtimeMs: number } => item !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 30);

    const cwdNeedle = AUTH_CWD.toLowerCase();
    for (const file of sorted) {
      if (minMtimeMs > 0 && file.mtimeMs < minMtimeMs) break;
      try {
        const content = await readFile(file.fullPath, "utf8");
        if (!content.toLowerCase().includes(cwdNeedle)) continue;
        const matches = [...content.matchAll(/applyAuthResult:\s*email=([^,\s]+)/g)];
        const last = matches.at(-1);
        if (last?.[1]) {
          const masked = maskEmail(last[1]);
          if (masked) {
            cachedMaskedSshAccount = masked;
            return masked;
          }
        }
      } catch {
        // 忽略单个日志读取错误
      }
    }
  } catch {
    // 日志目录不存在或不可读时返回缓存
  }
  return cachedMaskedSshAccount;
}

/** 只读检查 Paseo 配置中 `agents.providers.antigravity.env.SSH_CONNECTION` 是否已启用。 */
async function readPaseoUsesSsh(): Promise<boolean> {
  try {
    const raw = (await readFile(PASEO_CONFIG_PATH, "utf8")).replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as {
      agents?: { providers?: { antigravity?: { env?: { SSH_CONNECTION?: unknown } } } };
    };
    const val = parsed?.agents?.providers?.antigravity?.env?.SSH_CONNECTION;
    return typeof val === "string" && val.trim().length > 0;
  } catch {
    return false;
  }
}

/** 只读读取 AI 额度看板快照中的 Antigravity 多账号数据。 */
async function readSnapshotAccounts(): Promise<{
  accounts: QuotaAccount[];
  snapshotUpdatedAt: number | null;
}> {
  if (!SNAPSHOT_PATH) {
    return { accounts: [], snapshotUpdatedAt: null };
  }
  try {
    const raw = (await readFile(SNAPSHOT_PATH, "utf8")).replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as {
      generated_at?: unknown;
      antigravity_accounts?: unknown;
    };
    const generatedAt =
      typeof parsed.generated_at === "number" && Number.isFinite(parsed.generated_at)
        ? parsed.generated_at
        : null;
    const list = Array.isArray(parsed.antigravity_accounts) ? parsed.antigravity_accounts : [];
    const accounts: QuotaAccount[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const key = typeof obj.key === "string" ? obj.key.trim() : "";
      const account = typeof obj.account === "string" ? obj.account.trim() : "";
      if (!key || !account) continue;
      const rawWindows = Array.isArray(obj.windows) ? obj.windows : [];
      const windows: QuotaWindow[] = [];
      for (const w of rawWindows) {
        if (!w || typeof w !== "object" || Array.isArray(w)) continue;
        const win = w as Record<string, unknown>;
        const winKey = typeof win.key === "string" ? win.key : "";
        const label = typeof win.label === "string" ? win.label : winKey;
        const usedPct = typeof win.used_pct === "number" && Number.isFinite(win.used_pct) ? win.used_pct : 0;
        const resetsAt = typeof win.resets_at === "number" && Number.isFinite(win.resets_at) ? win.resets_at : 0;
        const windowSec =
          typeof win.window_sec === "number" && Number.isFinite(win.window_sec) ? win.window_sec : null;
        if (!winKey && !label) continue;
        const isGemini = /gemini/i.test(winKey) || /gemini/i.test(label);
        if (!isGemini && usedPct <= 0 && resetsAt <= 0) continue;
        windows.push({ key: winKey || label, label, usedPct, resetsAt, windowSec });
      }
      accounts.push({
        key,
        account,
        plan: typeof obj.plan === "string" ? obj.plan : "",
        isActive: obj.is_active === true,
        source: typeof obj.source === "string" ? obj.source : "",
        fetchedAt: typeof obj.fetched_at === "number" && Number.isFinite(obj.fetched_at) ? obj.fetched_at : 0,
        windows,
      });
    }
    return { accounts, snapshotUpdatedAt: generatedAt };
  } catch {
    return { accounts: [], snapshotUpdatedAt: null };
  }
}

async function stopLoginSession(session: ActiveLoginSession): Promise<void> {
  clearTimeout(session.timer);
  if (!session.exited) {
    try {
      session.child.stdin.write(`${JSON.stringify({ cmd: "cancel" })}\n`);
      session.child.stdin.end();
    } catch {
      // 忽略写入失败
    }
    try {
      await terminateProcess(session.child);
    } catch {
      try {
        session.child.kill();
      } catch {
        // 忽略已退出进程
      }
    }
  }
}

export async function cleanupActiveLogin(): Promise<void> {
  const session = activeLogin;
  activeLogin = null;
  if (session) {
    await stopLoginSession(session);
  }
}

function getCurrentLoginJob(): LoginJob | null {
  if (activeLogin) {
    if (activeLogin.exited) {
      if (activeLogin.phase === "awaiting_code") {
        void cleanupActiveLogin();
        return null;
      }
    } else if (activeLogin.phase === "awaiting_code" && Date.now() >= activeLogin.expiresAtMs) {
      void cleanupActiveLogin();
      return null;
    } else {
      return {
        loginId: activeLogin.loginId,
        phase: activeLogin.phase,
        authUrl: activeLogin.authUrl,
        expiresAtMs: activeLogin.expiresAtMs,
        message:
          activeLogin.phase === "submitting"
            ? (activeLogin.statusMessage ?? "授权码已提交，正在等待 Google 校验与拉取额度…")
            : "请在 5 分钟内完成授权并提交授权码。",
        updatedAtMs: activeLogin.updatedAtMs,
      };
    }
  }
  if (lastLoginResult && Date.now() - lastLoginResult.updatedAtMs < RESULT_RETENTION_MS) {
    return lastLoginResult;
  }
  lastLoginResult = null;
  return null;
}

function mapFailedReason(reason?: string): string {
  if (reason === "invalid_grant") {
    return "授权码无效、格式有误或已被使用，请重新获取登录链接后再试。";
  }
  if (reason === "network") {
    return "提交授权码时访问 Google 网络超时或连接失败，请检查代理与网络后重试。";
  }
  if (reason === "timeout") {
    return "等待 Google 校验授权码超时，请确认代理连通性后重新获取登录链接。";
  }
  if (reason === "empty_code") {
    return "未识别到有效授权码，请完整复制页面上的授权码或回调链接。";
  }
  return "官方登录校验未通过，请重新获取登录链接后再试。";
}

async function fetchLiveSshUsageSafe(): Promise<string[]> {
  // 优先走 agy 1.5.22+ 原生 `agy usage --json`，免启动会话且结构化输出更稳定。
  try {
    const { stdout } = await execCommand(AGY_EXE, ["usage", "--json"], {
      cwd: AUTH_CWD,
      env: buildSshEnv(),
      timeout: USAGE_JSON_TIMEOUT_MS,
      shell: false,
    });
    const parsed = parseUsageJsonOutput(stdout);
    if (parsed.length > 0) {
      return parsed;
    }
  } catch {
    // 兼容旧版 CLI 或瞬态失败，继续回退到 `-p /usage`
  }

  try {
    const { stdout } = await execCommand(AGY_EXE, ["-p", "/usage", "--print-timeout", "45s"], {
      cwd: AUTH_CWD,
      env: buildSshEnv(),
      timeout: 48_000,
      shell: false,
    });
    return parseUsageOutput(stdout);
  } catch {
    return [];
  }
}

/** 触发桌面端 AI 额度看板异步局部刷新 Antigravity，失败静默忽略。 */
export async function refreshDesktopDashboard(): Promise<RpcOutput<typeof refreshDashboardRpc>> {
  if (!DESKTOP_PORT_PATH) {
    return { requested: false, message: "未配置桌面额度看板端口路径。" };
  }
  try {
    const rawPort = (await readFile(DESKTOP_PORT_PATH, "utf8")).trim();
    const port = Number(rawPort);
    if (!/^\d{1,5}$/.test(rawPort) || port < 1 || port > 65535) {
      return { requested: false, message: "未检测到运行中的桌面额度看板。" };
    }
    const accepted = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let reply = "";
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(1000, () => finish(false));
      socket.once("error", () => finish(false));
      socket.once("end", () => finish(false));
      socket.once("connect", () => socket.write("refresh-antigravity\n"));
      socket.on("data", (chunk) => {
        reply += chunk.toString("utf8");
        if (reply.includes("\n") || reply.length > 32) {
          finish(reply.trim() === "antigravity-refresh");
        }
      });
    });
    return accepted
      ? { requested: true, message: "已请求桌面看板刷新 Antigravity 额度。" }
      : { requested: false, message: "桌面看板暂未响应刷新指令。" };
  } catch {
    return { requested: false, message: "桌面看板未运行或端口文件不存在。" };
  }
}

function isAntigravityProvider(provider: string | null | undefined): boolean {
  if (!provider) return false;
  const norm = provider.trim().toLowerCase();
  return norm === "antigravity" || norm.startsWith("antigravity/");
}

function isAgentBusy(
  agent: Pick<PaseoListedAgent, "status" | "pendingPermissions" | "backgroundWork">,
): boolean {
  if (agent.status === "running" || agent.status === "initializing") {
    return true;
  }
  if ((agent.pendingPermissions?.length ?? 0) > 0) {
    return true;
  }
  if ((agent.backgroundWork?.runningCount ?? 0) > 0) {
    return true;
  }
  return false;
}

function formatAgentLabel(agent: Pick<PaseoListedAgent, "id" | "title">): string {
  const raw = agent.title?.trim();
  if (!raw) return agent.id.slice(0, 7);
  return raw.length > 28 ? `${raw.slice(0, 27)}…` : raw;
}

function sanitizeReloadError(error: unknown): string {
  const text = extractErrorCombinedText(error)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[邮箱已脱敏]")
    .trim();
  if (!text) return "重载失败或超时";
  const firstLine = text.split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) return "重载失败或超时";
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;
}

/** 判断重载失败是否属于 Windows 进程树假报错或瞬态 session 失效，可安全重试一次。 */
function isRetryableReloadError(error: unknown): boolean {
  const combined = extractErrorCombinedText(error);
  return (
    /Command failed:\s*taskkill(?:\.exe)?\s+\/PID\s+\d+\s+\/T\s+\/F/i.test(combined) ||
    /Unknown provider session:/i.test(combined) ||
    /Timed out closing previous session during refresh/i.test(combined)
  );
}

async function listActiveAntigravityAgents(paseo: PaseoApi): Promise<{
  idleAgents: PaseoListedAgent[];
  errorAgents: PaseoListedAgent[];
  busyAgents: PaseoListedAgent[];
}> {
  const idleAgents: PaseoListedAgent[] = [];
  const errorAgents: PaseoListedAgent[] = [];
  const busyAgents: PaseoListedAgent[] = [];
  const seenIds = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_AGENT_LIST_PAGES; page += 1) {
    const res = await paseo.agents.list({
      filter: {
        includeArchived: false,
        statuses: ["idle", "error", "running", "initializing"],
      },
      page: {
        limit: 200,
        ...(cursor ? { cursor } : {}),
      },
    });

    for (const entry of res.entries) {
      const agent = entry.agent;
      if (seenIds.has(agent.id)) continue;
      seenIds.add(agent.id);
      if (agent.archivedAt || !isAntigravityProvider(agent.provider)) continue;
      if (isAgentBusy(agent)) {
        busyAgents.push(agent);
      } else if (agent.status === "idle") {
        idleAgents.push(agent);
      } else if (agent.status === "error") {
        errorAgents.push(agent);
      }
    }

    if (!res.pageInfo.hasMore || !res.pageInfo.nextCursor || res.pageInfo.nextCursor === cursor) {
      break;
    }
    cursor = res.pageInfo.nextCursor;
  }

  return { idleAgents, errorAgents, busyAgents };
}

function formatReloadSummaryMessage(
  reloadedCount: number,
  skippedRunningCount: number,
  failedCount: number,
  isAuto: boolean,
): string {
  if (reloadedCount === 0 && skippedRunningCount === 0 && failedCount === 0) {
    return "当前没有需要重载的空闲或异常 Antigravity 旧对话（已休眠对话下次发消息时会自动切换新号）。";
  }
  if (reloadedCount === 0 && failedCount === 0 && skippedRunningCount > 0) {
    return `暂无可重载的空闲或异常对话，已安全跳过 ${skippedRunningCount} 条运行中的对话。`;
  }
  if (failedCount === 0) {
    const prefix = isAuto ? "已自动重载" : "已重载";
    const skipSuffix =
      skippedRunningCount > 0 ? `，已安全跳过 ${skippedRunningCount} 条运行中的对话` : "";
    return `${prefix} ${reloadedCount} 条 Antigravity 旧对话${skipSuffix}。`;
  }
  const prefix = isAuto ? "自动重载完成" : "重载完成";
  const parts = [`成功 ${reloadedCount} 条`, `失败 ${failedCount} 条`];
  if (skippedRunningCount > 0) {
    parts.push(`跳过运行中 ${skippedRunningCount} 条`);
  }
  return `${prefix}：${parts.join("，")}。`;
}

async function reloadAgentWithTimeout(ref: ReturnType<PaseoApi["agents"]["ref"]>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ref.reload(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("重载旧对话超时")), AGENT_RELOAD_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runReloadIdleAntigravityAgents(
  paseo: PaseoApi,
  isAuto: boolean,
): Promise<ReloadAgentsSummary> {
  let idleAgents: PaseoListedAgent[] = [];
  let errorAgents: PaseoListedAgent[] = [];
  let busyAgents: PaseoListedAgent[] = [];
  try {
    const active = await listActiveAntigravityAgents(paseo);
    idleAgents = active.idleAgents;
    errorAgents = active.errorAgents;
    busyAgents = active.busyAgents;
  } catch (error) {
    return {
      ok: false,
      reloadedCount: 0,
      skippedRunningCount: 0,
      failedCount: 0,
      reloadedTitles: [],
      failedItems: [],
      message: `查询 Antigravity 会话列表失败：${sanitizeReloadError(error)}`,
    };
  }

  let skippedRunningCount = busyAgents.length;
  let reloadedCount = 0;
  const reloadedTitles: string[] = [];
  const failedItems: ReloadFailedAgent[] = [];
  const reloadableAgents = [...idleAgents, ...errorAgents];

  if (reloadableAgents.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(AGENT_RELOAD_CONCURRENCY, reloadableAgents.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < reloadableAgents.length) {
          const agent = reloadableAgents[cursor];
          cursor += 1;
          if (!agent) break;

          const ref = paseo.agents.ref(agent.id);
          let targetLabel = formatAgentLabel(agent);
          try {
            const refreshed = await ref.refresh();
            if (refreshed?.agent) {
              targetLabel = formatAgentLabel(refreshed.agent);
              if (refreshed.agent.archivedAt) {
                continue;
              }
              if (isAgentBusy(refreshed.agent)) {
                skippedRunningCount += 1;
                continue;
              }
              if (refreshed.agent.status !== "idle" && refreshed.agent.status !== "error") {
                continue;
              }
            }
            try {
              await reloadAgentWithTimeout(ref);
            } catch (firstError) {
              if (!isRetryableReloadError(firstError)) {
                throw firstError;
              }
              // 等待短暂释放窗口后再次核对状态，对瞬态假报错自动重试一次
              await new Promise((resolve) => setTimeout(resolve, 400));
              const retryRefreshed = await ref.refresh().catch(() => null);
              if (retryRefreshed?.agent) {
                targetLabel = formatAgentLabel(retryRefreshed.agent);
                if (retryRefreshed.agent.archivedAt || retryRefreshed.agent.status === "closed") {
                  continue;
                }
                if (isAgentBusy(retryRefreshed.agent)) {
                  skippedRunningCount += 1;
                  continue;
                }
                if (
                  retryRefreshed.agent.status !== "idle" &&
                  retryRefreshed.agent.status !== "error"
                ) {
                  continue;
                }
              }
              await reloadAgentWithTimeout(ref);
            }
            reloadedCount += 1;
            if (reloadedTitles.length < 8) {
              reloadedTitles.push(targetLabel);
            }
          } catch (error) {
            failedItems.push({
              id: agent.id,
              title: targetLabel,
              error: sanitizeReloadError(error),
            });
          }
        }
      }),
    );
  }

  const failedCount = failedItems.length;
  return {
    ok: failedCount === 0,
    reloadedCount,
    skippedRunningCount,
    failedCount,
    reloadedTitles,
    failedItems,
    message: formatReloadSummaryMessage(reloadedCount, skippedRunningCount, failedCount, isAuto),
  };
}

export async function reloadIdleAntigravityAgents(
  paseo: PaseoApi,
  isAuto = false,
): Promise<ReloadAgentsSummary> {
  if (reloadInFlight) {
    return reloadInFlight;
  }
  reloadInFlight = runReloadIdleAntigravityAgents(paseo, isAuto).finally(() => {
    reloadInFlight = null;
  });
  return reloadInFlight;
}

export async function getAuthStatus(
  input: RpcInput<typeof authStatusRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof authStatusRpc>> {
  const [paseoUsesSsh, snapshot, loginJob, activeAgents] = await Promise.all([
    readPaseoUsesSsh(),
    readSnapshotAccounts(),
    Promise.resolve(getCurrentLoginJob()),
    listActiveAntigravityAgents(context.paseo).catch(() => ({
      idleAgents: [] as PaseoListedAgent[],
      errorAgents: [] as PaseoListedAgent[],
      busyAgents: [] as PaseoListedAgent[],
    })),
  ]);

  let sshLoggedIn = false;
  let sshAccount: string | null = cachedMaskedSshAccount;
  let sshModelCount = 0;
  let sshDiagnostic = "当前无阻塞探测。";

  if (loginJob && (loginJob.phase === "awaiting_code" || loginJob.phase === "submitting")) {
    sshDiagnostic =
      loginJob.phase === "submitting"
        ? "正在等待 Google 官方校验授权码…"
        : "正在等待在手机端完成 Google 官方授权…";
  } else if (input.probeLive !== false) {
    try {
      await mkdir(AUTH_CWD, { recursive: true });
      const { stdout } = await execCommand(AGY_EXE, ["models"], {
        cwd: AUTH_CWD,
        env: buildSshEnv(),
        timeout: PROBE_TIMEOUT_MS,
        shell: false,
      });
      const models = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !/^fetching\s/i.test(line));
      sshLoggedIn = true;
      sshModelCount = models.length;
      sshAccount = await readLatestSshMaskedEmail();
      sshDiagnostic = `SSH 通道在线（检测到 ${sshModelCount} 个可用模型）。`;
    } catch (error) {
      const combined = extractErrorCombinedText(error);
      if (/please sign in/i.test(combined)) {
        sshLoggedIn = false;
        sshAccount = null;
        cachedMaskedSshAccount = null;
        sshDiagnostic = "SSH 通道当前未登录。";
      } else if (/timed out|etimedout/i.test(combined)) {
        sshDiagnostic = "检测 SSH 登录状态超时，请检查网络或代理设置。";
      } else {
        sshDiagnostic = "SSH 登录状态检测失败，请确认 CLI 可执行状态。";
      }
    }
  }

  return {
    sshLoggedIn,
    sshAccount,
    sshModelCount,
    sshDiagnostic,
    paseoUsesSsh,
    idleAntigravityCount: activeAgents.idleAgents.length,
    errorAntigravityCount: activeAgents.errorAgents.length,
    runningAntigravityCount: activeAgents.busyAgents.length,
    loginJob,
    accounts: snapshot.accounts,
    snapshotUpdatedAt: snapshot.snapshotUpdatedAt,
  };
}

export async function startOfficialLogin(): Promise<RpcOutput<typeof startLoginRpc>> {
  if (logoutInFlight) {
    await logoutInFlight;
  }
  await cleanupActiveLogin();
  lastLoginResult = null;
  await mkdir(AUTH_CWD, { recursive: true });

  // 预检：若 SSH 通道已登录，直接走官方 /usage 返回当前账号与额度，避免启动交互 TUI。
  try {
    await execCommand(AGY_EXE, ["models"], {
      cwd: AUTH_CWD,
      env: buildSshEnv(),
      timeout: PROBE_TIMEOUT_MS,
      shell: false,
    });
    const usageLines = await fetchLiveSshUsageSafe();
    const maskedAccount = await readLatestSshMaskedEmail();
    return {
      state: "already_logged_in",
      account: maskedAccount,
      usageLines,
      message: "SSH 通道当前已处于登录状态。请直接点击页面上的「一键切换账号」自动登出并拉取新登录链接。",
    };
  } catch (error) {
    if (!isSignInRequiredError(error)) {
      return {
        state: "error",
        message: "检查当前 SSH 登录态超时或异常，请确认网络连通后重试。",
      };
    }
  }

  const startedAtMs = Date.now();
  const loginId = randomUUID();
  const child = spawnProcess(
    PYTHON_EXE,
    [
      "-u",
      PTY_HELPER_SCRIPT,
      "--mode",
      "login",
      "--agy-exe",
      AGY_EXE,
      "--cwd",
      AUTH_CWD,
      "--log-dir",
      CLI_LOG_DIR,
      "--temp-dir",
      AGY_TEMP_DIR,
      "--ttl-sec",
      "300",
    ],
    {
      cwd: AUTH_CWD,
      env: buildSshEnv(),
      stdio: "pipe",
      shell: false,
      windowsHide: true,
    },
  );

  const stream = attachHelperEventStream(child, () => {
    if (activeLogin?.loginId === loginId) {
      activeLogin.exited = true;
    }
  });

  const hardTimer = setTimeout(() => {
    if (activeLogin?.loginId === loginId) {
      void cleanupActiveLogin();
    } else if (!stream.isExited()) {
      void terminateProcess(child).catch(() => {});
    }
  }, PROCESS_HARD_TTL_MS);

  const firstEvent = await stream.waitForNextEvent(OAUTH_START_TIMEOUT_MS);
  const validUrl = firstEvent?.event === "ready" && firstEvent.auth_url
    ? extractValidGoogleAuthUrl(firstEvent.auth_url)
    : null;

  if (validUrl) {
    const expiresAtMs = Date.now() + OAUTH_TTL_MS;
    activeLogin = {
      loginId,
      phase: "awaiting_code",
      child,
      authUrl: validUrl,
      expiresAtMs,
      startedAtMs,
      updatedAtMs: Date.now(),
      exited: stream.isExited(),
      timer: hardTimer,
      waitForNextEvent: stream.waitForNextEvent,
    };
    return {
      state: "awaiting_code",
      loginId,
      authUrl: validUrl,
      expiresAtMs,
      message: "已生成官方 Google 登录链接，请在 5 分钟内完成账号授权并粘贴授权码。",
    };
  }

  clearTimeout(hardTimer);
  if (!stream.isExited()) {
    await terminateProcess(child).catch(() => {});
  }
  return {
    state: "error",
    message: "未能启动官方 ConPTY 登录流程，请检查 agy CLI 状态与网络环境。",
  };
}

async function runSubmitCompletion(
  session: ActiveLoginSession,
  paseo: PaseoApi,
): Promise<FinalLoginOutcome> {
  const evt = await session.waitForNextEvent(65_000);
  clearTimeout(session.timer);
  if (!session.exited) {
    await terminateProcess(session.child).catch(() => {});
  }

  if (evt?.event === "authenticated") {
    let usageLines = await fetchLiveSshUsageSafe();
    let verified = usageLines.length > 0;
    if (!verified) {
      try {
        await execCommand(AGY_EXE, ["models"], {
          cwd: AUTH_CWD,
          env: buildSshEnv(),
          timeout: PROBE_TIMEOUT_MS,
          shell: false,
        });
        verified = true;
      } catch {
        verified = false;
      }
    }

    if (!verified) {
      const outcome: FinalLoginOutcome = {
        ok: false,
        account: null,
        usageLines: [],
        message: "授权码提交后未检测到持久化登录态，请重试一次。",
      };
      lastLoginResult = {
        loginId: session.loginId,
        phase: "failed",
        message: outcome.message,
        updatedAtMs: Date.now(),
      };
      if (activeLogin?.loginId === session.loginId) activeLogin = null;
      return outcome;
    }

    const [maskedAccount, paseoUsesSsh] = await Promise.all([
      readLatestSshMaskedEmail(session.startedAtMs - 3000),
      readPaseoUsesSsh(),
    ]);
    cachedMaskedSshAccount = maskedAccount;
    void refreshDesktopDashboard().catch(() => {});

    let reloadSummary: ReloadAgentsSummary | undefined;
    if (paseoUsesSsh) {
      session.statusMessage = "新账号已登录，正在自动重载空闲 Antigravity 旧对话…";
      session.updatedAtMs = Date.now();
      reloadSummary = await reloadIdleAntigravityAgents(paseo, true);
    }

    const message = maskedAccount
      ? `登录成功：${maskedAccount}`
      : "登录成功，已完成官方 OAuth 认证并拉取最新额度。";
    const outcome: FinalLoginOutcome = {
      ok: true,
      account: maskedAccount,
      usageLines,
      ...(reloadSummary ? { reloadSummary } : {}),
      message,
    };
    lastLoginResult = {
      loginId: session.loginId,
      phase: "succeeded",
      account: maskedAccount,
      usageLines,
      ...(reloadSummary ? { reloadSummary } : {}),
      message,
      updatedAtMs: Date.now(),
    };
    if (activeLogin?.loginId === session.loginId) activeLogin = null;
    return outcome;
  }

  const message = mapFailedReason(evt?.reason);
  const outcome: FinalLoginOutcome = {
    ok: false,
    account: null,
    usageLines: [],
    message,
  };
  lastLoginResult = {
    loginId: session.loginId,
    phase: "failed",
    message,
    updatedAtMs: Date.now(),
  };
  if (activeLogin?.loginId === session.loginId) activeLogin = null;
  return outcome;
}

export async function submitAuthCode(
  input: RpcInput<typeof submitCodeRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof submitCodeRpc>> {
  const session = activeLogin;
  if (!session || session.loginId !== input.loginId) {
    return {
      ok: false,
      message: "当前登录会话不存在或已过期，请重新获取登录链接。",
    };
  }

  if (session.phase === "submitting" && session.finalizePromise) {
    const quick = await Promise.race([
      session.finalizePromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), SUBMIT_FAST_WAIT_MS)),
    ]);
    if (quick === null) {
      return {
        ok: true,
        pending: true,
        loginId: session.loginId,
        message: session.statusMessage ?? "授权码正在校验中，请稍候…",
      };
    }
    return {
      ok: quick.ok,
      pending: false,
      loginId: session.loginId,
      account: quick.account,
      usageLines: quick.usageLines,
      ...(quick.reloadSummary ? { reloadSummary: quick.reloadSummary } : {}),
      message: quick.message,
    };
  }

  if (session.exited || Date.now() >= session.expiresAtMs) {
    await cleanupActiveLogin();
    return {
      ok: false,
      message: "该登录链接已超过 5 分钟有效期，请重新获取登录链接。",
    };
  }

  const cleanedCode = extractAuthCode(input.code);
  if (!cleanedCode) {
    return {
      ok: false,
      message: "未识别到有效授权码，请完整复制 antigravity.google 页面上的授权码（或完整回调 URL）。",
    };
  }

  session.phase = "submitting";
  session.statusMessage = undefined;
  session.updatedAtMs = Date.now();
  try {
    session.child.stdin.write(`${JSON.stringify({ cmd: "submit", code: cleanedCode })}\n`);
  } catch {
    await cleanupActiveLogin();
    return {
      ok: false,
      message: "登录进程已关闭，请重新获取登录链接。",
    };
  }

  session.finalizePromise = runSubmitCompletion(session, context.paseo);
  const quick = await Promise.race([
    session.finalizePromise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), SUBMIT_FAST_WAIT_MS)),
  ]);

  if (quick === null) {
    return {
      ok: true,
      pending: true,
      loginId: session.loginId,
      message: session.statusMessage ?? "授权码已提交，正在等待 Google 校验与拉取额度…",
    };
  }

  return {
    ok: quick.ok,
    pending: false,
    loginId: session.loginId,
    account: quick.account,
    usageLines: quick.usageLines,
    ...(quick.reloadSummary ? { reloadSummary: quick.reloadSummary } : {}),
    message: quick.message,
  };
}

export async function cancelActiveLogin(
  input: RpcInput<typeof cancelLoginRpc>,
): Promise<RpcOutput<typeof cancelLoginRpc>> {
  lastLoginResult = null;
  if (!activeLogin) {
    return { cancelled: false };
  }
  if (input.loginId && activeLogin.loginId !== input.loginId) {
    return { cancelled: false };
  }
  await cleanupActiveLogin();
  return { cancelled: true };
}

async function runLogoutOfficialSession(): Promise<RpcOutput<typeof logoutRpc>> {
  await cleanupActiveLogin();
  lastLoginResult = null;
  await mkdir(AUTH_CWD, { recursive: true });

  // 预检：已处于未登录态时直接返回，避免无谓拉起交互 TUI。
  try {
    await execCommand(AGY_EXE, ["models"], {
      cwd: AUTH_CWD,
      env: buildSshEnv(),
      timeout: PROBE_TIMEOUT_MS,
      shell: false,
    });
  } catch (error) {
    if (isSignInRequiredError(error)) {
      cachedMaskedSshAccount = null;
      return {
        ok: true,
        alreadyLoggedOut: true,
        message: "SSH 通道当前已处于未登录状态。",
      };
    }
  }

  const child = spawnProcess(
    PYTHON_EXE,
    [
      "-u",
      PTY_HELPER_SCRIPT,
      "--mode",
      "logout",
      "--agy-exe",
      AGY_EXE,
      "--cwd",
      AUTH_CWD,
      "--log-dir",
      CLI_LOG_DIR,
      "--temp-dir",
      AGY_TEMP_DIR,
      "--ttl-sec",
      "25",
    ],
    {
      cwd: AUTH_CWD,
      env: buildSshEnv(),
      stdio: "pipe",
      shell: false,
      windowsHide: true,
    },
  );

  const stream = attachHelperEventStream(child);
  const hardTimer = setTimeout(() => {
    if (!stream.isExited()) {
      void terminateProcess(child).catch(() => {});
    }
  }, LOGOUT_HELPER_TIMEOUT_MS);

  let evt: HelperEvent | null = null;
  try {
    evt = await stream.waitForNextEvent(LOGOUT_HELPER_TIMEOUT_MS);
  } finally {
    clearTimeout(hardTimer);
    if (!stream.isExited()) {
      await terminateProcess(child).catch(() => {});
    }
  }

  // 强制真值复核：必须由 `agy models` 返回未登录才判定登出真正落地。
  try {
    await execCommand(AGY_EXE, ["models"], {
      cwd: AUTH_CWD,
      env: buildSshEnv(),
      timeout: PROBE_TIMEOUT_MS,
      shell: false,
    });
    return {
      ok: false,
      message: "自动登出未生效，请重试；若持续失败可在终端设置 SSH_CONNECTION=paseo 后运行 agy → /logout → /exit。",
    };
  } catch (error) {
    if (isSignInRequiredError(error)) {
      cachedMaskedSshAccount = null;
      void refreshDesktopDashboard().catch(() => {});
      return {
        ok: true,
        alreadyLoggedOut: evt?.event === "already_logged_out",
        message: "已通过官方 CLI 退出当前 SSH 账号。",
      };
    }
    return {
      ok: false,
      message: "登出后校验状态超时，请点击「刷新状态」确认。",
    };
  }
}

export async function logoutOfficialSession(): Promise<RpcOutput<typeof logoutRpc>> {
  if (logoutInFlight) {
    return logoutInFlight;
  }
  logoutInFlight = runLogoutOfficialSession().finally(() => {
    logoutInFlight = null;
  });
  return logoutInFlight;
}

export async function reloadIdleAgents(
  _input: RpcInput<typeof reloadIdleAgentsRpc>,
  context: PluginHandlerContext,
): Promise<RpcOutput<typeof reloadIdleAgentsRpc>> {
  const [paseoUsesSsh, summary] = await Promise.all([
    readPaseoUsesSsh(),
    reloadIdleAntigravityAgents(context.paseo, false),
  ]);
  if (!paseoUsesSsh && summary.reloadedCount > 0) {
    return {
      ...summary,
      message: `${summary.message}（提示：当前 Paseo 未启用 SSH 通道，重载后仍沿用原环境。）`,
    };
  }
  return summary;
}
