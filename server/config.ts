import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface LocalPluginConfig {
  agyExe?: string;
  agyTempDir?: string;
  authCwd?: string;
  pythonExe?: string;
  ptyHelperScript?: string;
  snapshotPath?: string;
  desktopPortPath?: string;
  cliLogDir?: string;
  paseoConfigPath?: string;
}

export interface RuntimeConfig {
  pluginRoot: string;
  agyExe: string;
  agyTempDir: string;
  authCwd: string;
  pythonExe: string;
  ptyHelperScript: string;
  snapshotPath: string | null;
  desktopPortPath: string | null;
  cliLogDir: string;
  paseoConfigPath: string;
}

const PLUGIN_ID = "antigravity-mobile-auth";
const HELPER_REL_PATH = join("server", "pty_login_helper.py");

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readJsonObjectSync(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 忽略配置文件缺失或解析异常，交由上层回退默认策略
  }
  return null;
}

function findInPath(candidates: string[]): string | undefined {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  if (!pathEnv) return undefined;
  for (const dir of pathEnv.split(delimiter)) {
    const cleanDir = dir.trim().replace(/^"|"$/g, "");
    if (!cleanDir) continue;
    for (const candidate of candidates) {
      const fullPath = join(cleanDir, candidate);
      if (existsSync(fullPath)) {
        return fullPath;
      }
    }
  }
  return undefined;
}

function readPaseoConfigPluginDir(paseoConfigPath: string): string | undefined {
  const parsed = readJsonObjectSync(paseoConfigPath);
  const plugins = parsed?.plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return undefined;
  const entry = (plugins as Record<string, unknown>)[PLUGIN_ID];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  return nonEmpty((entry as Record<string, unknown>).path);
}

function resolvePluginRoot(paseoConfigPath: string): string {
  const candidates: string[] = [];

  const envRoot = nonEmpty(process.env.AGY_MOBILE_AUTH_PLUGIN_DIR);
  if (envRoot) candidates.push(resolve(envRoot));

  try {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    candidates.push(resolve(moduleDir, ".."));
    candidates.push(resolve(moduleDir));
  } catch {
    // 忽略非 file:// 模块上下文
  }

  candidates.push(resolve(process.cwd()));

  const fromPaseoConfig = readPaseoConfigPluginDir(paseoConfigPath);
  if (fromPaseoConfig) candidates.push(resolve(fromPaseoConfig));

  for (const dir of candidates) {
    if (existsSync(join(dir, HELPER_REL_PATH))) {
      return dir;
    }
  }

  return candidates[0] ?? process.cwd();
}

function detectDefaultAgyExe(): string {
  const fromPath = findInPath(["agy.exe", "agy"]);
  if (fromPath) return fromPath;

  const localAppData = nonEmpty(process.env.LOCALAPPDATA);
  if (localAppData) {
    const commonCandidate = join(localAppData, "Programs", "Antigravity CLI", "app", "agy.exe");
    if (existsSync(commonCandidate)) return commonCandidate;
  }

  return "agy";
}

function detectDefaultPythonExe(): string {
  const fromPath = findInPath(["python.exe", "python3.exe", "python"]);
  if (fromPath) return fromPath;
  return "python";
}

export interface ResolveConfigOptions {
  env?: NodeJS.ProcessEnv;
  pluginRoot?: string;
}

let cachedConfig: RuntimeConfig | null = null;

/**
 * 解析插件运行时路径配置（支持传入自定义 env / pluginRoot 便于单测）。
 * 优先级：环境变量 > 插件目录 `local.config.json`（可选，不入库）> 自动探测 / 跨平台默认值。
 */
export function resolveRuntimeConfig(options: ResolveConfigOptions = {}): RuntimeConfig {
  const env = options.env ?? process.env;
  const defaultPaseoConfig = join(homedir(), ".paseo", "config.json");
  const envPaseoConfig = nonEmpty(env.AGY_MOBILE_AUTH_PASEO_CONFIG);
  const pluginRoot =
    options.pluginRoot ? resolve(options.pluginRoot) : resolvePluginRoot(envPaseoConfig ?? defaultPaseoConfig);

  const configPath = nonEmpty(env.AGY_MOBILE_AUTH_CONFIG) ?? join(pluginRoot, "local.config.json");
  const parsedLocal = readJsonObjectSync(configPath);
  const local: LocalPluginConfig = parsedLocal
    ? {
        agyExe: nonEmpty(parsedLocal.agyExe),
        agyTempDir: nonEmpty(parsedLocal.agyTempDir),
        authCwd: nonEmpty(parsedLocal.authCwd),
        pythonExe: nonEmpty(parsedLocal.pythonExe),
        ptyHelperScript: nonEmpty(parsedLocal.ptyHelperScript),
        snapshotPath: nonEmpty(parsedLocal.snapshotPath),
        desktopPortPath: nonEmpty(parsedLocal.desktopPortPath),
        cliLogDir: nonEmpty(parsedLocal.cliLogDir),
        paseoConfigPath: nonEmpty(parsedLocal.paseoConfigPath),
      }
    : {};

  const paseoConfigPath = envPaseoConfig ?? local.paseoConfigPath ?? defaultPaseoConfig;
  const agyTempDir =
    nonEmpty(env.AGY_MOBILE_AUTH_TEMP_DIR) ??
    local.agyTempDir ??
    join(tmpdir(), PLUGIN_ID);
  const authCwd =
    nonEmpty(env.AGY_MOBILE_AUTH_CWD) ??
    local.authCwd ??
    join(agyTempDir, "agy-mobile-auth-cwd");
  const agyExe =
    nonEmpty(env.AGY_MOBILE_AUTH_AGY_EXE) ??
    nonEmpty(env.AGY_EXE) ??
    local.agyExe ??
    detectDefaultAgyExe();
  const pythonExe =
    nonEmpty(env.AGY_MOBILE_AUTH_PYTHON_EXE) ??
    local.pythonExe ??
    detectDefaultPythonExe();
  const ptyHelperScript =
    nonEmpty(env.AGY_MOBILE_AUTH_PTY_HELPER) ??
    local.ptyHelperScript ??
    join(pluginRoot, HELPER_REL_PATH);
  const snapshotPath =
    nonEmpty(env.AGY_MOBILE_AUTH_SNAPSHOT_PATH) ?? local.snapshotPath ?? null;
  const desktopPortPath =
    nonEmpty(env.AGY_MOBILE_AUTH_DESKTOP_PORT_PATH) ?? local.desktopPortPath ?? null;
  const cliLogDir =
    nonEmpty(env.AGY_MOBILE_AUTH_CLI_LOG_DIR) ??
    local.cliLogDir ??
    join(homedir(), ".gemini", "antigravity-cli", "log");

  return {
    pluginRoot,
    agyExe,
    agyTempDir,
    authCwd,
    pythonExe,
    ptyHelperScript,
    snapshotPath,
    desktopPortPath,
    cliLogDir,
    paseoConfigPath,
  };
}

/**
 * 获取当前进程缓存的插件运行时路径配置。
 */
export function getRuntimeConfig(): RuntimeConfig {
  if (cachedConfig) return cachedConfig;
  cachedConfig = resolveRuntimeConfig();
  return cachedConfig;
}
