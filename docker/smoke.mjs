// Loaded solely by the isolated smoke override, outside the production image.
import { Bot } from "grammy";
import { loadConfig } from "./dist/config/env.js";
import { openStorage } from "./dist/storage/factory.js";
const origin = "https://console-api.chowdeck.com";
const scopes_supported = ["addresses:read"];
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (String(url).startsWith("http://127.0.0.1:3000/")) return nativeFetch(url, options);
  if (url === origin + "/.well-known/oauth-protected-resource/mcp")
    return Response.json({ resource: origin + "/mcp", authorization_servers: [origin], scopes_supported });
  if (url === origin + "/.well-known/oauth-authorization-server")
    return Response.json({ issuer: origin, authorization_endpoint: origin + "/oauth/authorize", token_endpoint: origin + "/oauth/token", client_id_metadata_document_supported: true, code_challenge_methods_supported: ["S256"], scopes_supported });
  throw Error("Unexpected outbound request");
};
Bot.prototype.init = async function () {};
let finish;
Bot.prototype.start = () => new Promise(resolve => { finish = resolve; });
Bot.prototype.isRunning = () => Boolean(finish);
Bot.prototype.stop = async () => finish();
if (process.argv[1]?.endsWith("index.js")) {
  const db = await openStorage(loadConfig());
  try {
    await db.transaction({user_id:"tg-1",provider:"chowdeck",environment:"sandbox"}, async r=>{
      const [user]=await r.list("channel_users");
      if(!user){
        await r.insert("channel_users",{channel:"telegram",external_user_id:"1",created_at:1,ai_enabled:0});
        await r.insert("checkout_attempts",{id:"one",approval_id:"card",generation:"g",started_at:1,status:"executing",recovery_enc:"fixture"});
        await r.insert("checkout_guards",{attempt_id:"one"});
      }else{
        const [attempt]=await r.list("checkout_attempts");
        if(attempt?.status!=="uncertain"||attempt.recovery_enc!=="fixture"||!(await r.list("checkout_guards")).length)throw Error("Recovery failed");
        console.log("Restart guard verified");
      }
    });
  }finally{await db.close();}
}
