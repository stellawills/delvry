import { it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { loadConfig } from "../src/config/env.js";
import { openStorage } from "../src/storage/factory.js";
import { discover } from "../src/auth/discovery.js";
import { oauth } from "../src/auth/oauth.js";
import { server } from "../src/auth/server.js";
import { client, transport } from "../src/mcp/client.js";
const origin = "https://console-api.chowdeck.com";
const metadata = {
  issuer: origin,
  authorization_endpoint: origin + "/oauth/authorize",
  token_endpoint: origin + "/oauth/token",
  client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true,
  scopes_supported: ["addresses:read"],
  code_challenge_methods_supported: ["S256"],
};
const cfg = loadConfig({
  PUBLIC_BASE_URL: "https://bot.example.org",
  ENCRYPTION_ACTIVE_KEY_ID: "a",
  ENCRYPTION_KEYS_JSON: JSON.stringify({
    a: Buffer.alloc(32, 1).toString("base64"),
  }),
});
it("rejects discovery from the wrong environment", async () => {
  await expect(
    discover(cfg, async () =>
      Response.json({ resource: "https://api.chowdeck.com/mcp" }),
    ),
  ).rejects.toThrow();
});
it("links, rotates once, probes via SSE and JSON, preserves active login on cancellation and rejects replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oauth-"));
  const db = await openStorage({ ...cfg, SQLITE_PATH: join(dir, "test.db") });
  let challenge = "",
    refreshes = 0,
    init = 0;
  const request: typeof fetch = async (url, options) => {
    if (String(url).includes("protected-resource"))
      return Response.json({
        resource: origin + "/mcp",
        authorization_servers: [origin],
        scopes_supported: ["addresses:read"],
      });
    if (String(url).includes("authorization-server"))
      return Response.json(metadata);
    if (url === metadata.token_endpoint) {
      const body = new URLSearchParams(String(options?.body));
      expect(body.get("resource")).toBe(origin + "/mcp");
      if (body.has("code"))
        expect(
          createHash("sha256")
            .update(body.get("code_verifier")!)
            .digest("base64url"),
        ).toBe(challenge);
      else {
        expect(body.get("refresh_token")).toBe("first");
        refreshes++;
      }
      return Response.json({
        access_token: "access",
        refresh_token: body.has("code") ? "first" : "next",
        expires_in: body.has("code") ? 10 : 3600,
        token_type: "Bearer",
      });
    }
    const { method, id, params } = JSON.parse(String(options?.body));
    const result = (result: object) => ({ jsonrpc: "2.0", id, result });
    if (method === "initialize") {
      init++;
      return Response.json(
        result({
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "mock", version: "1" },
        }),
      );
    }
    expect(new Headers(options?.headers).get("MCP-Protocol-Version")).toBe(
      "2025-11-25",
    );
    if (method === "notifications/initialized")
      return new Response(null, { status: 202 });
    if (method === "tools/list")
      return new Response(
        "data: " +
          JSON.stringify(
            result({
              tools: [
                {
                  name: "get_saved_addresses",
                  inputSchema: { type: "object" },
                },
              ],
            }),
          ) +
          "\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    expect(params.name).toBe("get_saved_addresses");
    return Response.json(
      result({ content: [], structuredContent: { status: "success" } }),
    );
  };
  const d = await discover(cfg, request);
  const auth = oauth(db, cfg, d, request);
  let ref = "";
  const deliver = vi.fn(async (id: string, value?: string) => {
    expect(id).toBe("42");
    ref = value ?? "";
    return "77";
  });
  const app = server(d, db.ready, auth, deliver);
  async function start() {
    const url = new URL(await auth.login("42"));
    challenge = url.searchParams.get("code_challenge")!;
    return (
      "/oauth/callback?" +
      new URLSearchParams({
        state: url.searchParams.get("state")!,
        iss: origin,
        code: "mock",
      })
    );
  }
  try {
    const doc = await app.inject({
      url: "/oauth/client-metadata.json",
      headers: { host: "wrong.example" },
    });
    expect(doc.json()).toEqual(d.cimd);
    const path = await start();
    const responses = await Promise.all([app.inject(path), app.inject(path)]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect(responses[0]?.headers["cache-control"]).toBe("no-store");
    await expect(auth.probe("42")).rejects.toThrow();
    await expect(auth.confirm("43", ref, "77", true)).rejects.toThrow();
    await expect(auth.confirm("42", ref, "78", true)).rejects.toThrow();
    await auth.confirm("42", ref, "77", true);
    await expect(auth.confirm("42", ref, "77", true)).rejects.toThrow();
    await Promise.all([auth.probe("42"), auth.probe("42")]);
    expect(refreshes).toBe(1);
    expect(init).toBe(1);
    const stale = await start();
    expect((await app.inject(await start())).statusCode).toBe(200);
    expect((await app.inject(stale)).statusCode).toBe(400);
    await auth.confirm("42", ref, "77", false);
    expect((await auth.probe("42")).count).toBe(1);
    const denial = (await start()).replace("code=mock", "error=access_denied");
    expect((await app.inject(denial)).statusCode).toBe(200);
    expect((await app.inject(denial)).statusCode).toBe(400);
    await db.transaction(
      { user_id: "tg-42", provider: "chowdeck", environment: "sandbox" },
      (r) => r.update("oauth_tokens", {}, { refresh_in_progress: 1 }),
    );
    await db.sweepAuth(true);
    await expect(auth.probe("42")).rejects.toThrow();
    expect(refreshes).toBe(1);
    const late = await start();
    await auth.logout("42");
    expect((await app.inject(late)).statusCode).toBe(400);
  } finally {
    await app.close();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it.each([401, 429, 503, 200])(
  "does not replay a failed handshake %i",
  async (status) => {
    const send = vi.fn(
      async () =>
        new Response("data: truncated", {
          status,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    await expect(
      client(origin + "/mcp", "token", send).list(),
    ).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    send.mockClear();
    const dispatch = transport(
      origin + "/mcp",
      "token",
      send,
      () => "2025-11-25",
    );
    await expect(
      dispatch("tools/call", { name: "confirm_checkout", arguments: {} }),
    ).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  },
);
