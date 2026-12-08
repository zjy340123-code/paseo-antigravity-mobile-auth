import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractAuthCode,
  extractValidGoogleAuthUrl,
  maskEmail,
  parseUsageJsonOutput,
  parseUsageOutput,
} from "../server/parsers.ts";

describe("maskEmail", () => {
  it("masks long, medium, and short local parts while preserving domain", () => {
    assert.equal(maskEmail("developer123@example.com"), "deve***23@example.com");
    assert.equal(maskEmail("alice88@gmail.com"), "ali***88@gmail.com");
    assert.equal(maskEmail("hello@test.org"), "he***o@test.org");
    assert.equal(maskEmail("ab@x.io"), "a***@x.io");
  });

  it("normalizes whitespace and casing", () => {
    assert.equal(maskEmail("  UserName99@Example.COM "), "user***99@example.com");
  });

  it("returns empty string for invalid addresses", () => {
    assert.equal(maskEmail(""), "");
    assert.equal(maskEmail("not-an-email"), "");
    assert.equal(maskEmail("@example.com"), "");
    assert.equal(maskEmail("user@"), "");
  });
});

describe("extractValidGoogleAuthUrl", () => {
  it("extracts official Google OAuth URLs embedded in terminal output", () => {
    const raw =
      'Please visit: "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz&redirect_uri=https%3A%2F%2Fantigravity.google%2Fcb"';
    assert.equal(
      extractValidGoogleAuthUrl(raw),
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=xyz&redirect_uri=https%3A%2F%2Fantigravity.google%2Fcb",
    );
  });

  it("rejects non-Google or spoofed OAuth URLs", () => {
    assert.equal(
      extractValidGoogleAuthUrl("https://evil.example.com/o/oauth2/auth?client_id=1"),
      null,
    );
    assert.equal(
      extractValidGoogleAuthUrl("http://accounts.google.com/o/oauth2/auth?client_id=1"),
      null,
    );
    assert.equal(
      extractValidGoogleAuthUrl("https://accounts.google.com/signin/v2/identifier"),
      null,
    );
  });
});

describe("extractAuthCode", () => {
  it("extracts code query parameter from callback URLs", () => {
    const url = "https://antigravity.google/auth/callback?state=123&code=4/0AbCdEfGhIj&scope=email";
    assert.equal(extractAuthCode(url), "4/0AbCdEfGhIj");
  });

  it("accepts raw single-line authorization codes", () => {
    assert.equal(extractAuthCode("  4/0AbCdEfGhIj  "), "4/0AbCdEfGhIj");
  });

  it("rejects empty inputs and multiline injections", () => {
    assert.equal(extractAuthCode("   "), null);
    assert.equal(extractAuthCode("abc\ndef"), null);
    assert.equal(extractAuthCode("abc\r\n/logout"), null);
  });
});

describe("parseUsageOutput", () => {
  it("parses tab-separated usage output and skips Fetching lines", () => {
    const sample = [
      "Fetching usage...",
      "Gemini 2.5 Pro\t5 hour\t82.4%",
      "Claude Sonnet\tWeekly\t40%",
    ].join("\n");
    assert.deepEqual(parseUsageOutput(sample), [
      "Gemini · 5 小时：剩余 82%（已用 18%）",
      "Claude/GPT · 每周：剩余 40%（已用 60%）",
    ]);
  });
});

describe("parseUsageJsonOutput", () => {
  it("parses structured agy usage --json output", () => {
    const payload = JSON.stringify({
      status: "SUCCESS",
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { window: "5h", remaining_fraction: 0.75 },
                { window: "weekly", remaining_fraction: 0.9 },
              ],
            },
            {
              name: "Claude / GPT",
              buckets: [{ name: "daily", remaining_fraction: 0.5 }],
            },
          ],
        },
      },
    });
    assert.deepEqual(parseUsageJsonOutput(payload), [
      "Gemini · 5 小时：剩余 75%（已用 25%）",
      "Gemini · 每周：剩余 90%（已用 10%）",
      "Claude/GPT · 每天：剩余 50%（已用 50%）",
    ]);
  });

  it("returns empty array for failed status or malformed payloads", () => {
    assert.deepEqual(parseUsageJsonOutput('{"status":"ERROR"}'), []);
    assert.deepEqual(parseUsageJsonOutput("not-json"), []);
  });
});
