import { useCallback, useEffect, useRef, useState } from "react";

type RequestState = { controller: AbortController; command?: string };
export function useDashboard<T>() {
  const [data, set] = useState<T>();
  const [updated, stamp] = useState("");
  const [error, warn] = useState("");
  const [busy, lock] = useState("");
  const [result, announce] = useState("");
  const active = useRef<RequestState | null>(null);

  const load = useCallback(
    async (command?: string, revision?: number, description?: string) => {
      const prior = active.current;
      if (prior) {
        // Reads never supersede a command. Emergency may preempt a slow request.
        if (
          !command || prior.command === "/emergency" ||
          (prior.command && command !== "/emergency")
        ) return;
        prior.controller.abort();
      }
      const request = { controller: new AbortController(), command };
      active.current = request;
      const timer = window.setTimeout(() => request.controller.abort(), 10000);
      lock(command ?? "refresh");
      if (command) announce("");
      try {
        const headers = new Headers();
        if (command) headers.set("Content-Type", "text/plain");
        if (revision !== undefined) {
          headers.set("X-Steward-Revision", String(revision));
        }
        const res = await fetch("/api", {
          method: command ? "POST" : "GET",
          headers,
          body: command,
          cache: "no-store",
          signal: request.controller.signal,
        });
        if (active.current !== request) return;
        if (!res.ok) {
          if (res.status === 401 || res.status === 403) {
            set(undefined);
            warn(
              res.status === 401
                ? "ログインが必要です。"
                : "閲覧または操作の権限がありません。",
            );
            return;
          }
          if (res.status === 409 || res.status === 428) {
            warn(
              "状態が変更されたか、現在は操作できません。最新の状態を確認してください。",
            );
            return;
          }
          throw Error("Dashboard unavailable");
        }
        const fresh = await res.json();
        if (active.current !== request) return;
        set(fresh);
        stamp(new Date().toLocaleTimeString("ja-JP", { hour12: false }));
        warn("");
        announce(command ? description + "を受け付けました。" : "");
      } catch {
        if (active.current === request) {
          warn(
            command
              ? "操作結果が不明です。再送せず、更新して操作履歴を確認してください。"
              : "最新の状態を取得できません。更新して再確認してください。",
          );
        }
      } finally {
        window.clearTimeout(timer);
        if (active.current === request) {
          active.current = null;
          lock("");
        }
      }
    },
    [],
  );
  useEffect(() => {
    void load();
    const refresh = () => {
      if (!document.hidden) void load();
    };
    const timer = window.setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.clearInterval(timer);
      active.current?.controller.abort();
      active.current = null;
    };
  }, [load]);
  return { data, updated, load, busy, error, result };
}
