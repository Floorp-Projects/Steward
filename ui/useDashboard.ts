import { useCallback, useEffect, useRef, useState } from "react";

type RequestState = { controller: AbortController; command?: string };
type Outcome = { id: string; action: string; allowed: boolean; reason: string };
type Page = { history?: number; audit?: number };
const storageKey = "steward-pending-commands";
// Only correlation IDs survive a reload. No command text, identity, or case data.
function restored(): string[] {
  try {
    const ids = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(ids)) {
      return ids.filter((id) =>
        typeof id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
          .test(id)
      );
    }
  } catch { /* Storage is optional for the current tab. */ }
  return [];
}
export function useDashboard<T extends { commandResult?: Outcome | null }>() {
  const [data, set] = useState<T>();
  const [updated, stamp] = useState("");
  const [error, warn] = useState("");
  const [busy, lock] = useState("");
  const [result, announce] = useState("");
  const [pending, updatePending] = useState(restored);
  const ids = useRef(pending);
  const pages = useRef<Page>({});
  const [page, showPage] = useState<Page>({});
  const [resolved, resolve] = useState<Outcome>();
  const remember = useCallback((next: string[]) => {
    ids.current = next;
    updatePending(next);
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(next));
    } catch { /* use memory */ }
  }, []);
  const active = useRef<RequestState | null>(null);

  const load = useCallback(
    async (
      command?: string,
      revision?: number,
      description?: string,
      requestedPage?: Page,
    ) => {
      const prior = active.current;
      if (prior) {
        // Reads never supersede a command. Emergency may preempt a slow request.
        if (
          !command || prior.command === "/emergency" ||
          (prior.command && command !== "/emergency")
        ) return;
        prior.controller.abort();
      }
      const id = command ? crypto.randomUUID() : ids.current[0];
      const desired = command ? {} : requestedPage ?? pages.current;
      const request = { controller: new AbortController(), command };
      active.current = request;
      const timer = globalThis.setTimeout(
        () => request.controller.abort(),
        10000,
      );
      lock(command ?? "refresh");
      if (command) {
        announce("");
        resolve(undefined);
        remember([...ids.current, id]);
      }
      try {
        const headers = new Headers();
        if (id) headers.set("X-Steward-Command", id);
        if (desired.history) {
          headers.set("X-Steward-History-Before", String(desired.history));
        }
        if (desired.audit) {
          headers.set("X-Steward-Audit-Before", String(desired.audit));
        }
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
        if (
          !res.ok && command && [400, 401, 403, 409, 428].includes(res.status)
        ) remember(ids.current.filter((x) => x !== id));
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
        const fresh: T = await res.json();
        if (active.current !== request) return;
        if (command || (id && fresh.commandResult?.id === id)) {
          remember(ids.current.filter((x) => x !== id));
          if (!command && fresh.commandResult) resolve(fresh.commandResult);
        }
        pages.current = desired;
        showPage(desired);
        set(fresh);
        stamp(new Date().toISOString().slice(11, 19) + " UTC");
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
        globalThis.clearTimeout(timer);
        if (active.current === request) {
          active.current = null;
          lock("");
        }
      }
    },
    [remember],
  );
  useEffect(() => {
    void load();
    const refresh = () => {
      if (!document.hidden) void load();
    };
    const timer = globalThis.setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      globalThis.clearInterval(timer);
      active.current?.controller.abort();
      active.current = null;
    };
  }, [load]);
  const browse = (kind: keyof Page, before?: number) =>
    load(undefined, undefined, undefined, { ...pages.current, [kind]: before });
  return {
    data,
    updated,
    load,
    busy,
    error,
    result,
    page,
    browse,
    pending,
    resolved,
  };
}
