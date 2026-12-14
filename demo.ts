import { MockServices } from "./outbox.ts";
import { Queue, REPO, type Result } from "./queue.ts";
// Historical public issue numbers only. All states, events and QA results are synthetic.
export const opened = (number: number) => ({
  action: "opened",
  repository: { full_name: REPO },
  issue: { number, state: "open" },
});
export const sample: Result = {
  sha: "a".repeat(40),
  run: "mock/1",
  mode: "enforce",
  qa: "passed",
  ci: "passed",
  evidenceVerified: true,
  regressionVerified: true,
  reviewClear: true,
};
if (import.meta.main) {
  const q = new Queue();
  const report = (label: string) =>
    console.log(
      label,
      q.list().map((j) => "#" + j.issue + " " + j.stage).join(" / "),
    );
  console.log("ローカル再生（すべて模擬イベント・外部送信なし）");
  q.receive(opened(2053));
  q.receive(opened(2053));
  q.receive(opened(2170));
  report("受付と再送");
  const remote = new MockServices();
  remote.loseReply = "jira";
  q.outbox.drain(remote);
  console.log("応答消失後の未確認件数", q.outbox.pending().length);
  q.outbox.drain(remote);
  console.log("再照合後の作成数（2件 × 3サービス）", remote.objects().length);

  const a = q.claim()!;
  q.release(a, "mock/a", { stage: "qa", sha: sample.sha });
  q.expect(a.issue, sample.sha, "mock/1");
  const b = q.claim()!;
  report("A の QA 中に B を開始");
  q.result(a.issue, { ...sample, qa: "failed" });
  report("A を再修正待ちへ");
  q.release(b, "mock/b", { stage: "reporter", reason: "報告者の回答待ち" });
  const retry = q.claim()!;
  const sha = "b".repeat(40);
  q.release(retry, "mock/a2", { stage: "qa", sha });
  q.expect(a.issue, sha, "mock/2");
  console.log("旧 SHA", q.result(a.issue, sample));
  q.result(a.issue, { ...sample, mode: "shadow", sha, run: "mock/2" });
  report("shadow のみ");
  q.expect(a.issue, sha, "mock/3");
  q.result(a.issue, { ...sample, sha, run: "mock/3" });
  report("正式 QA 合格");
  q.answer(b.issue, "comment-1");
  report("回答を受け再開");
  q.outbox.drain(remote);
  remote.close();
  q.close();
}
