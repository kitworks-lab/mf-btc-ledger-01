import type { Candle, Decision } from './src/types.ts';

const { Strategy } = require('./src/strategy.ts') as {
  Strategy: new () => { onCandle(candle: Candle): Decision };
};

const HOLD_JSON = '{"action":"hold"}\n';
const U64_RE = /^(0|[1-9][0-9]{0,19})$/;

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) {
    yield rest.toString('utf8');
  }
}

function parseCandleLine(line: string): Candle | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const { asset, t, open, high, low, close } = obj;
  if (
    typeof asset !== 'string' ||
    asset.length === 0 ||
    typeof t !== 'number' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    !U64_RE.test(open) ||
    !U64_RE.test(high) ||
    !U64_RE.test(low) ||
    !U64_RE.test(close)
  ) {
    return null;
  }
  const o = BigInt(open);
  const h = BigInt(high);
  const l = BigInt(low);
  const c = BigInt(close);
  if (o <= 0n || c <= 0n) return null;
  return { asset, t, open: o, high: h, low: l, close: c };
}

function encodeDecision(d: Decision): string {
  if (d.action === 'hold') return HOLD_JSON;
  return `{"action":"${d.action}","pct":${d.pct}}\n`;
}

async function main(): Promise<void> {
  const strategy = new Strategy();
  for await (const line of stdinLines()) {
    const candle = parseCandleLine(line);
    const out = candle === null ? HOLD_JSON : encodeDecision(strategy.onCandle(candle));
    if (!process.stdout.write(out)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

main();
