import { z } from "zod";
import type { Config } from "../storage/types.js";
import type {
  ProviderOAuthConfig,
  ProviderOAuthSpec,
} from "../providers/types.js";
import { chowdeckOAuthSpec } from "../providers/chowdeck.js";

export async function discover<TConfig extends ProviderOAuthConfig = Config>(
  config: TConfig,
  request = fetch,
  spec: ProviderOAuthSpec<TConfig> = chowdeckOAuthSpec as unknown as ProviderOAuthSpec<TConfig>,
) {
  const environment = spec.environment(config);
  const origin = spec.origin(config);
  const resource = spec.resource(config);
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
      authorization_endpoint: z.literal(spec.authorizationEndpoint(origin)),
      token_endpoint: z.literal(spec.tokenEndpoint(origin)),
      client_id_metadata_document_supported: z.literal(true),
      code_challenge_methods_supported: scopes,
      scopes_supported: scopes,
      authorization_response_iss_parameter_supported: z.boolean().optional(),
    })
    .parse(a);
  const desiredScopes = spec.requestedScopes(config);
  const requested = desiredScopes.filter(
    (s) =>
      metadata.scopes_supported.includes(s) &&
      protectedResource.scopes_supported.includes(s),
  );
  if (
    !requested.length ||
    (spec.requireAllScopes(config) &&
      requested.length !== desiredScopes.length) ||
    !protectedResource.authorization_servers.includes(origin) ||
    !metadata.code_challenge_methods_supported.includes("S256")
  )
    throw Error("Incompatible OAuth metadata");
  const cimdPath = spec.cimdPath ?? "/oauth/client-metadata.json";
  const callbackPath = spec.callbackPath ?? "/oauth/callback";
  const client_id = base + cimdPath,
    redirect_uri = base + callbackPath;
  const cimd = {
    client_id,
    client_name: "delvry",
    application_type: "web",
    redirect_uris: [redirect_uri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  return {
    provider: spec.id,
    environment,
    cimdPath,
    callbackPath,
    metadata,
    resource,
    cimd,
    redirect_uri,
    scope: requested.join(" "),
  };
}
export type Discovery = Awaited<ReturnType<typeof discover>>;
