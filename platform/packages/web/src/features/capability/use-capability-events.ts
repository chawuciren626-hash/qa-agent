/** Offline capability notifications complement the live user-event stream. */
import { useEffect } from "react";
import { toastInfo } from "@prismshadow/penguin-ui";
import { ApiError, apiFetch } from "../../api/client";
import { useAuth } from "../../state/auth";

interface CapabilityEventRow {
  eventId: string;
  summary: string;
}

export function useCapabilityEvents(projectId: string | null): void {
  const userId = useAuth().user?.userId;
  useEffect(() => {
    if (!projectId || !userId) return;
    let cancelled = false;
    const key = `qa-capability-cursor:${userId}:${projectId}`;
    void (async () => {
      let since: string | null = null;
      try { since = window.localStorage.getItem(key); } catch { /* storage may be disabled */ }
      let reset = false;
      try {
        while (!cancelled) {
          const params = new URLSearchParams({ limit: "50" });
          if (since) params.set("since", since);
          let res: { events: CapabilityEventRow[]; count: number };
          try {
            res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/agents/qa/capability-events?${params}`);
          } catch (error) {
            if (!reset && error instanceof ApiError && error.code === "invalid_cursor") {
              reset = true;
              since = null;
              continue;
            }
            throw error;
          }
          if (cancelled) return;
          for (const event of res.events) toastInfo(event.summary);
          const last = res.events[res.events.length - 1];
          if (!last) return;
          since = last.eventId;
          try { window.localStorage.setItem(key, since); } catch { /* notification delivery still works */ }
          if (res.events.length < 50) return;
        }
      } catch {
        // Keep the last delivered cursor; the next mount resumes after it.
      }
    })();
    return () => { cancelled = true; };
  }, [projectId, userId]);
}
