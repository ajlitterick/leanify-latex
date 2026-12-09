// Rough per-token prices (USD per million tokens) for cost *estimates* shown to the user.
// Prices change: unknown models simply get no estimate. Last updated 2026-12.

interface Price { input: number; output: number; cacheRead?: number }

const ANTHROPIC: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
};

/** Estimate Anthropic cost; cache writes are billed at 1.25x input (5-minute cache). */
export function estimateAnthropicCost(model: string, t: { input: number; output: number; cacheRead?: number; cacheWrite?: number }): number | undefined {
  const p = ANTHROPIC[model];
  if (!p) return undefined;
  const cr = p.cacheRead ?? p.input * 0.1;
  return (t.input * p.input + (t.cacheWrite ?? 0) * p.input * 1.25 + (t.cacheRead ?? 0) * cr + t.output * p.output) / 1e6;
}
