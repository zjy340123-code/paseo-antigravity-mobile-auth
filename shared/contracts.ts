import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const QuotaWindowSchema = z.object({
  key: z.string(),
  label: z.string(),
  usedPct: z.number(),
  resetsAt: z.number(),
  windowSec: z.number().nullable(),
});

export const QuotaAccountSchema = z.object({
  key: z.string(),
  account: z.string(),
  plan: z.string(),
  isActive: z.boolean(),
  source: z.string(),
  fetchedAt: z.number(),
  windows: z.array(QuotaWindowSchema),
});

export const ReloadFailedAgentSchema = z.object({
  id: z.string(),
  title: z.string(),
  error: z.string(),
});

export const ReloadAgentsSummarySchema = z.object({
  ok: z.boolean(),
  reloadedCount: z.number(),
  skippedRunningCount: z.number(),
  failedCount: z.number(),
  reloadedTitles: z.array(z.string()),
  failedItems: z.array(ReloadFailedAgentSchema),
  message: z.string(),
});

export const LoginJobSchema = z.object({
  loginId: z.string(),
  phase: z.enum(["awaiting_code", "submitting", "succeeded", "failed"]),
  authUrl: z.string().optional(),
  expiresAtMs: z.number().optional(),
  account: z.string().nullable().optional(),
  usageLines: z.array(z.string()).optional(),
  reloadSummary: ReloadAgentsSummarySchema.optional(),
  message: z.string(),
  updatedAtMs: z.number(),
});

export const authStatusRpc = defineRpc({
  name: "auth.status",
  input: z.object({
    probeLive: z.boolean().optional(),
  }),
  output: z.object({
    sshLoggedIn: z.boolean(),
    sshAccount: z.string().nullable(),
    sshModelCount: z.number(),
    sshDiagnostic: z.string(),
    paseoUsesSsh: z.boolean(),
    idleAntigravityCount: z.number(),
    errorAntigravityCount: z.number().optional(),
    runningAntigravityCount: z.number(),
    loginJob: LoginJobSchema.nullable(),
    accounts: z.array(QuotaAccountSchema),
    snapshotUpdatedAt: z.number().nullable(),
  }),
});

export const startLoginRpc = defineRpc({
  name: "auth.start",
  input: z.object({}),
  output: z.object({
    state: z.enum(["awaiting_code", "already_logged_in", "error"]),
    loginId: z.string().optional(),
    authUrl: z.string().optional(),
    expiresAtMs: z.number().optional(),
    account: z.string().nullable().optional(),
    usageLines: z.array(z.string()).optional(),
    message: z.string(),
  }),
});

export const submitCodeRpc = defineRpc({
  name: "auth.submit",
  input: z.object({
    loginId: z.string().min(1),
    code: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    pending: z.boolean().optional(),
    loginId: z.string().optional(),
    account: z.string().nullable().optional(),
    usageLines: z.array(z.string()).optional(),
    reloadSummary: ReloadAgentsSummarySchema.optional(),
    message: z.string(),
  }),
});

export const cancelLoginRpc = defineRpc({
  name: "auth.cancel",
  input: z.object({
    loginId: z.string().optional(),
  }),
  output: z.object({
    cancelled: z.boolean(),
  }),
});

export const logoutRpc = defineRpc({
  name: "auth.logout",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    alreadyLoggedOut: z.boolean().optional(),
    message: z.string(),
  }),
});

export const refreshDashboardRpc = defineRpc({
  name: "auth.refresh_dashboard",
  input: z.object({}),
  output: z.object({
    requested: z.boolean(),
    message: z.string(),
  }),
});

export const reloadIdleAgentsRpc = defineRpc({
  name: "auth.reload_idle_agents",
  input: z.object({}),
  output: ReloadAgentsSummarySchema,
});

export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;
export type QuotaAccount = z.infer<typeof QuotaAccountSchema>;
export type ReloadFailedAgent = z.infer<typeof ReloadFailedAgentSchema>;
export type ReloadAgentsSummary = z.infer<typeof ReloadAgentsSummarySchema>;
export type LoginJob = z.infer<typeof LoginJobSchema>;
export type AuthStatusOutput = z.infer<typeof authStatusRpc.output>;
export type StartLoginOutput = z.infer<typeof startLoginRpc.output>;
export type SubmitCodeOutput = z.infer<typeof submitCodeRpc.output>;
export type LogoutOutput = z.infer<typeof logoutRpc.output>;
export type ReloadIdleAgentsOutput = z.infer<typeof reloadIdleAgentsRpc.output>;
