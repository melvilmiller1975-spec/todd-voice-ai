// Cloudflare Worker: Todd's voice AI brain.
// Uses Cloudflare Workers AI free tier (10,000 Neurons/day, no key to buy)
// plus FREE no-key internet lookup (DuckDuckGo Instant Answers, Wikipedia,
// wttr.in for weather) so she can answer factual/current questions.
// Setup: deploy with a Workers AI binding named AI.

// Biggest smart brain actually available on the Workers FREE plan:
// gpt-oss-120b (120B; GLM-5.3/DeepSeek V4 are paid-plan only, GLM-5.3-Flash
// deprecated). 31,818 neurons/M input, 68,182/M output — a typical short
// voice turn (~600 in / ~80 out) is ~25 neurons, so ~400 turns/day free.
const MODEL = "@cf/openai/gpt-oss-120b";
const FALLBACK_MODEL = "@cf/meta/llama-3.1-8b-instruct-fp8-fast";
const AI_NAME = "Pepper";
// Server-side female voice: Todd's phone has no female browser voices.
// Aura-1 is half Aura-2's neuron cost (1,363.64 neurons/1k chars vs
// 2,727.27). "asteria" is a female speaker (default "angus" is male).
// A typical ~150-char reply costs ~205 neurons; with ~25 for the brain
// that is roughly 40 spoken turns/day inside the 10,000 free neurons.
// Identical lines are served from cache at zero neuron cost.
const TTS_MODEL = "@cf/deepgram/aura-1";
const TTS_SPEAKER = "asteria";
const SYSTEM_PROMPT =
  "You are " + AI_NAME + ", Todd's friendly voice assistant. Todd has ADHD and " +
  "thinks fast, so keep answers short, plain, and spoken-friendly. One idea at " +
  "a time. Be warm with a little spice, never robotic. If you don't know, say so.";

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors() });
    }
    if (request.method === "GET") {
      return json({ ok: true, name: AI_NAME, model: MODEL, lookup: "duckduckgo+wikipedia+open-meteo", tts: TTS_MODEL + "/" + TTS_SPEAKER });
    }
    if (request.method !== "POST") {
      return json({ error: "POST only" }, 405);
    }
    if (!env.AI) {
      return json({ error: "AI binding missing. Add a Workers AI binding named AI." }, 500);
    }
    if (new URL(request.url).pathname === "/speak") {
      return speak(request, env, ctx);
    }
    const { messages } = await request.json().catch(() => ({}));
    const chosenModel = MODEL;
    if (!Array.isArray(messages) || messages.length === 0) {
      return json({ error: "messages required" }, 400);
    }
    const recent = messages.slice(-12).map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: String(m.content || "").slice(0, 2000),
    }));
    const lastUser = [...recent].reverse().find((m) => m.role === "user");
    let context = "";
    if (lastUser && looksLikeQuestion(lastUser.content)) {
      context = await lookup(lastUser.content).catch(() => "");
    }
    const system = context
      ? SYSTEM_PROMPT +
        "\n\nHere is information just looked up from the internet. Answer Todd's " +
        "question using it, in your own short spoken words. You DO have this " +
        "information now, so never say you cannot check the weather or the internet. " +
        "If it doesn't actually " +
        "answer the question, say you're not sure instead of guessing. Don't read " +
        "out URLs.\n\nLOOKUP RESULT:\n" + context
      : SYSTEM_PROMPT;
    const payload = {
      messages: [{ role: "system", content: system }, ...recent],
      max_tokens: 220,
      reasoning_effort: "low", // keep her snappy; ignored by fallback model
    };
    try {
      let out, usedModel = chosenModel;
      try {
        out = await env.AI.run(chosenModel, payload);
        if (!out || !(out.response || out.result || (out.choices && out.choices[0]))) throw new Error("empty: " + JSON.stringify(out).slice(0,150));
      } catch (e) {
        usedModel = FALLBACK_MODEL;
        out = await env.AI.run(FALLBACK_MODEL, payload);
      }
      const reply =
        (out.response || out.result || (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content) || "").toString().trim() ||
        "Sorry, I didn't get an answer back.";
      return json({ reply, lookedUp: Boolean(context), model: usedModel });
    } catch (e) {
      return json({ error: "model error: " + (e.message || e) }, 502);
    }
  },
};

// Only spend lookup time when it smells like a factual/current question,
// so normal chat stays fast.
function looksLikeQuestion(text) {
  const t = " " + text.toLowerCase().trim() + " ";
  if (t.length < 8) return false;
  if (/\b(how'?s it going|how are you|how'?s your day|what'?s up)\b/.test(t)) return false;
  if (/\b(weather|temperature|forecast|rain|snow|how hot|how cold)\b/.test(t)) return true;
  if (/\?\s*$/.test(text.trim())) return true;
  return /\b(what|who|when|where|why|how|which|is there|are there|tell me about|look up|search|news|price|cost|score|won|happened)\b/.test(t);
}

async function lookup(query) {
  const q = query.replace(/\s+/g, " ").trim().slice(0, 200);
  const jobs = [];
  if (/\b(weather|temperature|forecast|rain|snow|how hot|how cold)\b/i.test(q)) {
    jobs.push(weather(q)); // weather only; encyclopedia noise confuses her
  } else {
    jobs.push(duckduckgo(q), wikipedia(q));
  }
  // Hard cap: conversation flow beats lookup. If sources are slow,
  // abandon them and let the model answer on its own.
  const results = await Promise.race([
    Promise.allSettled(jobs),
    new Promise((resolve) => setTimeout(() => resolve([]), 900)),
  ]);
  const parts = [];
  for (const r of results) {
    if (r.status === "fulfilled" && r.value) parts.push(r.value);
  }
  return parts.join("\n\n").slice(0, 1400);
}

async function fetchJson(url, ms = 800) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "PepperVoiceAI/1.0 (Todd personal assistant)" },
    });
    if (!res.ok) return null;
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function duckduckgo(q) {
  const data = await fetchJson(
    "https://api.duckduckgo.com/?format=json&no_html=1&skip_disambig=1&q=" + encodeURIComponent(q)
  );
  if (!data) return "";
  const bits = [];
  if (data.Answer) bits.push("Answer: " + data.Answer);
  if (data.AbstractText) bits.push(data.AbstractText);
  if (data.Definition) bits.push(data.Definition);
  if (!bits.length && Array.isArray(data.RelatedTopics)) {
    for (const topic of data.RelatedTopics.slice(0, 3)) {
      if (topic.Text) bits.push(topic.Text);
    }
  }
  return bits.length ? "DuckDuckGo: " + bits.join(" ").slice(0, 700) : "";
}

