import { classifyMarketRegimesCausally, type CausalRegimeBarFeature } from '../../backtest/discovery/regime.ts';
import { getContractSpec } from '../../shared/constants/index.ts';
import type {
  Candle,
  InstrumentSymbol,
  MarketRegimeType,
  Timeframe,
} from '../../shared/types/index.ts';

export interface CausalStructureSwing {
  price: number;
  candleTime: number;
  confirmTime: number;
  kind: 'high' | 'low';
  scope: 'external' | 'internal';
}

export function computeEstimatedRoundTripBps(symbol: InstrumentSymbol): number {
  const spec = getContractSpec(symbol);
  if (!spec) return 14;
  return Number(
    (spec.defaultSpreadBps + spec.slippageBps * 2 + spec.commissionBps * 2).toFixed(2)
  );
}

export function computeSetupCostR(
  symbol: InstrumentSymbol,
  entryPrice: number,
  stopLoss: number
): number {
  const risk = Math.abs(entryPrice - stopLoss);
  if (!(risk > 0) || !(entryPrice > 0) || !Number.isFinite(entryPrice) || !Number.isFinite(risk)) {
    return 0;
  }
  const bps = computeEstimatedRoundTripBps(symbol);
  const costPrice = entryPrice * (bps / 10_000);
  return Number((costPrice / risk).toFixed(3));
}

export function getMaxAllowedCostR(timeframe: Timeframe): number {
  // Higher timeframes carry wider structural stops; intraday/LTF tight stops suffer heavy fee bleed > 0.12R
  if (timeframe === '4H' || timeframe === '6H' || timeframe === '12H' || timeframe === '1D' || timeframe === '1W' || timeframe === '1M') {
    return 0.14;
  }
  return 0.12;
}

export function isCostRatioAcceptable(
  symbol: InstrumentSymbol,
  timeframe: Timeframe,
  entryPrice: number,
  stopLoss: number
): { ok: boolean; costR: number; maxCostR: number } {
  const costR = computeSetupCostR(symbol, entryPrice, stopLoss);
  const maxCostR = getMaxAllowedCostR(timeframe);
  return {
    ok: costR <= maxCostR,
    costR,
    maxCostR,
  };
}

export function isRegimeCompatibleForSR(params: {
  regime: MarketRegimeType;
  setupKind: 'breakout_retest' | 'bounce_reversal';
  timeframe: Timeframe;
  adx?: number;
  efficiencyRatio?: number;
}): { allowed: boolean; reason?: string } {
  const { regime, setupKind, timeframe, adx = 20, efficiencyRatio = 0.25 } = params;
  const isIntraday =
    timeframe === '1m' ||
    timeframe === '3m' ||
    timeframe === '5m' ||
    timeframe === '15m' ||
    timeframe === '30m' ||
    timeframe === '1H' ||
    timeframe === '2H';

  if (regime === 'Ranging') {
    return {
      allowed: false,
      reason: 'Filtered: Ranging low-ADX regime',
    };
  }

  if (regime === 'Low Volatility' && isIntraday) {
    return {
      allowed: false,
      reason: 'Filtered: Low Volatility intraday compression',
    };
  }

  if (setupKind === 'breakout_retest' && isIntraday) {
    if (regime === 'Low Volatility') {
      return {
        allowed: false,
        reason: 'Filtered: Breakout retest blocked in Low Volatility',
      };
    }
    if (regime === 'Trending' && (adx < 24 || efficiencyRatio < 0.28)) {
      return {
        allowed: false,
        reason: 'Filtered: Weak trending chop for intraday breakout retest',
      };
    }
  }

  return { allowed: true };
}

export function computeCausalRegimeSeriesSafe(candles: Candle[]): CausalRegimeBarFeature[] {
  if (candles.length === 0) return [];
  return classifyMarketRegimesCausally(candles);
}

/**
 * Computes strictly causal per-bar trend aligned with live `buildMarketStructureState` + `detectBosChoch`
 * (combining causal external swing sequence + confirmed BOS/MSS structure breaks + EMA slope tie-break).
 */
