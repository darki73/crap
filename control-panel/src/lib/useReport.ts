import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "@/lib/api";

// Skip timer ticks during a slow request. An explicit post-save refresh can
// replace a pre-save read, but the stale response can never overwrite it.
export function useReport<T>(path: string, enabled = true) {
  const active = useRef<AbortController | null>(null);
  const [snapshot, setSnapshot] = useState<{
    path: string;
    data?: T;
    elapsed?: number;
    error?: string;
  }>();
  const [loading, setLoading] = useState(true);
  const read = useCallback(
    async (force: boolean) => {
      if (!enabled || (!force && (document.hidden || active.current))) return;
      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      setLoading(true);
      try {
        const start = performance.now();
        const data = await api<T>(path, { signal: controller.signal });
        if (!controller.signal.aborted)
          setSnapshot({
            path,
            data,
            elapsed: Math.round(performance.now() - start),
          });
      } catch (e) {
        if (!controller.signal.aborted)
          setSnapshot((old) => ({
            path,
            data: old?.path === path ? old.data : undefined,
            error: errorMessage(e),
          }));
      } finally {
        if (active.current === controller) {
          active.current = null;
          setLoading(false);
        }
      }
    },
    [path, enabled],
  );
  useEffect(() => {
    if (!enabled) return;
    const poll = () => void read(false);
    poll();
    const timer = window.setInterval(poll, 15000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
      active.current?.abort();
      active.current = null;
    };
  }, [read, enabled]);
  const current = snapshot?.path === path ? snapshot : undefined;
  return {
    data: current?.data,
    elapsed: current?.elapsed,
    error: current?.error,
    loading: enabled && (loading || !current),
    refresh: () => read(true),
  };
}