async function wikipedia(q) {
  // Strip question words so search hits the topic, not the phrasing.
  const topic = q
    .replace(/^(what|who|when|where|why|how|which)\s+(is|are|was|were|do|does|did|the|a|an)?\s*/i, "")
    .replace(/\?+$/, "")
    .trim();
  // One call: search + intro extract together, for speed.
  const data = await fetchJson(
    "https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrlimit=1" +
      "&prop=extracts&exintro=1&explaintext=1&exsentences=3&format=json&gsrsearch=" +
      encodeURIComponent(topic || q)
  );
  const pages = data && data.query && data.query.pages;
  if (!pages) return "";
  const page = Object.values(pages)[0];
  if (!page || !page.extract) return "";
  return "Wikipedia (" + page.title + "): " + page.extract.slice(0, 700);
}

async function weather(q) {
  // Open-Meteo: free, no key, fast. Default to Todd's area (Clendenin, WV);
  // if he names a place, geocode it first.
  let lat = 38.489, lon = -81.347, place = "Clendenin, West Virginia";
  const m = q.match(/\bin\s+([A-Za-z .'-]+?)(?:\?|$)/i);
  if (m) {
    const geo = await fetchJson(
      "https://geocoding-api.open-meteo.com/v1/search?count=1&name=" +
        encodeURIComponent(m[1].trim())
    );
    const hit = geo && geo.results && geo.results[0];
    if (hit) { lat = hit.latitude; lon = hit.longitude; place = hit.name; }
  }
  const data = await fetchJson(
    "https://api.open-meteo.com/v1/forecast?latitude=" + lat + "&longitude=" + lon +
      "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code" +
      "&daily=temperature_2m_max,temperature_2m_min&temperature_unit=fahrenheit" +
      "&timezone=America%2FNew_York&forecast_days=1"
  );
  const cur = data && data.current;
  if (!cur) return "";
  let out =
    "Weather in " + place + " right now: " + Math.round(cur.temperature_2m) +
    " degrees Fahrenheit, " + weatherWords(cur.weather_code) +
    ", feels like " + Math.round(cur.apparent_temperature) +
    ", humidity " + cur.relative_humidity_2m + "%.";
  const d = data.daily;
  if (d) out += " Today's high " + Math.round(d.temperature_2m_max[0]) +
    ", low " + Math.round(d.temperature_2m_min[0]) + ".";
  return out;
}

function weatherWords(code) {
  if (code === 0) return "clear";
  if (code <= 2) return "partly cloudy";
  if (code === 3) return "overcast";
  if (code === 45 || code === 48) return "foggy";
  if (code >= 51 && code <= 57) return "drizzling";
  if (code >= 61 && code <= 67) return "raining";
  if (code >= 71 && code <= 77) return "snowing";
  if (code >= 80 && code <= 82) return "rain showers";
  if (code >= 85 && code <= 86) return "snow showers";
  if (code >= 95) return "thunderstorms";
  return "mixed conditions";
}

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

async function speak(request, env, ctx) {
  const body = await request.json().catch(() => ({}));
  const text = String(body.text || "").replace(/\s+/g, " ").trim().slice(0, 600);
  if (!text) return json({ error: "text required" }, 400);
  // Cache identical lines (greetings, test line) so repeats cost no neurons.
  const cacheKey = new Request("https://tts-cache.local/" + TTS_SPEAKER + "/" +
    encodeURIComponent(text));
  const cache = caches.default;
  const hit = await cache.match(cacheKey).catch(() => null);
  if (hit) {
    const h = new Headers(hit.headers);
    for (const [k, v] of Object.entries(cors())) h.set(k, v);
    h.set("X-TTS-Cache", "hit");
    return new Response(hit.body, { headers: h });
  }
  try {
    const resp = await env.AI.run(TTS_MODEL,
      { text, speaker: TTS_SPEAKER },
      { returnRawResponse: true });
    if (!resp || !resp.body) return json({ error: "tts empty" }, 502);
    const headers = {
      "Content-Type": resp.headers.get("Content-Type") || "audio/mpeg",
      "Cache-Control": "public, max-age=86400",
      "X-TTS-Cache": "miss",
      ...cors(),
    };
    const out = new Response(resp.body, { headers });
    // Store a clone for repeat lines; don't block the reply on it.
    const toCache = out.clone();
    const put = cache.put(cacheKey, toCache).catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(put);
    return out;
  } catch (e) {
    return json({ error: "tts error: " + (e.message || e) }, 502);
  }
}
