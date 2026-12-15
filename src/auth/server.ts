import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import type { Discovery } from "./discovery.js";
import type { oauth } from "./oauth.js";
export function server(
  d: Discovery,
  ready: () => boolean,
  auth: ReturnType<typeof oauth>,
  deliver: Parameters<typeof auth.callback>[1],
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
  app.get("/oauth/client-metadata.json", async () => d.cimd);
  app.get("/oauth/callback", async (req, reply) => {
    try {
      await auth.callback(
        new URL(req.url, d.redirect_uri).searchParams,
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
  return app;
}
