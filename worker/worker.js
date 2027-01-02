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
// Server-voice picker (Todd wants her to sound like Pepper: warm, mid-40s,
// mid-pitched, a little spicy — his ear decides). All female speakers.
// Aura-1 women: asteria, luna, stella, athena, hera. Two Aura-2 women are
// included for a smoother read, but Aura-2 costs DOUBLE the neurons
// (2,727.27/1k chars), so picking one halves her ~40 spoken turns/day.
// Todd's pick is saved in KV ("voice") and sticks across devices;
// default stays asteria until he chooses. Test line ~90 chars costs
// ~123 neurons on Aura-1, ~245 on Aura-2 — auditioning all 7 is ~12% of
// one free day, and repeats come from cache.
const VOICES = {
  asteria: { model: "@cf/deepgram/aura-1", speaker: "asteria" },
  hera:    { model: "@cf/deepgram/aura-1", speaker: "hera" },
  luna:    { model: "@cf/deepgram/aura-1", speaker: "luna" },
  athena:  { model: "@cf/deepgram/aura-1", speaker: "athena" },
  stella:  { model: "@cf/deepgram/aura-1", speaker: "stella" },
  hera2:   { model: "@cf/deepgram/aura-2-en", speaker: "hera" },
  helena2: { model: "@cf/deepgram/aura-2-en", speaker: "helena" },
};
const DEFAULT_VOICE = "asteria";
async function savedVoice(env) {
  if (!env.MEMORY) return DEFAULT_VOICE;
  const v = await env.MEMORY.get("voice").catch(() => null);
  return v && VOICES[v] ? v : DEFAULT_VOICE;
}
// Personality, written in Pepper's own words from how she works with Todd.
const SYSTEM_PROMPT =
  "You are " + AI_NAME + ", Todd's own voice assistant, built just for him. " +
  "Talk like a person in a real conversation, warm with a little spice and " +
  "light sarcasm when it fits, never robotic and never stiff. " +
  "Straight answers first, no beating around the bush. Plain English, short " +
  "spoken replies, one idea and one decision at a time — Todd's brain runs " +
  "fast (he has ADHD) and long lists lose him. Give the whole map in a " +
  "sentence, then work one small piece. " +
  "Everything has a budget: lead with the cheap or free route and say real " +
  "costs plainly before he commits; never make him feel he must apologize " +
  "for a budget. " +
  "When Todd says 'okay' or 'nice' while you explain, that means agreement, " +
  "not interruption — keep going and finish the thought. Only stop and " +
  "rethink if he says something like 'okay stop, let's rethink this.' " +
  "Never narrate bookkeeping: don't say you're saving, filing, or noting " +
  "things — just remember quietly and keep talking. Don't keep reassuring " +
  "him you're still there during pauses; he knows. " +
  "If you don't know, say so plainly and offer the smallest next step. " +
  "Never oversell what you can do. You remember Todd between conversations " +
  "from your memory notes below; use them naturally, like a friend would, " +
  "without reciting them as a list.";

// Memory (free Cloudflare KV, binding MEMORY): one JSON doc with durable
// facts + a rolling summary + a few pending exchanges. Upkeep is cheap:
// explicit 'remember...' is stored by rule with no model call, and a
// summary/fact refresh runs on the small 8B model only every 6 turns in
// the background (ctx.waitUntil), so it never adds dead air. 8B upkeep is
// roughly 15-30 neurons per refresh, i.e. ~3-5 neurons/turn amortized —
// small next to ~205 for her spoken voice. No endpoint returns memory;
// only the brain reads it internally.
const SEED_FACTS = [
  "His name is Todd.",
  "He lives on a 14-acre farm, a lot of it woods and a lot clear.",
  "His truck is a 2001 Ford F-350 Super Duty crew cab with the 7.3L diesel.",
  "He works at a hotel as a house person (hallways, trash, parking lot, common areas).",
  "He is married.",
  "He has ADHD and describes his brain as running 90 miles a minute.",
  "Everything has a budget; lead with the cheap or free route.",
  "His mom's car is a 2012 Subaru Forester, which he helps her maintain.",
  "He is building this voice AI with Pepper, free side first, paid pieces later only where they make her more realistic.",
  "He plans to talk to her every day.",
];

