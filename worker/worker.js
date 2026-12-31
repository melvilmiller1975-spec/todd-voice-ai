// Cloudflare Worker: the middleman that holds the model API key.
// Deploy on Cloudflare's free Workers plan. Set the key as a secret:
//   npx wrangler secret put OPENROUTER_KEY
// The key never goes in the web page or in this repo.

const MODEL = "google/gemini-2.0-flash-001"; // cheap + fast; Todd can change this
const SYSTEM_PROMPT =
  "You are Todd's friendly voice assistant. Keep answers short and spoken-friendly.";

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors() });
    }
    if (request.method !== "POST") {
      return json({ error: "POST only" }, 405);
    }
    const { messages } = await request.json().catch(() => ({}));
    if (!Array.isArray(messages)) return json({ error: "messages required" }, 400);

    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.OPENROUTER_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...messages],
      }),
    });
    if (!res.ok) return json({ error: "model error " + res.status }, 502);
    const data = await res.json();
    const reply = data.choices?.[0]?.message?.content ?? "";
    return json({ reply });
  },
};

function cors() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...cors() },
  });
}
