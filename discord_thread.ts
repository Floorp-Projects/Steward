import { guidance } from "./discord_guidance.ts";
import { control, discord, parse } from "./controls.ts";
import type { LegacyStore } from "./legacy_store.ts";
import type { Queue, Stage } from "./queue.ts";
import type { Worker } from "./worker.ts";

// Trusted adapters supply verified metadata separately from message text.
export type DiscordMessage = {
  source: "live" | "history";
  messageId: string;
  // Live intake must durably reserve state changes before dispatch.
  requireReceipt?: boolean;
  receipt?: import("./discord_command_receipts.ts").CommandReceipt;
  id: string;
  roles: string[];
  text: string;
  // Queue issue revision for priority, or operating mode revision for pause/resume.
  observedRevision?: number;
  context?: {
    account: string;
    issue: number;
    channel: string;
    thread: string;
    generation: number;
    revision?: number;
  };
};
type Directory = Parameters<typeof discord>[2];
const stageNames: Record<Stage, string> = {
  queued: "着手待ち",
  working: "作業中",
  qa: "QA 待ち",
  blocked: "保留",
  reporter: "回答待ち",
  review: "レビュー待ち",
  closed: "完了",
};
export const prompts = {
  operation:
    "どの操作ですか？ 状況確認は「状況を教えて」、優先度の変更は「優先度 #番号 0〜4」と指定してください。",
  refresh: "最新の状況を確認してから、その状況に対して操作を指定してください。",
  attachments:
    "添付を含む依頼です。どの内容を調査するか教えてください。操作は実行していません。",
} as const;
export function statusText(
  q: Queue,
  threads: LegacyStore,
  issue: number,
  consult = false,
) {
  const job = q.get(issue), thread = threads.get(issue);
  if (!job || job.hold === "security" || q.github.get(issue) || !thread) return;
  const requests = thread.requests.filter((r) => r.state === "pending").length;
  const replies = thread.replies.filter((r) => r.state === "pending").length;
  const pending = q.pendingGitHubTransition(issue);
  const closure = q.github.followups.closurePending(issue);
  const waitingForClosure = closure && !pending && job.stage === "queued";
  const stage = pending === "closed"
    ? "GitHub のクローズ受領待ち"
    : pending === "reopened"
    ? "GitHub の再開受領待ち"
    : job.hold === "human-closed" && job.stage === "closed"
    ? "担当者がクローズ済み"
    : job.stage === "working" && q.stopPlan(job)
    ? "終了確認中"
    : waitingForClosure
    ? "開閉の確認待ち"
    : stageNames[job.stage];
  const extra = closure && !waitingForClosure
    ? "GitHub の開閉状態を確認中です。"
    : "";
  return stage + "。" + extra + "添付 " + thread.reports.length +
    " 件、未処理の依頼 " +
    requests + " 件、未処理の返信 " + replies + " 件。" +
    (consult
      ? (closure
        ? "GitHub の履歴で開閉状態を確認してください。"
        : pending
        ? "管理画面で配信状況を確認してください。"
        : stage === "終了確認中"
        ? "作業環境の終了確認を待ってください。"
        : guidance(job))
      : "");
}
export function reviewAction(text: string) {
  return text === "この件を再調査して"
    ? "reinvestigate" as const
    : text === "人間に引き継いで"
    ? "handoff" as const
    : null;
}
const denied = { kind: "denied" } as const;
const accepted = { kind: "accepted" } as const;

// Only the trusted caller can deliver a live command. Nothing here posts a reply.
export function discordThread(
  q: Queue,
  worker: Worker,
  threads: LegacyStore,
  directory: { users: Directory; groups: Directory },
  message: DiscordMessage,
) {
  if (
    message.source !== "live" || typeof message.messageId !== "string" ||
    (message.receipt !== undefined &&
      message.receipt.message !== message.messageId) ||
    !/^[1-9][0-9]{0,19}$/.test(message.messageId)
  ) return denied;
  const user = discord(
    message.id,
    message.roles,
    directory.users,
    directory.groups,
  );
  if (!user) return denied;
  const text = message.text.trim();
  const consult = text === "何を確認すればいい？" ||
    text === "この件はどうすればいい？";
  const command = parse(
    consult || text === "この件の状況は？" ? "/status" : text,
  );
  const apply = (command: Parameters<typeof control>[3]) =>
    (!message.requireReceipt || command.action === "view" ||
      !!message.receipt) &&
    control(
      q,
      worker,
      user,
      command,
      message.receipt ?? message.messageId,
      message.observedRevision,
    );
  // Emergency handling must also work when the thread registry is unavailable.
  if (command?.action === "emergency") {
    return apply(command) ? accepted : denied;
  }
  const c = message.context;
  if (!c || !Number.isSafeInteger(c.issue) || c.issue <= 0) return denied;
  const thread = threads.get(c.issue);
  if (
    !thread || thread.account !== c.account || thread.channel !== c.channel ||
    thread.thread !== c.thread || thread.owner !== "steward" ||
    thread.generation !== c.generation
  ) return denied;
  const job = q.get(c.issue);
  if (!job || job.hold === "security" || q.github.get(c.issue)) return denied;
  const action = reviewAction(text);
  if (action) {
    if (c.revision === undefined && user.grants.includes(action)) {
      return {
        kind: "clarify",
        text: prompts.refresh,
      } as const;
    }
    const request = {
      action,
      issue: c.issue,
      revision: c.revision ?? 0,
    } as const;
    return apply(request) ? accepted : denied;
  }
  if (!command) {
    if (!user.grants.length) return denied;
    return {
      kind: "clarify",
      text: prompts.operation,
    } as const;
  }
  if ("issue" in command && command.issue !== c.issue) return denied;
  if (
    !apply(command)
  ) return denied;
  if (command.action !== "view") return accepted;
  const revision = q.revision(c.issue);
  const answer = statusText(q, threads, c.issue, consult);
  if (!answer || q.revision(c.issue) !== revision) return denied;
  return { kind: "status", revision, consult, text: answer } as const;
}
