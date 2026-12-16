import { atlassianEndpoint, productAuth } from "../atlassian_route.ts";
import { providerJson } from "../provider_json.ts";
import { googleKeys, googleProvider } from "../workspace_google.ts";
const env = (name: string) => {
  const v = Deno.env.get("STEWARD_" + name);
  if (!v || /\s/.test(v)) throw Error();
  return v;
};
async function probe(
  label: string,
  operation: (
    get: (path: string, auth: string) => Promise<Record<string, unknown>>,
  ) => Promise<boolean>,
) {
  let status = 0;
  try {
    const ok = await operation((url, auth) =>
      providerJson(
        async (req) => {
          req.headers.set("authorization", auth);
          const res = await fetch(req);
          status = res.status;
          return res;
        },
        url,
        AbortSignal.timeout(9000),
      )
    );
    if (!ok) throw Error();
    console.log(label, "OK");
  } catch {
    Deno.exitCode = 1;
    console.log(label, "unverified", status || "configuration/network");
  }
}
const base = (p: "jira" | "confluence") =>
  atlassianEndpoint(p, env("ATLASSIAN_ROUTE"));
const auth = (p: "jira" | "confluence") =>
  productAuth(
    env("ATLASSIAN_EMAIL"),
    p === "confluence" && Deno.env.has("STEWARD_CONFLUENCE_TOKEN")
      ? env("CONFLUENCE_TOKEN")
      : env("ATLASSIAN_TOKEN"),
    p,
  );
if (import.meta.main) {
  if (!Deno.args.includes("--wiki-only")) {
    await probe("Discord bot identity", async (get) => {
      const me = await get(
        "https://discord.com/api/v10/users/@me",
        "Bot " + env("DISCORD_TOKEN"),
      );
      return me.bot === true && typeof me.id === "string" &&
        /^\d+$/.test(me.id);
    });
  }
  if (
    !Deno.args.includes("--wiki-only") && !Deno.args.includes("--discord-wiki")
  ) {
    await probe("Jira active account", async (get) => {
      const me = await get(base("jira") + "/rest/api/3/myself", auth("jira"));
      return me.active === true && typeof me.accountId === "string" &&
        !!me.accountId;
    });
    await probe("Jira KAN permissions", async (get) => {
      const p = await get(
        base("jira") +
          "/rest/api/3/mypermissions?projectKey=KAN&permissions=BROWSE_PROJECTS,CREATE_ISSUES,ADD_COMMENTS,DELETE_ISSUES",
        auth("jira"),
      );
      const grants = p.permissions as Record<
        string,
        { havePermission: boolean }
      >;
      return ["BROWSE_PROJECTS", "CREATE_ISSUES", "ADD_COMMENTS"].every((k) =>
        grants[k]?.havePermission === true
      ) && grants.DELETE_ISSUES?.havePermission === false;
    });
  }
  await probe("Confluence FI lookup", async (get) => {
    const data = await get(
      base("confluence") + "/wiki/api/v2/spaces?keys=FI&limit=1",
      auth("confluence"),
    );
    if (Array.isArray(data.results) && data.results.length === 0) {
      console.log("FI not visible in results");
    }
    return Array.isArray(data.results) && data.results.length === 1 &&
      data.results[0]?.key === "FI" && data.results[0]?.id === "100001";
  });
  await probe("Confluence requirements metadata", async (get) => {
    const page = await get(
      base("confluence") + "/wiki/api/v2/pages/10000001",
      auth("confluence"),
    );
    return page.id === "10000001" && page.spaceId === "100001" &&
      page.status === "current";
  });
  await probe("Confluence FI space read", async (get) => {
    const space = await get(
      base("confluence") + "/wiki/api/v2/spaces/100001",
      auth("confluence"),
    );
    return space.id === "100001" && space.key === "FI";
  });
  if (
    !Deno.args.includes("--wiki-only") && !Deno.args.includes("--discord-wiki")
  ) {
    await probe("Google client shape and signing keys only", async () => {
      googleProvider({
        audience: env("GOOGLE_CLIENT_ID"),
        secret: env("GOOGLE_CLIENT_SECRET"),
        origin: "https://steward.ex.invalid",
        directory: () => new Map(),
      });
      await googleKeys(AbortSignal.timeout(9000));
      return true;
    });
  }
}
