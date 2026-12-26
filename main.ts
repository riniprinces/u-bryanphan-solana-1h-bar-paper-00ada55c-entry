// Solana 1H Bar Paper Sprint entry.
//
// The scored window is 72 hourly bars, orders fill one bar after they are
// decided, and each rotation pays fee, slippage and pool impact twice.
// That arithmetic drives every choice here:
//
//   * Start small. A 30% starter basket, tilted toward the deeper and
//     calmer assets, keeps some beta while the first hours of evidence
//     accumulate, instead of committing the whole account blind.
//   * Scale exposure with the basket itself. Checkpoints at bars 5 and 11,
//     then every 12 bars, read the equal-weight basket's 6h/12h return and
//     EMA trend: a rising basket earns up to 94% exposure, a falling one
//     is cut toward cash. Exposure moves at most 30 points per checkpoint,
//     so a single noisy hour cannot flip the book.
//   * Concentrate in relative strength. Within the exposure budget, the
//     four assets with the best volatility-adjusted 6/12/24h momentum
//     (extension after a vertical 3h move is penalised, pool impact is
//     charged against the score) share the capital by softmax, capped at
//     23.5% each. Incumbents receive a score bonus, so a challenger must
//     be clearly better to displace a holding. That hysteresis, plus a
//     minimum adjustment size, is the turnover control.
//   * Bound the tail. A volatility-scaled trailing stop exits a position
//     that falls 2.5-5% from its peak, with a 12-bar re-entry cooldown,
//     and a portfolio drawdown brake caps exposure after a 7% fall.
//
// Sale proceeds only settle next bar, so the bar after a checkpoint is a
// completion bar: it reuses the checkpoint's target weights unchanged and
// only buys, deploying the settled cash without re-deciding. The bot reads
// no clock, environment or randomness, so identical bars always produce
// identical orders.

