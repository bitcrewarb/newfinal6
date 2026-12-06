import type {
  AdvancedSRZone,
  BreakoutRetestMarker,
  Candle,
  CandlestickPattern,
  InstrumentSymbol,
  MarketStructureState,
  MtfSRLane,
  RetestOutcome,
  SetupChecklistItem,
  SignalDirection,
  SmartAlertConfig,
  SmartAlertStage,
  SmartAlertStatus,
  SmartTradeSetupAlert,
  SRAccuracyStats,
  SRMarketContext,
  SRSignalHistoryRecord,
  SRZoneTier,
  Timeframe,
  Trendline,
  TrendlineSRConfluence,
} from '../../shared/types/index.ts';
import { DEFAULT_SMART_ALERT_CONFIG, TIMEFRAME_SECONDS } from '../../shared/constants/index.ts';
import {
  buildSRSignalRecordFromSetup,
  computeSRAccuracyStats,
  gradeSRSignalAgainstCandles,
} from '../sr-signals/history.ts';
import {
  arbitrateSRSetups,
  classifySRMarketContext,
} from '../sr-signals/market-context.ts';
import {
  computeCausalRegimeSeriesSafe,
  isCostRatioAcceptable,
  isRegimeCompatibleForSR,
} from '../sr-signals/edge-filters.ts';

export interface EvaluateBreakoutRetestInput {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  candles: Candle[];
  atr: number;
  currentPrice: number;
  zones: AdvancedSRZone[];
  trendlines: Trendline[];
  marketStructure?: MarketStructureState;
  candlestickPatterns?: CandlestickPattern[];
  mtfLanes?: MtfSRLane[];
  config?: SmartAlertConfig;
  nowMs?: number;
}

export interface EvaluateBreakoutRetestOutput {
  markers: BreakoutRetestMarker[];
  trendlineConfluences: TrendlineSRConfluence[];
  setups: SmartTradeSetupAlert[];
  historicalSignals: SRSignalHistoryRecord[];
  historicalAccuracy: SRAccuracyStats;
  marketContext?: SRMarketContext;
}

function roundPrice(value: number, referencePrice: number): number {
  if (!Number.isFinite(value)) return referencePrice;
  const abs = Math.abs(referencePrice);
  const decimals = abs >= 1000 ? 2 : abs >= 10 ? 2 : 4;
  return Number(value.toFixed(decimals));
}

function getZoneLevelStrength(zone: AdvancedSRZone): 'Strong' | 'Weak' {
  return zone.tier === 'S' || zone.tier === 'A' ? 'Strong' : 'Weak';
}

function getTrendlineStrength(
  tl: Trendline,
  tlConf?: TrendlineSRConfluence | null
): 'Strong' | 'Weak' {
  if (tl.touches < 3 || (tl.qualityScore ?? 0) < 75) return 'Weak';
  if (tlConf && tlConf.srTier !== 'S' && tlConf.srTier !== 'A') return 'Weak';
  return 'Strong';
}

function computeMtfConsensus(
  mtfLanes: MtfSRLane[] | undefined,
  fallbackStructure?: MarketStructureState,
  timeframe?: Timeframe
): 'bullish' | 'bearish' | 'consolidation' {
  if (!mtfLanes || mtfLanes.length === 0) {
    return fallbackStructure?.trend ?? 'consolidation';
  }
  let bull = 0;
  let bear = 0;
  let h1Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
  let h4Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
  for (const lane of mtfLanes) {
    if (!lane.available) continue;
    const weight =
      lane.timeframe === '1M'
        ? 3.5
        : lane.timeframe === '1W'
          ? 3
          : lane.timeframe === '1D'
            ? 2.5
            : lane.timeframe === '4H'
              ? 2
              : lane.timeframe === '1H'
                ? 1.25
                : 0.75;
    if (lane.trend === 'bullish') bull += weight;
    else if (lane.trend === 'bearish') bear += weight;
    if (timeframe === '5m' || timeframe === '15m') {
      if (lane.timeframe === '1H' && lane.trend !== 'consolidation') h1Trend = lane.trend;
      if (lane.timeframe === '4H' && lane.trend !== 'consolidation') h4Trend = lane.trend;
    }
  }
  const rawConsensus: 'bullish' | 'bearish' | 'consolidation' =
    bull >= bear + 1.5
      ? 'bullish'
      : bear >= bull + 1.5
        ? 'bearish'
        : bull > bear
          ? 'bullish'
          : bear > bull
            ? 'bearish'
            : fallbackStructure?.trend ?? 'consolidation';
  // If 1H and 4H higher-timeframe anchors actively disagree on 5m/15m, treat MTF as consolidation
  if ((timeframe === '5m' || timeframe === '15m') && h1Trend && h4Trend && h1Trend !== h4Trend) {
    return 'consolidation';
  }
  const htfAnchorTrend = h4Trend ?? h1Trend;
  // Prevent short-term 5m/15m whipsaw bounces from overriding a clear opposing 1H/4H anchor
  if ((timeframe === '5m' || timeframe === '15m') && htfAnchorTrend && rawConsensus !== htfAnchorTrend) {
    return 'consolidation';
  }
  return rawConsensus;
}

function getCandleConviction(
  bar: Candle,
  direction: SignalDirection
): {
  bodyRatio: number;
  closeLocation: number;
  isPinWithStrongClose: boolean;
  hasStrongConviction: boolean;
} {
  const isBuy = direction === 'BUY';
  const range = Math.max(1e-8, bar.high - bar.low);
  const bodyRatio = Math.abs(bar.close - bar.open) / range;
  const closeLocation = isBuy
    ? (bar.close - bar.low) / range
    : (bar.high - bar.close) / range;
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const rejectionWickRatio = (isBuy ? lowerWick : upperWick) / range;
  const isPinWithStrongClose =
    closeLocation >= 0.58 &&
    ((rejectionWickRatio >= 0.45 && closeLocation >= 0.65) ||
      (rejectionWickRatio >= 0.36 && bodyRatio >= 0.16));
  const hasStrongConviction =
    closeLocation >= 0.58 && (bodyRatio >= 0.32 || isPinWithStrongClose);

  return { bodyRatio, closeLocation, isPinWithStrongClose, hasStrongConviction };
}

function isLowEfficiencyChop(
  closedCandles: Candle[],
  idx: number,
  volRatio: number | null
): boolean {
  if (idx < 15) return false;
  const lookback = 14;
  const start = idx - lookback - 1;
  if (start < 0) return false;
  const netMove = Math.abs(closedCandles[idx - 1].close - closedCandles[start].close);
  let pathSum = 0;
  for (let k = start + 1; k <= idx - 1; k++) {
    pathSum += Math.abs(closedCandles[k].close - closedCandles[k - 1].close);
  }
  if (pathSum <= 1e-8) return false;
  const efficiency = netMove / pathSum;
  // Filter dead-volume sideways chop while keeping high-volume breakouts/retests
  return efficiency < 0.14 && volRatio !== null && volRatio < 1.05;
}

function computeCausalBarTrend(
  closedCandles: Candle[],
  idx: number,
  liveConsensus: 'bullish' | 'bearish' | 'consolidation',
  lastClosedIdx: number
): 'bullish' | 'bearish' | 'consolidation' {
  // Only the live current closed bar reads the live MTF consensus directly
  if (idx === lastClosedIdx) return liveConsensus;
  // All historical bars strictly use causal EMA20 vs EMA50 computed up to bar `idx` (zero lookahead seam)
  const start = Math.max(0, idx - 60);
  if (idx - start < 12) return 'consolidation';
  const k20 = 2 / 21;
  const k50 = 2 / 51;
  let ema20 = closedCandles[start].close;
  let ema50 = closedCandles[start].close;
  for (let i = start + 1; i <= idx; i++) {
    const p = closedCandles[i].close;
    ema20 = p * k20 + ema20 * (1 - k20);
    ema50 = p * k50 + ema50 * (1 - k50);
  }
  const slopeRef = closedCandles[Math.max(start, idx - 10)].close;
  const curClose = closedCandles[idx].close;
  if (curClose > ema20 && ema20 > ema50 && curClose > slopeRef) return 'bullish';
  if (curClose < ema20 && ema20 < ema50 && curClose < slopeRef) return 'bearish';
  return 'consolidation';
}

function buildStructureContext(
  direction: SignalDirection,
  marketStructure?: MarketStructureState,
  causalTrend?: 'bullish' | 'bearish' | 'consolidation'
): { text: string; aligned: boolean; scoreBoost: number } {
  const expectedTrend = direction === 'BUY' ? 'bullish' : 'bearish';
  if (causalTrend !== undefined) {
    const aligned = causalTrend === expectedTrend;
    return {
      text: `${causalTrend.toUpperCase()} (Causal Replay)`,
      aligned,
      scoreBoost: aligned ? 10 : 0,
    };
  }
  if (!marketStructure) {
    return { text: 'Structure: Neutral', aligned: false, scoreBoost: 0 };
  }
  const expectedBreakDir = direction === 'BUY' ? 'bullish' : 'bearish';
  const recentBreak = [...marketStructure.breaks]
    .reverse()
    .find((b) => b.confirmationStatus === 'confirmed' && b.direction === expectedBreakDir);
  const alignedTrend = marketStructure.trend === expectedTrend;
  const seq = marketStructure.lastExternalLabel !== 'NONE' ? marketStructure.lastExternalLabel : 'Swing';
  const breakLabel = recentBreak ? `${recentBreak.type} (${recentBreak.direction})` : 'No recent break';

  let scoreBoost = 0;
  if (alignedTrend) scoreBoost += 10;
  if (recentBreak) scoreBoost += recentBreak.type === 'CHoCH' || recentBreak.type === 'MSS' ? 8 : 6;

  return {
    text: `${marketStructure.trend.toUpperCase()} (${seq}) · ${breakLabel}`,
    aligned: alignedTrend || Boolean(recentBreak),
    scoreBoost,
  };
}

function findMatchingPaPattern(
  candles: Candle[],
  barIdx: number,
  direction: SignalDirection,
  candlestickPatterns?: CandlestickPattern[]
): { label: string; scoreBoost: number } | null {
  const bar = candles[barIdx];
  if (!bar) return null;
  const expectedDir = direction === 'BUY' ? 'bullish' : 'bearish';

  if (candlestickPatterns && candlestickPatterns.length > 0) {
    const windowSec = Math.max(60, bar.time - (candles[Math.max(0, barIdx - 1)]?.time ?? bar.time)) * 2;
    const match = candlestickPatterns.find(
      (p) =>
        p.direction === expectedDir &&
        Math.abs(p.endTime - bar.time) <= windowSec
    );
    if (match) {
      return { label: match.name, scoreBoost: 8 };
    }
  }

  const range = Math.max(1e-8, bar.high - bar.low);
  const body = Math.abs(bar.close - bar.open);
  const bodyRatio = body / range;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const prev = barIdx > 0 ? candles[barIdx - 1] : null;

  if (direction === 'BUY') {
    if (
      prev &&
      prev.close < prev.open &&
      bar.close > bar.open &&
      bar.close >= prev.open &&
      bar.open <= prev.close
    ) {
      return { label: 'Bullish Engulfing Close', scoreBoost: 7 };
    }
    if (lowerWick / range >= 0.42 && bar.close >= bar.open - range * 0.1) {
      return { label: 'Bullish Pin Rejection', scoreBoost: 6 };
    }
    if (bar.close > bar.open && bodyRatio >= 0.65) {
      return { label: 'Bullish Displacement', scoreBoost: 5 };
    }
  } else {
    if (
      prev &&
      prev.close > prev.open &&
      bar.close < bar.open &&
      bar.close <= prev.open &&
      bar.open >= prev.close
    ) {
      return { label: 'Bearish Engulfing Close', scoreBoost: 7 };
    }
    if (upperWick / range >= 0.42 && bar.close <= bar.open + range * 0.1) {
      return { label: 'Bearish Pin Rejection', scoreBoost: 6 };
    }
    if (bar.close < bar.open && bodyRatio >= 0.65) {
      return { label: 'Bearish Displacement', scoreBoost: 5 };
    }
  }
  return null;
}

function projectTrendlinePriceAt(
  tl: Trendline,
  candles: Candle[],
  idx: number,
  timeToIndex: Map<number, number>
): number {
  const c = candles[idx];
  if (!c) return tl.currentProjectedPrice;
  const p1Idx = timeToIndex.get(tl.p1Time) ?? tl.p1Index;
  if (typeof p1Idx === 'number' && typeof tl.slopePerBar === 'number') {
    return tl.p1Price + tl.slopePerBar * (idx - p1Idx);
  }
  return tl.p1Price + tl.slopePerSecond * (c.time - tl.p1Time);
}

