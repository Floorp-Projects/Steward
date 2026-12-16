import { checkDiscord, checkTracking } from "./integration_check.ts";
const signal = new AbortController().signal;
const chat = {
  accountId: "32",
  guildId: "24",
  channelId: "43",
  emergencyId: "44",
};
const tracker = {
  origin: "https://example-steward.atlassian.net",
  accountId: "operator",
  projectId: "1",
  issueTypeId: "2",
  spaceId: "3",
  parentId: "4",
};
async function rejects(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (e) {
    if (!String(e).includes("fixture")) return;
  }
  throw Error("Expected safe failure");
}
function replies(expected: string, values: unknown[]) {
  return (req: Request) => {
    if (
      req.method !== "GET" || req.credentials !== "omit" ||
      req.redirect !== "error" ||
      !req.headers.get("authorization")?.startsWith(expected) ||
      req.url.includes("fixture")
    ) throw Error("fixture");
    return Promise.resolve(Response.json(values.shift()));
  };
}
Deno.test("Discord preflight binds bot and both channels without reading conversation history", async () => {
  const bot = { id: "32", bot: true },
    room = { id: "43", guild_id: "24", type: 15 },
    em = { id: "44", guild_id: "24", type: 0 };
  const run = (items: unknown[]) =>
    checkDiscord(chat, "fixture", signal, replies("Bot ", items));
  await run([bot, room, em]);
  await rejects(() => run([{ ...bot, bot: false }, room, em]));
  await rejects(() => run([bot, room, { ...em, guild_id: "25" }]));
  await rejects(() => run([bot, room, { ...em, type: 15 }]));
});
Deno.test("Atlassian preflight rejects unapproved sites, wrong parents and missing permissions", async () => {
  const me = { active: true, accountId: "operator" },
    project = { id: "1", issueTypes: [{ id: "2", subtask: false }] };
  const yes = { havePermission: true };
  const rights = {
    permissions: {
      BROWSE_PROJECTS: yes,
      CREATE_ISSUES: yes,
      ADD_COMMENTS: yes,
    },
  };
  const parent = { id: "4", spaceId: "3", status: "current" };
  const run = (items: unknown[], config = tracker) =>
    checkTracking(
      config,
      "bot@example.com",
      "fixture",
      signal,
      replies("Basic ", items),
    );
  await run([me, project, rights, parent]);
  await rejects(() =>
    run([me, project, rights, parent], {
      ...tracker,
      origin: "https://other.atlassian.net",
    })
  );
  await rejects(() => run([me, project, {}, parent]));
  await rejects(() => run([me, project, rights, { ...parent, spaceId: "7" }]));
  await rejects(() => run([{ ...me, active: false }, project, rights, parent]));
});
Deno.test("No retries or downstream calls after an ambiguous integration response", async () => {
  let count = 0;
  await rejects(() =>
    checkDiscord(chat, "fixture", signal, () => {
      count++;
      return Promise.resolve(new Response(null, { status: 302 }));
    })
  );
  if (count !== 1) throw Error();
});

Deno.test("Scoped credentials select the two product gateways without trying an alternate site", async () => {
  const cloudId = "11111111-2222-3333-4444-555555555555";
  const yes = { havePermission: true };
  const send = replies("Basic ", [{ active: true, accountId: "operator" }, {
    id: "1",
    issueTypes: [{ id: "2", subtask: false }],
  }, {
    permissions: {
      BROWSE_PROJECTS: yes,
      CREATE_ISSUES: yes,
      ADD_COMMENTS: yes,
    },
  }, { id: "4", spaceId: "3", status: "current" }]);
  await checkTracking(
    { ...tracker, cloudId },
    "bot@example.com",
    "fixture",
    signal,
    (req) => {
      const product = req.url.includes("/wiki/") ? "confluence" : "jira";
      if (
        !req.url.startsWith(
          "https://api.atlassian.com/ex/" + product + "/" + cloudId + "/",
        )
      ) throw Error();
      return send(req);
    },
  );
});