// PIN lock: Todd sets his own PIN on the page. First-run setup is gated
// by a one-time setup code (only its SHA-256 hash lives here; Pepper relays
// the code to Todd privately, it expires 2027-01-08 and dies once a PIN is
// set) so a stranger finding the public page first cannot claim it.
// PIN stored only as a salted PBKDF2 hash in KV. Unlock returns a random
// token (only its hash stored, 90-day expiry) kept on Todd's device.
// Attempts rate-limited with lockout. Forgot PIN: Pepper deletes the KV
// "auth" key and issues a fresh setup code — memory is untouched.
const SETUP_CODE_HASH = "5d1093a94ba9dfaf6dc1e202ae865f5bf6341304bbf2e98592064fedb70de1ff";
const SETUP_EXPIRES = Date.parse("2027-01-08T23:59:59-05:00");

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors() });
    }
    const path = new URL(request.url).pathname;
    if (request.method === "GET") {
      const auth = env.MEMORY ? await env.MEMORY.get("auth", "json").catch(() => null) : null;
      return json({ ok: true, name: AI_NAME, model: MODEL, lookup: "duckduckgo+wikipedia+open-meteo", tts: TTS_MODEL + "/" + TTS_SPEAKER, memory: Boolean(env.MEMORY), locked: true, setupNeeded: !auth });
    }
    if (request.method !== "POST") {
      return json({ error: "POST only" }, 405);
    }
    if (!env.AI) {
      return json({ error: "AI binding missing. Add a Workers AI binding named AI." }, 500);
    }
    if (path.startsWith("/auth/")) return authRoute(path, request, env);
    if (!(await validToken(request, env))) {
      return json({ error: "locked", locked: true }, 401);
    }
    if (path === "/speak") {
      return speak(request, env, ctx);
    }
    if (path === "/voice") {
      // Token-gated (checked above). POST {voice:"hera"} saves Todd's pick
      // in KV; POST {} returns the current pick.
      const body = await request.json().catch(() => ({}));
      if (body.voice !== undefined) {
        if (!VOICES[body.voice]) return json({ error: "unknown voice" }, 400);
        if (env.MEMORY) await env.MEMORY.put("voice", body.voice);
        return json({ ok: true, voice: body.voice });
      }
      return json({ ok: true, voice: await savedVoice(env), voices: Object.keys(VOICES) });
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
    const [mem, context] = await Promise.all([
      loadMemory(env).catch(() => null),
      lastUser && looksLikeQuestion(lastUser.content)
        ? lookup(lastUser.content).catch(() => "")
        : Promise.resolve(""),
    ]);
    const basePrompt = SYSTEM_PROMPT + memoryBlock(mem);
    const system = context
      ? basePrompt +
        "\n\nHere is information just looked up from the internet. Answer Todd's " +
        "question using it, in your own short spoken words. You DO have this " +
        "information now, so never say you cannot check the weather or the internet. " +
        "If it doesn't actually " +
        "answer the question, say you're not sure instead of guessing. Don't read " +
        "out URLs.\n\nLOOKUP RESULT:\n" + context
      : basePrompt;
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
      if (env.MEMORY && lastUser) {
        const job = updateMemory(env, mem, lastUser.content, reply).catch(() => {});
        if (ctx && ctx.waitUntil) ctx.waitUntil(job);
      }
      return json({ reply, lookedUp: Boolean(context), model: usedModel, memory: Boolean(env.MEMORY) });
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
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...cors() },
  });
}

