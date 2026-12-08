import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AuthScreen } from "./client/auth-screen";

function AuthSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="RefreshCw"
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "main",
    title: "Antigravity 切号",
    Component: AuthScreen,
  });
  client.addSidebarHeaderItem({
    id: "main",
    title: "Antigravity 切号",
    Component: AuthSidebarItem,
  });
  client.addCommandCenterItem({
    id: "open-antigravity-mobile-auth",
    title: "Antigravity 切号助手",
    icon: "RefreshCw",
    context: "global",
    keywords: ["antigravity", "agy", "auth", "切号", "账号"],
    onSelect({ openScreen }) {
      openScreen({ screenId: "main" });
    },
  });
  return () => {};
}
