import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import type { Discovery } from "./discovery.js";
import type { oauth } from "./oauth.js";
import type { ProviderOAuthRoute } from "../providers/types.js";

export type OAuthRoute = {
  discovery: Discovery;
  auth: ReturnType<typeof oauth>;
};

export function createHttpServer(
  ready: () => boolean,
  routes: readonly ProviderOAuthRoute[] = [],
  deliver?: (id: string, ref?: string) => Promise<string>,
) {
  const app = Fastify({ logger: false });
  app.register(rateLimit, { max: 60, timeWindow: 60000 });
  app.addHook("onRequest", async (_, reply) => {
    reply
      .header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer");
  });
  app.get("/healthz", async (_, reply) =>
    reply.code(ready() ? 200 : 503).send({ ready: ready() }),
  );
  const registered = new Set<string>();
  for (const route of routes) {
    const { cimdPath, callbackPath } = route;
    if (registered.has(cimdPath) || registered.has(callbackPath))
      throw Error("Duplicate OAuth route");
    registered.add(cimdPath);
    registered.add(callbackPath);
    app.get(cimdPath, async () => route.cimd);
    app.get(callbackPath, async (req, reply) => {
      if (!deliver)
        return reply
          .code(400)
          .send({ error: "Login unavailable. Restart /login in Telegram." });
      try {
        await route.callback(
          new URL(req.url, route.redirectUri).searchParams,
          deliver,
        );
        return reply
          .type("text/plain")
          .send("Return to the original Telegram chat.");
      } catch {
        return reply
          .code(400)
          .send({ error: "Login unavailable. Restart /login in Telegram." });
      }
    });
  }
  return app;
}

export function server(
  d: Discovery,
  ready: () => boolean,
  auth: ReturnType<typeof oauth>,
  deliver: Parameters<typeof auth.callback>[1],
  extraRoutes: readonly OAuthRoute[] = [],
) {
  const routes: ProviderOAuthRoute[] = [
    {
      cimdPath: d.cimdPath,
      callbackPath: d.callbackPath,
      cimd: d.cimd,
      redirectUri: d.redirect_uri,
      callback: auth.callback,
    },
    ...extraRoutes.map((route) => ({
      cimdPath: route.discovery.cimdPath,
      callbackPath: route.discovery.callbackPath,
      cimd: route.discovery.cimd,
      redirectUri: route.discovery.redirect_uri,
      callback: route.auth.callback,
    })),
  ];
  return createHttpServer(ready, routes, deliver);
}