function computeSetupTargets(params: {
  direction: SignalDirection;
  entryPrice: number;
  boundaryLow: number;
  boundaryHigh: number;
  retestWickExtreme: number;
  atr: number;
  zones: AdvancedSRZone[];
  minRiskReward: number;
  referencePrice: number;
}) {
  const {
    direction,
    entryPrice,
    boundaryLow,
    boundaryHigh,
    retestWickExtreme,
    atr,
    zones,
    minRiskReward,
    referencePrice,
  } = params;

  const safeAtr = Math.max(1e-8, atr);
  const isBuy = direction === 'BUY';

  // Preserve structural SL (0.42 ATR beyond zone edge / retest wick extreme)
  const rawSl = isBuy
    ? Math.min(boundaryLow, retestWickExtreme) - safeAtr * 0.42
    : Math.max(boundaryHigh, retestWickExtreme) + safeAtr * 0.42;
  const risk = Math.max(
    safeAtr * 0.45,
    isBuy ? entryPrice - rawSl : rawSl - entryPrice
  );
  const stopLoss = isBuy ? entryPrice - risk : entryPrice + risk;

  // Tight proximal-anchored entryZone (~0.35–0.55 ATR width instead of stretching to far distal edge)
  let ezLower: number;
  let ezUpper: number;
  if (isBuy) {
    const core = Math.max(boundaryLow, Math.min(entryPrice, boundaryHigh));
    ezUpper = core + safeAtr * 0.22;
    if (entryPrice > core && entryPrice <= core + safeAtr * 0.35) {
      ezUpper = Math.max(ezUpper, entryPrice + safeAtr * 0.06);
    }
    ezLower = Math.max(boundaryLow, core - safeAtr * 0.24, ezUpper - safeAtr * 0.55);
    ezUpper = Math.max(ezLower, ezUpper);
  } else {
    const core = Math.min(boundaryHigh, Math.max(entryPrice, boundaryLow));
    ezLower = core - safeAtr * 0.22;
    if (entryPrice < core && entryPrice >= core - safeAtr * 0.35) {
      ezLower = Math.min(ezLower, entryPrice - safeAtr * 0.06);
    }
    ezUpper = Math.min(boundaryHigh, core + safeAtr * 0.24, ezLower + safeAtr * 0.55);
    ezLower = Math.min(ezLower, ezUpper);
  }

  // Overextended giant candle filter (>2.0 ATR beyond proximal edge or >2.9 ATR risk)
  const distFromProximal = isBuy
    ? Math.max(0, entryPrice - boundaryHigh)
    : Math.max(0, boundaryLow - entryPrice);
  const isOverextended = distFromProximal > safeAtr * 2.0 || risk > safeAtr * 2.9;

  // Nearest non-invalidated opposing S&R wall ahead of entry
  const nearestOpposingWall = zones
    .filter((z) =>
      isBuy
        ? z.status !== 'Invalidated' && z.kind === 'resistance' && z.lower > entryPrice + safeAtr * 0.25
        : z.status !== 'Invalidated' && z.kind === 'support' && z.upper < entryPrice - safeAtr * 0.25
    )
    .sort((a, b) => (isBuy ? a.lower - b.lower : b.upper - a.upper))[0];

  const wallEdge = nearestOpposingWall
    ? isBuy
      ? nearestOpposingWall.lower
      : nearestOpposingWall.upper
    : null;
  const rawWallClearRR =
    wallEdge !== null ? Math.abs(wallEdge - entryPrice) / risk : null;

  const candidateTargets = zones
    .filter((z) =>
      isBuy
        ? z.status !== 'Invalidated' && z.lower > entryPrice + risk * minRiskReward * 0.85
        : z.status !== 'Invalidated' && z.upper < entryPrice - risk * minRiskReward * 0.85
    )
    .map((z) => (isBuy ? z.lower : z.upper))
    .sort((a, b) => (isBuy ? a - b : b - a));

  const minTp1RR = Math.max(minRiskReward, 1.5);
  const minTp1 = isBuy ? entryPrice + risk * minTp1RR : entryPrice - risk * minTp1RR;
  const tp1CapRR = Math.max(2.5, minRiskReward);
  const tp1Cap = isBuy ? entryPrice + risk * tp1CapRR : entryPrice - risk * tp1CapRR;

  let blockedBeforeTp1 = false;
  let tp1: number;

  if (nearestOpposingWall && wallEdge !== null && rawWallClearRR !== null && rawWallClearRR < 1.1) {
    // Opposing wall sits under 1.1R -> mark setup blocked while preserving diagnostic TP1
    blockedBeforeTp1 = true;
    const structuralTp1 = candidateTargets.find((p) => (isBuy ? p >= minTp1 : p <= minTp1));
    tp1 = structuralTp1
      ? isBuy
        ? Math.min(structuralTp1, tp1Cap)
        : Math.max(structuralTp1, tp1Cap)
      : minTp1;
  } else if (
    nearestOpposingWall &&
    wallEdge !== null &&
    rawWallClearRR !== null &&
    rawWallClearRR < minTp1RR
  ) {
    // Opposing wall sits between 1.1R and minTp1RR -> snap TP1 cleanly in front of wall (clamped >= 1.1R)
    const minAllowedTp1 = isBuy ? entryPrice + risk * 1.1 : entryPrice - risk * 1.1;
    const preWallTarget = isBuy ? wallEdge - safeAtr * 0.1 : wallEdge + safeAtr * 0.1;
    tp1 = isBuy ? Math.max(minAllowedTp1, preWallTarget) : Math.min(minAllowedTp1, preWallTarget);
  } else {
    const structuralTp1 = candidateTargets.find((p) => (isBuy ? p >= minTp1 : p <= minTp1));
    tp1 = structuralTp1
      ? isBuy
        ? Math.min(structuralTp1, tp1Cap)
        : Math.max(structuralTp1, tp1Cap)
      : minTp1;
  }

  const rawRr1 = Math.abs(tp1 - entryPrice) / risk;
  const tp2CapRR = Math.max(3.5, rawRr1 + 0.75);
  const tp2Cap = isBuy ? entryPrice + risk * tp2CapRR : entryPrice - risk * tp2CapRR;
  const minTp2Raw = isBuy
    ? Math.max(tp1 + risk * 0.75, entryPrice + risk * Math.max(rawRr1 * 1.5, 2.2))
    : Math.min(tp1 - risk * 0.75, entryPrice - risk * Math.max(rawRr1 * 1.5, 2.2));
  const minTp2 = isBuy ? Math.min(minTp2Raw, tp2Cap) : Math.max(minTp2Raw, tp2Cap);

  const structuralTp2 = candidateTargets.find((p) => (isBuy ? p >= minTp2 : p <= minTp2));
  const tp2 = structuralTp2
    ? isBuy
      ? Math.min(structuralTp2, tp2Cap)
      : Math.max(structuralTp2, tp2Cap)
    : minTp2;

  const rr1 = Number(rawRr1.toFixed(2));
  const rr2 = Number((Math.abs(tp2 - entryPrice) / risk).toFixed(2));

  const obstructingZone = blockedBeforeTp1
    ? nearestOpposingWall
    : zones
        .filter((z) =>
          isBuy
            ? z.status !== 'Invalidated' &&
              z.kind === 'resistance' &&
              z.lower > entryPrice + safeAtr * 0.25 &&
              z.lower < tp1 - safeAtr * 0.15
            : z.status !== 'Invalidated' &&
              z.kind === 'support' &&
              z.upper < entryPrice - safeAtr * 0.25 &&
              z.upper > tp1 + safeAtr * 0.15
        )
        .sort((a, b) => (isBuy ? a.lower - b.lower : b.upper - a.upper))[0];

  const obstructEdge = obstructingZone
    ? isBuy
      ? obstructingZone.lower
      : obstructingZone.upper
    : null;
  const clearRoomRR =
    obstructEdge !== null ? Number((Math.abs(obstructEdge - entryPrice) / risk).toFixed(2)) : null;

  const obstructionWarning =
    obstructingZone && obstructEdge !== null && clearRoomRR !== null
      ? `${obstructingZone.label} (${obstructingZone.tier}-Tier) sits at ${roundPrice(obstructEdge, referencePrice)} (${clearRoomRR}:1 clear before TP1)`
      : null;

  return {
    entryZone: {
      lower: roundPrice(ezLower, referencePrice),
      upper: roundPrice(ezUpper, referencePrice),
    },
    entryPrice: roundPrice(entryPrice, referencePrice),
    stopLoss: roundPrice(stopLoss, referencePrice),
    tp1: roundPrice(tp1, referencePrice),
    tp2: roundPrice(tp2, referencePrice),
    riskRewardRatio: rr1,
    tp2RiskReward: rr2,
    obstructionWarning,
    clearRoomRR,
    blockedBeforeTp1,
    isOverextended,
  };
}

function buildSetupChecklist(params: {
  direction: SignalDirection;
  stage: SmartAlertStage;
  levelStrength: 'Strong' | 'Weak';
  levelTier: string;
  mtfTrend: 'bullish' | 'bearish' | 'consolidation';
  paPattern: string | null;
  obstructionWarning: string | null;
  volumeRatio: number | null;
}): SetupChecklistItem[] {
  const {
    direction,
    stage,
    levelStrength,
    levelTier,
    mtfTrend,
    paPattern,
    obstructionWarning,
    volumeRatio,
  } = params;
  const mtfAligned =
    (direction === 'BUY' && mtfTrend === 'bullish') ||
    (direction === 'SELL' && mtfTrend === 'bearish');
  const candleConfirmed = stage === 'RETEST_CONFIRMED' || (stage === 'BREAKOUT_CONFIRMED' && Boolean(paPattern));

  return [
    {
      label: 'Level Strength',
      passed: levelStrength === 'Strong',
      detail: `${levelStrength} (${levelTier})`,
    },
    {
      label: 'MTF Trend Alignment',
      passed: mtfAligned,
      detail: mtfAligned ? `Aligned (${mtfTrend.toUpperCase()})` : `Trend ${mtfTrend.toUpperCase()}`,
    },
    {
      label: 'Candle Confirmation',
      passed: candleConfirmed,
      detail: paPattern ?? (stage === 'APPROACH' ? 'Waiting for reaction' : 'Close confirmed'),
    },
    {
      label: 'Clear Room & Volume',
      passed: !obstructionWarning && (volumeRatio === null || volumeRatio >= 1.0),
      detail: obstructionWarning
        ? 'Opposing level before TP1'
        : volumeRatio !== null
          ? `${volumeRatio}x vol · Clear to TP1`
          : 'Clear path to TP1',
    },
  ];
}

/**
 * Deterministic, Non-Repainting Three-Stage Breakout, Retest & Trendline Alert Engine.
 * Evaluates confirmed closed candles and live approach proximity cleanly with zero randomness.
 */
