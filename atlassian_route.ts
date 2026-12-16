export const floorpSite = "https://example-steward.atlassian.net";
export const floorpCloudId = "00000000-0000-4000-8000-000000000001";
export function atlassianEndpoint(
  product: "jira" | "confluence",
  cloudId: string,
) {
  if (cloudId !== floorpCloudId) throw Error("Floorp cloud ID required");
  return "https://api.atlassian.com/ex/" + product + "/" + cloudId;
}
export function trackingEndpoint(
  site: { origin: string; cloudId?: string },
  path: string,
) {
  const url = new URL(site.origin);
  if (
    url.protocol !== "https:" || url.origin !== site.origin ||
    !path.startsWith("/") || path.startsWith("//")
  ) throw Error("Invalid tracking endpoint");
  if (url.hostname.endsWith(".invalid") && site.cloudId === undefined) {
    return site.origin + path;
  }
  if (site.origin !== floorpSite || !site.cloudId) {
    throw Error("Unbound tracking site");
  }
  const product = path.startsWith("/rest/api/3/")
    ? "jira"
    : path.startsWith("/wiki/api/v2/")
    ? "confluence"
    : null;
  if (!product) throw Error("Invalid product route");
  const endpoint = atlassianEndpoint(product, site.cloudId);
  const result = new URL(endpoint + path);
  if (
    !result.href.startsWith(
      endpoint + (product === "jira" ? "/rest/api/3/" : "/wiki/api/v2/"),
    )
  ) throw Error("Unexpected route");
  return result.href;
}

export type ProductTokens = string | { jira: string; confluence: string };
export function productAuth(
  email: string,
  tokens: ProductTokens,
  product: "jira" | "confluence",
) {
  const value = typeof tokens === "string" ? tokens : tokens[product];
  if (!/^[^\s:]+@[^\s:]+$/.test(email) || !value || /\s/.test(value)) {
    throw Error("Invalid service configuration");
  }
  return "Basic " + new TextEncoder().encode(email + ":" + value).toBase64();
}

// Only the operations produced by CloudTracking may receive credentials.
export function trackingTransport(
  cloudId: string,
  email: string,
  tokens: ProductTokens,
  send: (req: Request) => Promise<Response> = fetch,
) {
  const jira = atlassianEndpoint("jira", cloudId) + "/rest/api/3/";
  const wiki = atlassianEndpoint("confluence", cloudId) + "/wiki/api/v2/";
  const auth = {
    jira: productAuth(email, tokens, "jira"),
    confluence: productAuth(email, tokens, "confluence"),
  };
  return async (request: Request) => {
    const { url, method } = request;
    const product = url.startsWith(jira)
      ? "jira"
      : url.startsWith(wiki)
      ? "confluence"
      : null;
    const prefix = product === "jira" ? jira : wiki;
    const path = url.slice(prefix.length).split("?")[0];
    const read = method === "GET" &&
      (product === "jira"
        ? /^(?:search\/jql|issue\/\d+(?:\/comment(?:\/\d+)?)?)$/.test(path)
        : /^pages(?:\/\d+)?$/.test(path));
    const write = !url.includes("?") &&
      (product === "jira"
        ? method === "POST" && /^issue(?:\/\d+\/comment)?$/.test(path)
        : (method === "POST" && path === "pages") ||
          (method === "PUT" && /^pages\/\d+$/.test(path)));
    if (
      !product || (!read && !write) || url.includes("#") ||
      request.redirect !== "error" || request.credentials !== "omit" ||
      request.headers.has("authorization")
    ) throw Error("Unapproved tracking request");
    const outbound = new Request(request);
    outbound.headers.set("authorization", auth[product]);
    return await send(outbound);
  };
}
