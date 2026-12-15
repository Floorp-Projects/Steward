import { auditReason } from "./audit.ts";
import { useCallback, useEffect, useRef, useState } from "react";

type RequestState = { controller: AbortController; command?: string };
type Outcome = { id: string; action: string; allowed: boolean; reason: string };
type Page = {
  history?: number;
  audit?: number;
  delivery?: number;
  month?: string;
};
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
export function useDashboard<
  T extends { commandResult?: Outcome | null; commandDenial?: unknown },
>() {
  const [data, set] = useState<T>();
  const [updated, stamp] = useState("");
  const [error, warn] = useState("");
  const [workspace, showWorkspace] = useState(false);
  const [needsLogin, requireLogin] = useState(false);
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
      let denied = false;
      try {
        const headers = new Headers();
        if (desired.month) headers.set("X-Steward-Month", desired.month);
        if (id) headers.set("X-Steward-Command", id);
        if (desired.history) {
          headers.set("X-Steward-History-Before", String(desired.history));
        }
        if (desired.delivery) {
          headers.set("X-Steward-Delivery-Before", String(desired.delivery));
        }
        if (desired.audit) {
          headers.set("X-Steward-Audit-Before", String(desired.audit));
        }
        if (command) headers.set("Content-Type", "text/plain");
        if (revision !== undefined) {
          headers.set("X-Steward-Revision", String(revision));
        }
        let res = await fetch("/api", {
          method: command ? "POST" : "GET",
          headers,
          body: command,
          cache: "no-store",
          signal: request.controller.signal,
        });
        if (active.current !== request) return;
        if (command && res.status === 403) {
          // The operator may still have view access. Discard the old data
          // while refreshing permissions. Never issue the command twice.
          denied = true;
          set(undefined);
          remember(ids.current.filter((x) => x !== id));
          res = await fetch("/api", {
            cache: "no-store",
            signal: request.controller.signal,
          });
          if (active.current !== request) return;
        }
        requireLogin(res.status === 401);
        if (res.ok || res.status === 401 || res.status === 403) {
          showWorkspace(res.headers.get("X-Steward-Workspace") === "1");
        }
        if (
          !res.ok && command && [400, 401, 403, 409, 428].includes(res.status)
        ) remember(ids.current.filter((x) => x !== id));
        if (!res.ok) {
          if (res.status === 401 || res.status === 403) {
            set(undefined);
            resolve(undefined);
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
          if (!command && fresh.commandResult) {
            const receipt = fresh.commandResult;
            const detail = auditReason(fresh.commandDenial);
            resolve(
              !receipt.allowed && receipt.reason === "conflict" && detail &&
                detail !== "applied" && detail !== "forbidden"
                ? { ...receipt, reason: detail }
                : receipt,
            );
          }
        } else if (id && ids.current.length > 1) {
          // An earlier operation may have stopped before reaching the server.
          // Keep its ID, but allow a later confirmed operation to be reconciled.
          remember([...ids.current.slice(1), id]);
        }
        pages.current = desired;
        showPage(desired);
        set(fresh);
        stamp(new Date().toISOString().slice(11, 19) + " UTC");
        warn("");
        announce(
          denied
            ? "操作が拒否されました。最新の権限と状態を表示しています。"
            : command
            ? description + "を受け付けました。"
            : "",
        );
      } catch {
        if (active.current === request) {
          requireLogin(false);
          warn(
            denied
              ? "操作が拒否されました。更新して現在の権限を確認してください。"
              : command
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
  const browse = (kind: "history" | "audit" | "delivery", before?: number) =>
    load(undefined, undefined, undefined, { ...pages.current, [kind]: before });
  const period = (month?: string) =>
    load(undefined, undefined, undefined, { ...pages.current, month });
  return {
    period,
    data,
    updated,
    workspace,
    needsLogin,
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
