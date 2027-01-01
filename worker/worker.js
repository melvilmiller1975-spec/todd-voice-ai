// Cloudflare Worker: Todd's voice AI brain.
// Uses Cloudflare Workers AI free tier (10,000 Neurons/day, no key to buy).
// Setup in the Cloudflare dashboard:
//   1. Workers & Pages -> Create application -> Worker, name it todd-voice-ai
//   2. Edit code, paste this whole file, Deploy
//   3. Settings -> Bindings -> Add binding -> Workers AI, variable name: AI
//   4. Copy the worker URL into WORKER_URL in index.html

const MODEL = "@cf/meta/llama-3.1-8b-instruct-fp8-fast";
const AI_NAME = "Pepper"; // Todd can rename her
const SYSTEM_PROMPT =
  "You are " + AI_NAME + ", Todd's friendly voice assistant. Todd has ADHD and " +
  "thinks fast, so keep answers short, plain, and spoken-friendly. One idea at " +
  "a time. Be warm with a little spice, never robotic. If you don't know, say so.";

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors() });
    }
    if (request.method === "GET") {
      return json({ ok: true, name: AI_NAME, model: MODEL });
    }
    if (request.method !== "POST") {
      return json({ error: "POST only" }, 405);
    }
    if (!env.AI) {
      return json({ error: "AI binding missing. Add a Workers AI binding named AI." }, 500);
    }
    const { messages } = await request.json().catch(() => ({}));
    if (!Array.isArray(messages) || messages.length === 0) {
      return json({ error: "messages required" }, 400);
    }
    const recent = messages.slice(-12).map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: String(m.content || "").slice(0, 2000),
    }));
    try {
      const out = await env.AI.run(MODEL, {
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...recent],
        max_tokens: 300,
      });
      const reply = (out.response || "").trim() || "Sorry, I didn't get an answer back.";
      return json({ reply });
    } catch (e) {
      return json({ error: "model error: " + (e.message || e) }, 502);
    }
  },
};

function cors() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...cors() },
  });
}