export function computeCausalStructureTrendSeries(
  candles: Candle[],
  swings: CausalStructureSwing[]
): Array<'bullish' | 'bearish' | 'consolidation'> {
  const n = candles.length;
  const out = new Array<'bullish' | 'bearish' | 'consolidation'>(n).fill('consolidation');
  if (n < 20) return out;

  const externalSwings = swings
    .filter((s) => s.scope === 'external')
    .sort((a, b) => a.confirmTime - b.confirmTime);

  const k20 = 2 / 21;
  const k50 = 2 / 51;
  let ema20 = candles[0].close;
  let ema50 = candles[0].close;

  let swingIdx = 0;
  let activeHigh: CausalStructureSwing | null = null;
  let activeLow: CausalStructureSwing | null = null;
  let prevHigh: number | null = null;
  let prevLow: number | null = null;
  let lastHighLabel: 'HH' | 'LH' | null = null;
  let lastLowLabel: 'HL' | 'LL' | null = null;
  let latestExtBreakDir: 'bullish' | 'bearish' | null = null;

  for (let i = 0; i < n; i++) {
    const c = candles[i];
    if (i > 0) {
      ema20 = c.close * k20 + ema20 * (1 - k20);
      ema50 = c.close * k50 + ema50 * (1 - k50);
    }

    while (swingIdx < externalSwings.length && externalSwings[swingIdx].confirmTime <= c.time) {
      const s = externalSwings[swingIdx];
      if (s.kind === 'high') {
        if (prevHigh !== null) {
          lastHighLabel = s.price > prevHigh ? 'HH' : 'LH';
        }
        prevHigh = s.price;
        activeHigh = s;
      } else {
        if (prevLow !== null) {
          lastLowLabel = s.price > prevLow ? 'HL' : 'LL';
        }
        prevLow = s.price;
        activeLow = s;
      }
      swingIdx++;
    }

    if (activeHigh && c.close > activeHigh.price) {
      latestExtBreakDir = 'bullish';
      activeHigh = null;
    }
    if (activeLow && c.close < activeLow.price) {
      latestExtBreakDir = 'bearish';
      activeLow = null;
    }

    if (i < 18) continue;

    let swingTrend: 'bullish' | 'bearish' | 'consolidation' = 'consolidation';
    if (lastHighLabel === 'HH' && lastLowLabel === 'HL') swingTrend = 'bullish';
    else if (lastHighLabel === 'LH' && lastLowLabel === 'LL') swingTrend = 'bearish';
    else if (lastHighLabel === 'HH' && prevLow !== null) swingTrend = 'bullish';
    else if (lastLowLabel === 'LL' && prevHigh !== null) swingTrend = 'bearish';

    const structureTrend = latestExtBreakDir ?? swingTrend;
    const slopeRef = candles[Math.max(0, i - 10)].close;
    const emaTrend: 'bullish' | 'bearish' | 'consolidation' =
      c.close > ema20 && ema20 > ema50 && c.close > slopeRef
        ? 'bullish'
        : c.close < ema20 && ema20 < ema50 && c.close < slopeRef
          ? 'bearish'
          : 'consolidation';

    if (structureTrend !== 'consolidation') {
      out[i] = structureTrend;
    } else {
      out[i] = emaTrend;
    }
  }

  return out;
}

const CORRELATED_SYMBOL_PEERS: Record<InstrumentSymbol, InstrumentSymbol[]> = {
  BTCUSDT: ['ETHUSDT'],
  ETHUSDT: ['BTCUSDT'],
  XAUUSD: ['XAGUSD'],
  XAGUSD: ['XAUUSD'],
};

export function areCorrelatedInstruments(a: InstrumentSymbol, b: InstrumentSymbol): boolean {
  if (a === b) return false;
  return CORRELATED_SYMBOL_PEERS[a]?.includes(b) ?? false;
}