export function evaluateBreakoutRetestSystem(
  input: EvaluateBreakoutRetestInput
): EvaluateBreakoutRetestOutput {
  const {
    symbol,
    timeframe,
    candles,
    atr,
    currentPrice,
    zones,
    trendlines,
    marketStructure,
    candlestickPatterns,
    mtfLanes,
    nowMs = Date.now(),
  } = input;

  const config: SmartAlertConfig = {
    ...DEFAULT_SMART_ALERT_CONFIG,
    ...(input.config ?? {}),
    notifyStages: {
      ...DEFAULT_SMART_ALERT_CONFIG.notifyStages,
      ...(input.config?.notifyStages ?? {}),
    },
  };

  if (candles.length < 15 || !Number.isFinite(currentPrice) || currentPrice <= 0) {
    return {
      markers: [],
      trendlineConfluences: [],
      setups: [],
      historicalSignals: [],
      historicalAccuracy: computeSRAccuracyStats([]),
    };
  }

  const safeAtr = Math.max(currentPrice * 0.0005, atr || 0);
  const closedCandles = candles.filter((c) => c.isClosed);
  if (closedCandles.length < 12) {
    return {
      markers: [],
      trendlineConfluences: [],
      setups: [],
      historicalSignals: [],
      historicalAccuracy: computeSRAccuracyStats([]),
    };
  }

  const timeToIndex = new Map<number, number>();
  for (let i = 0; i < closedCandles.length; i++) {
    timeToIndex.set(closedCandles[i].time, i);
  }

  // Rolling 20-bar average volume helper (zero-safe)
  const getAvgVolume = (idx: number): number => {
    const start = Math.max(0, idx - 20);
    let sum = 0;
    let count = 0;
    for (let k = start; k < idx; k++) {
      if (closedCandles[k].volume > 0) {
        sum += closedCandles[k].volume;
        count++;
      }
    }
    return count >= 5 ? sum / count : 0;
  };

  const regimeSeries = closedCandles.length >= 40 ? computeCausalRegimeSeriesSafe(closedCandles) : [];
  const checkCostAndRegime = (
    barIdx: number,
    setupKind: 'breakout_retest' | 'bounce_reversal',
    entryPrice: number,
    stopLoss: number
  ) => {
    const costCheck = isCostRatioAcceptable(symbol, timeframe, entryPrice, stopLoss);
    const regimeFeat = regimeSeries.length > barIdx ? regimeSeries[barIdx] : null;
    if (!costCheck.ok) {
      return {
        allowed: false,
        costR: costCheck.costR,
        regime: regimeFeat?.regime,
        reason: `Execution cost ${costCheck.costR.toFixed(2)}R exceeds ${costCheck.maxCostR.toFixed(2)}R limit`,
      };
    }
    if (regimeFeat && closedCandles.length >= 40 && barIdx >= 35) {
      const regCheck = isRegimeCompatibleForSR({
        regime: regimeFeat.regime,
        setupKind,
        timeframe,
        adx: regimeFeat.adx,
        efficiencyRatio: regimeFeat.efficiencyRatio,
      });
      if (!regCheck.allowed) {
        return {
          allowed: false,
          costR: costCheck.costR,
          regime: regimeFeat.regime,
          reason: regCheck.reason ?? `Regime ${regimeFeat.regime} blocked`,
        };
      }
    }
    return {
      allowed: true,
      costR: costCheck.costR,
      regime: regimeFeat?.regime,
      reason: undefined as string | undefined,
    };
  };

  const mtfConsensus = computeMtfConsensus(mtfLanes, marketStructure, timeframe);
  const hasMtfContext = Boolean(
    (mtfLanes && mtfLanes.some((l) => l.available)) || marketStructure
  );
  const tfMs = (TIMEFRAME_SECONDS[timeframe] ?? 900) * 1000;
  // Scale setup validity with timeframe so 4H/1D confirmed retests remain active for 6 bars instead of expiring immediately after 240m
  const expiryMs = Math.max(Math.max(15, config.setupExpiryMinutes) * 60 * 1000, tfMs * 6);

  // 1. Identify Trendline <-> S/R Confluences
  const trendlineConfluences: TrendlineSRConfluence[] = [];
  for (const tl of trendlines) {
    if (tl.status === 'invalidated') continue;
    for (const z of zones) {
      if (z.status === 'Invalidated') continue;
      const dist = Math.abs(tl.currentProjectedPrice - z.midpoint);
      const overlapsBand =
        tl.currentProjectedPrice >= z.lower - safeAtr * 0.35 &&
        tl.currentProjectedPrice <= z.upper + safeAtr * 0.35;
      if (overlapsBand || dist <= safeAtr * 0.85) {
        const hasBreakoutConfluence =
          tl.status === 'broken' ||
          tl.status === 'retested' ||
          z.status === 'Retesting' ||
          z.status === 'Flip Confirmed' ||
          z.breakouts > 0;
        trendlineConfluences.push({
          id: `${symbol}:${timeframe}:tlconf:${tl.id}:${z.id}`,
          symbol,
          timeframe,
          trendlineId: tl.id,
          trendlineKind: tl.kind,
          trendlineStatus: tl.status,
          srZoneId: z.id,
          srLabel: z.label,
          srKind: z.kind,
          srTier: z.tier,
          projectedPrice: roundPrice(tl.currentProjectedPrice, currentPrice),
          distanceAtr: Number((dist / safeAtr).toFixed(2)),
          hasBreakoutConfluence,
          scoreBoost: hasBreakoutConfluence ? 14 : 9,
        });
      }
    }
  }

  const markers: BreakoutRetestMarker[] = [];
  const setups: SmartTradeSetupAlert[] = [];
  const historicalReplayCandidates: Array<{ setup: SmartTradeSetupAlert; entryIdx: number }> = [];
  const approachCandidates: Array<{
    setup: SmartTradeSetupAlert;
    marker: BreakoutRetestMarker;
    distAtr: number;
  }> = [];

  const scanStartIdx = Math.max(4, closedCandles.length - 120);
  const lastClosedIdx = closedCandles.length - 1;
  const rollingAtrs: number[] = [];
  for (let k = Math.max(0, closedCandles.length - 20); k < closedCandles.length; k++) {
    rollingAtrs.push(closedCandles[k].high - closedCandles[k].low);
  }
  const avgRollAtr = rollingAtrs.length > 0 ? rollingAtrs.reduce((s, v) => s + v, 0) / rollingAtrs.length : safeAtr;
  const dynAtrFactor = Math.min(1.15, Math.max(0.9, safeAtr / Math.max(1e-8, avgRollAtr)));
  const retestTol = safeAtr * config.retestToleranceAtr * dynAtrFactor;
  const breakoutBuffer = safeAtr * config.breakoutCloseBufferAtr * dynAtrFactor;

  // Helper to check if a zone is eligible under weak/strong, tier & MTF alignment rules
  const shouldIncludeForAlert = (
    strength: 'Strong' | 'Weak',
    mtfDir: SignalDirection,
    barTrend: 'bullish' | 'bearish' | 'consolidation' = mtfConsensus,
    levelTier?: SRZoneTier | 'TL'
  ): boolean => {
    if (!config.includeWeakLevels) {
      if (strength === 'Weak') return false;
      if (levelTier === 'B' || levelTier === 'C') return false;
    }
    if (config.requireMtfAlignment && hasMtfContext) {
      if (barTrend === 'consolidation') return false;
      if (mtfDir === 'BUY' && barTrend !== 'bullish') return false;
      if (mtfDir === 'SELL' && barTrend !== 'bearish') return false;
    }
    return true;
  };

  // 2. Horizontal S/R Zone Breakout, Sweep Filtering, Retest & Approach Detection
  const candidateZones = zones.filter((z) => z.status !== 'Invalidated').slice(0, 16);

  for (const zone of candidateZones) {
    const levelStrength = getZoneLevelStrength(zone);
    const linkedTlConf = trendlineConfluences.find((c) => c.srZoneId === zone.id) ?? null;

    // Scan recent closed bars for sweeps, breakouts, and post-breakout retests
    let activeBreakout: {
      idx: number;
      direction: SignalDirection;
      boundary: number;
      volumeRatio: number | null;
      bodyRatio: number;
      paLabel: string;
    } | null = null;
    let zoneHasActiveBreakoutSetup = false;

    for (let i = scanStartIdx; i <= lastClosedIdx; i++) {
      const c = closedCandles[i];
      const prev = closedCandles[i - 1];
      const range = Math.max(1e-8, c.high - c.low);
      const body = Math.abs(c.close - c.open);
      const bodyRatio = body / range;
      const avgVol = getAvgVolume(i);
      const volRatio = avgVol > 0 && c.volume > 0 ? Number((c.volume / avgVol).toFixed(2)) : null;

      // Check post-breakout retest or failure if a breakout is currently awaiting retest
      if (activeBreakout) {
        const barsSinceBreak = i - activeBreakout.idx;
        if (barsSinceBreak > config.retestMaxBars) {
          activeBreakout = null;
        } else {
          const isBuy = activeBreakout.direction === 'BUY';
          const level = activeBreakout.boundary;

          // Check retest failure (price closes decisively back inside / opposite side of broken S/R)
          const failedRetest = isBuy
            ? c.close < zone.lower - safeAtr * 0.14 ||
              (c.close < zone.midpoint - safeAtr * 0.08 && c.close < c.open && bodyRatio >= 0.4)
            : c.close > zone.upper + safeAtr * 0.14 ||
              (c.close > zone.midpoint + safeAtr * 0.08 && c.close > c.open && bodyRatio >= 0.4);

          if (failedRetest) {
            const structCtx = buildStructureContext(activeBreakout.direction, marketStructure);
            markers.push({
              id: `${symbol}:${timeframe}:mk:retfail:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'retest_failed',
              direction: activeBreakout.direction,
              sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength,
              stage: 'BREAKOUT_CONFIRMED',
              retestOutcome: 'failed',
              time: c.time,
              price: roundPrice(c.close, currentPrice),
              levelPrice: roundPrice(level, currentPrice),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'Failed to hold broken level',
              mtfTrend: mtfConsensus,
              structureContext: structCtx.text,
              confluenceScore: 35,
              detail: `${zone.label} ${activeBreakout.direction} retest failed — closed back across zone`,
            });

            if (lastClosedIdx - activeBreakout.idx <= config.retestMaxBars && shouldIncludeForAlert(levelStrength, activeBreakout.direction, mtfConsensus, zone.tier)) {
              const targets = computeSetupTargets({
                direction: activeBreakout.direction,
                entryPrice: closedCandles[activeBreakout.idx].close,
                boundaryLow: zone.lower,
                boundaryHigh: zone.upper,
                retestWickExtreme: isBuy ? c.low : c.high,
                atr: safeAtr,
                zones,
                minRiskReward: config.minRiskReward,
                referencePrice: currentPrice,
              });
              const breakoutTimeSec = closedCandles[activeBreakout.idx].time;
              setups.push({
                id: `${symbol}:${timeframe}:setup:${zone.id}:${activeBreakout.direction}:RETEST_FAILED:${breakoutTimeSec}`,
                dedupeKey: `${symbol}:${timeframe}:${zone.id}:${activeBreakout.direction}:BREAKOUT_CONFIRMED:${breakoutTimeSec}`,
                symbol,
                timeframe,
                direction: activeBreakout.direction,
                stage: 'BREAKOUT_CONFIRMED',
                status: 'EXPIRED',
                retestOutcome: 'failed',
                sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
                sourceId: zone.id,
                sourceLabel: zone.label,
                levelStrength,
                levelTier: zone.tier,
                entryZone: targets.entryZone,
                entryPrice: targets.entryPrice,
                stopLoss: targets.stopLoss,
                tp1: targets.tp1,
                tp2: targets.tp2,
                riskRewardRatio: targets.riskRewardRatio,
                tp2RiskReward: targets.tp2RiskReward,
                confluenceScore: 40,
                confirmationStatusLabel: 'Retest Failed · Invalidated',
                confirmationDetails: [
                  `Breakout confirmed at ${new Date(breakoutTimeSec * 1000).toISOString()}`,
                  `Retest failed on ${c.time}: closed back inside zone`,
                ],
                marketStructureContext: structCtx.text,
                mtfTrend: mtfConsensus,
                paPattern: 'Retest Failure',
                volumeRatio: volRatio,
                hasTrendlineConfluence: Boolean(linkedTlConf),
                breakoutTime: breakoutTimeSec * 1000,
                retestTime: c.time * 1000,
                detectedAt: breakoutTimeSec * 1000,
                updatedAt: c.time * 1000,
                triggeredAt: null,
                expiredAt: c.time * 1000,
                expiryReason: 'Retest failed: candle closed back across broken zone',
              });
              zoneHasActiveBreakoutSetup = true;
            }
            activeBreakout = null;
            continue;
          }

          // Check pullback into retest zone
          const touchedRetestZone = isBuy
            ? c.low <= zone.upper + retestTol && c.low >= zone.lower - retestTol * 0.8
            : c.high >= zone.lower - retestTol && c.high <= zone.upper + retestTol * 0.8;

          if (touchedRetestZone) {
            const paMatch = findMatchingPaPattern(closedCandles, i, activeBreakout.direction, candlestickPatterns);
            const conviction = getCandleConviction(c, activeBreakout.direction);
            const lowerWick = Math.min(c.open, c.close) - c.low;
            const upperWick = c.high - Math.max(c.open, c.close);
            const rejWickRatio = (isBuy ? lowerWick : upperWick) / range;
            const wickConfirm = rejWickRatio >= 0.36 && conviction.closeLocation >= 0.65;
            const strictBodyOrPin = isBuy
              ? (c.close > c.open && bodyRatio >= 0.34) ||
                (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68)
              : (c.close < c.open && bodyRatio >= 0.34) ||
                (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
            const directionalClose = isBuy
              ? c.close > zone.upper + safeAtr * 0.04 && strictBodyOrPin
              : c.close < zone.lower - safeAtr * 0.04 && strictBodyOrPin;
            const retestVolOk =
              volRatio === null ||
              volRatio >= 0.85 ||
              (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
            const is5mMomentumExpansion =
              (timeframe === '5m' || timeframe === '3m' || timeframe === '1m') &&
              volRatio !== null &&
              volRatio >= 1.8 &&
              bodyRatio >= 0.55;
            const paOk =
              !config.requirePaConfirmationOnRetest ||
              Boolean(paMatch) ||
              wickConfirm ||
              is5mMomentumExpansion;
            const barTrend = computeCausalBarTrend(closedCandles, i, mtfConsensus, lastClosedIdx);
            const chopBlocked = isLowEfficiencyChop(closedCandles, i, volRatio);

            if (directionalClose && conviction.hasStrongConviction && retestVolOk && paOk && !chopBlocked) {
              const structCtx = buildStructureContext(activeBreakout.direction, marketStructure);
              const mtfMatch =
                (isBuy && barTrend === 'bullish') || (!isBuy && barTrend === 'bearish');
              let confScore =
                46 +
                (levelStrength === 'Strong' ? 14 : 6) +
                structCtx.scoreBoost +
                (paMatch ? paMatch.scoreBoost : 4) +
                (mtfMatch ? 12 : 0) +
                (linkedTlConf ? linkedTlConf.scoreBoost : 0) +
                (activeBreakout.volumeRatio && activeBreakout.volumeRatio >= config.breakoutVolumeMultiplier ? 8 : 0);
              confScore = Math.min(99, Math.round(confScore));

              const paText = paMatch?.label ?? (wickConfirm ? 'Wick Rejection Retest' : 'Directional Hold Close');
              markers.push({
                id: `${symbol}:${timeframe}:mk:retok:${zone.id}:${c.time}`,
                symbol,
                timeframe,
                kind: 'retest_confirmed',
                direction: activeBreakout.direction,
                sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
                sourceId: zone.id,
                sourceLabel: zone.label,
                levelStrength,
                stage: 'RETEST_CONFIRMED',
                retestOutcome: 'confirmed',
                time: c.time,
                price: roundPrice(isBuy ? c.low : c.high, currentPrice),
                levelPrice: roundPrice(level, currentPrice),
                volumeRatio: volRatio,
                bodyRatio: Number(bodyRatio.toFixed(2)),
                paConfirmation: paText,
                mtfTrend: barTrend,
                structureContext: structCtx.text,
                confluenceScore: confScore,
                detail: `${zone.label} ${activeBreakout.direction} retest confirmed (${paText})`,
              });

              if (shouldIncludeForAlert(levelStrength, activeBreakout.direction, barTrend, zone.tier)) {
                const targets = computeSetupTargets({
                  direction: activeBreakout.direction,
                  entryPrice: c.close,
                  boundaryLow: zone.lower,
                  boundaryHigh: zone.upper,
                  retestWickExtreme: isBuy ? c.low : c.high,
                  atr: safeAtr,
                  zones,
                  minRiskReward: config.minRiskReward,
                  referencePrice: currentPrice,
                });
                const gate = checkCostAndRegime(i, 'breakout_retest', targets.entryPrice, targets.stopLoss);

                // Check overextension / <1.1R wall / cost / regime block first, then post-retest bars
                let setupStatus: SmartAlertStatus = 'TRIGGERED';
                let retestOutcome: SmartTradeSetupAlert['retestOutcome'] = 'confirmed';
                let expiredAt: number | null = null;
                let expiryReason: string | undefined;

                if (targets.isOverextended) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = 'Overextended candle (>2.0 ATR from level) — skipped';
                } else if (targets.blockedBeforeTp1) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = 'Blocked by opposing S&R wall under 1.1:1 R:R';
                } else if (!gate.allowed) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = gate.reason;
                } else {
                  for (let k = i + 1; k <= lastClosedIdx; k++) {
                    const postBar = closedCandles[k];
                    if (isBuy) {
                      if (postBar.low <= targets.stopLoss) {
                        setupStatus = 'EXPIRED';
                        expiredAt = postBar.time * 1000;
                        expiryReason = 'Stop-loss level reached after retest';
                        break;
                      }
                      if (postBar.high >= targets.tp2) {
                        setupStatus = 'EXPIRED';
                        expiredAt = postBar.time * 1000;
                        expiryReason = 'TP2 target completed';
                        break;
                      }
                    } else {
                      if (postBar.high >= targets.stopLoss) {
                        setupStatus = 'EXPIRED';
                        expiredAt = postBar.time * 1000;
                        expiryReason = 'Stop-loss level reached after retest';
                        break;
                      }
                      if (postBar.low <= targets.tp2) {
                        setupStatus = 'EXPIRED';
                        expiredAt = postBar.time * 1000;
                        expiryReason = 'TP2 target completed';
                        break;
                      }
                    }
                  }

                  if (setupStatus === 'TRIGGERED' && nowMs - c.time * 1000 > expiryMs) {
                    setupStatus = 'EXPIRED';
                    expiredAt = c.time * 1000 + expiryMs;
                    expiryReason = `Setup window (${Math.round(expiryMs / 60000)}m) expired`;
                  }
                }

                const breakoutTimeSec = closedCandles[activeBreakout.idx].time;
                const confirmationDetails = [
                  `Level: ${levelStrength} ${zone.label} (${zone.tier}-Tier)`,
                  `1. Candle closed decisively ${isBuy ? 'above' : 'below'} zone (${activeBreakout.bodyRatio * 100 | 0}% body${activeBreakout.volumeRatio ? `, ${activeBreakout.volumeRatio}x vol` : ''})`,
                  `2. Pullback retest held (${paText})`,
                  `Trend: ${structCtx.text} · MTF ${barTrend.toUpperCase()}`,
                ];
                if (linkedTlConf) {
                  confirmationDetails.push(`Confluence with ${linkedTlConf.trendlineKind.replace(/_/g, ' ')}`);
                }

                const retestSetup: SmartTradeSetupAlert = {
                  id: `${symbol}:${timeframe}:setup:${zone.id}:${activeBreakout.direction}:RETEST_CONFIRMED:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${zone.id}:${activeBreakout.direction}:RETEST_CONFIRMED:${breakoutTimeSec}`,
                  symbol,
                  timeframe,
                  direction: activeBreakout.direction,
                  stage: 'RETEST_CONFIRMED',
                  status: setupStatus,
                  setupKind: 'breakout_retest',
                  retestOutcome,
                  sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength,
                  levelTier: zone.tier,
                  entryZone: targets.entryZone,
                  entryPrice: targets.entryPrice,
                  stopLoss: targets.stopLoss,
                  tp1: targets.tp1,
                  tp2: targets.tp2,
                  riskRewardRatio: targets.riskRewardRatio,
                  tp2RiskReward: targets.tp2RiskReward,
                  confluenceScore: confScore,
                  confirmationStatusLabel:
                    setupStatus === 'EXPIRED'
                      ? retestOutcome === 'failed'
                        ? `Filtered / Skipped (${expiryReason ?? 'Blocked'})`
                        : `Completed / Expired (${expiryReason ?? 'Closed'})`
                      : `${activeBreakout.direction} Setup Ready — Retest Confirmed`,
                  confirmationDetails,
                  obstructionWarning: targets.obstructionWarning,
                  checklist: buildSetupChecklist({
                    direction: activeBreakout.direction,
                    stage: 'RETEST_CONFIRMED',
                    levelStrength,
                    levelTier: zone.tier,
                    mtfTrend: barTrend,
                    paPattern: paText,
                    obstructionWarning: targets.obstructionWarning,
                    volumeRatio: volRatio ?? activeBreakout.volumeRatio,
                  }),
                  marketStructureContext: structCtx.text,
                  mtfTrend: barTrend,
                  paPattern: paText,
                  volumeRatio: volRatio ?? activeBreakout.volumeRatio,
                  hasTrendlineConfluence: Boolean(linkedTlConf),
                  marketRegime: gate.regime,
                  estimatedCostR: gate.costR,
                  breakoutTime: breakoutTimeSec * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: breakoutTimeSec * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt,
                  expiryReason,
                };
                setups.push(retestSetup);
                if (!targets.isOverextended && !targets.blockedBeforeTp1 && gate.allowed) {
                  historicalReplayCandidates.push({ setup: retestSetup, entryIdx: i });
                }
                zoneHasActiveBreakoutSetup = true;
              }

              activeBreakout = null;
              continue;
            }
          }
        }
      }

      // If no open breakout on this zone, inspect candle `i` for Wick-Only Sweep OR Confirmed Breakout
      if (!activeBreakout) {
        // A. Bullish breakout attempt above Resistance upper boundary
        const piercedAbove = c.high > zone.upper + safeAtr * 0.08 && prev.close <= zone.upper + safeAtr * 0.12;
        if (piercedAbove) {
          const upperWick = c.high - Math.max(c.open, c.close);
          const buyCloseLoc = (c.close - c.low) / range;
          const closedDecisivelyAbove =
            c.close > zone.upper + breakoutBuffer &&
            c.close > c.open &&
            bodyRatio >= config.breakoutMinBodyRatio &&
            buyCloseLoc >= 0.58;
          const volPass =
            volRatio === null ||
            volRatio >= config.breakoutVolumeMultiplier ||
            (c.close - zone.upper >= breakoutBuffer * 1.75 && bodyRatio >= 0.56);

          if (!closedDecisivelyAbove || !volPass || upperWick / range >= 0.45) {
            // Wick-only liquidity sweep / false breakout (strictly causal: zero next-bar peeking)
            const structCtx = buildStructureContext('SELL', marketStructure);
            markers.push({
              id: `${symbol}:${timeframe}:mk:sweep:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'false_breakout_sweep',
              direction: 'SELL',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength,
              stage: 'APPROACH',
              time: c.time,
              price: roundPrice(c.high, currentPrice),
              levelPrice: roundPrice(zone.upper, currentPrice),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'Wick-Only Sweep Filtered',
              mtfTrend: mtfConsensus,
              structureContext: structCtx.text,
              confluenceScore: 45,
              detail: `Filtered false upside breakout / sweep above ${zone.label}`,
            });
          } else {
            const paMatch = findMatchingPaPattern(closedCandles, i, 'BUY', candlestickPatterns);
            const paText = paMatch?.label ?? 'Decisive Bullish Close';
            const structCtx = buildStructureContext('BUY', marketStructure);
            const confScore = Math.min(
              95,
              Math.round(
                44 +
                  (levelStrength === 'Strong' ? 12 : 5) +
                  structCtx.scoreBoost +
                  (paMatch ? paMatch.scoreBoost : 4) +
                  (linkedTlConf ? linkedTlConf.scoreBoost : 0) +
                  (volRatio && volRatio >= config.breakoutVolumeMultiplier ? 8 : 2)
              )
            );
            markers.push({
              id: `${symbol}:${timeframe}:mk:bo:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'breakout_confirmed',
              direction: 'BUY',
              sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength,
              stage: 'BREAKOUT_CONFIRMED',
              retestOutcome: 'pending',
              time: c.time,
              price: roundPrice(c.close, currentPrice),
              levelPrice: roundPrice(zone.upper, currentPrice),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: paText,
              mtfTrend: mtfConsensus,
              structureContext: structCtx.text,
              confluenceScore: confScore,
              detail: `Confirmed bullish breakout above ${zone.label} (${paText})`,
            });
            activeBreakout = {
              idx: i,
              direction: 'BUY',
              boundary: zone.upper,
              volumeRatio: volRatio,
              bodyRatio,
              paLabel: paText,
            };
          }
          continue;
        }

        // B. Bearish breakout attempt below Support lower boundary
        const piercedBelow = c.low < zone.lower - safeAtr * 0.08 && prev.close >= zone.lower - safeAtr * 0.12;
        if (piercedBelow) {
          const lowerWick = Math.min(c.open, c.close) - c.low;
          const sellCloseLoc = (c.high - c.close) / range;
          const closedDecisivelyBelow =
            c.close < zone.lower - breakoutBuffer &&
            c.close < c.open &&
            bodyRatio >= config.breakoutMinBodyRatio &&
            sellCloseLoc >= 0.58;
          const volPass =
            volRatio === null ||
            volRatio >= config.breakoutVolumeMultiplier ||
            (zone.lower - c.close >= breakoutBuffer * 1.75 && bodyRatio >= 0.56);

          if (!closedDecisivelyBelow || !volPass || lowerWick / range >= 0.45) {
            const structCtx = buildStructureContext('BUY', marketStructure);
            markers.push({
              id: `${symbol}:${timeframe}:mk:sweep:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'false_breakout_sweep',
              direction: 'BUY',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength,
              stage: 'APPROACH',
              time: c.time,
              price: roundPrice(c.low, currentPrice),
              levelPrice: roundPrice(zone.lower, currentPrice),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'Wick-Only Sweep Filtered',
              mtfTrend: mtfConsensus,
              structureContext: structCtx.text,
              confluenceScore: 45,
              detail: `Filtered false downside breakout / sweep below ${zone.label}`,
            });
          } else {
            const paMatch = findMatchingPaPattern(closedCandles, i, 'SELL', candlestickPatterns);
            const paText = paMatch?.label ?? 'Decisive Bearish Close';
            const structCtx = buildStructureContext('SELL', marketStructure);
            const confScore = Math.min(
              95,
              Math.round(
                44 +
                  (levelStrength === 'Strong' ? 12 : 5) +
                  structCtx.scoreBoost +
                  (paMatch ? paMatch.scoreBoost : 4) +
                  (linkedTlConf ? linkedTlConf.scoreBoost : 0) +
                  (volRatio && volRatio >= config.breakoutVolumeMultiplier ? 8 : 2)
              )
            );
            markers.push({
              id: `${symbol}:${timeframe}:mk:bo:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'breakout_confirmed',
              direction: 'SELL',
              sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength,
              stage: 'BREAKOUT_CONFIRMED',
              retestOutcome: 'pending',
              time: c.time,
              price: roundPrice(c.close, currentPrice),
              levelPrice: roundPrice(zone.lower, currentPrice),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: paText,
              mtfTrend: mtfConsensus,
              structureContext: structCtx.text,
              confluenceScore: confScore,
              detail: `Confirmed bearish breakout below ${zone.label} (${paText})`,
            });
            activeBreakout = {
              idx: i,
              direction: 'SELL',
              boundary: zone.lower,
              volumeRatio: volRatio,
              bodyRatio,
              paLabel: paText,
            };
          }
        }
      }
    }

    // If a confirmed breakout is still awaiting retest right now -> Stage 2 BREAKOUT_CONFIRMED (ACTIVE, NOT retest entry!)
    if (activeBreakout && shouldIncludeForAlert(levelStrength, activeBreakout.direction, mtfConsensus, zone.tier)) {
      const boBar = closedCandles[activeBreakout.idx];
      const structCtx = buildStructureContext(activeBreakout.direction, marketStructure);
      const isBuy = activeBreakout.direction === 'BUY';
      const targets = computeSetupTargets({
        direction: activeBreakout.direction,
        entryPrice: activeBreakout.boundary,
        boundaryLow: zone.lower,
        boundaryHigh: zone.upper,
        retestWickExtreme: isBuy ? zone.lower : zone.upper,
        atr: safeAtr,
        zones,
        minRiskReward: config.minRiskReward,
        referencePrice: currentPrice,
      });

      if (!targets.blockedBeforeTp1) {
        const confScore = Math.min(
          92,
          Math.round(
            45 +
              (levelStrength === 'Strong' ? 12 : 5) +
              structCtx.scoreBoost +
              (linkedTlConf ? linkedTlConf.scoreBoost : 0) +
              (activeBreakout.volumeRatio && activeBreakout.volumeRatio >= config.breakoutVolumeMultiplier ? 8 : 3)
          )
        );

        setups.push({
          id: `${symbol}:${timeframe}:setup:${zone.id}:${activeBreakout.direction}:BREAKOUT_CONFIRMED:${boBar.time}`,
          dedupeKey: `${symbol}:${timeframe}:${zone.id}:${activeBreakout.direction}:BREAKOUT_CONFIRMED:${boBar.time}`,
          symbol,
          timeframe,
          direction: activeBreakout.direction,
          stage: 'BREAKOUT_CONFIRMED',
          status: 'ACTIVE',
          setupKind: 'breakout_retest',
          retestOutcome: 'pending',
          sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
          sourceId: zone.id,
          sourceLabel: zone.label,
          levelStrength,
          levelTier: zone.tier,
          entryZone: targets.entryZone,
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          riskRewardRatio: targets.riskRewardRatio,
          tp2RiskReward: targets.tp2RiskReward,
          confluenceScore: confScore,
          confirmationStatusLabel:
            activeBreakout.direction === 'BUY'
              ? 'Bullish Breakout Confirmed — Wait for Retest'
              : 'Bearish Breakdown Confirmed — Wait for Retest',
          confirmationDetails: [
            `Level: ${levelStrength} ${zone.label} (${zone.tier}-Tier)`,
            `Confirmed close ${activeBreakout.direction === 'BUY' ? 'above resistance' : 'below support'} (${activeBreakout.paLabel})`,
            'Wait for price to pull back and hold the broken level before entering',
            `Trend: ${structCtx.text} · MTF ${mtfConsensus.toUpperCase()}`,
          ],
          obstructionWarning: targets.obstructionWarning,
          checklist: buildSetupChecklist({
            direction: activeBreakout.direction,
            stage: 'BREAKOUT_CONFIRMED',
            levelStrength,
            levelTier: zone.tier,
            mtfTrend: mtfConsensus,
            paPattern: activeBreakout.paLabel,
            obstructionWarning: targets.obstructionWarning,
            volumeRatio: activeBreakout.volumeRatio,
          }),
          marketStructureContext: structCtx.text,
          mtfTrend: mtfConsensus,
          paPattern: activeBreakout.paLabel,
          volumeRatio: activeBreakout.volumeRatio,
          hasTrendlineConfluence: Boolean(linkedTlConf),
          breakoutTime: boBar.time * 1000,
          retestTime: null,
          detectedAt: boBar.time * 1000,
          updatedAt: nowMs,
          triggeredAt: null,
          expiredAt: null,
        });
        zoneHasActiveBreakoutSetup = true;
      }
    }

    // Pure S&R Bounce / Sweep-Reclaim Setups on Strong S&R zones (last 3 closed bars, no active breakout)
    if (!zoneHasActiveBreakoutSetup && levelStrength === 'Strong') {
      const bounceDir: SignalDirection = zone.kind === 'support' ? 'BUY' : 'SELL';
      const bounceStart = Math.max(scanStartIdx, lastClosedIdx - 2);
      for (let bIdx = lastClosedIdx; bIdx >= bounceStart; bIdx--) {
        const barTrend = computeCausalBarTrend(closedCandles, bIdx, mtfConsensus, lastClosedIdx);
        if (!shouldIncludeForAlert(levelStrength, bounceDir, barTrend, zone.tier)) continue;
        const bc = closedCandles[bIdx];
        const bRange = Math.max(1e-8, bc.high - bc.low);
        const paMatch = findMatchingPaPattern(closedCandles, bIdx, bounceDir, candlestickPatterns);
        const conviction = getCandleConviction(bc, bounceDir);
        const avgVol = getAvgVolume(bIdx);
        const bVolRatio =
          avgVol > 0 && bc.volume > 0 ? Number((bc.volume / avgVol).toFixed(2)) : null;
        if (isLowEfficiencyChop(closedCandles, bIdx, bVolRatio)) continue;

        const isSweepReclaim =
          bounceDir === 'BUY'
            ? bc.low < zone.lower && bc.close > zone.upper && bc.close > bc.open
            : bc.high > zone.upper && bc.close < zone.lower && bc.close < bc.open;

        const touchedAndRejected =
          bounceDir === 'BUY'
            ? bc.low <= zone.upper + retestTol * 0.4 &&
              bc.low >= zone.lower - safeAtr * 1.1 &&
              bc.close > bc.open &&
              bc.close > zone.upper &&
              conviction.hasStrongConviction &&
              (isSweepReclaim || Boolean(paMatch))
            : bc.high >= zone.lower - retestTol * 0.4 &&
              bc.high <= zone.upper + safeAtr * 1.1 &&
              bc.close < bc.open &&
              bc.close < zone.lower &&
              conviction.hasStrongConviction &&
              (isSweepReclaim || Boolean(paMatch));

        if (!touchedAndRejected) continue;

        const paText = isSweepReclaim
          ? `${bounceDir === 'BUY' ? 'Sweep & Reclaim' : 'Upside Sweep & Rejection'}${paMatch ? ` · ${paMatch.label}` : ''}`
          : paMatch?.label ?? `${bounceDir === 'BUY' ? 'Support' : 'Resistance'} Pin Rejection`;
        const structCtx = buildStructureContext(bounceDir, marketStructure);
        const mtfMatch =
          (bounceDir === 'BUY' && barTrend === 'bullish') ||
          (bounceDir === 'SELL' && barTrend === 'bearish');
        const confScore = Math.min(
          98,
          Math.round(
            48 +
              (zone.tier === 'S' ? 16 : 12) +
              structCtx.scoreBoost +
              (paMatch ? paMatch.scoreBoost : 5) +
              (isSweepReclaim ? 7 : 0) +
              (mtfMatch ? 11 : 0) +
              (linkedTlConf ? linkedTlConf.scoreBoost : 0)
          )
        );

          const targets = computeSetupTargets({
            direction: bounceDir,
            entryPrice: bc.close,
            boundaryLow: zone.lower,
            boundaryHigh: zone.upper,
            retestWickExtreme: bounceDir === 'BUY' ? bc.low : bc.high,
            atr: safeAtr,
            zones,
            minRiskReward: config.minRiskReward,
            referencePrice: currentPrice,
          });

          const gate = checkCostAndRegime(bIdx, 'bounce_reversal', targets.entryPrice, targets.stopLoss);

          markers.push({
            id: `${symbol}:${timeframe}:mk:bounce:${zone.id}:${bc.time}`,
            symbol,
            timeframe,
            kind: 'bounce_confirmed',
            direction: bounceDir,
            sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
            sourceId: zone.id,
            sourceLabel: zone.label,
            levelStrength,
            stage: 'RETEST_CONFIRMED',
            retestOutcome: 'confirmed',
            time: bc.time,
            price: roundPrice(bounceDir === 'BUY' ? bc.low : bc.high, currentPrice),
            levelPrice: roundPrice(zone.midpoint, currentPrice),
            volumeRatio: bVolRatio,
            bodyRatio: Number((Math.abs(bc.close - bc.open) / bRange).toFixed(2)),
            paConfirmation: paText,
            mtfTrend: mtfConsensus,
            structureContext: structCtx.text,
            confluenceScore: confScore,
            detail: `${zone.label} ${bounceDir} bounce confirmed (${paText})`,
          });

          const bounceFiltered = targets.isOverextended || targets.blockedBeforeTp1 || !gate.allowed;
          const bounceExpiryReason = targets.isOverextended
            ? 'Overextended candle (>2.0 ATR from level) — skipped'
            : targets.blockedBeforeTp1
              ? 'Blocked by opposing S&R wall under 1.1:1 R:R'
              : !gate.allowed
                ? gate.reason
                : undefined;

          const bounceSetup: SmartTradeSetupAlert = {
            id: `${symbol}:${timeframe}:setup:${zone.id}:${bounceDir}:BOUNCE:${bc.time}`,
            dedupeKey: `${symbol}:${timeframe}:${zone.id}:${bounceDir}:RETEST_CONFIRMED:bounce:${bc.time}`,
            symbol,
            timeframe,
            direction: bounceDir,
            stage: 'RETEST_CONFIRMED',
            status: bounceFiltered ? 'EXPIRED' : 'TRIGGERED',
            setupKind: 'bounce_reversal',
            retestOutcome: bounceFiltered ? 'failed' : 'confirmed',
            sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
            sourceId: zone.id,
            sourceLabel: zone.label,
            levelStrength,
            levelTier: zone.tier,
            entryZone: targets.entryZone,
            entryPrice: targets.entryPrice,
            stopLoss: targets.stopLoss,
            tp1: targets.tp1,
            tp2: targets.tp2,
            riskRewardRatio: targets.riskRewardRatio,
            tp2RiskReward: targets.tp2RiskReward,
            confluenceScore: confScore,
            confirmationStatusLabel: bounceFiltered
              ? `Filtered / Skipped (${bounceExpiryReason})`
              : isSweepReclaim
                ? `${bounceDir} Setup Ready — Sweep & Reclaim Bounce`
                : `${bounceDir} Setup Ready — ${zone.kind === 'support' ? 'Support Bounce' : 'Resistance Rejection'} Confirmed`,
            confirmationDetails: [
              `Strong ${zone.tier}-Tier ${zone.label}`,
              `Confirmed candle rejection off zone (${paText})`,
              `Trend: ${structCtx.text} · MTF ${barTrend.toUpperCase()}`,
            ],
            obstructionWarning: targets.obstructionWarning,
            checklist: buildSetupChecklist({
              direction: bounceDir,
              stage: 'RETEST_CONFIRMED',
              levelStrength,
              levelTier: zone.tier,
              mtfTrend: barTrend,
              paPattern: paText,
              obstructionWarning: targets.obstructionWarning,
              volumeRatio: bVolRatio,
            }),
            marketStructureContext: structCtx.text,
            mtfTrend: barTrend,
            paPattern: paText,
            volumeRatio: bVolRatio,
            hasTrendlineConfluence: Boolean(linkedTlConf),
            marketRegime: gate.regime,
            estimatedCostR: gate.costR,
            breakoutTime: null,
            retestTime: bc.time * 1000,
            detectedAt: bc.time * 1000,
            updatedAt: bc.time * 1000,
            triggeredAt: bc.time * 1000,
            expiredAt: bounceFiltered ? bc.time * 1000 : null,
            expiryReason: bounceExpiryReason,
          };
          setups.push(bounceSetup);
          if (!bounceFiltered) {
            historicalReplayCandidates.push({ setup: bounceSetup, entryIdx: bIdx });
          }
          zoneHasActiveBreakoutSetup = true;
          break;
      }
    }

    // Causal historical bounce replay across older bars in the chart (strong levels only, 5-bar cooldown)
    if (levelStrength === 'Strong') {
      let lastHistBounceIdx = -10;
      const histEnd = lastClosedIdx - 3;
      for (let bIdx = scanStartIdx; bIdx <= histEnd; bIdx++) {
        if (bIdx - lastHistBounceIdx < 5) continue;
        const bc = closedCandles[bIdx];
        const prevBc = closedCandles[bIdx - 1];
        const causalSide: 'support' | 'resistance' =
          prevBc.close >= zone.midpoint || (bc.open >= zone.midpoint && bc.close > zone.upper)
            ? 'support'
            : 'resistance';
        const bounceDirHist: SignalDirection = causalSide === 'support' ? 'BUY' : 'SELL';
        const barTrend = computeCausalBarTrend(closedCandles, bIdx, mtfConsensus, lastClosedIdx);
        if (!shouldIncludeForAlert(levelStrength, bounceDirHist, barTrend, zone.tier)) continue;

        const paMatch = findMatchingPaPattern(closedCandles, bIdx, bounceDirHist, candlestickPatterns);
        const conviction = getCandleConviction(bc, bounceDirHist);
        const avgVol = getAvgVolume(bIdx);
        const bVolRatio =
          avgVol > 0 && bc.volume > 0 ? Number((bc.volume / avgVol).toFixed(2)) : null;
        if (isLowEfficiencyChop(closedCandles, bIdx, bVolRatio)) continue;

        const isSweepReclaim =
          bounceDirHist === 'BUY'
            ? bc.low < zone.lower && bc.close > zone.upper && bc.close > bc.open
            : bc.high > zone.upper && bc.close < zone.lower && bc.close < bc.open;

        const touchedAndRejected =
          bounceDirHist === 'BUY'
            ? bc.low <= zone.upper + retestTol * 0.4 &&
              bc.low >= zone.lower - safeAtr * 1.1 &&
              bc.close > bc.open &&
              bc.close > zone.upper &&
              conviction.hasStrongConviction &&
              (isSweepReclaim || Boolean(paMatch))
            : bc.high >= zone.lower - retestTol * 0.4 &&
              bc.high <= zone.upper + safeAtr * 1.1 &&
              bc.close < bc.open &&
              bc.close < zone.lower &&
              conviction.hasStrongConviction &&
              (isSweepReclaim || Boolean(paMatch));

        if (!touchedAndRejected) continue;
        lastHistBounceIdx = bIdx;

        const paText = isSweepReclaim
          ? `${bounceDirHist === 'BUY' ? 'Sweep & Reclaim' : 'Upside Sweep & Rejection'}${paMatch ? ` · ${paMatch.label}` : ''}`
          : paMatch?.label ?? `${bounceDirHist === 'BUY' ? 'Support' : 'Resistance'} Pin Rejection`;
        const structCtx = buildStructureContext(
          bounceDirHist,
          marketStructure,
          bIdx < lastClosedIdx - 6 ? barTrend : undefined
        );
        const mtfMatch =
          (bounceDirHist === 'BUY' && barTrend === 'bullish') ||
          (bounceDirHist === 'SELL' && barTrend === 'bearish');
        const confScore = Math.min(
          98,
          Math.round(
            48 +
              (zone.tier === 'S' ? 16 : 12) +
              structCtx.scoreBoost +
              (paMatch ? paMatch.scoreBoost : 5) +
              (isSweepReclaim ? 7 : 0) +
              (mtfMatch ? 11 : 0) +
              (linkedTlConf ? linkedTlConf.scoreBoost : 0)
          )
        );
        const targets = computeSetupTargets({
          direction: bounceDirHist,
          entryPrice: bc.close,
          boundaryLow: zone.lower,
          boundaryHigh: zone.upper,
          retestWickExtreme: bounceDirHist === 'BUY' ? bc.low : bc.high,
          atr: safeAtr,
          zones,
          minRiskReward: config.minRiskReward,
          referencePrice: currentPrice,
        });
        if (targets.isOverextended || targets.blockedBeforeTp1) {
          continue;
        }
        const histBounceGate = checkCostAndRegime(bIdx, 'bounce_reversal', targets.entryPrice, targets.stopLoss);
        if (!histBounceGate.allowed) {
          continue;
        }
        historicalReplayCandidates.push({
          entryIdx: bIdx,
          setup: {
            id: `${symbol}:${timeframe}:setup:${zone.id}:${bounceDirHist}:BOUNCE:${bc.time}`,
            dedupeKey: `${symbol}:${timeframe}:${zone.id}:${bounceDirHist}:RETEST_CONFIRMED:bounce:${bc.time}`,
            symbol,
            timeframe,
            direction: bounceDirHist,
            stage: 'RETEST_CONFIRMED',
            status: 'TRIGGERED',
            setupKind: 'bounce_reversal',
            retestOutcome: 'confirmed',
            sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
            sourceId: zone.id,
            sourceLabel: zone.label,
            levelStrength,
            levelTier: zone.tier,
            entryZone: targets.entryZone,
            entryPrice: targets.entryPrice,
            stopLoss: targets.stopLoss,
            tp1: targets.tp1,
            tp2: targets.tp2,
            riskRewardRatio: targets.riskRewardRatio,
            tp2RiskReward: targets.tp2RiskReward,
            confluenceScore: confScore,
            confirmationStatusLabel: `${bounceDirHist} Bounce Reversal Confirmed`,
            confirmationDetails: [`Strong ${zone.tier}-Tier ${zone.label}`, `Reaction: ${paText}`],
            obstructionWarning: targets.obstructionWarning,
            checklist: buildSetupChecklist({
              direction: bounceDirHist,
              stage: 'RETEST_CONFIRMED',
              levelStrength,
              levelTier: zone.tier,
              mtfTrend: barTrend,
              paPattern: paText,
              obstructionWarning: targets.obstructionWarning,
              volumeRatio: bVolRatio,
            }),
            marketStructureContext: structCtx.text,
            mtfTrend: barTrend,
            paPattern: paText,
            volumeRatio: bVolRatio,
            hasTrendlineConfluence: Boolean(linkedTlConf),
            marketRegime: histBounceGate.regime,
            estimatedCostR: histBounceGate.costR,
            breakoutTime: null,
            retestTime: bc.time * 1000,
            detectedAt: bc.time * 1000,
            updatedAt: bc.time * 1000,
            triggeredAt: bc.time * 1000,
            expiredAt: null,
          },
        });
      }
    }

    // Stage 1: Early S/R APPROACH Alert before price reaches key zone
    if (!zoneHasActiveBreakoutSetup) {
      const distToZone =
        currentPrice > zone.upper
          ? currentPrice - zone.upper
          : currentPrice < zone.lower
            ? zone.lower - currentPrice
            : 0;
      const insideZone = distToZone === 0;
      const distAtr = distToZone / safeAtr;

      if (distAtr <= config.approachDistanceAtr && (distAtr > 0.04 || insideZone)) {
        const approachDir: SignalDirection = zone.kind === 'support' ? 'BUY' : 'SELL';
        if (shouldIncludeForAlert(levelStrength, approachDir, mtfConsensus, zone.tier)) {
          const structCtx = buildStructureContext(approachDir, marketStructure);
          const targets = computeSetupTargets({
            direction: approachDir,
            entryPrice: approachDir === 'BUY' ? zone.upper : zone.lower,
            boundaryLow: zone.lower,
            boundaryHigh: zone.upper,
            retestWickExtreme: approachDir === 'BUY' ? zone.lower : zone.upper,
            atr: safeAtr,
            zones,
            minRiskReward: config.minRiskReward,
            referencePrice: currentPrice,
          });
          const confScore = Math.min(
            84,
            Math.round(
              40 +
                (levelStrength === 'Strong' ? 16 : 6) +
                structCtx.scoreBoost +
                (linkedTlConf ? linkedTlConf.scoreBoost : 0) +
                (zone.mtfCount >= 2 ? 8 : 0)
            )
          );

          const marker: BreakoutRetestMarker = {
            id: `${symbol}:${timeframe}:mk:app:${zone.id}:${closedCandles[lastClosedIdx].time}`,
            symbol,
            timeframe,
            kind: 'approach',
            direction: approachDir,
            sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
            sourceId: zone.id,
            sourceLabel: zone.label,
            levelStrength,
            stage: 'APPROACH',
            time: closedCandles[lastClosedIdx].time,
            price: roundPrice(currentPrice, currentPrice),
            levelPrice: roundPrice(zone.midpoint, currentPrice),
            volumeRatio: null,
            bodyRatio: 0,
            paConfirmation: `${distAtr.toFixed(2)} ATR away`,
            mtfTrend: mtfConsensus,
            structureContext: structCtx.text,
            confluenceScore: confScore,
            detail:
              approachDir === 'BUY'
                ? `Price is approaching ${levelStrength} Support (${zone.label})`
                : `Price is approaching ${levelStrength} Resistance (${zone.label})`,
          };

          const setup: SmartTradeSetupAlert = {
            id: `${symbol}:${timeframe}:setup:${zone.id}:${approachDir}:APPROACH`,
            dedupeKey: `${symbol}:${timeframe}:${zone.id}:${approachDir}:APPROACH`,
            symbol,
            timeframe,
            direction: approachDir,
            stage: 'APPROACH',
            status: 'ACTIVE',
            setupKind: 'approach_watch',
            retestOutcome: 'pending',
            sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
            sourceId: zone.id,
            sourceLabel: zone.label,
            levelStrength,
            levelTier: zone.tier,
            entryZone: targets.entryZone,
            entryPrice: targets.entryPrice,
            stopLoss: targets.stopLoss,
            tp1: targets.tp1,
            tp2: targets.tp2,
            riskRewardRatio: targets.riskRewardRatio,
            tp2RiskReward: targets.tp2RiskReward,
            confluenceScore: confScore,
            confirmationStatusLabel:
              approachDir === 'BUY'
                ? `Approaching ${levelStrength} Support — Watch for Bounce`
                : `Approaching ${levelStrength} Resistance — Watch for Rejection`,
            confirmationDetails: [
              `${distAtr.toFixed(2)} ATR away from ${zone.label} (${zone.tier}-Tier)`,
              'Watch alert only — wait for bounce rejection or confirmed breakout',
              `Trend: ${structCtx.text} · MTF ${mtfConsensus.toUpperCase()}`,
            ],
            obstructionWarning: targets.obstructionWarning,
            checklist: buildSetupChecklist({
              direction: approachDir,
              stage: 'APPROACH',
              levelStrength,
              levelTier: zone.tier,
              mtfTrend: mtfConsensus,
              paPattern: null,
              obstructionWarning: targets.obstructionWarning,
              volumeRatio: null,
            }),
            marketStructureContext: structCtx.text,
            mtfTrend: mtfConsensus,
            paPattern: null,
            volumeRatio: null,
            hasTrendlineConfluence: Boolean(linkedTlConf),
            breakoutTime: null,
            retestTime: null,
            detectedAt: nowMs,
            updatedAt: nowMs,
            triggeredAt: null,
            expiredAt: null,
          };

          if (!targets.blockedBeforeTp1) {
            approachCandidates.push({ setup, marker, distAtr });
          }
        }
      }
    }
  }

  // 3. Trendline Breakout, Retest & Approach Evaluation
  for (const tl of trendlines) {
    if (tl.status === 'invalidated') continue;
    const tlConf = trendlineConfluences.find((c) => c.trendlineId === tl.id) ?? null;
    const tlStrength = getTrendlineStrength(tl, tlConf);
    const tlTier: SRZoneTier | 'TL' = tlConf?.srTier ?? 'TL';
    const tlLabel =
      tl.kind === 'bullish_support' ? 'Ascending Support TL' : 'Descending Resistance TL';

    const p2Idx = timeToIndex.get(tl.p2Time) ?? tl.p2Index ?? scanStartIdx;
    const tlStartIdx = Math.max(scanStartIdx, p2Idx + 1);

    let tlActiveBreak: {
      idx: number;
      direction: SignalDirection;
      linePrice: number;
      volumeRatio: number | null;
      bodyRatio: number;
      paLabel: string;
    } | null = null;
    let tlHasBreakoutSetup = false;

    for (let i = tlStartIdx; i <= lastClosedIdx; i++) {
      const c = closedCandles[i];
      const linePrice = projectTrendlinePriceAt(tl, closedCandles, i, timeToIndex);
      const range = Math.max(1e-8, c.high - c.low);
      const body = Math.abs(c.close - c.open);
      const bodyRatio = body / range;
      const avgVol = getAvgVolume(i);
      const volRatio = avgVol > 0 && c.volume > 0 ? Number((c.volume / avgVol).toFixed(2)) : null;

      if (tlActiveBreak) {
        const barsSince = i - tlActiveBreak.idx;
        if (barsSince > config.retestMaxBars) {
          tlActiveBreak = null;
        } else {
          const isBuy = tlActiveBreak.direction === 'BUY';
          const failed = isBuy
            ? c.close < linePrice - safeAtr * 0.28
            : c.close > linePrice + safeAtr * 0.28;

          if (failed) {
            const structCtx = buildStructureContext(tlActiveBreak.direction, marketStructure);
            markers.push({
              id: `${symbol}:${timeframe}:mk:tlretfail:${tl.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'tl_retest_failed',
              direction: tlActiveBreak.direction,
              sourceType: tlConf ? 'confluence' : 'trendline',
              sourceId: tl.id,
              sourceLabel: tlLabel,
              levelStrength: tlStrength,
              stage: 'BREAKOUT_CONFIRMED',
              retestOutcome: 'failed',
              time: c.time,
              price: roundPrice(c.close, currentPrice),
              levelPrice: roundPrice(linePrice, currentPrice),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'TL Retest Failed',
              mtfTrend: mtfConsensus,
              structureContext: structCtx.text,
              confluenceScore: 34,
              detail: `${tlLabel} retest failed back across trendline`,
            });
            tlActiveBreak = null;
            continue;
          }

          const touchedTl = isBuy
            ? c.low <= linePrice + retestTol && c.low >= linePrice - retestTol * 0.75
            : c.high >= linePrice - retestTol && c.high <= linePrice + retestTol * 0.75;

          if (touchedTl) {
            const paMatch = findMatchingPaPattern(closedCandles, i, tlActiveBreak.direction, candlestickPatterns);
            const conviction = getCandleConviction(c, tlActiveBreak.direction);
            const lowerWick = Math.min(c.open, c.close) - c.low;
            const upperWick = c.high - Math.max(c.open, c.close);
            const rejWickRatio = (isBuy ? lowerWick : upperWick) / range;
            const wickConfirm = rejWickRatio >= 0.36 && conviction.closeLocation >= 0.65;
            const strictBodyOrPin = isBuy
              ? (c.close > c.open && bodyRatio >= 0.34) ||
                (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68)
              : (c.close < c.open && bodyRatio >= 0.34) ||
                (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
            const retestVolOk =
              volRatio === null ||
              volRatio >= 0.85 ||
              (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
            const paOk =
              !config.requirePaConfirmationOnRetest ||
              Boolean(paMatch) ||
              wickConfirm;
            const barTrend = computeCausalBarTrend(closedCandles, i, mtfConsensus, lastClosedIdx);
            const directionalHold = isBuy
              ? c.close > linePrice + safeAtr * 0.02 && strictBodyOrPin
              : c.close < linePrice - safeAtr * 0.02 && strictBodyOrPin;

            if (
              directionalHold &&
              conviction.hasStrongConviction &&
              retestVolOk &&
              paOk &&
              !isLowEfficiencyChop(closedCandles, i, volRatio)
            ) {
              const paText = paMatch?.label ?? (wickConfirm ? 'Wick Rejection Retest' : 'Trendline Flip Retest Hold');
              const structCtx = buildStructureContext(tlActiveBreak.direction, marketStructure);
              const mtfMatch =
                (isBuy && barTrend === 'bullish') || (!isBuy && barTrend === 'bearish');
              const confScore = Math.min(
                98,
                Math.round(
                  46 +
                    (tlStrength === 'Strong' ? 14 : 7) +
                    structCtx.scoreBoost +
                    (paMatch ? paMatch.scoreBoost : 5) +
                    (mtfMatch ? 12 : 0) +
                    (tlConf ? tlConf.scoreBoost : 0) +
                    (tlActiveBreak.volumeRatio && tlActiveBreak.volumeRatio >= config.breakoutVolumeMultiplier ? 8 : 0)
                )
              );

              markers.push({
                id: `${symbol}:${timeframe}:mk:tlretok:${tl.id}:${c.time}`,
                symbol,
                timeframe,
                kind: 'tl_retest_confirmed',
                direction: tlActiveBreak.direction,
                sourceType: tlConf ? 'confluence' : 'trendline',
                sourceId: tl.id,
                sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
                levelStrength: tlStrength,
                stage: 'RETEST_CONFIRMED',
                retestOutcome: 'confirmed',
                time: c.time,
                price: roundPrice(isBuy ? c.low : c.high, currentPrice),
                levelPrice: roundPrice(linePrice, currentPrice),
                volumeRatio: volRatio,
                bodyRatio: Number(bodyRatio.toFixed(2)),
                paConfirmation: paText,
                mtfTrend: barTrend,
                structureContext: structCtx.text,
                confluenceScore: confScore,
                detail: `${tlLabel} retest confirmed (${paText})`,
              });

              if (shouldIncludeForAlert(tlStrength, tlActiveBreak.direction, barTrend, tlTier)) {
                const bandLow = linePrice - safeAtr * 0.2;
                const bandHigh = linePrice + safeAtr * 0.2;
                const targets = computeSetupTargets({
                  direction: tlActiveBreak.direction,
                  entryPrice: c.close,
                  boundaryLow: bandLow,
                  boundaryHigh: bandHigh,
                  retestWickExtreme: isBuy ? c.low : c.high,
                  atr: safeAtr,
                  zones,
                  minRiskReward: config.minRiskReward,
                  referencePrice: currentPrice,
                });

                const tlGate = checkCostAndRegime(i, 'breakout_retest', targets.entryPrice, targets.stopLoss);
                let setupStatus: SmartAlertStatus = 'TRIGGERED';
                let retestOutcome: SmartTradeSetupAlert['retestOutcome'] = 'confirmed';
                let expiredAt: number | null = null;
                let expiryReason: string | undefined;

                if (targets.isOverextended) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = 'Overextended candle (>2.0 ATR from level) — skipped';
                } else if (targets.blockedBeforeTp1) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = 'Blocked by opposing S&R wall under 1.1:1 R:R';
                } else if (!tlGate.allowed) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = tlGate.reason;
                } else {
                  for (let k = i + 1; k <= lastClosedIdx; k++) {
                    const post = closedCandles[k];
                    if (isBuy ? post.low <= targets.stopLoss : post.high >= targets.stopLoss) {
                      setupStatus = 'EXPIRED';
                      expiredAt = post.time * 1000;
                      expiryReason = 'Stop-loss invalidated';
                      break;
                    }
                    if (isBuy ? post.high >= targets.tp2 : post.low <= targets.tp2) {
                      setupStatus = 'EXPIRED';
                      expiredAt = post.time * 1000;
                      expiryReason = 'TP2 target completed';
                      break;
                    }
                  }
                  if (setupStatus === 'TRIGGERED' && nowMs - c.time * 1000 > expiryMs) {
                    setupStatus = 'EXPIRED';
                    expiredAt = c.time * 1000 + expiryMs;
                    expiryReason = `Setup window (${Math.round(expiryMs / 60000)}m) expired`;
                  }
                }

                const boTimeSec = closedCandles[tlActiveBreak.idx].time;
                const tlRetestSetup: SmartTradeSetupAlert = {
                  id: `${symbol}:${timeframe}:setup:${tl.id}:${tlActiveBreak.direction}:RETEST_CONFIRMED:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${tl.id}:${tlActiveBreak.direction}:RETEST_CONFIRMED:${boTimeSec}`,
                  symbol,
                  timeframe,
                  direction: tlActiveBreak.direction,
                  stage: 'RETEST_CONFIRMED',
                  status: setupStatus,
                  setupKind: 'breakout_retest',
                  retestOutcome,
                  sourceType: tlConf ? 'confluence' : 'trendline',
                  sourceId: tl.id,
                  sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
                  levelStrength: tlStrength,
                  levelTier: tlConf?.srTier ?? 'TL',
                  entryZone: targets.entryZone,
                  entryPrice: targets.entryPrice,
                  stopLoss: targets.stopLoss,
                  tp1: targets.tp1,
                  tp2: targets.tp2,
                  riskRewardRatio: targets.riskRewardRatio,
                  tp2RiskReward: targets.tp2RiskReward,
                  confluenceScore: confScore,
                  confirmationStatusLabel:
                    setupStatus === 'EXPIRED'
                      ? retestOutcome === 'failed'
                        ? `Filtered / Skipped (${expiryReason ?? 'Blocked'})`
                        : `Completed / Expired (${expiryReason ?? 'Closed'})`
                      : `${tlActiveBreak.direction} Setup Ready — Trendline Retest Confirmed`,
                  confirmationDetails: [
                    `${tlLabel} (${tl.touches} touches)`,
                    `Breakout + retest confirmed (${paText})`,
                    ...(tlConf ? [`Also aligns with ${tlConf.srLabel} (${tlConf.srTier}-Tier)`] : []),
                    `Trend: ${structCtx.text}`,
                  ],
                  obstructionWarning: targets.obstructionWarning,
                  checklist: buildSetupChecklist({
                    direction: tlActiveBreak.direction,
                    stage: 'RETEST_CONFIRMED',
                    levelStrength: tlStrength,
                    levelTier: tlConf?.srTier ?? 'TL',
                    mtfTrend: barTrend,
                    paPattern: paText,
                    obstructionWarning: targets.obstructionWarning,
                    volumeRatio: volRatio ?? tlActiveBreak.volumeRatio,
                  }),
                  marketStructureContext: structCtx.text,
                  mtfTrend: barTrend,
                  paPattern: paText,
                  volumeRatio: volRatio ?? tlActiveBreak.volumeRatio,
                  hasTrendlineConfluence: Boolean(tlConf),
                  marketRegime: tlGate.regime,
                  estimatedCostR: tlGate.costR,
                  breakoutTime: boTimeSec * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: boTimeSec * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt,
                  expiryReason,
                };
                setups.push(tlRetestSetup);
                if (!targets.isOverextended && !targets.blockedBeforeTp1 && tlGate.allowed) {
                  historicalReplayCandidates.push({ setup: tlRetestSetup, entryIdx: i });
                }
                tlHasBreakoutSetup = true;
              }
              tlActiveBreak = null;
              continue;
            }
          }
        }
      }

      if (!tlActiveBreak) {
        const expectedBreakDir: SignalDirection =
          tl.kind === 'bearish_resistance' ? 'BUY' : 'SELL';
        const isBuyBreak = expectedBreakDir === 'BUY';
        const crossed = isBuyBreak
          ? c.close > linePrice + breakoutBuffer && c.close > c.open && bodyRatio >= config.breakoutMinBodyRatio
          : c.close < linePrice - breakoutBuffer && c.close < c.open && bodyRatio >= config.breakoutMinBodyRatio;

        const wickOnlyPoke = isBuyBreak
          ? c.high > linePrice + safeAtr * 0.14 && c.close <= linePrice + safeAtr * 0.04
          : c.low < linePrice - safeAtr * 0.14 && c.close >= linePrice - safeAtr * 0.04;

        if (wickOnlyPoke) {
          const structCtx = buildStructureContext(isBuyBreak ? 'SELL' : 'BUY', marketStructure);
          markers.push({
            id: `${symbol}:${timeframe}:mk:tlsweep:${tl.id}:${c.time}`,
            symbol,
            timeframe,
            kind: 'false_breakout_sweep',
            direction: isBuyBreak ? 'SELL' : 'BUY',
            sourceType: 'trendline',
            sourceId: tl.id,
            sourceLabel: tlLabel,
            levelStrength: tlStrength,
            stage: 'APPROACH',
            time: c.time,
            price: roundPrice(isBuyBreak ? c.high : c.low, currentPrice),
            levelPrice: roundPrice(linePrice, currentPrice),
            volumeRatio: volRatio,
            bodyRatio: Number(bodyRatio.toFixed(2)),
            paConfirmation: 'Trendline Wick Sweep Filtered',
            mtfTrend: mtfConsensus,
            structureContext: structCtx.text,
            confluenceScore: 42,
            detail: `Filtered wick-only break against ${tlLabel}`,
          });
        } else if (crossed) {
          const paMatch = findMatchingPaPattern(closedCandles, i, expectedBreakDir, candlestickPatterns);
          const paText = paMatch?.label ?? `Trendline ${expectedBreakDir} Close`;
          const structCtx = buildStructureContext(expectedBreakDir, marketStructure);
          const confScore = Math.min(
            95,
            Math.round(
              44 +
                (tlStrength === 'Strong' ? 12 : 6) +
                structCtx.scoreBoost +
                (tlConf ? tlConf.scoreBoost : 0) +
                (paMatch ? paMatch.scoreBoost : 4) +
                (volRatio && volRatio >= config.breakoutVolumeMultiplier ? 8 : 2)
            )
          );
          markers.push({
            id: `${symbol}:${timeframe}:mk:tlbo:${tl.id}:${c.time}`,
            symbol,
            timeframe,
            kind: 'tl_breakout',
            direction: expectedBreakDir,
            sourceType: tlConf ? 'confluence' : 'trendline',
            sourceId: tl.id,
            sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
            levelStrength: tlStrength,
            stage: 'BREAKOUT_CONFIRMED',
            retestOutcome: 'pending',
            time: c.time,
            price: roundPrice(c.close, currentPrice),
            levelPrice: roundPrice(linePrice, currentPrice),
            volumeRatio: volRatio,
            bodyRatio: Number(bodyRatio.toFixed(2)),
            paConfirmation: paText,
            mtfTrend: mtfConsensus,
            structureContext: structCtx.text,
            confluenceScore: confScore,
            detail: `${tlLabel} broken (${paText})`,
          });
          tlActiveBreak = {
            idx: i,
            direction: expectedBreakDir,
            linePrice,
            volumeRatio: volRatio,
            bodyRatio,
            paLabel: paText,
          };
        }
      }
    }

    if (tlActiveBreak && shouldIncludeForAlert(tlStrength, tlActiveBreak.direction, mtfConsensus, tlTier)) {
      const boBar = closedCandles[tlActiveBreak.idx];
      const structCtx = buildStructureContext(tlActiveBreak.direction, marketStructure);
      const isBuy = tlActiveBreak.direction === 'BUY';
      const targets = computeSetupTargets({
        direction: tlActiveBreak.direction,
        entryPrice: tlActiveBreak.linePrice,
        boundaryLow: tlActiveBreak.linePrice - safeAtr * 0.2,
        boundaryHigh: tlActiveBreak.linePrice + safeAtr * 0.2,
        retestWickExtreme: isBuy
          ? tlActiveBreak.linePrice - safeAtr * 0.25
          : tlActiveBreak.linePrice + safeAtr * 0.25,
        atr: safeAtr,
        zones,
        minRiskReward: config.minRiskReward,
        referencePrice: currentPrice,
      });

      if (!targets.blockedBeforeTp1) {
        setups.push({
          id: `${symbol}:${timeframe}:setup:${tl.id}:${tlActiveBreak.direction}:BREAKOUT_CONFIRMED:${boBar.time}`,
          dedupeKey: `${symbol}:${timeframe}:${tl.id}:${tlActiveBreak.direction}:BREAKOUT_CONFIRMED:${boBar.time}`,
          symbol,
          timeframe,
          direction: tlActiveBreak.direction,
          stage: 'BREAKOUT_CONFIRMED',
          status: 'ACTIVE',
          setupKind: 'breakout_retest',
          retestOutcome: 'pending',
          sourceType: tlConf ? 'confluence' : 'trendline',
          sourceId: tl.id,
          sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
          levelStrength: tlStrength,
          levelTier: tlConf?.srTier ?? 'TL',
          entryZone: targets.entryZone,
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          riskRewardRatio: targets.riskRewardRatio,
          tp2RiskReward: targets.tp2RiskReward,
          confluenceScore: Math.min(90, 54 + structCtx.scoreBoost + (tlConf ? tlConf.scoreBoost : 0)),
          confirmationStatusLabel:
            tlActiveBreak.direction === 'BUY'
              ? 'Trendline Breakout Confirmed — Wait for Retest'
              : 'Trendline Breakdown Confirmed — Wait for Retest',
          confirmationDetails: [
            `${tlLabel} broke with strong close (${tlActiveBreak.paLabel})`,
            ...(tlConf ? [`Confluence with ${tlConf.srLabel}`] : []),
            'Wait for price to pull back and retest the trendline before entering',
          ],
          obstructionWarning: targets.obstructionWarning,
          checklist: buildSetupChecklist({
            direction: tlActiveBreak.direction,
            stage: 'BREAKOUT_CONFIRMED',
            levelStrength: tlStrength,
            levelTier: tlConf?.srTier ?? 'TL',
            mtfTrend: mtfConsensus,
            paPattern: tlActiveBreak.paLabel,
            obstructionWarning: targets.obstructionWarning,
            volumeRatio: tlActiveBreak.volumeRatio,
          }),
          marketStructureContext: structCtx.text,
          mtfTrend: mtfConsensus,
          paPattern: tlActiveBreak.paLabel,
          volumeRatio: tlActiveBreak.volumeRatio,
          hasTrendlineConfluence: Boolean(tlConf),
          breakoutTime: boBar.time * 1000,
          retestTime: null,
          detectedAt: boBar.time * 1000,
          updatedAt: nowMs,
          triggeredAt: null,
          expiredAt: null,
        });
        tlHasBreakoutSetup = true;
      }
    }

    // Trendline Stage 1 APPROACH (active un-broken confirmed trendline near current price)
    if (!tlHasBreakoutSetup && tl.status === 'confirmed') {
      const dist = Math.abs(currentPrice - tl.currentProjectedPrice);
      const distAtr = dist / safeAtr;
      if (distAtr <= config.approachDistanceAtr) {
        const bounceDir: SignalDirection = tl.kind === 'bullish_support' ? 'BUY' : 'SELL';
        if (shouldIncludeForAlert(tlStrength, bounceDir, mtfConsensus, tlTier)) {
          const structCtx = buildStructureContext(bounceDir, marketStructure);
          const targets = computeSetupTargets({
            direction: bounceDir,
            entryPrice: tl.currentProjectedPrice,
            boundaryLow: tl.currentProjectedPrice - safeAtr * 0.18,
            boundaryHigh: tl.currentProjectedPrice + safeAtr * 0.18,
            retestWickExtreme:
              bounceDir === 'BUY'
                ? tl.currentProjectedPrice - safeAtr * 0.25
                : tl.currentProjectedPrice + safeAtr * 0.25,
            atr: safeAtr,
            zones,
            minRiskReward: config.minRiskReward,
            referencePrice: currentPrice,
          });
          const confScore = Math.min(86, 48 + structCtx.scoreBoost + (tlConf ? tlConf.scoreBoost : 0));

          const marker: BreakoutRetestMarker = {
            id: `${symbol}:${timeframe}:mk:tlapp:${tl.id}:${closedCandles[lastClosedIdx].time}`,
            symbol,
            timeframe,
            kind: 'approach',
            direction: bounceDir,
            sourceType: tlConf ? 'confluence' : 'trendline',
            sourceId: tl.id,
            sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
            levelStrength: tlStrength,
            stage: 'APPROACH',
            time: closedCandles[lastClosedIdx].time,
            price: roundPrice(currentPrice, currentPrice),
            levelPrice: roundPrice(tl.currentProjectedPrice, currentPrice),
            volumeRatio: null,
            bodyRatio: 0,
            paConfirmation: `${distAtr.toFixed(2)} ATR away`,
            mtfTrend: mtfConsensus,
            structureContext: structCtx.text,
            confluenceScore: confScore,
            detail:
              bounceDir === 'BUY'
                ? `Price is approaching Ascending Support Trendline`
                : `Price is approaching Descending Resistance Trendline`,
          };

          const setup: SmartTradeSetupAlert = {
            id: `${symbol}:${timeframe}:setup:${tl.id}:${bounceDir}:APPROACH`,
            dedupeKey: `${symbol}:${timeframe}:${tl.id}:${bounceDir}:APPROACH`,
            symbol,
            timeframe,
            direction: bounceDir,
            stage: 'APPROACH',
            status: 'ACTIVE',
            setupKind: 'approach_watch',
            retestOutcome: 'pending',
            sourceType: tlConf ? 'confluence' : 'trendline',
            sourceId: tl.id,
            sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
            levelStrength: tlStrength,
            levelTier: tlConf?.srTier ?? 'TL',
            entryZone: targets.entryZone,
            entryPrice: targets.entryPrice,
            stopLoss: targets.stopLoss,
            tp1: targets.tp1,
            tp2: targets.tp2,
            riskRewardRatio: targets.riskRewardRatio,
            tp2RiskReward: targets.tp2RiskReward,
            confluenceScore: confScore,
            confirmationStatusLabel:
              bounceDir === 'BUY'
                ? `Approaching Up Trendline — Watch for Support Bounce`
                : `Approaching Down Trendline — Watch for Resistance Rejection`,
            confirmationDetails: [
              `${distAtr.toFixed(2)} ATR from ${tlLabel} (${roundPrice(tl.currentProjectedPrice, currentPrice)})`,
              ...(tlConf ? [`S/R Confluence: ${tlConf.srLabel}`] : []),
              `Trend: ${structCtx.text}`,
            ],
            obstructionWarning: targets.obstructionWarning,
            checklist: buildSetupChecklist({
              direction: bounceDir,
              stage: 'APPROACH',
              levelStrength: tlStrength,
              levelTier: tlConf?.srTier ?? 'TL',
              mtfTrend: mtfConsensus,
              paPattern: null,
              obstructionWarning: targets.obstructionWarning,
              volumeRatio: null,
            }),
            marketStructureContext: structCtx.text,
            mtfTrend: mtfConsensus,
            paPattern: null,
            volumeRatio: null,
            hasTrendlineConfluence: Boolean(tlConf),
            breakoutTime: null,
            retestTime: null,
            detectedAt: nowMs,
            updatedAt: nowMs,
            triggeredAt: null,
            expiredAt: null,
          };

          if (!targets.blockedBeforeTp1) {
            approachCandidates.push({ setup, marker, distAtr });
          }
        }
      }
    }
  }

  // 4. Market Context Classification & Deterministic BUY/SELL Arbitration
  const lastRegimeFeat = regimeSeries.length > lastClosedIdx ? regimeSeries[lastClosedIdx] : null;
  const marketContext = classifySRMarketContext({
    timeframe,
    closedCandles,
    atr: safeAtr,
    currentPrice,
    zones,
    trendlines,
    marketStructure,
    mtfConsensus,
    regimeFeat: lastRegimeFeat,
    timeToIndex,
  });

  const stagePriority = (s: SmartAlertStage) =>
    s === 'RETEST_CONFIRMED' ? 3 : s === 'BREAKOUT_CONFIRMED' ? 2 : 1;

  const dedupedByKey = Array.from(new Map(setups.map((s) => [s.dedupeKey, s])).values());
  const arbitrated = arbitrateSRSetups({
    setups: dedupedByKey,
    approachCandidates,
    marketContext,
    mtfConsensus,
    requireMtfAlignment: config.requireMtfAlignment && hasMtfContext,
    atr: safeAtr,
    nowMs,
  });

  const activeOrTriggeredRaw = arbitrated.setups
    .filter((s) => s.status !== 'EXPIRED')
    .sort(
      (a, b) =>
        stagePriority(b.stage) - stagePriority(a.stage) ||
        (b.hasTrendlineConfluence ? 1 : 0) - (a.hasTrendlineConfluence ? 1 : 0) ||
        b.confluenceScore - a.confluenceScore ||
        (b.sourceId.startsWith('tl:') ? 1 : 0) - (a.sourceId.startsWith('tl:') ? 1 : 0) ||
        b.updatedAt - a.updatedAt
    );

  // Keep at most 1 best active/triggered setup per direction on this (symbol, timeframe)
  const proximityTol = Math.max(safeAtr * 1.5, currentPrice * 0.005);
  const consolidatedActive: SmartTradeSetupAlert[] = [];
  for (const item of activeOrTriggeredRaw) {
    const dupIdx = consolidatedActive.findIndex(
      (kept) => kept.direction === item.direction
    );
    if (dupIdx === -1) {
      consolidatedActive.push(item);
    } else {
      // Merge trendline confluence metadata onto surviving setup if nearby
      const kept = consolidatedActive[dupIdx];
      if (
        Math.abs(kept.entryPrice - item.entryPrice) <= proximityTol &&
        !kept.hasTrendlineConfluence &&
        (item.sourceType === 'trendline' || item.hasTrendlineConfluence)
      ) {
        consolidatedActive[dupIdx] = {
          ...kept,
          sourceType: 'confluence',
          hasTrendlineConfluence: true,
        };
      }
    }
  }

  // Keep at most 1 nearest BUY (Support) and 1 nearest SELL (Resistance) APPROACH watch,
  // and skip APPROACH if a confirmed breakout/retest setup already covers that direction nearby.
  const selectedApproaches = new Map<SignalDirection, (typeof approachCandidates)[number]>();
  const sortedApproaches = [...arbitrated.approachCandidates].sort(
    (a, b) =>
      a.distAtr - b.distAtr ||
      b.setup.confluenceScore - a.setup.confluenceScore
  );
  for (const cand of sortedApproaches) {
    const dir = cand.setup.direction;
    const coveredByConfirmed = consolidatedActive.some((s) => s.direction === dir);
    if (coveredByConfirmed) continue;

    const existingApp = selectedApproaches.get(dir);
    if (!existingApp) {
      selectedApproaches.set(dir, cand);
    } else if (
      Math.abs(existingApp.setup.entryPrice - cand.setup.entryPrice) <= proximityTol &&
      !existingApp.setup.hasTrendlineConfluence &&
      (cand.setup.sourceType === 'trendline' || cand.setup.hasTrendlineConfluence)
    ) {
      existingApp.setup.sourceType = 'confluence';
      existingApp.setup.hasTrendlineConfluence = true;
    }
  }

  for (const cand of selectedApproaches.values()) {
    consolidatedActive.push(cand.setup);
    markers.push(cand.marker);
  }

  const expiredRaw = arbitrated.setups
    .filter((s) => s.status === 'EXPIRED')
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const consolidatedExpired: SmartTradeSetupAlert[] = [];
  for (const item of expiredRaw) {
    const dup = consolidatedExpired.some(
      (kept) =>
        kept.direction === item.direction &&
        kept.stage === item.stage &&
        Math.abs(kept.entryPrice - item.entryPrice) <= proximityTol
    );
    if (!dup) consolidatedExpired.push(item);
    if (consolidatedExpired.length >= 6) break;
  }

  // Deduplicate markers per (time, direction) keeping highest-priority price-action event
  const markerPriority = (k: BreakoutRetestMarker['kind']) => {
    switch (k) {
      case 'retest_confirmed':
      case 'tl_retest_confirmed':
      case 'bounce_confirmed':
        return 6;
      case 'breakout_confirmed':
      case 'tl_breakout':
        return 5;
      case 'retest_failed':
      case 'tl_retest_failed':
        return 4;
      case 'false_breakout_sweep':
        return 3;
      default:
        return 1;
    }
  };
  const markersByBarDir = new Map<string, BreakoutRetestMarker>();
  for (const m of markers) {
    const barDirKey = `${m.time}:${m.direction}`;
    const prev = markersByBarDir.get(barDirKey);
    const prevPrio = prev ? markerPriority(prev.kind) : -1;
    const nextPrio = markerPriority(m.kind);
    const nextIsTlConfluence = m.kind.startsWith('tl_') && m.sourceType === 'confluence';
    const prevIsTlConfluence = prev ? prev.kind.startsWith('tl_') && prev.sourceType === 'confluence' : false;
    if (
      !prev ||
      nextPrio > prevPrio ||
      (nextPrio === prevPrio &&
        (m.confluenceScore > prev.confluenceScore ||
          (m.confluenceScore === prev.confluenceScore && nextIsTlConfluence && !prevIsTlConfluence)))
    ) {
      markersByBarDir.set(barDirKey, m);
    }
  }
  const uniqueMarkers = Array.from(markersByBarDir.values())
    .sort((a, b) => a.time - b.time)
    .slice(-50);

  const uniqueSetups = [...consolidatedActive, ...consolidatedExpired].sort(
    (a, b) =>
      (b.status === 'TRIGGERED' ? 3 : b.status === 'ACTIVE' ? 2 : 1) -
        (a.status === 'TRIGGERED' ? 3 : a.status === 'ACTIVE' ? 2 : 1) ||
      stagePriority(b.stage) - stagePriority(a.stage) ||
      b.confluenceScore - a.confluenceScore ||
      b.updatedAt - a.updatedAt
  );

  // Per-bar opposing direction arbitration for historical replay, then chronological proximity dedup
  const causalSetupPriority = (s: SmartTradeSetupAlert): number => {
    let score = s.confluenceScore;
    if (
      (s.direction === 'BUY' && s.mtfTrend === 'bullish') ||
      (s.direction === 'SELL' && s.mtfTrend === 'bearish')
    ) {
      score += 65;
    }
    if (s.sourceType === 'confluence') score += 26;
    else if (s.sourceType === 'sr_zone') score += 20;
    else score += 4;
    if (s.levelTier === 'S') score += 20;
    else if (s.levelTier === 'A') score += 14;
    else if (s.levelTier === 'TL') score += 4;
    if (s.setupKind === 'breakout_retest') score += 6;
    return score + Math.min(15, s.riskRewardRatio * 4);
  };

  const bestByReplayBar = new Map<number, { setup: SmartTradeSetupAlert; entryIdx: number }>();
  for (const cand of historicalReplayCandidates) {
    const existingBarCand = bestByReplayBar.get(cand.entryIdx);
    if (!existingBarCand) {
      bestByReplayBar.set(cand.entryIdx, cand);
      continue;
    }
    if (existingBarCand.setup.direction !== cand.setup.direction) {
      if (causalSetupPriority(cand.setup) > causalSetupPriority(existingBarCand.setup)) {
        bestByReplayBar.set(cand.entryIdx, cand);
      }
    } else if (cand.setup.confluenceScore > existingBarCand.setup.confluenceScore) {
      bestByReplayBar.set(cand.entryIdx, cand);
    }
  }

  const dedupedHistoricalCands: Array<{ setup: SmartTradeSetupAlert; entryIdx: number }> = [];
  const sortedHistCands = Array.from(bestByReplayBar.values()).sort(
    (a, b) =>
      a.entryIdx - b.entryIdx ||
      b.setup.confluenceScore - a.setup.confluenceScore
  );
  for (const cand of sortedHistCands) {
    const dup = dedupedHistoricalCands.some(
      (kept) =>
        kept.setup.direction === cand.setup.direction &&
        Math.abs(kept.entryIdx - cand.entryIdx) <= 2 &&
        Math.abs(kept.setup.entryPrice - cand.setup.entryPrice) <= proximityTol
    );
    if (!dup) dedupedHistoricalCands.push(cand);
  }

  const historicalSignals: SRSignalHistoryRecord[] = dedupedHistoricalCands
    .slice(-30)
    .map((cand) => {
      const baseRecord = buildSRSignalRecordFromSetup(cand.setup, 'candle_replay');
      const forwardBars = closedCandles.slice(cand.entryIdx + 1);
      return gradeSRSignalAgainstCandles(baseRecord, forwardBars, 'candle_replay').record;
    })
    .sort((a, b) => b.entryTime - a.entryTime);

  const historicalAccuracy = computeSRAccuracyStats(historicalSignals);

  return {
    markers: uniqueMarkers,
    trendlineConfluences: trendlineConfluences.slice(0, 10),
    setups: uniqueSetups.slice(0, 14),
    historicalSignals,
    historicalAccuracy,
    marketContext,
  };
}
