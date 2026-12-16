import {
  checkConfluence,
  checkDiscord,
  checkJira,
} from "../integration_check.ts";
import { floorpSite } from "../atlassian_route.ts";
import { googleKeys, googleProvider } from "../workspace_google.ts";

// Print only check names and outcomes. Never surface an exception or a response body.
const checks = {
  discord: async () => {
    const [accountId, guildId, channelId, emergencyId, token] = required(
      "DISCORD_BOT_ID",
      "DISCORD_GUILD",
      "DISCORD_CHANNEL",
      "DISCORD_EMERGENCY",
      "DISCORD_TOKEN",
    );
    await checkDiscord(
      { accountId, guildId, channelId, emergencyId },
      token,
      AbortSignal.timeout(25000),
    );
    return "bot and channel identities verified";
  },
  jira: async () => {
    const [accountId, projectId, issueTypeId, email, token, cloudId] = required(
      "ATLASSIAN_ACCOUNT",
      "JIRA_PROJECT",
      "JIRA_TYPE",
      "ATLASSIAN_EMAIL",
      "ATLASSIAN_TOKEN",
      "ATLASSIAN_ROUTE",
    );
    await checkJira(
      { origin: floorpSite, accountId, projectId, issueTypeId, cloudId },
      email,
      token,
      AbortSignal.timeout(30000),
    );
    return "identity, issue type, browse/create/comment and absence of delete permission verified";
  },
  confluence: async () => {
    const [spaceId, parentId, email, cloudId] = required(
      "CONFLUENCE_SPACE",
      "CONFLUENCE_PARENT",
      "ATLASSIAN_EMAIL",
      "ATLASSIAN_ROUTE",
    );
    const token = Deno.env.get("STEWARD_CONFLUENCE_TOKEN") ??
      required("ATLASSIAN_TOKEN")[0];
    await checkConfluence(
      { origin: floorpSite, spaceId, parentId, cloudId },
      email,
      token,
      AbortSignal.timeout(10000),
    );
    return "parent and space verified for reading only";
  },
  workspace: async () => {
    const [audience, secret, origin] = required(
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
      "DASHBOARD_ORIGIN",
    );
    googleProvider({ audience, secret, origin, directory: () => new Map() });
    await googleKeys(AbortSignal.timeout(9000));
    return "configuration shape and signing keys only; interactive login still required";
  },
};
class Absent extends Error {}
function required(...keys: string[]) {
  const values = keys.map((key) => Deno.env.get("STEWARD_" + key));
  if (values.some((v) => !v)) throw new Absent();
  return values as string[];
}
if (import.meta.main) {
  for (const [name, check] of Object.entries(checks)) {
    try {
      console.log(name, await check());
    } catch (e) {
      console.error(
        name,
        e instanceof Absent ? "not configured" : "verification failed",
      );
      Deno.exitCode = 1;
    }
  }
}
