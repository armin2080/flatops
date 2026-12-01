#!/usr/bin/env node
// TEMPORARY local harness — exercises the real extraction pipeline (prompt ->
// transcribe -> parse -> validate -> repair) against an image, without the
// Serverless runtime. Delete after use.
//
// Usage: node scripts/probe-pipeline.mjs receipt.jpg

import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildTranscribeMessages, buildParseMessages } from '../tgcloud/lib/integrations/prompt.js';
import { parseModelOutput } from '../tgcloud/lib/receipts/parse.js';
import { normalizeExtraction } from '../tgcloud/lib/receipts/validate.js';
import { parseTranscriptionLines } from '../tgcloud/lib/receipts/transcribe.js';
import { calculatedTotalCents, discrepancyCents } from '../tgcloud/lib/receipts/reconcile.js';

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

console.log('→ transcribing…');
const transcription = await chat(buildTranscribeMessages(b64, `image/${ext}`));
console.log(`→ transcription: ${transcription.split('\n').length} lines\n`);

const parse = (extra) => chat(buildParseMessages(transcription, extra)).then((t) => normalizeExtraction(parseModelOutput(t)));

// Deterministic parse first: it reads the amounts straight out of the text.
const det = parseTranscriptionLines(transcription);
if (det.items.length) {
  const detTotal = det.items.reduce((s, i) => s + i.lineTotalCents, 0)
    + det.adjustments.reduce((s, a) => s + a.amountCents, 0);
  console.log(`→ deterministic parse: ${det.items.length} items, ${det.adjustments.length} adjustments, ` +
    `printed ${det.printedTotalCents != null ? fmt(det.printedTotalCents) : '?'}, sum ${fmt(detTotal)}` +
    `${det.printedTotalCents === detTotal ? ' ✅' : ''}`);
  if (det.printedTotalCents === detTotal) {
    report({
      store: '(transcription)', totalCents: det.printedTotalCents,
      items: det.items.map((i) => ({ ...i, englishName: '' })),
      adjustments: det.adjustments, warnings: det.warnings,
    });
    process.exit(0);
  }
}

console.log('→ parsing with the model…');
let best = await parse();
if (!best.ok) {
  console.error('parse failed:', best.errors);
  process.exit(1);
}

let diff = discrepancyCents(best.totalCents, best.items, best.adjustments);
console.log(`   attempt 1: printed ${fmt(best.totalCents)} | calc ${fmt(calculatedTotalCents(best.items, best.adjustments))} | off ${fmt(diff)}`);

if (diff !== 0) {
  console.log('→ repair pass…');
  const hint = `The line items must add up to the printed grand total of ${fmt(best.totalCents)}. Your previous attempt added up to ${fmt(best.totalCents - diff)} (off by ${fmt(diff)}). Re-check every product row: copy each printed line total verbatim, do not multiply quantities, do not treat the trailing VAT-class digit as a quantity, do not add quantity lines as separate items, and include every Pfand line exactly once (equal amounts are separate deposits).`;
  try {
    const second = await parse(hint);
    if (second.ok) {
      const d2 = discrepancyCents(second.totalCents, second.items, second.adjustments);
      console.log(`   attempt 2: printed ${fmt(second.totalCents)} | calc ${fmt(calculatedTotalCents(second.items, second.adjustments))} | off ${fmt(d2)}`);
      if (Math.abs(d2) < Math.abs(diff)) {
        best = second;
        diff = d2;
      }
    }
  } catch (err) {
    console.log('   repair failed:', err.message);
  }
}

const calc = calculatedTotalCents(best.items, best.adjustments);
report({ ...best, totalCents: best.totalCents });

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