import { createInterface } from 'node:readline';

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface SymbolInfo {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

const STARTER_WEIGHTS: Record<string, number> = {
  SOL: 0.06,
  WETH: 0.055,
  JITOSOL: 0.05,
  RAY: 0.04,
  WIF: 0.035,
  FARTCOIN: 0.03,
  POPCAT: 0.03,
};
const MAX_NAMES = 4;
const NAME_CAP = 0.235;
const INCUMBENT_BONUS = 0.06;
const SOFTMAX_TEMPERATURE = 0.06;
const MAX_EXPOSURE_STEP = 0.3;

const clamp = (x: number, lo: number, hi: number): number =>
  x < lo ? lo : x > hi ? hi : x;

class Strategy {
  private symbols: SymbolInfo[] = [];
  private readonly info = new Map<string, SymbolInfo>();
  private readonly closes = new Map<string, number[]>();
  private readonly lastBar = new Map<string, Bar>();
  private readonly peak = new Map<string, number>();
  private readonly heldSince = new Map<string, number>();
  private readonly cooldownUntil = new Map<string, number>();
  private quoteScale = 6;
  private warmupBars = 0;
  private equityPeak = 0;
  private exposureNow = 0.3;
  private pendingTarget: Map<string, number> | null = null;
  private readonly resetPeakOnFill = new Set<string>();
  private fillsSeen = 0;
  private orderSeq = 0;

  hello(msg: any): void {
    this.symbols = msg.symbols;
    for (const s of this.symbols) {
      this.info.set(s.symbol, s);
      this.closes.set(s.symbol, []);
    }
    this.quoteScale = msg.capital.quote_scale;
    this.warmupBars = msg.warmup_bars ?? 0;
    this.equityPeak = Number(BigInt(msg.capital.quote_units)) / 10 ** this.quoteScale;
  }

  private lastPrice(symbol: string): number {
    const h = this.closes.get(symbol);
    return h !== undefined && h.length > 0 ? h[h.length - 1]! : 0;
  }

  private logReturn(symbol: string, bars: number): number {
    const h = this.closes.get(symbol)!;
    if (h.length < 2) return 0;
    const reference = h.length > bars ? h[h.length - 1 - bars]! : h[0]!;
    return Math.log(h[h.length - 1]! / reference);
  }

  private hourlyVol(symbol: string): number {
    const h = this.closes.get(symbol)!.slice(-25);
    if (h.length < 4) return 0.007;
    let mean = 0;
    const rets: number[] = [];
    for (let i = 1; i < h.length; i++) {
      const r = Math.log(h[i]! / h[i - 1]!);
      rets.push(r);
      mean += r;
    }
    mean /= rets.length;
    let sq = 0;
    for (const r of rets) sq += (r - mean) * (r - mean);
    return Math.max(0.0025, Math.sqrt(sq / rets.length));
  }

  private ema(symbol: string, span: number): number {
    const h = this.closes.get(symbol)!;
    if (h.length === 0) return 0;
    const alpha = 2 / (span + 1);
    let value = h[0]!;
    for (let i = 1; i < h.length; i++) value = alpha * h[i]! + (1 - alpha) * value;
    return value;
  }

  private trendOf(symbol: string): number {
    const slow = this.ema(symbol, 18);
    return slow > 0 ? Math.log(this.ema(symbol, 6) / slow) : 0;
  }

  private impactCost(symbol: string, usd: number): number {
    const bar = this.lastBar.get(symbol);
    if (bar === undefined || bar.c_depth.length === 0) return 0.002;
    let inverseDepth = 0;
    for (const raw of bar.c_depth) {
      const depthUsd = Number(BigInt(raw)) / 1e6;
      if (depthUsd > 0) inverseDepth += 1 / depthUsd;
    }
    return usd * inverseDepth;
  }

  private basketReturn(bars: number): number {
    let total = 0;
    for (const s of this.symbols) total += this.logReturn(s.symbol, bars);
    return total / Math.max(1, this.symbols.length);
  }

  private regimeExposure(equity: number): number {
    const ret6 = this.basketReturn(6);
    const ret12 = this.basketReturn(12);
    let trend = 0;
    for (const s of this.symbols) trend += this.trendOf(s.symbol);
    trend /= Math.max(1, this.symbols.length);

    let desired: number;
    if (ret6 > 0.006 && trend > 0) desired = 0.94;
    else if (ret6 > 0 || trend > 0.002) desired = 0.85;
    else if (ret12 > -0.012) desired = 0.62;
    else if (ret12 > -0.03) desired = 0.4;
    else desired = 0.18;

    if (this.equityPeak > 0) {
      const drawdown = equity / this.equityPeak - 1;
      if (drawdown < -0.1) desired = Math.min(desired, 0.3);
      else if (drawdown < -0.07) desired = Math.min(desired, 0.45);
    }
    // Ramp, never flip: one checkpoint moves exposure at most 30 points.
    this.exposureNow = clamp(
      desired,
      this.exposureNow - MAX_EXPOSURE_STEP,
      this.exposureNow + MAX_EXPOSURE_STEP,
    );
    return this.exposureNow;
  }

  private assetScore(symbol: string, weight: number, seq: number): number {
    const vol = this.hourlyVol(symbol);
    const momentum =
      0.25 * this.logReturn(symbol, 6) +
      0.3 * this.logReturn(symbol, 12) +
      0.45 * this.logReturn(symbol, 24);
    const extension = Math.max(0, this.logReturn(symbol, 3) - 2.4 * vol * Math.sqrt(3));
    let score = (momentum + 0.35 * this.trendOf(symbol) - 0.5 * extension) / Math.sqrt(vol);
    score -= 2 * this.impactCost(symbol, 2350);
    if (weight > 0.03) score += INCUMBENT_BONUS;
    if (seq < (this.cooldownUntil.get(symbol) ?? -1)) score -= 10;
    return score;
  }

  private buildTarget(equity: number, weights: Map<string, number>, seq: number): Map<string, number> {
    const budget = this.regimeExposure(equity);
    const ranked = this.symbols
      .map((s) => ({ symbol: s.symbol, score: this.assetScore(s.symbol, weights.get(s.symbol) ?? 0, seq) }))
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    let chosen = ranked.filter((x) => x.score > 0).slice(0, MAX_NAMES);
    if (chosen.length === 0) chosen = ranked.slice(0, 2);
    const best = Math.max(...chosen.map((x) => x.score));
    const weightsRaw = chosen.map((x) => Math.exp((x.score - best) / SOFTMAX_TEMPERATURE));
    const rawTotal = weightsRaw.reduce((a, b) => a + b, 0);
    const target = new Map<string, number>();
    chosen.forEach((x, i) => {
      target.set(x.symbol, Math.min(NAME_CAP, (budget * weightsRaw[i]!) / rawTotal));
    });
    let clipped = budget - [...target.values()].reduce((a, b) => a + b, 0);
    for (const x of chosen) {
      if (clipped <= 0) break;
      const room = NAME_CAP - (target.get(x.symbol) ?? 0);
      const add = Math.min(clipped, room);
      target.set(x.symbol, (target.get(x.symbol) ?? 0) + add);
      clipped -= add;
    }
    return target;
  }

  private starterTarget(): Map<string, number> {
    const target = new Map<string, number>();
    const known = this.symbols.filter((s) => STARTER_WEIGHTS[s.symbol] !== undefined);
    if (known.length >= 4) {
      for (const s of known) target.set(s.symbol, STARTER_WEIGHTS[s.symbol]!);
    } else {
      for (const s of this.symbols) target.set(s.symbol, 0.3 / this.symbols.length);
    }
    return target;
  }

  private static isCheckpoint(seq: number): boolean {
    return seq === 5 || seq === 11 || (seq > 11 && (seq - 11) % 12 === 0);
  }

  batch(msg: any): Order[] {
    const seq = (msg.seq as number) - this.warmupBars;
    const tradedThisBar = new Set<string>();
    for (const bar of msg.bars as Bar[]) {
      const info = this.info.get(bar.symbol);
      if (info === undefined) continue;
      tradedThisBar.add(bar.symbol);
      this.lastBar.set(bar.symbol, bar);
      this.closes.get(bar.symbol)!.push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
    }
    for (const fill of msg.fills) if (fill.status === 'filled') this.fillsSeen++;

    const unit = 10 ** this.quoteScale;
    const cash = Number(BigInt(msg.account.cash_quote_units)) / unit;
    const equity = Number(BigInt(msg.account.equity_quote_units)) / unit;
    if (equity > this.equityPeak) this.equityPeak = equity;

    const quantities = new Map<string, bigint>();
    const values = new Map<string, number>();
    for (const p of msg.account.positions) {
      const info = this.info.get(p.symbol);
      if (info === undefined) continue;
      const q = BigInt(p.qty);
      quantities.set(p.symbol, q);
      values.set(p.symbol, (Number(q) / 10 ** info.qty_scale) * this.lastPrice(p.symbol));
      const px = this.lastPrice(p.symbol);
      if (this.resetPeakOnFill.has(p.symbol)) {
        // A fresh add re-anchors the trailing stop: without this, a small
        // starter remnant's old peak would dump the new position at once.
        this.resetPeakOnFill.delete(p.symbol);
        this.heldSince.set(p.symbol, seq);
        this.peak.set(p.symbol, px);
      } else {
        if (!this.heldSince.has(p.symbol)) this.heldSince.set(p.symbol, seq);
        if (px > (this.peak.get(p.symbol) ?? 0)) this.peak.set(p.symbol, px);
      }
    }
    for (const s of this.symbols) {
      if (!quantities.has(s.symbol)) {
        this.heldSince.delete(s.symbol);
        this.peak.delete(s.symbol);
      }
    }
    if (seq < 0 || equity <= 0) return [];

    const orders: Order[] = [];
    const makeId = (): string => `o${++this.orderSeq}`;

    // Trailing stops are checked on every bar.
    const stopped = new Set<string>();
    for (const s of this.symbols) {
      const q = quantities.get(s.symbol);
      if (q === undefined || q === 0n || !tradedThisBar.has(s.symbol)) continue;
      const peak = this.peak.get(s.symbol) ?? 0;
      const heldBars = seq - (this.heldSince.get(s.symbol) ?? seq);
      const stopDistance = clamp(3.0 * this.hourlyVol(s.symbol), 0.025, 0.05);
      if (peak > 0 && heldBars >= 2 && this.lastPrice(s.symbol) < peak * (1 - stopDistance)) {
        orders.push({
          side: 'sell',
          client_id: makeId(),
          symbol: s.symbol,
          qty: q.toString(),
          max_slippage_bps: 500,
        });
        stopped.add(s.symbol);
        this.cooldownUntil.set(s.symbol, seq + 12);
      }
    }

    const checkpoint = Strategy.isCheckpoint(seq);
    const completion = !checkpoint && seq > 0 && Strategy.isCheckpoint(seq - 1);
    if (seq !== 0 && !checkpoint && !completion) return orders;

    const weights = new Map<string, number>();
    for (const s of this.symbols) weights.set(s.symbol, (values.get(s.symbol) ?? 0) / equity);

    let target: Map<string, number>;
    if (seq === 0) {
      target = this.starterTarget();
    } else if (checkpoint) {
      target = this.buildTarget(equity, weights, seq);
      this.pendingTarget = target;
    } else {
      // Completion bar: finish yesterday's decision with settled cash.
      target = this.pendingTarget ?? this.buildTarget(equity, weights, seq);
    }

    // Minimum-trades guardrail insurance late in the window.
    const scarce = seq >= 40 && this.fillsSeen < 8;
    const buyThreshold = scarce ? 0.02 : completion ? 0.035 : 0.06;

    if (!completion) {
      for (const s of this.symbols) {
        if (stopped.has(s.symbol) || !tradedThisBar.has(s.symbol)) continue;
        const current = values.get(s.symbol) ?? 0;
        const desired = (target.get(s.symbol) ?? 0) * equity;
        const q = quantities.get(s.symbol);
        if (q === undefined || q === 0n || current <= 0) continue;
        const exiting = desired <= 0.01 * equity;
        const minAdjustment = exiting
          ? Math.max(0.04 * equity, 120)
          : Math.max((scarce ? 0.02 : 0.1) * equity, 120);
        if (current - desired <= minAdjustment) continue;
        const sellUsd = exiting ? current : Math.min(current, current - desired);
        const bps = BigInt(Math.min(10000, Math.floor((sellUsd / current) * 10000)));
        const sellQty = bps >= 9800n ? q : (q * bps) / 10000n;
        if (sellQty > 0n) {
          orders.push({
            side: 'sell',
            client_id: makeId(),
            symbol: s.symbol,
            qty: sellQty.toString(),
            max_slippage_bps: 500,
          });
        }
      }
    }

    let cashLeft = cash;
    const buyList = [...target.entries()].sort(
      (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
    );
    for (const [symbol, weight] of buyList) {
      if (stopped.has(symbol) || !tradedThisBar.has(symbol)) continue;
      if (seq < (this.cooldownUntil.get(symbol) ?? -1)) continue;
      const shortfall = weight * equity - (values.get(symbol) ?? 0);
      const minBuy = seq === 0 ? 50 : Math.max(buyThreshold * equity, 120);
      if (shortfall <= minBuy) continue;
      const spend = Math.min(shortfall, cashLeft * 0.995);
      if (spend < 100) continue;
      const units = BigInt(Math.floor(spend * unit));
      if (units <= 0n) continue;
      orders.push({
        side: 'buy',
        client_id: makeId(),
        symbol,
        notional_quote_units: units.toString(),
        max_slippage_bps: 300,
      });
      cashLeft -= spend;
      this.resetPeakOnFill.add(symbol);
    }
    return orders.slice(0, 16);
  }
}

const strategy = new Strategy();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    strategy.hello(msg);
  } else if (msg.type === 'batch') {
    const orders = strategy.batch(msg).map((o) =>
      o.side === 'buy'
        ? {
            side: o.side,
            client_id: o.client_id,
            symbol: o.symbol,
            notional_quote_units: o.notional_quote_units,
            max_slippage_bps: o.max_slippage_bps,
          }
        : {
            side: o.side,
            client_id: o.client_id,
            symbol: o.symbol,
            qty: o.qty,
            max_slippage_bps: o.max_slippage_bps,
          },
    );
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
