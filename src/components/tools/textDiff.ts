/** Words, runs of spaces and single symbols: the pieces a line diff works on. */
export const tokens = (t: string) => t.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];

export type DiffOp = { text: string; kind: 'same' | 'del' | 'ins' };

/**
 * Word-level diff of two lines (longest common subsequence of tokens), with
 * neighbouring pieces of the same kind merged. Null for very long lines.
 */
export function tokenDiff(a: string, b: string): DiffOp[] | null {
  const ta = tokens(a), tb = tokens(b);
  const n = ta.length, m = tb.length;
  if (n * m > 60000) return null;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = ta[i] === tb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops: DiffOp[] = [];
  const push = (text: string, kind: DiffOp['kind']) => {
    const last = ops[ops.length - 1];
    if (last?.kind === kind) last.text += text; else ops.push({ text, kind });
  };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (ta[i] === tb[j]) { push(ta[i], 'same'); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) push(ta[i++], 'del'); else push(tb[j++], 'ins');
  }
  while (i < n) push(ta[i++], 'del');
  while (j < m) push(tb[j++], 'ins');
  return ops;
}
