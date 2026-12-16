"use strict";

/* Change the speed of speech without changing its pitch (WSOLA). Output is
   built from overlapping windows of the input, each taken near its ideal
   position but shifted to where it best continues the previous one. */
function timeStretch(input, sampleRate, speed) {
  const hop = Math.round(sampleRate * 0.02); // half a window
  const reach = Math.round(sampleRate * 0.01); // search +-10 ms: one period at 50 Hz
  const coarse = Math.max(1, Math.round(sampleRate / 11025));
  const outLength = Math.round(input.length / speed);
  if (input.length < 4 * hop || outLength < 2 * hop) return input.slice();

  const fade = new Float32Array(hop);
  for (let i = 0; i < hop; i++) fade[i] = 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / hop);

  // How well the input at `a` matches the input at `b`.
  function similarity(a, b, stride) {
    let dot = 0;
    let energy = 1e-9;
    for (let i = 0; i < hop; i += stride) {
      const x = input[a + i];
      dot += x * input[b + i];
      energy += x * x;
    }
    return dot / Math.sqrt(energy);
  }

  function bestMatch(from, to, step, stride, target) {
    let best = from;
    let bestScore = -Infinity;
    for (let p = from; p <= to; p += step) {
      const score = similarity(p, target, stride);
      if (score > bestScore) {
        bestScore = score;
        best = p;
      }
    }
    return best;
  }

  const out = new Float32Array(outLength);
  const lastStart = input.length - 2 * hop;
  out.set(input.subarray(0, hop));
  let pos = 0; // input position of the previous window
  for (let o = hop; o < outLength; o += hop) {
    const next = Math.min(pos + hop, input.length - hop); // where the input itself continues
    const ideal = Math.min(Math.round((o - hop) * speed) + hop, lastStart);
    const from = Math.max(0, ideal - reach);
    const to = Math.min(lastStart, ideal + reach);
    const rough = bestMatch(from, to, coarse, coarse, next);
    pos = bestMatch(Math.max(from, rough - coarse), Math.min(to, rough + coarse), 1, 1, next);
    const n = Math.min(hop, outLength - o);
    for (let i = 0; i < n; i++)
      out[o + i] = input[next + i] * (1 - fade[i]) + input[pos + i] * fade[i];
  }
  return out;
}