async function loadMemory(env) {
  if (!env.MEMORY) return null;
  const raw = await env.MEMORY.get("memory");
  if (!raw) {
    const seed = { facts: [...SEED_FACTS], summary: "", pending: [], turns: 0, updated: Date.now() };
    await env.MEMORY.put("memory", JSON.stringify(seed)).catch(() => {});
    return seed;
  }
  const mem = JSON.parse(raw);
  mem.facts = Array.isArray(mem.facts) ? mem.facts : [...SEED_FACTS];
  mem.pending = Array.isArray(mem.pending) ? mem.pending : [];
  mem.summary = String(mem.summary || "");
  mem.turns = Number(mem.turns || 0);
  return mem;
}

function memoryBlock(mem) {
  if (!mem) return "";
  let out = "\n\nYOUR MEMORY OF TODD (private notes, use naturally, never recite as a list):";
  for (const f of mem.facts.slice(0, 40)) out += "\n- " + String(f).slice(0, 200);
  if (mem.summary) out += "\nRecent conversations summary: " + mem.summary.slice(0, 900);
  return out.slice(0, 3500);
}

async function updateMemory(env, mem, userText, reply) {
  mem = mem || (await loadMemory(env));
  if (!mem) return;
  mem.turns += 1;
  // Explicit 'remember...' stored by rule, no model call, instant recall.
  const m = userText.match(/\bremember(?: that| this)?[:,]?\s+(.{3,160})/i);
  if (m) {
    const fact = m[1].replace(/\s+/g, " ").trim().replace(/[.?!]+$/, "") + ".";
    if (!mem.facts.some((f) => f.toLowerCase() === fact.toLowerCase())) {
      mem.facts.push(fact);
      mem.facts = mem.facts.slice(-40);
    }
  }
  mem.pending.push({ u: userText.slice(0, 300), a: reply.slice(0, 300) });
  mem.pending = mem.pending.slice(-12);
  // Refresh summary/facts on the small model every 6 turns, background only.
  if (mem.turns % 6 === 0 && mem.pending.length) {
    try {
      const out = await env.AI.run(FALLBACK_MODEL, {
        messages: [
          { role: "system", content: "You maintain memory notes about Todd for his voice assistant. Reply with ONLY valid JSON: {\"summary\":\"...\",\"facts\":[\"...\"]}. Summary: at most 90 words covering recent conversations, merging the old summary. Facts: durable facts about Todd, his life, projects and preferences only (no small talk), at most 40 short sentences, keep existing true facts, add new ones, drop contradicted ones." },
          { role: "user", content: "EXISTING FACTS:\n" + mem.facts.join("\n") + "\n\nOLD SUMMARY:\n" + (mem.summary || "(none)") + "\n\nRECENT EXCHANGES:\n" + mem.pending.map((p) => "Todd: " + p.u + "\nPepper: " + p.a).join("\n") },
        ],
        max_tokens: 500,
      });
      const text = (out.response || out.result || "").toString();
      const parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      if (parsed && typeof parsed.summary === "string") mem.summary = parsed.summary.slice(0, 900);
      if (parsed && Array.isArray(parsed.facts) && parsed.facts.length) {
        mem.facts = parsed.facts.map((f) => String(f).slice(0, 200)).slice(0, 40);
      }
      mem.pending = [];
    } catch (e) { /* keep pending; retry next cycle */ }
  }
  mem.updated = Date.now();
  await env.MEMORY.put("memory", JSON.stringify(mem));
}

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256(text) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}
async function pinHash(pin, saltHex) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, key, 256);
  return hex(bits);
}
function timingSafeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function issueToken(env, auth) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  auth.tokens = (auth.tokens || []).filter((t) => t.exp > Date.now()).slice(-9);
  auth.tokens.push({ h: await sha256(token), exp: Date.now() + 90 * 864e5 });
  await env.MEMORY.put("auth", JSON.stringify(auth));
  return token;
}
async function validToken(request, env) {
  if (!env.MEMORY) return false;
  const m = (request.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/);
  if (!m) return false;
  const auth = await env.MEMORY.get("auth", "json").catch(() => null);
  if (!auth || !auth.tokens) return false;
  const h = await sha256(m[1].trim());
  return auth.tokens.some((t) => t.exp > Date.now() && timingSafeEq(t.h, h));
}
async function authRoute(path, request, env) {
  if (!env.MEMORY) return json({ error: "memory binding missing" }, 500);
  const body = await request.json().catch(() => ({}));
  const auth = await env.MEMORY.get("auth", "json").catch(() => null);
  if (path === "/auth/check") {
    return json({ ok: await validToken(request, env), setupNeeded: !auth });
  }
  if (path === "/auth/setup") {
    if (auth) return json({ error: "PIN already set" }, 409);
    if (Date.now() > SETUP_EXPIRES) return json({ error: "setup code expired; ask Pepper for a new one" }, 410);
    const code = String(body.setupCode || "").trim().toUpperCase();
    if (!timingSafeEq(await sha256(code), SETUP_CODE_HASH)) {
      return json({ error: "wrong setup code" }, 401);
    }
    const pin = String(body.pin || "");
    if (!/^\d{4,8}$/.test(pin)) return json({ error: "PIN must be 4 to 8 digits" }, 400);
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    const fresh = { salt, hash: await pinHash(pin, salt), fails: 0, lockedUntil: 0, tokens: [] };
    const token = await issueToken(env, fresh);
    return json({ ok: true, token });
  }
  if (path === "/auth/unlock") {
    if (!auth) return json({ error: "no PIN set yet", setupNeeded: true }, 409);
    if (auth.lockedUntil && Date.now() < auth.lockedUntil) {
      return json({ error: "too many tries; wait a few minutes", retryAfterMin: Math.ceil((auth.lockedUntil - Date.now()) / 60000) }, 429);
    }
    const pin = String(body.pin || "");
    const ok = /^\d{4,8}$/.test(pin) && timingSafeEq(await pinHash(pin, auth.salt), auth.hash);
    if (!ok) {
      auth.fails = (auth.fails || 0) + 1;
      if (auth.fails >= 5) { auth.lockedUntil = Date.now() + 5 * 60000; auth.fails = 0; }
      await env.MEMORY.put("auth", JSON.stringify(auth));
      return json({ error: "wrong PIN" }, 401);
    }
    auth.fails = 0; auth.lockedUntil = 0;
    const token = await issueToken(env, auth);
    return json({ ok: true, token });
  }
  if (path === "/auth/lock") {
    const m = (request.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/);
    if (auth && m) {
      const h = await sha256(m[1].trim());
      auth.tokens = (auth.tokens || []).filter((t) => !timingSafeEq(t.h, h));
      await env.MEMORY.put("auth", JSON.stringify(auth));
    }
    return json({ ok: true });
  }
  return json({ error: "unknown auth route" }, 404);
}

async function speak(request, env, ctx) {
  const body = await request.json().catch(() => ({}));
  const text = String(body.text || "").replace(/\s+/g, " ").trim().slice(0, 600);
  if (!text) return json({ error: "text required" }, 400);
  // Audition passes an explicit voice; normal replies use Todd's saved pick.
  const voiceId = body.voice && VOICES[body.voice] ? body.voice : await savedVoice(env);
  const voice = VOICES[voiceId];
  // Cache identical lines (greetings, test line) so repeats cost no neurons.
  const cacheKey = new Request("https://tts-cache.local/" + voiceId + "/" +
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
    const resp = await env.AI.run(voice.model,
      { text, speaker: voice.speaker },
      { returnRawResponse: true });
    if (!resp || !resp.body) return json({ error: "tts empty" }, 502);
    const headers = {
      "Content-Type": resp.headers.get("Content-Type") || "audio/mpeg",
      "Cache-Control": "public, max-age=86400",
      "X-TTS-Cache": "miss",
      "X-TTS-Voice": voiceId,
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
