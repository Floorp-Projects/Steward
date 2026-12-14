import { Queue, REPO } from "./queue.ts";
import { opened } from "./demo.ts";
import { MockGVisor, Worker } from "./worker.ts";
import { askReporter } from "./issue_events.ts";
import { deliverConfigured } from "./delivery.ts";
import { githubQuestions, receiveAnswer } from "./github_questions.ts";

function eq(actual: unknown, want: unknown) {
  if (actual !== want) throw Error("expected " + want + ", got " + actual);
}
const at = "2026-01-01T00:00:00Z", created = "2026-01-01T00:00:02Z";
const root = "https://api.github.com/repos/" + REPO;
const response = {
  repo: REPO,
  issue: 1,
  actor: "human",
  reporterId: 4,
  authorId: 4,
  replyTo: 50,
  commentId: 51,
  created,
  classification: "normal",
} as const;

for (const lose of [false, true]) {
  Deno.test(
    "質問と回答を外部コメント、宛先、本人、現在の試行で照合。応答喪失 " + lose,
    async () => {
      Deno.mkdirSync(".test", { recursive: true });
      const path = Deno.makeTempFileSync({ dir: ".test" });
      let q = new Queue(path);
      const issue = root + "/issues/1";
      const comment = {
        id: 50,
        issue_url: issue,
        user: { type: "Bot", id: 7 },
        body: "",
        created_at: created,
      };
      let list: unknown[] = [];
      let writes = 0;
      const request = async (r: Request) => {
        if (r.method === "GET" && r.url === issue) {
          return Response.json({
            number: 1,
            repository_url: root,
            state: "open",
            assignees: [],
            updated_at: at,
          });
        }
        if (r.url === issue + "/comments" && r.method === "POST") {
          writes++;
          comment.body = (await r.json()).body;
          if (lose) throw Error("receipt missing");
          return Response.json(comment, { status: 201 });
        }
        if (
          r.url === root + "/issues/comments/50" && r.method === "GET"
        ) return Response.json(comment);
        if (
          r.url === issue + "/comments?per_page=100" && r.method === "GET"
        ) return Response.json(list);
        throw Error("Unexpected request");
      };
      const send = () =>
        deliverConfigured(
          q,
          (check) => ({
            question: githubQuestions({
              request,
              botId: 7,
              version: () => at,
              canPublish: check,
            }),
          }),
          new AbortController().signal,
        );
      try {
        q.receive(opened(1));
        const worker = new Worker(q, new MockGVisor());
        eq(
          askReporter(
            worker,
            worker.start()!,
            "internal-only",
            "ja",
            "version",
          ),
          true,
        );
        eq(receiveAnswer(q, response), false);
        await send();
        eq(writes, 1);
        eq(comment.body.startsWith("Floorp Steward (Bot)"), true);
        eq(comment.body.includes("internal-only"), false);
        q.close();
        q = new Queue(path);
        if (lose) {
          for (
            list of [
              [],
              [comment, comment],
              [{ ...comment, user: { type: "Bot", id: 9 } }],
              [{ ...comment, body: "other" }],
              [{ ...comment, issue_url: issue + "2" }],
            ]
          ) {
            await send();
            eq(receiveAnswer(q, response), false);
          }
          list = [comment];
        }
        await send();
        eq(writes, 1);
        for (
          const patch of [
            { authorId: 5 },
            { replyTo: 49 },
            { created: at },
            { actor: "bot" },
            { classification: "assigned" },
            { classification: "security" },
          ] as const
        ) {
          eq(receiveAnswer(q, { ...response, ...patch }), false);
        }
        eq(q.get(1)?.stage, "reporter");
        eq(receiveAnswer(q, response), true);
        eq(receiveAnswer(q, response), false);
        const next = new Worker(q, new MockGVisor());
        eq(askReporter(next, next.start()!, "next", "en", "steps"), true);
        eq(receiveAnswer(q, { ...response, commentId: 52 }), false);
        eq(q.get(1)?.stage, "reporter");
      } finally {
        q.close();
        Deno.removeSync(path);
      }
    },
  );
}

