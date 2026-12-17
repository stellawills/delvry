import { randomBytes, randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import type { openStorage } from "../storage/factory.js";
import type { Config } from "../storage/types.js";
import type { Discovery } from "./discovery.js";
import { client, HttpFailure } from "../mcp/client.js";
type Storage = Awaited<ReturnType<typeof openStorage>>;
export class LoginRequired extends Error {}
const random = () => randomBytes(32).toString("base64url");
const tokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
  token_type: z.string().regex(/^bearer$/i),
});
export function oauth(db: Storage, cfg: Config, d: Discovery, request = fetch) {
  const locks = new Map<string, Promise<void>>();
  const clients = new Map<string, ReturnType<typeof client>>();
  const params = { client_id: d.cimd.client_id, resource: d.resource };
  function checkGrant(scope: string) {
    if (
      cfg.CHOWDECK_ENV === "production" &&
      scope.split(" ").some((s) => !d.scope.split(" ").includes(s))
    )
      throw Error("Unexpected live grant");
  }
  function user(id: string) {
    const owner = {
      user_id: "tg-" + id,
      provider: "chowdeck",
      environment: cfg.CHOWDECK_ENV,
    } as const;
    function run<T>(
      job: (
        r: Parameters<Parameters<Storage["transaction"]>[1]>[0],
      ) => Promise<T>,
    ) {
      return db.transaction(owner, job) as Promise<T>;
    }
    function locked<T>(job: () => Promise<T>) {
      const result = (locks.get(id) ?? Promise.resolve()).then(job);
      const tail = result.then(
        () => {},
        () => {},
      );
      locks.set(id, tail);
      return result.finally(() => {
        if (locks.get(id) === tail) locks.delete(id);
      });
    }
    return { locked, run };
  }
  async function exchange(args: Record<string, string>, scope: string) {
    await db.verify();
    const res = await request(d.metadata.token_endpoint, {
      method: "POST",
      body: new URLSearchParams({ ...params, ...args }),
      signal: AbortSignal.timeout(12000),
      redirect: "error",
    });
    if (!res.ok) throw Error("Token exchange failed");
    const t = tokens.parse(await res.json());
    checkGrant(t.scope ?? scope);
    return {
      access_token_enc: t.access_token,
      refresh_token_enc: t.refresh_token,
      scopes: (t.scope ?? scope)
        .split(" ")
        .filter((s) => scope.split(" ").includes(s))
        .join(" "),
      access_expires_at: Date.now() + t.expires_in * 1000,
      updated_at: Date.now(),
      refresh_in_progress: 0,
    };
  }
  async function login(id: string) {
    const { run, locked } = user(id);
    return locked(async () => {
      const state = random(),
        verifier = random();
      await run(async (r) => {
        if (!(await r.list("channel_users")).length)
          await r.insert("channel_users", {
            channel: "telegram",
            external_user_id: id,
            ai_enabled: 0,
            created_at: Date.now(),
          });
        await r.remove("oauth_states");
        await r.remove("pending_oauth_links");
        await r.insert("oauth_states", {
          state,
          private_chat_id: id,
          code_verifier_enc: verifier,
          redirect_uri: d.redirect_uri,
          expires_at: Date.now() + 300000,
        });
      });
      const query = new URLSearchParams({
        ...params,
        state,
        redirect_uri: d.redirect_uri,
        response_type: "code",
        scope: d.scope,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
      });
      return d.metadata.authorization_endpoint + "?" + query;
    });
  }
  async function callback(
    query: URLSearchParams,
    deliver: (id: string, ref?: string) => Promise<string>,
  ) {
    const state = query.get("state") ?? "";
    if (
      !/^[\w-]{43}$/.test(state) ||
      ["state", "code", "iss", "error"].some((k) => query.getAll(k).length > 1)
    )
      throw Error("Invalid callback");
    const key = await db.stateOwner(state);
    if (!key?.startsWith("tg-")) throw Error("Invalid state");
    const id = key.slice(3),
      { run, locked } = user(id);
    return locked(async () => {
      const row = await run(async (r) => {
        const [s] = await r.list("oauth_states", {
          state,
          private_chat_id: id,
        });
        if (!s || !(await r.remove("oauth_states", { state })))
          throw Error("Invalid state");
        return s;
      });
      if (
        Number(row.expires_at) <= Date.now() ||
        row.redirect_uri !== d.redirect_uri
      )
        throw Error("Expired");
      const code = query.get("code");
      if (query.has("error") || !code) {
        await deliver(id);
        return;
      }
      if (
        (query.has("iss") ||
          d.metadata.authorization_response_iss_parameter_supported) &&
        query.get("iss") !== d.metadata.issuer
      )
        throw Error("Issuer mismatch");
      const credentials = await exchange(
        {
          grant_type: "authorization_code",
          code,
          code_verifier: String(row.code_verifier_enc),
          redirect_uri: d.redirect_uri,
        },
        d.scope,
      );
      const attempt_id = random(),
        filter = { attempt_id };
      await run((r) =>
        r.insert("pending_oauth_links", {
          attempt_id,
          credentials_enc: JSON.stringify(credentials),
          private_chat_id: id,
          status: "draft",
          expires_at: Date.now() + 300000,
        }),
      );
      try {
        const message_id = await deliver(id, attempt_id);
        if (
          !(await run((r) =>
            r.update(
              "pending_oauth_links",
              { ...filter, status: "draft" },
              { message_id, status: "pending" },
            ),
          ))
        )
          throw Error("Expired");
      } catch (e) {
        await run((r) => r.remove("pending_oauth_links", filter));
        throw e;
      }
    });
  }
  async function confirm(
    id: string,
    attempt_id: string,
    message_id: string,
    yes: boolean,
  ) {
    const { run, locked } = user(id);
    return locked(async () => {
      await run(async (r) => {
        const [link] = await r.list("pending_oauth_links", {
          attempt_id,
          message_id,
          private_chat_id: id,
          status: "pending",
        });
        if (!link || Number(link.expires_at) <= Date.now())
          throw Error("Invalid confirmation");
        await r.remove("pending_oauth_links", { attempt_id });
        if (!yes) return;
        await r.remove("oauth_tokens");
        await r.remove("conversation_sessions");
        await r.remove("pending_approvals", { status: "pending" });
        await r.insert("oauth_tokens", {
          ...JSON.parse(String(link.credentials_enc)),
          generation: randomUUID(),
          refresh_issued_at: Date.now(),
        });
      });
      clients.delete(id);
    });
  }
  async function logout(id: string, erase = false) {
    const { run, locked } = user(id);
    return locked(async () => {
      clients.delete(id);
      await run(async (r) => {
        await r.remove("oauth_states");
        await r.remove("pending_oauth_links");
        await r.remove("oauth_tokens");
        await r.remove("conversation_sessions");
        await r.remove("pending_approvals", { status: "pending" });
        if (erase) {
          await r.remove("pending_approvals");
          await r.remove("orders");
          const [guard] = await r.list("checkout_guards");
          for (const a of await r.list("checkout_attempts")) {
            if (a.id !== guard?.attempt_id)
              await r.remove("checkout_attempts", { id: String(a.id) });
          }
          if (guard) {
            await r.update("channel_users", {}, { ai_enabled: 0 });
            await r.update(
              "checkout_attempts",
              { id: String(guard.attempt_id) },
              { resolution: "delete_requested" },
            );
          } else await r.remove("channel_users");
        }
      });
    });
  }
  async function connection<T>(
    id: string,
    job: (
      mcp: ReturnType<typeof client>,
      scopes: string,
      generation: string,
    ) => Promise<T>,
  ) {
    const { run, locked } = user(id);
    return locked(async () => {
      const [row] = await run((r) => r.list("oauth_tokens"));
      if (!row) throw new LoginRequired("Login required");
      checkGrant(String(row.scopes));
      const filter = { generation: String(row.generation) };
      if (
        Number(row.access_expires_at) <= Date.now() + 30000 ||
        Number(row.refresh_in_progress)
      ) {
        clients.delete(id);
        try {
          if (
            Number(row.refresh_in_progress) ||
            !(await run((r) =>
              r.update(
                "oauth_tokens",
                { ...filter, refresh_in_progress: 0 },
                { refresh_in_progress: 1 },
              ),
            ))
          )
            throw Error();
          const next = await exchange(
            {
              grant_type: "refresh_token",
              refresh_token: String(row.refresh_token_enc),
            },
            String(row.scopes),
          );
          if (!(await run((r) => r.update("oauth_tokens", filter, next))))
            throw Error();
          Object.assign(row, next);
        } catch {
          await run((r) => r.remove("oauth_tokens", filter));
          throw new LoginRequired("Login required");
        }
      }
      const mcp =
        clients.get(id) ??
        client(
          d.resource,
          String(row.access_token_enc),
          request,
          cfg.CHOWDECK_LIVE_CART === "true" &&
            String(row.scopes).split(" ").includes("cart:write"),
        );
      clients.set(id, mcp);
      try {
        return await job(mcp, String(row.scopes), filter.generation);
      } catch (e) {
        clients.delete(id);
        if (e instanceof HttpFailure && e.status === 401)
          await run((r) => r.remove("oauth_tokens", filter));
        throw e;
      }
    });
  }
  async function probe(id: string) {
    return connection(id, async (mcp, scopes) => {
      const tools = await mcp.list();
      await mcp.addresses(scopes);
      return {
        protocol: mcp.protocol(),
        count: tools.length,
        paymentSchemas: tools
          .filter((t) =>
            ["get_payment_options", "confirm_checkout"].includes(t.name),
          )
          .map((t) => t.name),
      };
    });
  }
  return { login, callback, confirm, logout, probe, connection };
}
