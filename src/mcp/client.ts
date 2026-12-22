import {
  InitializeResultSchema,
  ListToolsResultSchema,
  CallToolResultSchema,
  JSONRPCMessageSchema,
  LATEST_PROTOCOL_VERSION,
} from "@modelcontextprotocol/sdk/types.js";
import { createParser } from "eventsource-parser";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";

export type McpPolicy = {
  readonly allowedTools?: ReadonlySet<string>;
  readonly retryableReadTools?: ReadonlySet<string>;
  readonly allowStatefulSession?: boolean;
};

export class HttpFailure extends Error {
  constructor(
    readonly status: number,
    readonly retryAfter = 0,
  ) {
    super("MCP HTTP failure");
  }
}

async function response(res: Response, id: string) {
  const mime = res.headers.get("content-type")?.split(";")[0]?.trim();
  if (
    !res.body ||
    !["text/event-stream", "application/json"].includes(mime ?? "")
  )
    throw Error("Unsupported MCP response");
  let result: unknown;
  function parse(text: string) {
    const msg = JSONRPCMessageSchema.parse(JSON.parse(text));
    if (!("id" in msg)) return;
    if (msg.id !== id) throw Error("Unexpected RPC id");
    if ("error" in msg) throw Error("RPC error");
    if (!("result" in msg)) throw Error("Invalid RPC response");
    result = msg.result;
  }
  const stream = mime === "text/event-stream";
  const parser = createParser({ onEvent: (e) => parse(e.data) });
  let size = 0,
    json = "";
  const reader = res.body.getReader(),
    decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2097152) throw Error("MCP response too large");
      const text = decoder.decode(value, { stream: true });
      if (stream) {
        parser.feed(text);
        if (result !== undefined) return result;
      } else json += text;
    }
    if (!stream) parse(json + decoder.decode());
    if (result === undefined) throw Error("Incomplete response");
    return result;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const legacyLiveCartTools = new Set([
  "get_cart",
  "create_cart",
  "update_cart",
  "discover_vouchers",
]);
const legacyLiveReads = new Set([
  "get_saved_addresses",
  "search_restaurants",
  "get_restaurant_menu",
  "get_order_status",
  "get_order_timeline",
]);
const defaultRetryableReads = new Set(["get_saved_addresses"]);

function resolvePolicy(
  resource: string,
  policyOrLiveCart?: boolean | McpPolicy,
): McpPolicy {
  if (policyOrLiveCart && typeof policyOrLiveCart === "object") {
    return policyOrLiveCart;
  }
  const liveCart = policyOrLiveCart === true;
  if (resource === "https://console-api.chowdeck.com/mcp") {
    return { retryableReadTools: defaultRetryableReads };
  }
  const allowedTools = new Set(legacyLiveReads);
  if (resource === "https://api.chowdeck.com/mcp" && liveCart) {
    for (const tool of legacyLiveCartTools) allowedTools.add(tool);
  }
  return {
    allowedTools,
    retryableReadTools: defaultRetryableReads,
  };
}

// SDK schemas with single-dispatch HTTP. Only explicit read operations may retry.
export function transport(
  resource: string,
  token: string,
  request: typeof fetch,
  revision: () => string,
  policyOrLiveCart: boolean | McpPolicy = false,
) {
  const policy = resolvePolicy(resource, policyOrLiveCart);
  const retryableReads = policy.retryableReadTools ?? defaultRetryableReads;
  return async function send(method: string, params: object) {
    const isLifecycle = [
      "initialize",
      "notifications/initialized",
      "tools/list",
    ].includes(method);
    const toolName =
      method === "tools/call" &&
      "name" in params &&
      typeof params.name === "string"
        ? params.name
        : undefined;
    if (
      policy.allowedTools !== undefined &&
      !isLifecycle &&
      (!toolName || !policy.allowedTools.has(toolName))
    )
      throw Error("Read-only MCP connection");
    const version = revision();
    const read =
      method === "tools/list" ||
      (toolName !== undefined && retryableReads.has(toolName));
    const id = randomUUID(),
      notify = method === "notifications/initialized";
    for (let attempt = 0; ; attempt++) {
      const res = await request(resource, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        headers: {
          Authorization: "Bearer " + token,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          ...(version ? { "MCP-Protocol-Version": version } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: notify ? undefined : id,
          method,
          params,
        }),
      });
      if (!policy.allowStatefulSession && res.headers.has("mcp-session-id"))
        throw Error("Unexpected stateful server");
      if (!res.ok) {
        await res.body?.cancel();
        const retry = res.headers.get("retry-after");
        const wait = retry
          ? /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : Date.parse(retry) - Date.now()
          : 500;
        if (
          read &&
          !attempt &&
          (res.status === 429 || res.status >= 500) &&
          wait <= 3000
        ) {
          await pause(Math.max(0, wait));
          continue;
        }
        throw new HttpFailure(res.status, Number.isFinite(wait) ? wait : 0);
      }
      if (notify) {
        await res.body?.cancel();
        return;
      }
      return response(res, id);
    }
  };
}

export function client(
  resource: string,
  token: string,
  request = fetch,
  policyOrLiveCart: boolean | McpPolicy = false,
) {
  let version = "",
    tools:
      | Awaited<ReturnType<typeof ListToolsResultSchema.parse>>["tools"]
      | undefined;
  const send = transport(
    resource,
    token,
    request,
    () => version,
    policyOrLiveCart,
  );
  async function list() {
    if (tools) return tools;
    const init = InitializeResultSchema.parse(
      await send("initialize", {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "delvry", version: "0.1.0" },
      }),
    );
    if (
      !["2025-11-25", "2025-06-18", "2025-03-26"].includes(
        init.protocolVersion,
      ) ||
      !init.capabilities.tools
    )
      throw Error("Unsupported MCP revision");
    version = init.protocolVersion;
    await send("notifications/initialized", {});
    const all = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = ListToolsResultSchema.parse(
        await send("tools/list", { cursor }),
      );
      all.push(...page.tools);
      cursor = page.nextCursor;
      if (!cursor) {
        tools = all;
        return tools;
      }
    }
    throw Error("Excessive tool pages");
  }
  async function probeTool(
    toolName: string,
    requiredScope: string,
    scopes: string,
    args: Record<string, unknown> = {},
  ) {
    if (
      (requiredScope && !scopes.split(" ").includes(requiredScope)) ||
      !(await list()).some((t) => t.name === toolName)
    )
      throw Error("Read unavailable");
    const result = CallToolResultSchema.parse(
      await send("tools/call", {
        name: toolName,
        arguments: args,
      }),
    );
    if (result.isError) throw Error("Tool error");
    if (result.structuredContent?.status !== "success")
      throw Error("Application failure");
    return result.structuredContent;
  }
  return {
    list,
    async call(name: string, args: Record<string, unknown>) {
      if (!(await list()).some((t) => t.name === name))
        throw Error("Tool unavailable");
      const result = CallToolResultSchema.parse(
        await send("tools/call", { name, arguments: args }),
      );
      if (result.isError || result.structuredContent?.status !== "success")
        throw Error("Unverified tool outcome");
      return result.structuredContent.data;
    },
    probeTool,
    addresses: (scopes: string) =>
      probeTool("get_saved_addresses", "addresses:read", scopes),
    protocol: () => version,
  };
}