Deno.test("質問の受領喪失と100件を超える一覧は候補 ID の直接照合だけで復旧し、再送しない", async () => {
  const q = new Queue(), worker = new Worker(q, new MockGVisor());
  try {
    q.receive(opened(1));
    askReporter(worker, worker.start()!, "saved", "ja", "steps");
    const operation = q.outbox.pending().find((o) => o.target === "github")!;
    const issue = root + "/issues/1";
    const comment = {
      id: 50,
      issue_url: issue,
      user: { id: 7, type: "Bot" },
      created_at: created,
      body: "",
    };
    let writes = 0, lists = 0, reads = 0;
    let candidate: number | undefined, patch: object = {}, revoke = false;
    const send = () =>
      deliverConfigured(q, (canPublish) => ({
        question: githubQuestions({
          botId: 7,
          canPublish,
          version: () => at,
          candidate: (id) => id === operation.id ? candidate : undefined,
          request: async (r) => {
            if (r.method === "POST") {
              writes++;
              comment.body = (await r.json()).body;
              throw Error("receipt lost");
            }
            if (r.url === issue) {
              return Response.json({
                number: 1,
                repository_url: root,
                state: "open",
                assignees: [],
                updated_at: at,
              });
            }
            if (r.url === issue + "/comments?per_page=100") {
              lists++;
              return Response.json(Array(100).fill(comment), {
                headers: {
                  link: "<" + issue + '/comments?page=2>; rel="next"',
                },
              });
            }
            if (r.url !== root + "/issues/comments/50") {
              throw Error("unexpected");
            }
            reads++;
            if (revoke) candidate = undefined;
            return Response.json({ ...comment, ...patch });
          },
        }),
      }), new AbortController().signal);
    await send();
    await send();
    eq(lists, 1);
    for (candidate of [0, -1, 1.5, 1e20]) await send();
    eq(reads, 0);
    candidate = 50;
    for (
      patch of [
        { id: 51 },
        { issue_url: issue + "2" },
        { user: { id: 8, type: "Bot" } },
        { user: { id: 7, type: "User" } },
        { body: comment.body + " " },
        { created_at: "invalid" },
      ]
    ) {
      await send();
      eq(q.outbox.questionReceipt(1, 1), null);
    }
    patch = {};
    revoke = true;
    await send();
    eq(q.outbox.questionReceipt(1, 1), null);
    revoke = false;
    candidate = 50;
    await send();
    eq(reads, 8);
    eq(lists, 1);
    eq(writes, 1);
    eq(q.outbox.questionReceipt(1, 1)?.id, operation.id);
    eq(receiveAnswer(q, response), true);
  } finally {
    q.close();
  }
});

Deno.test("質問送信前に担当または版が変化したら本文を送信しない", async () => {
  const q = new Queue(), worker = new Worker(q, new MockGVisor());
  try {
    q.receive(opened(1));
    askReporter(worker, worker.start()!, "wait", "en", "steps");
    let writes = 0;
    for (
      const patch of [{ assignees: [{}] }, { updated_at: created }, {
        state: "closed",
      }]
    ) {
      await deliverConfigured(q, (check) => ({
        question: githubQuestions({
          botId: 7,
          version: () => at,
          canPublish: check,
          request: (r) => {
            if (r.method !== "GET") writes++;
            return Promise.resolve(
              Response.json({
                number: 1,
                repository_url: root,
                state: "open",
                assignees: [],
                updated_at: at,
                ...patch,
              }),
            );
          },
        }),
      }), new AbortController().signal);
    }
    eq(writes, 0);
    eq(q.outbox.pending().find((o) => o.target === "github")?.uncertain, false);
  } finally {
    q.close();
  }
});
