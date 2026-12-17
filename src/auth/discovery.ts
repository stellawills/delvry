import { z } from "zod";
import type { Config } from "../storage/types.js";
export async function discover(config: Config, request = fetch) {
  const origin =
    config.CHOWDECK_ENV === "sandbox"
      ? "https://console-api.chowdeck.com"
      : "https://api.chowdeck.com";
  const resource = origin + "/mcp";
  const base = config.PUBLIC_BASE_URL;
  if (!base) throw Error("PUBLIC_BASE_URL required");
  const get = async (path: string) => {
    const res = await request(origin + "/.well-known/" + path, {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw Error("Discovery unavailable");
    return res.json();
  };
  const [r, a] = await Promise.all([
    get("oauth-protected-resource/mcp"),
    get("oauth-authorization-server"),
  ]);
  const scopes = z.array(z.string());
  const protectedResource = z
    .object({
      resource: z.literal(resource),
      authorization_servers: scopes,
      scopes_supported: scopes,
    })
    .parse(r);
  const metadata = z
    .object({
      issuer: z.literal(origin),
      authorization_endpoint: z.literal(origin + "/oauth/authorize"),
      token_endpoint: z.literal(origin + "/oauth/token"),
      client_id_metadata_document_supported: z.literal(true),
      code_challenge_methods_supported: scopes,
      scopes_supported: scopes,
      authorization_response_iss_parameter_supported: z.boolean().optional(),
    })
    .parse(a);
  const liveScopes = ["addresses:read", "catalog:read", "orders:read"];
  if (config.CHOWDECK_LIVE_CART === "true") liveScopes.push("cart:write");
  const requested = (
    config.CHOWDECK_ENV === "production"
      ? liveScopes
      : [
          "addresses:read",
          "addresses:write",
          "catalog:read",
          "cart:write",
          "checkout:write",
          "orders:read",
        ]
  ).filter(
    (s) =>
      metadata.scopes_supported.includes(s) &&
      protectedResource.scopes_supported.includes(s),
  );
  if (
    !requested.length ||
    (config.CHOWDECK_ENV === "production" &&
      requested.length !== liveScopes.length) ||
    !protectedResource.authorization_servers.includes(origin) ||
    !metadata.code_challenge_methods_supported.includes("S256")
  )
    throw Error("Incompatible OAuth metadata");
  const client_id = base + "/oauth/client-metadata.json",
    redirect_uri = base + "/oauth/callback";
  const cimd = {
    client_id,
    client_name: "delvry",
    application_type: "web",
    redirect_uris: [redirect_uri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  return { metadata, resource, cimd, redirect_uri, scope: requested.join(" ") };
}
export type Discovery = Awaited<ReturnType<typeof discover>>;
