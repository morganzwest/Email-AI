/**
 * Normalised Levenshtein over word tokens (manifest 8.10).
 *
 * Shared: the worker computes it when comparing a rebuilt draft, and the web
 * app computes it when the user edits one, and the two must agree or the
 * draft-acceptance metric is meaningless.
 */

function tokenise(text: string): string[] {
  return text.match(/[\p{L}\p{N}'’-]+/gu) ?? [];
}

export function editDistance(a: string, b: string): number {
  const wa = tokenise(a);
  const wb = tokenise(b);
  if (wa.length === 0 && wb.length === 0) return 0;

  let prev = Array.from({ length: wb.length + 1 }, (_v, i) => i);
  for (let i = 1; i <= wa.length; i += 1) {
    const curr = [i, ...new Array<number>(wb.length).fill(0)];
    for (let j = 1; j <= wb.length; j += 1) {
      const cost = wa[i - 1] === wb[j - 1] ? 0 : 1;
      curr[j] = Math.min((curr[j - 1] ?? 0) + 1, (prev[j] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    prev = curr;
  }
  const distance = prev[wb.length] ?? 0;
  return Number((distance / Math.max(wa.length, wb.length)).toFixed(4));
}

/** Word count under the same tokenisation the distance uses. */
export function wordCount(text: string): number {
  return tokenise(text).length;
}
