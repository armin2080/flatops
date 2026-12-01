// vision.js — which model ids are likely to accept image input.
//
// Pure module (no `sdk`) so it can be unit-tested locally. This is only a
// HEURISTIC used to order the `/models` list: naming is inconsistent across
// providers and changes over time, so the authoritative signal remains whether
// `receipts/transcribe.js` succeeds on a real receipt.
//
// Model families known to be multimodal:
//   omni           Qwen3-Omni — natively multimodal (text + image + audio)
//   -vl / vision   the usual suffix
//   gemma          Gemma 3 onwards accepts images
//   llama-4        Meta's multimodal MoE line
//   mistral-large  Mistral Large 3 added vision
//   qwen3.8-27b    known to work for receipts in this project
//
// Deliberately errs on the side of inclusion: showing a text-only model in the
// vision group costs nothing (it fails loudly when tried), whereas hiding a real
// vision model makes the feature look broken.

export function isLikelyVision(id) {
  return /vision|\bvl\b|-vl|omni|gemma|llama-?4|multimodal|pixtral|gemini|gpt-4o|4o-mini|qwen3\.8|qwen2\.5-vl|mistral-large/i
    .test(String(id ?? ''));
}

/**
 * Order model ids for display: likely-vision first, then the rest.
 */
export function sortByVisionLikelihood(ids) {
  return [...(ids || [])].sort((a, b) => {
    const va = isLikelyVision(a) ? 0 : 1;
    const vb = isLikelyVision(b) ? 0 : 1;
    if (va !== vb) return va - vb;
    return String(a).localeCompare(String(b));
  });
}
