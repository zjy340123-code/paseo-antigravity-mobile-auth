import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveRuntimeConfig } from "../server/config.ts";

describe("resolveRuntimeConfig", () => {
  it("applies precedence: env > local.config.json > defaults", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "agy-mobile-auth-test-"));
    try {
      const localCfg = {
        agyExe: join(tempRoot, "local-agy.exe"),
        pythonExe: join(tempRoot, "local-python.exe"),
        agyTempDir: join(tempRoot, "local-temp"),
        snapshotPath: join(tempRoot, "snapshot.json"),
      };
      writeFileSync(join(tempRoot, "local.config.json"), JSON.stringify(localCfg), "utf8");

      const envOverrideAgy = join(tempRoot, "env-agy.exe");
      const cfg = resolveRuntimeConfig({
        pluginRoot: tempRoot,
        env: {
          AGY_MOBILE_AUTH_AGY_EXE: envOverrideAgy,
        },
      });

      assert.equal(cfg.pluginRoot, tempRoot);
      assert.equal(cfg.agyExe, envOverrideAgy);
      assert.equal(cfg.pythonExe, localCfg.pythonExe);
      assert.equal(cfg.agyTempDir, localCfg.agyTempDir);
      assert.equal(cfg.authCwd, join(localCfg.agyTempDir, "agy-mobile-auth-cwd"));
      assert.equal(cfg.snapshotPath, localCfg.snapshotPath);
      assert.equal(cfg.desktopPortPath, null);
      assert.equal(cfg.ptyHelperScript, join(tempRoot, "server", "pty_login_helper.py"));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("gracefully disables optional dashboard integrations when unconfigured", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "agy-mobile-auth-empty-"));
    try {
      const cfg = resolveRuntimeConfig({
        pluginRoot: tempRoot,
        env: {},
      });
      assert.equal(cfg.snapshotPath, null);
      assert.equal(cfg.desktopPortPath, null);
      assert.ok(cfg.agyTempDir.endsWith("antigravity-mobile-auth"));
      assert.ok(cfg.authCwd.endsWith("agy-mobile-auth-cwd"));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
