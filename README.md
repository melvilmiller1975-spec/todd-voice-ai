# todd-voice-ai

A voice AI Todd can talk to from a web page, built together with Pepper.
Goal: like a call with Pepper, but Todd's own, cheap to run, no secrets in this repo.

## How it fits together
- `index.html` — the page with a big talk button. Hosted free on GitHub Pages.
  The browser listens (speech-to-text) and speaks back (text-to-speech), both free.
- `worker/` — a tiny Cloudflare Worker (free tier) that holds the model API key
  as a secret and passes messages to a cheap model (e.g. via OpenRouter).
  The key NEVER goes in the web page.
- Memory later: saved notes in Cloudflare D1 (free tier), fed to the model each chat.
- Later: optionally reuse the phone-bridge relay so the AI can check texts/battery
  with Todd's approval, like Charlie did.

## Status
- [x] Talk button page (listens, shows what it heard, speaks a placeholder reply)
- [ ] Create the GitHub repo and turn on GitHub Pages
- [ ] Deploy the Cloudflare Worker and add the model key as a secret
- [ ] Pick the AI's name and personality (Todd decides)
- [ ] Memory
