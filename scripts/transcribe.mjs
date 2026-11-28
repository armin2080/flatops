#!/usr/bin/env node
// TEMPORARY local tool: transcribe a receipt image with the configured vision
// model so a human (or assistant) can compare it against FlatOps' extraction.
// Reads .env, never prints the key. Delete after use.

import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    let v = line.slice(eq + 1).trim().replace(/\s+#.*$/, '');
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, eq).trim()] = v;
  }
  return out;
}

const env = parseEnv(readFileSync(resolve(root, '.env'), 'utf8'));
const key = env.AI_API_KEY;
const baseUrl = (env.AI_BASE_URL || 'https://chat-ai.academiccloud.de/v1').replace(/\/+$/, '');
const model = env.AI_MODEL || 'qwen3-omni-30b-a3b-instruct';

const imgPath = process.argv[2];
if (!imgPath || !existsSync(imgPath)) {
  console.error('usage: node scripts/transcribe.mjs <image>');
  process.exit(1);
}

const b64 = readFileSync(imgPath).toString('base64');
const ext = imgPath.toLowerCase().endsWith('.png') ? 'png' : 'jpeg';

const prompt = `Transcribe this German supermarket receipt EXACTLY as printed, line by line.

Rules:
- Output plain text only, one printed row per line, in the original order.
- Copy every character as printed, including dots, commas and asterisks.
- Include the quantity lines (e.g. "2 x 1,79" or "2 Stk x 0,99") exactly as they appear, on their own line where printed.
- Include the trailing totals block (SUMME, GESAMT, MWST, etc.).
- Do NOT summarise, translate, reorder, or add commentary.
- Do NOT invent lines. If something is unreadable, write [?].`;

const body = {
  model,
  temperature: 0,
  max_tokens: 4096,
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: `data:image/${ext};base64,${b64}` } },
    ],
  }],
};

const res = await fetch(`${baseUrl}/chat/completions`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
  body: JSON.stringify(body),
});

if (!res.ok) {
  console.error(`HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  process.exit(1);
}

const data = await res.json();
const content = data?.choices?.[0]?.message?.content;
console.log(typeof content === 'string' ? content : JSON.stringify(content));
