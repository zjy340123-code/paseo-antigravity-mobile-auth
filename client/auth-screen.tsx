import { type PluginScreenProps, openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  type LoginJob,
  type QuotaAccount,
  type ReloadAgentsSummary,
  authStatusRpc,
  cancelLoginRpc,
  logoutRpc,
  refreshDashboardRpc,
  reloadIdleAgentsRpc,
  startLoginRpc,
  submitCodeRpc,
} from "../shared/contracts";

interface FeedbackBanner {
  tone: "success" | "warning" | "danger";
  title: string;
  lines: string[];
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatCountdown(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  if (safe >= 60) {
    return `${Math.floor(safe / 60)}分${pad2(safe % 60)}秒`;
  }
  return `${safe}秒`;
}

/** 将 Unix 秒级时间戳固定按北京时间 (UTC+8) 格式化为 MM-DD HH:mm 与剩余倒计时。 */
function formatBeijingReset(epochSec: number, nowMs: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return "尚未触发重置计时";
  const shifted = new Date(epochSec * 1000 + 8 * 3600 * 1000);
  const abs = `${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())} ${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`;
  const diffSec = Math.floor(epochSec - nowMs / 1000);
  if (diffSec <= 0) return `${abs} · 已刷新`;
  if (diffSec >= 86400) {
    const days = Math.floor(diffSec / 86400);
    const hours = Math.floor((diffSec % 86400) / 3600);
    return `${abs} · 还剩 ${days}天${hours > 0 ? `${hours}小时` : ""}`;
  }
  if (diffSec >= 3600) {
    const hours = Math.floor(diffSec / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    return `${abs} · 还剩 ${hours}小时${mins > 0 ? `${mins}分` : ""}`;
  }
  const mins = Math.max(1, Math.floor(diffSec / 60));
  return `${abs} · 还剩 ${mins}分钟`;
}

function AccountQuotaCard({
  account,
  nowMs,
  theme,
}: {
  account: QuotaAccount;
  nowMs: number;
  theme: PluginScreenProps["theme"];
}) {
  return (
    <View
      style={[
        styles.innerCard,
        {
          backgroundColor: theme.colors.surface2,
          borderColor: account.isActive ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      <View style={styles.rowBetween}>
        <Text style={[styles.accountTitle, { color: theme.colors.foreground }]} numberOfLines={1}>
          {account.account}
        </Text>
        <View style={styles.badgeRow}>
          {account.plan ? (
            <View
              style={[
                styles.badge,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                {account.plan}
              </Text>
            </View>
          ) : null}
          {account.isActive ? (
            <View
              style={[
                styles.badge,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Text style={[styles.badgeText, { color: theme.colors.accentForeground }]}>
                看板当前
              </Text>
            </View>
          ) : null}
        </View>
      </View>

      {account.windows.length === 0 ? (
        <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
          暂无额度窗口数据
        </Text>
      ) : (
        <View style={styles.windowList}>
          {account.windows.map((win) => {
            const used = Math.max(0, Math.min(100, Math.round(win.usedPct)));
            const remaining = Math.max(0, 100 - used);
            const barColor =
              used >= 90
                ? theme.colors.statusDanger
                : used >= 70
                  ? theme.colors.statusWarning
                  : theme.colors.statusSuccess;
            return (
              <View key={win.key} style={styles.windowItem}>
                <View style={styles.rowBetween}>
                  <Text style={[styles.windowLabel, { color: theme.colors.foreground }]}>
                    {win.label}
                  </Text>
                  <Text style={[styles.windowPct, { color: barColor }]}>
                    剩余 {remaining}%（已用 {used}%）
                  </Text>
                </View>
                <View style={[styles.barTrack, { backgroundColor: theme.colors.surface1 }]}>
                  <View
                    style={[
                      styles.barFill,
                      { width: `${used}%`, backgroundColor: barColor },
                    ]}
                  />
                </View>
                <Text style={[styles.resetText, { color: theme.colors.foregroundMuted }]}>
                  {formatBeijingReset(win.resetsAt, nowMs)}
                </Text>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

export function AuthScreen({ theme, host, layout }: PluginScreenProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const getStatus = useRpc(authStatusRpc);
  const startLogin = useRpc(startLoginRpc);
  const submitCode = useRpc(submitCodeRpc);
  const cancelLogin = useRpc(cancelLoginRpc);
  const logoutSession = useRpc(logoutRpc);
  const refreshDashboard = useRpc(refreshDashboardRpc);
  const reloadIdleAgents = useRpc(reloadIdleAgentsRpc);

  const [jobOverride, setJobOverride] = useState<LoginJob | null | undefined>(undefined);
  const [codeInput, setCodeInput] = useState("");
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);
  const [reloadFeedback, setReloadFeedback] = useState<ReloadAgentsSummary | null>(null);
  const [confirmMode, setConfirmMode] = useState<null | "switch" | "logout">(null);
  const [switchStepLabel, setSwitchStepLabel] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const handledTerminalKeyRef = useRef<string | null>(null);

  const queryKey = useMemo(() => ["antigravity-mobile-auth", "status", host.id], [host.id]);
  const isLocallySubmitting = jobOverride?.phase === "submitting";
  const isLocallyAwaiting =
    jobOverride?.phase === "awaiting_code" &&
    (!jobOverride.expiresAtMs || nowMs < jobOverride.expiresAtMs);

  const statusQuery = useQuery({
    queryKey,
    queryFn: () => getStatus({ probeLive: !(isLocallySubmitting || isLocallyAwaiting || Boolean(switchStepLabel)) }),
    staleTime: 15_000,
    refetchInterval: (query) => {
      const serverPhase = query.state.data?.loginJob?.phase;
      return isLocallySubmitting || serverPhase === "submitting" ? 1500 : false;
    },
  });

  const activeJob = useMemo(() => {
    const candidate = jobOverride !== undefined ? jobOverride : (statusQuery.data?.loginJob ?? null);
    if (!candidate) return null;
    if (candidate.phase === "awaiting_code") {
      if (candidate.expiresAtMs && nowMs >= candidate.expiresAtMs) return null;
      return candidate;
    }
    if (candidate.phase === "submitting") {
      return candidate;
    }
    return null;
  }, [jobOverride, statusQuery.data?.loginJob, nowMs]);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // 处理 awaiting_code 本地 5 分钟到期
  useEffect(() => {
    if (
      jobOverride?.phase === "awaiting_code" &&
      jobOverride.expiresAtMs &&
      nowMs >= jobOverride.expiresAtMs
    ) {
      setJobOverride(null);
      setFeedback({
        tone: "warning",
        title: "登录链接已超过 5 分钟有效期",
        lines: ["请点击下方按钮重新获取新的官方 Google 登录链接。"],
      });
      void queryClient.invalidateQueries({ queryKey });
    }
  }, [jobOverride, nowMs, queryClient, queryKey]);

  // 监听后台异步轮询落地的 succeeded / failed 结果
  useEffect(() => {
    const job = statusQuery.data?.loginJob;
    if (!job || (job.phase !== "succeeded" && job.phase !== "failed")) return;
    const terminalKey = `${job.loginId}:${job.phase}`;
    if (handledTerminalKeyRef.current === terminalKey) return;
    handledTerminalKeyRef.current = terminalKey;
    setJobOverride(null);

    if (job.phase === "succeeded") {
      setCodeInput("");
      if (job.reloadSummary) {
        setReloadFeedback(job.reloadSummary);
      }
      const reloadHint = job.reloadSummary?.message
        ? job.reloadSummary.message
        : statusQuery.data?.paseoUsesSsh
          ? "切号成功后会自动重载空闲 Antigravity 旧对话；已休眠对话发消息时自动切新号，运行中对话会自动跳过。"
          : "当前处于阶段 1 试跑模式：SSH 通道已完成官方登录，待你确认切流后 Paseo 新会话即会使用该账号。";
      const failedHints =
        job.reloadSummary?.failedItems.map((item) => `重载失败（${item.title}）：${item.error}`) ?? [];
      setFeedback({
        tone: "success",
        title: job.account ? `登录成功：${job.account}` : "官方 OAuth 登录成功",
        lines: [
          ...(job.usageLines?.length ? job.usageLines : [job.message]),
          reloadHint,
          ...failedHints,
        ],
      });
      void getStatus({ probeLive: true }).then((fresh) => {
        queryClient.setQueryData(queryKey, fresh);
      });
    } else {
      setFeedback({
        tone: "danger",
        title: "授权码校验失败",
        lines: [job.message],
      });
    }
  }, [statusQuery.data?.loginJob, statusQuery.data?.paseoUsesSsh, getStatus, queryClient, queryKey]);

  const startMutation = useMutation({
    mutationFn: () => startLogin({}),
    onSuccess: (res) => {
      handledTerminalKeyRef.current = null;
      if (res.state === "awaiting_code" && res.loginId && res.authUrl && res.expiresAtMs) {
        setJobOverride({
          loginId: res.loginId,
          phase: "awaiting_code",
          authUrl: res.authUrl,
          expiresAtMs: res.expiresAtMs,
          message: res.message,
          updatedAtMs: Date.now(),
        });
        setCodeInput("");
        setFeedback(null);
        setReloadFeedback(null);
        return;
      }
      setJobOverride(null);
      if (res.state === "already_logged_in") {
        setFeedback({
          tone: "warning",
          title: res.account ? `SSH 通道已登录：${res.account}` : "SSH 通道当前已登录",
          lines: [
            res.message,
            ...(res.usageLines?.length ? ["当前账号实时额度：", ...res.usageLines] : []),
          ],
        });
      } else {
        setFeedback({
          tone: "danger",
          title: "未能获取登录链接",
          lines: [res.message],
        });
      }
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => {
      setFeedback({
        tone: "danger",
        title: "启动登录流程出错",
        lines: [err instanceof Error ? err.message : "请检查守护进程与 CLI 状态"],
      });
    },
  });

  const submitMutation = useMutation({
    mutationFn: (vars: { loginId: string; code: string }) => submitCode(vars),
    onSuccess: (res, vars) => {
      if (res.pending) {
        setJobOverride({
          loginId: res.loginId ?? vars.loginId,
          phase: "submitting",
          message: res.message,
          updatedAtMs: Date.now(),
        });
        setFeedback(null);
        void queryClient.invalidateQueries({ queryKey });
        return;
      }

      if (res.loginId) {
        handledTerminalKeyRef.current = `${res.loginId}:${res.ok ? "succeeded" : "failed"}`;
      }
      setJobOverride(null);

      if (res.ok) {
        setCodeInput("");
        if (res.reloadSummary) {
          setReloadFeedback(res.reloadSummary);
        }
        const reloadHint = res.reloadSummary?.message
          ? res.reloadSummary.message
          : statusQuery.data?.paseoUsesSsh
            ? "切号成功后会自动重载空闲 Antigravity 旧对话；已休眠对话发消息时自动切新号，运行中对话会自动跳过。"
            : "当前处于阶段 1 试跑模式：SSH 通道已完成官方登录，待你确认切流后 Paseo 新会话即会使用该账号。";
        const failedHints =
          res.reloadSummary?.failedItems.map((item) => `重载失败（${item.title}）：${item.error}`) ?? [];
        setFeedback({
          tone: "success",
          title: res.account ? `登录成功：${res.account}` : "官方 OAuth 登录成功",
          lines: [
            ...(res.usageLines?.length ? res.usageLines : [res.message]),
            reloadHint,
            ...failedHints,
          ],
        });
        void getStatus({ probeLive: true }).then((fresh) => {
          queryClient.setQueryData(queryKey, fresh);
        });
      } else {
        setFeedback({
          tone: "danger",
          title: "授权码提交失败",
          lines: [res.message],
        });
      }
    },
    onError: (err) => {
      setJobOverride(null);
      setFeedback({
        tone: "danger",
        title: "提交授权码失败",
        lines: [err instanceof Error ? err.message : "请重新获取登录链接后再试"],
      });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (loginId?: string) => cancelLogin({ loginId }),
    onSuccess: () => {
      setJobOverride(null);
      setCodeInput("");
      toast.show("已取消当前登录等待", { variant: "info" });
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  const logoutOnlyMutation = useMutation({
    mutationFn: () => logoutSession({}),
    onMutate: () => {
      setFeedback(null);
      setReloadFeedback(null);
    },
    onSuccess: async (res) => {
      setConfirmMode(null);
      try {
        const fresh = await getStatus({ probeLive: true });
        queryClient.setQueryData(queryKey, fresh);
      } catch {
        void queryClient.invalidateQueries({ queryKey });
      }
      setFeedback({
        tone: res.ok ? "success" : "danger",
        title: res.ok ? "已退出当前 SSH 账号" : "退出当前账号失败",
        lines: [res.message],
      });
    },
    onError: (err) => {
      setConfirmMode(null);
      setFeedback({
        tone: "danger",
        title: "退出登录流程出错",
        lines: [err instanceof Error ? err.message : "请检查守护进程与 CLI 状态"],
      });
    },
  });

  const switchAccountMutation = useMutation({
    mutationFn: async () => {
      setFeedback(null);
      setReloadFeedback(null);
      setSwitchStepLabel("步骤 1/2：正在通过官方 CLI 退出当前账号…");
      const lo = await logoutSession({});
      if (!lo.ok) {
        return { stage: "logout_failed" as const, logoutRes: lo };
      }
      setSwitchStepLabel("步骤 2/2：已退出旧号，正在获取新的官方登录链接…");
      const startRes = await startLogin({});
      return { stage: "started" as const, startRes };
    },
    onSuccess: async (result) => {
      handledTerminalKeyRef.current = null;
      if (result.stage === "logout_failed") {
        try {
          const fresh = await getStatus({ probeLive: true });
          queryClient.setQueryData(queryKey, fresh);
        } catch {
          void queryClient.invalidateQueries({ queryKey });
        }
        setFeedback({
          tone: "danger",
          title: "未能退出当前账号",
          lines: [
            result.logoutRes.message,
            "若多次重试仍失败，可临时在 Paseo Terminal 依次执行 agy-ssh → /logout → /exit。",
          ],
        });
        return;
      }
      const res = result.startRes;
      if (res.state === "awaiting_code" && res.loginId && res.authUrl && res.expiresAtMs) {
        setJobOverride({
          loginId: res.loginId,
          phase: "awaiting_code",
          authUrl: res.authUrl,
          expiresAtMs: res.expiresAtMs,
          message: res.message,
          updatedAtMs: Date.now(),
        });
        setCodeInput("");
        setFeedback(null);
        return;
      }
      setJobOverride(null);
      try {
        const fresh = await getStatus({ probeLive: true });
        queryClient.setQueryData(queryKey, fresh);
      } catch {
        void queryClient.invalidateQueries({ queryKey });
      }
      setFeedback({
        tone: res.state === "already_logged_in" ? "warning" : "danger",
        title:
          res.state === "already_logged_in"
            ? "旧账号仍处于登录态"
            : "已退出旧号，但未能获取新登录链接",
        lines: [
          res.message,
          ...(res.usageLines?.length ? ["当前账号实时额度：", ...res.usageLines] : []),
        ],
      });
    },
    onError: (err) => {
      setFeedback({
        tone: "danger",
        title: "一键切换账号出错",
        lines: [err instanceof Error ? err.message : "请检查守护进程与 CLI 状态"],
      });
    },
    onSettled: () => {
      setSwitchStepLabel(null);
      setConfirmMode(null);
    },
  });

  const refreshDashMutation = useMutation({
    mutationFn: () => refreshDashboard({}),
    onSuccess: (res) => {
      toast.show(res.message, { variant: res.requested ? "success" : "warning" });
      if (res.requested) {
        setTimeout(() => {
          void queryClient.invalidateQueries({ queryKey });
        }, 3500);
      }
    },
    onError: () => {
      toast.error("请求刷新桌面看板失败");
    },
  });

  const reloadAgentsMutation = useMutation({
    mutationFn: () => reloadIdleAgents({}),
    onSuccess: (res) => {
      setReloadFeedback(res);
      toast.show(res.message, { variant: res.ok ? "success" : "warning" });
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => {
      const message = err instanceof Error ? err.message : "重载空闲旧对话失败，请稍后重试";
      setReloadFeedback({
        ok: false,
        reloadedCount: 0,
        skippedRunningCount: 0,
        failedCount: 1,
        reloadedTitles: [],
        failedItems: [],
        message,
      });
      toast.error(message);
    },
  });

  const handleForceRefreshStatus = async () => {
    try {
      const fresh = await getStatus({ probeLive: true });
      queryClient.setQueryData(queryKey, fresh);
      toast.show("状态已刷新", { variant: "info" });
    } catch {
      toast.error("刷新状态失败");
    }
  };

  const handleCopy = async (text: string, label: string) => {
    try {
      await copyText(text);
      toast.show(`已复制${label}`, { variant: "success" });
    } catch {
      toast.error(`复制${label}失败，请长按文本手动复制`);
    }
  };

  const handleOpenGoogleAuth = async (url: string) => {
    if (!url.startsWith("https://accounts.google.com/")) {
      toast.error("链接校验失败，已阻止跳转");
      return;
    }
    try {
      await openExternalUrl(url);
    } catch {
      toast.error("未能自动拉起浏览器，请点击“复制登录链接”到手机浏览器打开");
    }
  };

  const padding = layout.compact ? 14 : 24;
  const data = statusQuery.data;
  const isSwitchBusy =
    switchAccountMutation.isPending || logoutOnlyMutation.isPending || startMutation.isPending;
  const isReloadBusy = reloadAgentsMutation.isPending;
  const idleAntigravityCount = data?.idleAntigravityCount ?? 0;
  const errorAntigravityCount = data?.errorAntigravityCount ?? 0;
  const reloadableAntigravityCount = idleAntigravityCount + errorAntigravityCount;
  const runningAntigravityCount = data?.runningAntigravityCount ?? 0;

  useEffect(() => {
    if (!data?.sshLoggedIn || activeJob) {
      setConfirmMode(null);
    }
  }, [data?.sshLoggedIn, activeJob]);
  const remainingSec =
    activeJob?.phase === "awaiting_code" && activeJob.expiresAtMs
      ? Math.max(0, Math.ceil((activeJob.expiresAtMs - nowMs) / 1000))
      : 0;

  return (
    <ScrollView
      style={[styles.root, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={[styles.content, { padding }]}
      keyboardShouldPersistTaps="handled"
    >
      {/* 阶段状态提示条 */}
      <View
        style={[
          styles.banner,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
            borderLeftColor: data?.paseoUsesSsh
              ? theme.colors.statusSuccess
              : theme.colors.statusWarning,
          },
        ]}
      >
        <Text style={[styles.bannerTitle, { color: theme.colors.foreground }]}>
          {data?.paseoUsesSsh
            ? "正式模式（Paseo 已对接 SSH 通道）"
            : "阶段 1 试跑模式（零影响隔离）"}
        </Text>
        <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
          {data?.paseoUsesSsh
            ? "切号成功后会自动重载空闲 Antigravity 旧对话；已休眠对话下次发消息自动切新号，运行中对话不会被中断。"
            : "当前仅测试独立 SSH 登录态，不会修改 Paseo 现有 Antigravity 配置，也不会影响 Windows 桌面端凭据。"}
        </Text>
      </View>

      {/* 当前 SSH 通道状态 */}
      <View
        style={[
          styles.card,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <View style={styles.rowBetween}>
          <View style={styles.titleWithIcon}>
            <Icon
              name={data?.sshLoggedIn ? "ShieldCheck" : "AlertTriangle"}
              size={18}
              color={
                data?.sshLoggedIn ? theme.colors.statusSuccess : theme.colors.statusWarning
              }
            />
            <Text style={[styles.cardTitle, { color: theme.colors.foreground }]}>
              SSH 通道状态
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新 SSH 状态"
            disabled={statusQuery.isFetching}
            onPress={() => void handleForceRefreshStatus()}
            style={[
              styles.smallBtn,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
                opacity: statusQuery.isFetching ? 0.6 : 1,
              },
            ]}
          >
            <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
            <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>
              {statusQuery.isFetching ? "检测中…" : "刷新状态"}
            </Text>
          </Pressable>
        </View>

        {statusQuery.isLoading ? (
          <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
            正在检测本机 agy SSH 登录态…
          </Text>
        ) : statusQuery.isError ? (
          <Text style={[styles.bodyText, { color: theme.colors.statusDanger }]}>
            状态查询失败，请检查守护进程连接。
          </Text>
        ) : (
          <View style={styles.statusBody}>
            <Text style={[styles.statusHeadline, { color: theme.colors.foreground }]}>
              {data?.sshLoggedIn
                ? `已登录：${data.sshAccount ?? "SSH 通道账号"}`
                : "当前未登录"}
            </Text>
            <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
              {data?.sshDiagnostic}
            </Text>
          </View>
        )}
      </View>

      {/* 官方 OAuth 登录 / 切号主卡片 */}
      <View
        style={[
          styles.card,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <Text style={[styles.cardTitle, { color: theme.colors.foreground }]}>
          官方 OAuth 手机端登录
        </Text>

        {activeJob?.phase === "submitting" ? (
          <View style={styles.sectionGap}>
            <View
              style={[
                styles.countdownBox,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.accent,
                },
              ]}
            >
              <Text style={[styles.countdownText, { color: theme.colors.foreground }]}>
                正在等待 Google 校验授权码并拉取最新额度…
              </Text>
            </View>
            <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
              网络较慢时交换令牌与刷新额度可能需要数秒，页面正在自动更新结果，无需重复提交。
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="取消当前校验"
              disabled={cancelMutation.isPending}
              onPress={() => cancelMutation.mutate(activeJob.loginId)}
              style={[
                styles.secondaryBtn,
                { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="X" size={15} color={theme.colors.foreground} />
              <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                取消等待
              </Text>
            </Pressable>
          </View>
        ) : activeJob?.phase === "awaiting_code" && activeJob.authUrl ? (
          <View style={styles.sectionGap}>
            <View
              style={[
                styles.countdownBox,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor:
                    remainingSec <= 30 ? theme.colors.statusDanger : theme.colors.statusWarning,
                },
              ]}
            >
              <Text
                style={[
                  styles.countdownText,
                  {
                    color:
                      remainingSec <= 30 ? theme.colors.statusDanger : theme.colors.statusWarning,
                  },
                ]}
              >
                请在 5 分钟内完成授权并提交（剩余 {formatCountdown(remainingSec)}）
              </Text>
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开 Google 账号页"
              onPress={() => void handleOpenGoogleAuth(activeJob.authUrl!)}
              style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
            >
              <Icon name="ExternalLink" size={16} color={theme.colors.accentForeground} />
              <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                1. 打开 Google 账号页选号
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制登录链接"
              onPress={() => void handleCopy(activeJob.authUrl!, "官方登录链接")}
              style={[
                styles.secondaryBtn,
                { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Copy" size={15} color={theme.colors.foreground} />
              <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                复制登录链接（备用）
              </Text>
            </Pressable>

            <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
              在手机浏览器点选目标 Pro 账号确认后，复制页面显示的授权码粘贴到下方：
            </Text>

            <TextInput
              value={codeInput}
              onChangeText={setCodeInput}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="2. 粘贴 antigravity.google 页面显示的授权码"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  backgroundColor: theme.colors.surface2,
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                },
              ]}
            />

            <View style={styles.actionRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="提交授权码完成登录"
                disabled={submitMutation.isPending || !codeInput.trim()}
                onPress={() =>
                  submitMutation.mutate({
                    loginId: activeJob.loginId,
                    code: codeInput,
                  })
                }
                style={[
                  styles.primaryBtn,
                  styles.flexOne,
                  {
                    backgroundColor: theme.colors.accent,
                    opacity: submitMutation.isPending || !codeInput.trim() ? 0.55 : 1,
                  },
                ]}
              >
                <Icon name="Check" size={16} color={theme.colors.accentForeground} />
                <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                  {submitMutation.isPending ? "正在提交…" : "3. 提交授权码"}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="取消当前登录"
                disabled={cancelMutation.isPending || submitMutation.isPending}
                onPress={() => cancelMutation.mutate(activeJob.loginId)}
                style={[
                  styles.secondaryBtn,
                  { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="X" size={15} color={theme.colors.foreground} />
                <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                  取消
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={styles.sectionGap}>
            {data?.sshLoggedIn ? (
              switchStepLabel || logoutOnlyMutation.isPending ? (
                <View style={styles.sectionGap}>
                  <View
                    style={[
                      styles.countdownBox,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.accent,
                      },
                    ]}
                  >
                    <Text style={[styles.countdownText, { color: theme.colors.foreground }]}>
                      {switchStepLabel ?? "正在通过官方 CLI 退出当前 SSH 账号…"}
                    </Text>
                  </View>
                  <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
                    正在与官方 CLI 交互并核对状态，不影响 Windows 桌面端凭据，请稍候…
                  </Text>
                </View>
              ) : confirmMode ? (
                <View
                  style={[
                    styles.guideBox,
                    {
                      backgroundColor: theme.colors.surface2,
                      borderColor: theme.colors.statusWarning,
                    },
                  ]}
                >
                  <View style={styles.titleWithIcon}>
                    <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
                    <Text style={[styles.guideTitle, { color: theme.colors.foreground }]}>
                      {confirmMode === "switch" ? "确认一键切换账号？" : "确认退出当前 SSH 账号？"}
                    </Text>
                  </View>
                  <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
                    当前 SSH 通道账号：{data.sshAccount ?? "已登录账号"}
                  </Text>
                  <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
                    将通过官方 CLI 执行 /logout 退出 SSH 通道，不影响 Windows 桌面端凭据。
                  </Text>
                  <View style={styles.actionRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        confirmMode === "switch" ? "确认退出并获取新链接" : "确认退出"
                      }
                      disabled={isSwitchBusy}
                      onPress={() => {
                        if (confirmMode === "switch") {
                          switchAccountMutation.mutate();
                        } else {
                          logoutOnlyMutation.mutate();
                        }
                      }}
                      style={[
                        styles.primaryBtn,
                        styles.flexOne,
                        {
                          backgroundColor: theme.colors.accent,
                          opacity: isSwitchBusy ? 0.65 : 1,
                        },
                      ]}
                    >
                      <Icon name="Check" size={16} color={theme.colors.accentForeground} />
                      <Text
                        style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}
                      >
                        {confirmMode === "switch" ? "确认退出并获取新链接" : "确认退出"}
                      </Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="取消操作"
                      disabled={isSwitchBusy}
                      onPress={() => setConfirmMode(null)}
                      style={[
                        styles.secondaryBtn,
                        {
                          backgroundColor: theme.colors.surface1,
                          borderColor: theme.colors.border,
                          opacity: isSwitchBusy ? 0.65 : 1,
                        },
                      ]}
                    >
                      <Icon name="X" size={15} color={theme.colors.foreground} />
                      <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                        取消
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                <View style={styles.sectionGap}>
                  <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
                    自动通过官方 CLI 登出当前 SSH 通道并拉取新登录链接，无需终端手输，也不影响 Windows 桌面端凭据。
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="一键切换账号"
                    disabled={isSwitchBusy}
                    onPress={() => setConfirmMode("switch")}
                    style={[
                      styles.primaryBtn,
                      {
                        backgroundColor: theme.colors.accent,
                        opacity: isSwitchBusy ? 0.65 : 1,
                      },
                    ]}
                  >
                    <Icon name="RefreshCw" size={16} color={theme.colors.accentForeground} />
                    <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                      一键切换账号
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="仅退出当前账号"
                    disabled={isSwitchBusy}
                    onPress={() => setConfirmMode("logout")}
                    style={[
                      styles.secondaryBtn,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.border,
                        opacity: isSwitchBusy ? 0.65 : 1,
                      },
                    ]}
                  >
                    <Icon name="X" size={15} color={theme.colors.foreground} />
                    <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                      仅退出当前账号
                    </Text>
                  </Pressable>
                </View>
              )
            ) : (
              <View style={styles.sectionGap}>
                <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
                  点击下方按钮拉取官方 Google OAuth 链接（5 分钟有效），在手机浏览器中选择目标 Pro 账号并粘回授权码即可。
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="获取官方 Google 登录链接"
                  disabled={isSwitchBusy}
                  onPress={() => startMutation.mutate()}
                  style={[
                    styles.primaryBtn,
                    {
                      backgroundColor: theme.colors.accent,
                      opacity: isSwitchBusy ? 0.65 : 1,
                    },
                  ]}
                >
                  <Icon name="RefreshCw" size={16} color={theme.colors.accentForeground} />
                  <Text style={[styles.primaryBtnText, { color: theme.colors.accentForeground }]}>
                    {startMutation.isPending ? "正在获取官方登录链接…" : "获取官方 Google 登录链接"}
                  </Text>
                </Pressable>
              </View>
            )}
          </View>
        )}

        {feedback ? (
          <View
            style={[
              styles.feedbackBox,
              {
                backgroundColor: theme.colors.surface2,
                borderColor:
                  feedback.tone === "success"
                    ? theme.colors.statusSuccess
                    : feedback.tone === "warning"
                      ? theme.colors.statusWarning
                      : theme.colors.statusDanger,
              },
            ]}
          >
            <Text
              style={[
                styles.feedbackTitle,
                {
                  color:
                    feedback.tone === "success"
                      ? theme.colors.statusSuccess
                      : feedback.tone === "warning"
                        ? theme.colors.statusWarning
                        : theme.colors.statusDanger,
                },
              ]}
            >
              {feedback.title}
            </Text>
            {feedback.lines.map((line, index) => (
              <Text key={index} style={[styles.bodyText, { color: theme.colors.foreground }]}>
                {line}
              </Text>
            ))}
          </View>
        ) : null}
      </View>

      {/* 旧对话额度同步 */}
      <View
        style={[
          styles.card,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <View style={styles.rowBetween}>
          <View style={styles.titleWithIcon}>
            <Icon name="RefreshCw" size={18} color={theme.colors.accent} />
            <Text style={[styles.cardTitle, { color: theme.colors.foreground }]}>
              旧对话额度同步
            </Text>
          </View>
          <View style={styles.badgeRow}>
            <View
              style={[
                styles.badge,
                { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                空闲 {idleAntigravityCount} 条
              </Text>
            </View>
            {errorAntigravityCount > 0 ? (
              <View
                style={[
                  styles.badge,
                  { backgroundColor: theme.colors.surface2, borderColor: theme.colors.statusDanger },
                ]}
              >
                <Text style={[styles.badgeText, { color: theme.colors.statusDanger }]}>
                  待恢复 {errorAntigravityCount} 条
                </Text>
              </View>
            ) : null}
            {runningAntigravityCount > 0 ? (
              <View
                style={[
                  styles.badge,
                  { backgroundColor: theme.colors.surface2, borderColor: theme.colors.statusWarning },
                ]}
              >
                <Text style={[styles.badgeText, { color: theme.colors.statusWarning }]}>
                  运行中跳过 {runningAntigravityCount} 条
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
          新号登录成功后会自动重载空闲 Antigravity 旧对话；异常（error）旧对话也可通过一键重载恢复连接；已休眠（closed）对话下次发消息自动切新号，运行中对话不会被打断。
        </Text>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="一键重载空闲旧对话"
          disabled={isReloadBusy || isSwitchBusy || Boolean(activeJob)}
          onPress={() => reloadAgentsMutation.mutate()}
          style={[
            styles.secondaryBtn,
            {
              backgroundColor: theme.colors.surface2,
              borderColor:
                reloadableAntigravityCount > 0 ? theme.colors.accent : theme.colors.border,
              opacity: isReloadBusy || isSwitchBusy || Boolean(activeJob) ? 0.6 : 1,
            },
          ]}
        >
          <Icon name="RefreshCw" size={15} color={theme.colors.foreground} />
          <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
            {isReloadBusy
              ? "正在重载旧对话…"
              : errorAntigravityCount > 0
                ? `一键重载旧对话（空闲 ${idleAntigravityCount} · 待恢复 ${errorAntigravityCount}）`
                : idleAntigravityCount > 0
                  ? `一键重载空闲旧对话（${idleAntigravityCount} 条）`
                  : "一键重载空闲旧对话"}
          </Text>
        </Pressable>

        {reloadFeedback ? (
          <View
            style={[
              styles.feedbackBox,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: reloadFeedback.ok
                  ? theme.colors.statusSuccess
                  : reloadFeedback.reloadedCount === 0 && reloadFeedback.failedCount > 0
                    ? theme.colors.statusDanger
                    : theme.colors.statusWarning,
              },
            ]}
          >
            <Text
              style={[
                styles.feedbackTitle,
                {
                  color: reloadFeedback.ok
                    ? theme.colors.statusSuccess
                    : reloadFeedback.reloadedCount === 0 && reloadFeedback.failedCount > 0
                      ? theme.colors.statusDanger
                      : theme.colors.statusWarning,
                },
              ]}
            >
              {reloadFeedback.ok ? "旧对话额度已同步" : "旧对话重载结果"}
            </Text>
            <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
              {reloadFeedback.message}
            </Text>
            {reloadFeedback.reloadedTitles.length > 0 ? (
              <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                已重载：{reloadFeedback.reloadedTitles.join("、")}
                {reloadFeedback.reloadedCount > reloadFeedback.reloadedTitles.length
                  ? ` 等 ${reloadFeedback.reloadedCount} 条`
                  : ""}
              </Text>
            ) : null}
            {reloadFeedback.failedItems.map((item) => (
              <Text key={item.id} style={[styles.mutedText, { color: theme.colors.statusDanger }]}>
                失败（{item.title}）：{item.error}
              </Text>
            ))}
          </View>
        ) : null}
      </View>

      {/* 多账号额度参考（来自 ai-quota 快照） */}
      <View
        style={[
          styles.card,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <View style={styles.rowBetween}>
          <Text style={[styles.cardTitle, { color: theme.colors.foreground }]}>
            多账号额度参考
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新额度看板"
            disabled={refreshDashMutation.isPending}
            onPress={() => refreshDashMutation.mutate()}
            style={[
              styles.smallBtn,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
                opacity: refreshDashMutation.isPending ? 0.6 : 1,
              },
            ]}
          >
            <Icon name="RefreshCw" size={14} color={theme.colors.foreground} />
            <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>
              {refreshDashMutation.isPending ? "请求中…" : "刷新看板"}
            </Text>
          </Pressable>
        </View>

        {!data?.accounts?.length ? (
          <Text style={[styles.bodyText, { color: theme.colors.foregroundMuted }]}>
            暂未读取到 AI 额度看板快照中的 Antigravity 多账号数据。
          </Text>
        ) : (
          <View style={styles.sectionGap}>
            {data.accounts.map((acc) => (
              <AccountQuotaCard key={acc.key} account={acc} nowMs={nowMs} theme={theme} />
            ))}
          </View>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  content: {
    gap: 14,
    paddingBottom: 32,
  },
  banner: {
    borderWidth: 1,
    borderLeftWidth: 4,
    borderRadius: 10,
    padding: 12,
    gap: 4,
  },
  bannerTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  card: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    gap: 12,
  },
  innerCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 10,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  titleWithIcon: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  statusBody: {
    gap: 4,
  },
  statusHeadline: {
    fontSize: 15,
    fontWeight: "600",
  },
  bodyText: {
    fontSize: 13,
    lineHeight: 19,
  },
  mutedText: {
    fontSize: 12,
  },
  sectionGap: {
    gap: 10,
  },
  countdownBox: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  countdownText: {
    fontSize: 13,
    fontWeight: "600",
  },
  primaryBtn: {
    minHeight: 44,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  secondaryBtn: {
    minHeight: 42,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  secondaryBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
  smallBtn: {
    minHeight: 34,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  smallBtnText: {
    fontSize: 12,
    fontWeight: "500",
  },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  },
  flexOne: {
    flex: 1,
    minWidth: 160,
  },
  guideBox: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  guideTitle: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  feedbackBox: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 4,
  },
  feedbackTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  accountTitle: {
    fontSize: 14,
    fontWeight: "600",
    flexShrink: 1,
  },
  badgeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  badge: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  windowList: {
    gap: 8,
  },
  windowItem: {
    gap: 4,
  },
  windowLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  windowPct: {
    fontSize: 12,
    fontWeight: "600",
  },
  barTrack: {
    height: 6,
    borderRadius: 3,
    overflow: "hidden",
  },
  barFill: {
    height: 6,
    borderRadius: 3,
  },
  resetText: {
    fontSize: 11,
  },
});
