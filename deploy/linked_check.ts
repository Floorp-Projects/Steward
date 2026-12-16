// Single authorized integration test. Refuse to create artifacts for any other issue.
import {
  atlassianEndpoint,
  floorpCloudId,
  productAuth,
} from "../atlassian_route.ts";
import { parseUniqueJson } from "../unique_json.ts";
const base = "3695858213785112b42731ddf723347f206b9649",
  head = "903044af0a98756767fa3d1a28c01559442869cb";
const repo = "Floorp-Projects/Floorp", web = "https://github.com/" + repo;
const channel = "1000000000000000002", guild = "1000000000000000001";
const parentId = "10000002", spaceId = "100001", label = "floorp-steward-3327";
const summary = "Floorp Steward 連携試験 #3327 → Draft PR #3328";
const title = summary + "（合成案件）";
const report =
  "自動連携の試験です。対応は不要です。設定の復元例で false・0・空文字列を保持する変更を検証し、修正後に8ケースが成功しました。製品の正式QAは未実施です。マージしません。";
const issue = web + "/issues/3327", pr = web + "/pull/3328";
const urls = {
  github: "https://api.github.com/repos/" + repo,
  discord: "https://discord.com/api/v10",
  jira: atlassianEndpoint("jira", floorpCloudId) + "/rest/api/3",
  wiki: atlassianEndpoint("confluence", floorpCloudId) + "/wiki/api/v2",
};
type Keys = { cloud: string; email: string; token: string; discord: string };
type Stage = "jira" | "wiki" | "discord" | "link";
type Store = {
  start: (s: Stage) => void;
  read: (s: Stage) => string | null;
  save: (s: Stage, id: string) => void;
};
function check(x: unknown): asserts x {
  if (!x) throw Error("Held");
}
const numeric = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,24}$/.test(value);
export async function linked(
  keys: Keys,
  ledger: Store,
  send: (r: Request) => Promise<Response>,
  log: (s: string) => void,
) {
  check(
    keys.cloud === floorpCloudId && keys.discord && !/\s/.test(keys.discord),
  );
  const auth = {
    github: "",
    jira: productAuth(keys.email, keys.token, "jira"),
    wiki: productAuth(keys.email, keys.token, "confluence"),
    discord: "Bot " + keys.discord,
  };
  async function call(service: keyof typeof urls, path: string, body?: object) {
    const headers = new Headers({
      accept: "application/json",
      "user-agent": "Floorp-Steward/1.0",
    });
    if (auth[service]) headers.set("authorization", auth[service]);
    if (body) headers.set("content-type", "application/json");
    const r = await send(
      new Request(urls[service] + path, {
        method: body ? "POST" : "GET",
        headers,
        signal: AbortSignal.timeout(14000),
        credentials: "omit",
        redirect: "error",
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    log(service + " " + (body ? "POST" : "GET") + " " + r.status);
    check(
      r.ok && !r.redirected &&
        r.headers.get("content-type")?.startsWith("application/json"),
    );
    const bytes = new Uint8Array(await r.arrayBuffer());
    check(bytes.length < 2097152);
    return parseUniqueJson(bytes);
  }
  const pull = await call("github", "/pulls/3328");
  check(
    pull.number === 3328 && pull.state === "open" && pull.draft === true &&
      !pull.merged && pull.user?.login === "floorp-steward[bot]" &&
      pull.head?.sha === head && pull.head?.ref === "steward/3327" &&
      pull.base?.sha === base && pull.base?.ref === "main" &&
      pull.changed_files === 1 && pull.body?.includes("#3327"),
  );
  const me = await call("jira", "/myself");
  check(me.active && me.accountId);
  const proj = await call("jira", "/project/KAN");
  check(proj.key === "KAN" && proj.id === "10001");
  // Pinned to the KAN Task returned by create metadata, independent of locale.
  const taskId = "10009";
  const metadata = await call(
    "jira",
    "/issue/createmeta/KAN/issuetypes?maxResults=50",
  );
  const types = metadata.issueTypes ?? metadata.values;
  check(
    Array.isArray(types) &&
      types.some((t) => t.id === taskId && t.subtask === false),
  );
  log("KAN task verified");
  const grants = (await call(
    "jira",
    "/mypermissions?projectId=" + proj.id +
      "&permissions=BROWSE_PROJECTS,CREATE_ISSUES,ADD_COMMENTS,DELETE_ISSUES",
  )).permissions;
  check(
    grants.DELETE_ISSUES.havePermission === false &&
      ["BROWSE_PROJECTS", "CREATE_ISSUES", "ADD_COMMENTS"].every((k) =>
        grants[k].havePermission === true
      ),
  );
  const parent = await call("wiki", "/pages/" + parentId);
  check(
    parent.spaceId === spaceId && parent.status === "current" &&
      parent.id === parentId && parent.version?.number === 2,
  );
  const bot = await call("discord", "/users/@me");
  check(bot.bot && numeric(bot.id));
  const room = await call("discord", "/channels/" + channel);
  check(room.guild_id === guild && room.id === channel);
  log("channel type " + Number(room.type));
  check(
    [0, 5, 11, 12, 15].includes(room.type) && !room.thread_metadata?.archived &&
      !room.thread_metadata?.locked,
  );
  const forum = room.type === 15;
  if (forum) check(!(room.flags & 16));
  log("approved destinations verified");
  const description = [report, issue, pr, "検証コミット " + head];
  const doc = (rows: string[]) => ({
    type: "doc",
    version: 1,
    content: rows.map((text) => ({
      type: "paragraph",
      content: [{ type: "text", text }],
    })),
  });
  let key = ledger.read("jira");
  if (!key) {
    const found = await call(
      "jira",
      "/search/jql?" +
        new URLSearchParams({
          jql: 'project = KAN AND labels = "' + label + '"',
          maxResults: "1",
          fields: "key",
        }),
    );
    check(found.issues.length === 0 && !found.nextPageToken);
    ledger.start("jira");
    const result = await call("jira", "/issue", {
      fields: {
        project: { id: proj.id },
        issuetype: { id: taskId },
        summary,
        description: doc(description),
        labels: [label],
      },
    });
    check(/^KAN-[1-9]\d*$/.test(result.key));
    key = String(result.key);
    ledger.save("jira", key);
  }
  check(/^KAN-[1-9]\d*$/.test(key));
  const current = await call(
    "jira",
    "/issue/" + key +
      "?fields=creator,summary,labels,project,issuetype,description",
  );
  check(
    current.key === key && current.fields.creator.accountId === me.accountId &&
      current.fields.project.id === proj.id &&
      current.fields.issuetype.id === taskId &&
      current.fields.summary === summary &&
      current.fields.labels.includes(label) &&
      JSON.stringify(current.fields.description).includes(head),
  );
  log("Verified " + key);
  let page = ledger.read("wiki");
  if (!page) {
    const pages = await call(
      "wiki",
      "/pages?" +
        new URLSearchParams({ "space-id": spaceId, title, limit: "2" }),
    );
    check(pages.results.length === 0);
    ledger.start("wiki");
    const result = await call("wiki", "/pages", {
      spaceId,
      parentId,
      status: "current",
      title,
      body: {
        representation: "storage",
        value: description.map((t) => "<p>" + t + "</p>").join("") +
          '<p><a href="https://example-steward.atlassian.net/browse/' + key +
          '">' + key + "</a></p>",
      },
    });
    check(numeric(result.id));
    page = String(result.id);
    ledger.save("wiki", page);
  }
  check(numeric(page));
  const child = await call("wiki", "/pages/" + page + "?body-format=storage");
  check(
    child.id === page && child.parentId === parentId &&
      child.spaceId === spaceId && child.title === title &&
      child.status === "current" && child.body.storage.value.includes(head) &&
      child.body.storage.value.includes(key),
  );
  log("Verified page " + page);
  const msg = {
    content: [summary, report, "<" + issue + ">", "<" + pr + ">"].join("\n"),
    allowed_mentions: { parse: [] },
    flags: 4,
  };
  let mid = ledger.read("discord");
  if (!mid) {
    ledger.start("discord");
    const result = forum
      ? await call("discord", "/channels/" + channel + "/threads", {
        name: summary,
        message: msg,
        auto_archive_duration: 1440,
      })
      : await call("discord", "/channels/" + channel + "/messages", {
        ...msg,
        nonce: "steward-linked-3327",
        enforce_nonce: true,
      });
    check(numeric(result.id));
    mid = String(result.id);
    ledger.save("discord", mid);
  }
  check(numeric(mid));
  const dest = forum ? mid : channel;
  const posted = await call(
    "discord",
    "/channels/" + dest + "/messages/" + mid,
  );
  check(
    posted.id === mid && posted.channel_id === dest &&
      posted.author.id === bot.id && posted.content === msg.content,
  );
  log("Verified Discord " + dest + "/" + mid);
  const wikiUrl =
    "https://example-steward.atlassian.net/wiki/spaces/FI/pages/" + page;
  const discordUrl = "https://discord.com/channels/" + guild + "/" + dest +
    "/" + mid;
  let cid = ledger.read("link");
  if (!cid) {
    ledger.start("link");
    const link = await call("jira", "/issue/" + key + "/comment", {
      body: doc(["試験記録", wikiUrl, discordUrl]),
    });
    check(numeric(link.id));
    cid = String(link.id);
    ledger.save("link", cid);
  }
  check(numeric(cid));
  const note = await call("jira", "/issue/" + key + "/comment/" + cid);
  check(
    note.author.accountId === me.accountId &&
      [wikiUrl, discordUrl].every((t) => JSON.stringify(note.body).includes(t)),
  );
  log("Cross-service receipts verified");
}
if (import.meta.main) {
  try {
    const keys = JSON.parse(await new Response(Deno.stdin.readable).text());
    const persist = (path: string, id: string) => {
      const file = Deno.openSync(path, {
        write: true,
        createNew: true,
        mode: 0o600,
      });
      try {
        const bytes = new TextEncoder().encode(id);
        check(file.writeSync(bytes) === bytes.length);
        file.syncSync();
      } finally {
        file.close();
      }
      const d = Deno.openSync(".", { read: true });
      try {
        d.syncSync();
      } finally {
        d.close();
      }
    };
    await linked(
      keys,
      {
        start: (s) => persist(s + ".sent", "3327"),
        save: (s, id) => persist(s + ".receipt", id),
        read: (s) => {
          try {
            return Deno.readTextFileSync(s + ".receipt");
          } catch (e) {
            if (e instanceof Deno.errors.NotFound) return null;
            throw e;
          }
        },
      },
      fetch,
      console.log,
    );
  } catch {
    console.error("Held. Reconcile dispatched stages before retry.");
    Deno.exitCode = 1;
  }
}
