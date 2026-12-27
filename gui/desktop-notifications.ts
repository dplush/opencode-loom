import { normalizeNotificationSetting, shouldNotifyThreadTransition, shouldSuppressDesktopNotification } from "./notifications";
import type { GuiMaps, GuiMutableState } from "./rpc-bridge";
import type { ProjectNotificationSetting, ThreadRecord, ThreadStatus } from "./types";

export interface DesktopNotificationDeps {
  state: GuiMutableState;
  maps: GuiMaps;
  Sessions: SessionsService;
  Tabs: TabsService;
  Layout: LayoutService;
  Notifications: NotificationsService;
  openThreadInPanel: (thread: ThreadRecord) => void;
  isWindowFocused: () => boolean;
}

export function createDesktopNotifier(deps: DesktopNotificationDeps) {
  const { state, maps, Sessions, Tabs, Layout, Notifications, openThreadInPanel, isWindowFocused } = deps;
  const lastCoordinatorNotifyAtBySession = new Map<string, number>();

  function getOpenProjectId(): string | null {
    const routedId = Sessions.Routed()?.id;
    if (!routedId) return null;
    return maps.snapshotsBySession.get(routedId)?.project.id ?? null;
  }

  function shouldSilence(notifiedProjectID: string): boolean {
    return shouldSuppressDesktopNotification({
      notifiedProjectID,
      openProjectID: getOpenProjectId(),
      windowVisible: state.windowVisible,
      windowFocused: isWindowFocused(),
    });
  }

  function notifyCoordinatorPublished(sessionId: string): void {
    const snap = maps.snapshotsBySession.get(sessionId);
    if (!snap || snap.project.coordinatorSessionID !== sessionId) return;
    if (snap.project.archived === true) return;
    const level = normalizeNotificationSetting(snap.project.notifications);
    if (level === "off" || shouldSilence(snap.project.id)) return;
    const now = Date.now();
    const last = lastCoordinatorNotifyAtBySession.get(sessionId) ?? 0;
    if (now - last < 30000) return;
    lastCoordinatorNotifyAtBySession.set(sessionId, now);
    Notifications.Notify({
      id: `coordinator-${sessionId}-${now}`,
      title: `${snap.project.name}: Coordinador`,
      body: "El Coordinador ha publicado una actualización.",
      sessionId,
      variant: "default",
      sound: true,
      onClick: () => {
        Tabs.Open({ sessionId, focus: true });
        Layout.OpenPanel("overview");
      },
    });
  }

  function notifyThreadTransition(
    projectID: string,
    projectName: string,
    coordinatorSessionID: string,
    prevStatus: ThreadStatus | undefined,
    thread: ThreadRecord,
    projectInitialized: boolean,
    notificationSetting: ProjectNotificationSetting | undefined,
  ): void {
    if (!projectInitialized) return;
    const becameWaiting = thread.status === "waiting_on_you" && prevStatus !== "waiting_on_you";
    const finishedAfterWorking =
      prevStatus === "working" &&
      (thread.status === "ready_for_review" || thread.status === "idle" || thread.status === "resolved");
    if (!shouldNotifyThreadTransition(notificationSetting, becameWaiting, finishedAfterWorking)) return;
    if (shouldSilence(projectID)) return;

    Notifications.Notify({
      id: `thread-${thread.id}-${thread.status}-${thread.updatedAt}`,
      title: becameWaiting ? `${projectName}: ${thread.title}` : `${thread.title} completado`,
      body: becameWaiting
        ? thread.waitingReason ?? thread.subtitle ?? "Esperando tu respuesta"
        : thread.subtitle || "El hilo ha terminado su tarea.",
      sessionId: coordinatorSessionID,
      variant: "default",
      sound: true,
      onClick: () => openThreadInPanel(thread),
    });
  }

  return { notifyCoordinatorPublished, notifyThreadTransition };
}
