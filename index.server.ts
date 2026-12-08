import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cancelActiveLogin,
  getAuthStatus,
  logoutOfficialSession,
  refreshDesktopDashboard,
  reloadIdleAgents,
  startOfficialLogin,
  submitAuthCode,
} from "./server/auth-flow";
import {
  authStatusRpc,
  cancelLoginRpc,
  logoutRpc,
  refreshDashboardRpc,
  reloadIdleAgentsRpc,
  startLoginRpc,
  submitCodeRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  server.handle(authStatusRpc, getAuthStatus);
  server.handle(startLoginRpc, startOfficialLogin);
  server.handle(submitCodeRpc, submitAuthCode);
  server.handle(cancelLoginRpc, cancelActiveLogin);
  server.handle(logoutRpc, logoutOfficialSession);
  server.handle(refreshDashboardRpc, refreshDesktopDashboard);
  server.handle(reloadIdleAgentsRpc, reloadIdleAgents);
  return () => cancelActiveLogin({});
}
