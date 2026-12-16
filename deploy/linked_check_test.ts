import { linked } from "./linked_check.ts";
import { floorpCloudId } from "../atlassian_route.ts";
const keys = {
  cloud: floorpCloudId,
  token: "fixture",
  email: "test@example.invalid",
  discord: "fake",
};
for (const fault of ["none", "forum", "lost", "other-guild", "wrong-head"]) {
  Deno.test("linked delivery " + fault, async () => {
    const records = new Map<string, string>(),
      started = new Set<string>(),
      writes: string[] = [];
    const store = {
      read: (s: string) => records.get(s) ?? null,
      save: (s: string, id: string) => records.set(s, id),
      start: (s: string) => {
        if (started.has(s)) throw Error();
        started.add(s);
      },
    };
    const channel = "1000000000000000002";
    const me = { active: true, accountId: "qa" };
    const author = { id: "15", bot: true };
    const proj = {
      id: "10001",
      key: "KAN",
      issueTypes: [{ id: "10009", name: "タスク", subtask: false }],
    };
    const issue = { key: "KAN-9999", fields: {} };
    const page = { id: "25", body: {} };
    const msg = {
      id: "31",
      author,
      channel_id: fault === "forum" ? "31" : channel,
      content: "",
    };
    const note = { id: "99", author: me };
    async function send(r: Request) {
      const u = new URL(r.url), path = u.pathname;
      const json = Response.json.bind(Response);
      if (r.method === "POST") {
        writes.push(path);
        const b = await r.json();
        if (path.endsWith("/issue")) {
          issue.fields = { ...b.fields, creator: me };
          return json(issue);
        }
        if (path.endsWith("/pages")) {
          Object.assign(page, b, { body: { storage: b.body } });
          return json(page);
        }
        if (path.endsWith("/comment")) {
          Object.assign(note, b);
          return json(note);
        }
        if (
          !path.endsWith(
            "/" + channel + (fault === "forum" ? "/threads" : "/messages"),
          )
        ) throw Error();
        const data = b.message ?? b;
        if (
          data.allowed_mentions.parse.length ||
          data.content.includes("atlassian.net")
        ) throw Error();
        msg.content = data.content;
        if (fault === "lost") throw Error();
        return json(msg);
      }
      if (path.endsWith("/pulls/3328")) {
        return json({
          number: 3328,
          state: "open",
          draft: true,
          merged: false,
          user: { login: "floorp-steward[bot]" },
          head: {
            sha: fault === "wrong-head"
              ? "a"
              : "903044af0a98756767fa3d1a28c01559442869cb",
            ref: "steward/3327",
          },
          base: {
            ref: "main",
            sha: "3695858213785112b42731ddf723347f206b9649",
          },
          changed_files: 1,
          body: "#3327",
        });
      }
      if (path.endsWith("/myself")) return json(me);
      if (path.endsWith("/project/KAN")) {
        return json({ key: proj.key, id: proj.id });
      }
      if (path.endsWith("/issue/createmeta/KAN/issuetypes")) {
        return json({ issueTypes: proj.issueTypes });
      }
      if (path.endsWith("/mypermissions")) {
        return json({
          permissions: Object.fromEntries(
            [
              "BROWSE_PROJECTS",
              "CREATE_ISSUES",
              "ADD_COMMENTS",
              "DELETE_ISSUES",
            ].map((k) => [k, { havePermission: k !== "DELETE_ISSUES" }]),
          ),
        });
      }
      if (path.endsWith("/pages/10000002")) {
        return json({
          spaceId: "100001",
          status: "current",
          id: "10000002",
          version: { number: 2 },
        });
      }
      if (path.endsWith("/@me")) return json(author);
      if (path.endsWith("/" + channel)) {
        return json({
          id: channel,
          guild_id: fault === "other-guild" ? "1" : "1000000000000000001",
          type: fault === "forum" ? 15 : 0,
        });
      }
      if (path.endsWith("/search/jql")) return json({ issues: [] });
      if (path.endsWith("/KAN-9999")) return json(issue);
      if (path.endsWith("/pages")) return json({ results: [] });
      if (path.endsWith("/pages/25")) return json(page);
      if (path.endsWith("/messages/31")) return json(msg);
      if (path.endsWith("/comment/99")) return json(note);
      throw Error("unknown route");
    }
    for (let i = 0; i < 2; i++) {
      const ok = await linked(keys, store, send, () => {}).then(
        () => true,
        () => false,
      );
      if (
        ok !== (fault === "none" || fault === "forum") ||
        writes.length !== (ok ? 4 : fault === "lost" ? 3 : 0)
      ) throw Error("Unexpected dispatch " + writes.length);
    }
  });
}
