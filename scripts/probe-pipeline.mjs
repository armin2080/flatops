#!/usr/bin/env node
// TEMPORARY local harness — exercises the real extraction pipeline (prompt ->
// transcribe -> parse -> validate -> repair) against an image, without the
// Serverless runtime. Delete after use.
//
// Usage: node scripts/probe-pipeline.mjs receipt.jpg

import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildTranscribeMessages, buildTranslateMessages } from '../tgcloud/lib/integrations/prompt.js';
import { parseModelOutput } from '../tgcloud/lib/receipts/parse.js';
import { parseTranscriptionLines } from '../tgcloud/lib/receipts/transcribe.js';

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

async function chat(messages, maxTokens = 4096) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, temperature: 0, max_tokens: maxTokens, messages }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const c = data?.choices?.[0]?.message?.content;
  return typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p?.text || '').join('') : '';
}

const imgPath = process.argv[2];
if (!imgPath || !existsSync(imgPath)) {
  console.error('usage: node scripts/probe-pipeline.mjs <image>');
  process.exit(1);
}

const b64 = readFileSync(imgPath).toString('base64');
const ext = imgPath.toLowerCase().endsWith('.png') ? 'png' : 'jpeg';
const mime = `image/${ext}`;

// Mirrors tgcloud/lib/integrations/ocr.js: read the image once, then read the
// amounts out of the text. The model never structures the receipt.
console.log('→ reading the image…');
const transcription = await chat(buildTranscribeMessages(b64, mime));
console.log(`   ${transcription.split('\n').length} lines`);

const parsed = parseTranscriptionLines(transcription);
if (!parsed.printedTotalCents || parsed.items.length === 0) {
  console.error('nothing usable in the transcription — the production pipeline would fall back to a single-shot call');
  process.exit(1);
}

const items = parsed.items.map((i) => ({ ...i, englishName: '' }));
const calc = items.reduce((a, i) => a + i.lineTotalCents, 0)
  + parsed.adjustments.reduce((a, x) => a + x.amountCents, 0);
const off = parsed.printedTotalCents - calc;
console.log(`   parsed ${items.length} items, printed ${fmt(parsed.printedTotalCents)}, sum ${fmt(calc)}, off ${fmt(off)}`);

// Translations, exactly as production does (text-only, cannot affect amounts).
try {
  const raw = await chat(buildTranslateMessages(items.map((i) => i.originalName)));
  const map = parseModelOutput(raw) || {};
  for (const it of items) {
    const en = map[it.originalName] || map[it.originalName.trim()];
    if (typeof en === 'string') it.englishName = en;
  }
} catch (err) {
  console.log('   (translation pass failed:', err.message, ')');
}

report({
  store: parsed.store || '',
  totalCents: parsed.printedTotalCents,
  items,
  adjustments: parsed.adjustments,
  warnings: parsed.warnings,
});

function report(r) {
  const c = r.items.reduce((a, i) => a + i.lineTotalCents, 0)
    + r.adjustments.reduce((a, x) => a + x.amountCents, 0);
  const d = Math.round(r.totalCents || 0) - c;
  console.log('\n--- RESULT ---');
  console.log(`store      : ${r.store || '(none)'}`);
  console.log(`items      : ${r.items.length}`);
  console.log(`printed    : ${fmt(r.totalCents)}`);
  console.log(`calculated : ${fmt(c)}`);
  console.log(`difference : ${fmt(d)}  ${d === 0 ? '✅ reconciled' : '❌'}`);
  console.log('\nItems:');
  for (const i of r.items) {
    console.log(`  ${fmt(i.lineTotalCents).padStart(9)}  ${i.quantity != null ? `x${i.quantity} ` : ''}${i.originalName}`);
  }
  console.log('Adjustments:');
  for (const a of r.adjustments) {
    console.log(`  ${fmt(a.amountCents).padStart(9)}  [${a.kind}] ${a.label}`);
  }
  if (r.warnings && r.warnings.length) {
    console.log('\nWarnings:');
    for (const w of r.warnings) console.log(`  - ${w}`);
  }
}

function fmt(cents) {
  const v = Math.round(cents || 0);
  const sign = v < 0 ? '-' : '';
  const abs = Math.abs(v);
  return `${sign}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, '0')} €`;
}
