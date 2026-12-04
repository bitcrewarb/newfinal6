import { getInstrumentMeta, TIMEFRAME_SECONDS } from '../../shared/constants/index.ts';
import type {
  Candle,
  SRAccuracyBreakdownRow,
  SRAccuracyStats,
  SRSignalHistoryRecord,
  SRSignalOutcome,
  SRSignalSetupKind,
  SmartTradeSetupAlert,
} from '../../shared/types/index.ts';

function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

export function classifySRSetupKind(setup: SmartTradeSetupAlert): SRSignalSetupKind {
  if (setup.setupKind === 'bounce_reversal') return 'bounce_reversal';
  if (setup.sourceType === 'trendline' || setup.sourceId.startsWith('tl:')) {
    return 'trendline_retest';
  }
  return 'breakout_retest';
}

export function isMtfAlignedForSetup(
  direction: 'BUY' | 'SELL',
  mtfTrend: 'bullish' | 'bearish' | 'consolidation'
): boolean {
  return (
    (direction === 'BUY' && mtfTrend === 'bullish') ||
    (direction === 'SELL' && mtfTrend === 'bearish')
  );
}

export function isAPlusSRSetup(setup: SmartTradeSetupAlert): boolean {
  if (setup.stage !== 'RETEST_CONFIRMED') return false;
  if (setup.levelStrength !== 'Strong') return false;
  if (!isMtfAlignedForSetup(setup.direction, setup.mtfTrend)) return false;
  if (!setup.paPattern) return false;
  if (setup.obstructionWarning) return false;
  return setup.riskRewardRatio >= 1.25 && setup.confluenceScore >= 75;
}

export function isStrictAPlusSRSetup(setup: SmartTradeSetupAlert): boolean {
  if (!isAPlusSRSetup(setup)) return false;
  return setup.riskRewardRatio >= 1.5;
}

export function isStrictAPlusSRRecord(rec: SRSignalHistoryRecord): boolean {
  if (rec.levelStrength !== 'Strong') return false;
  if (!rec.mtfAligned) return false;
  if (!rec.paPattern) return false;
  if (!rec.clearToTp1) return false;
  return rec.riskRewardRatio >= 1.5 && rec.confluenceScore >= 75;
}

export function buildSRSignalRecordFromSetup(
  setup: SmartTradeSetupAlert,
  outcomeSource: SRSignalHistoryRecord['outcomeSource'] = 'live_candle'
): SRSignalHistoryRecord {
  const entryTime = setup.retestTime ?? setup.triggeredAt ?? setup.detectedAt;
  const setupKind = classifySRSetupKind(setup);
  const mtfAligned = isMtfAlignedForSetup(setup.direction, setup.mtfTrend);
  const clearToTp1 = !setup.obstructionWarning;
  const isAPlus = isAPlusSRSetup(setup);

  return {
    id: `srhist:${setup.dedupeKey}`,
    dedupeKey: setup.dedupeKey,
    symbol: setup.symbol,
    timeframe: setup.timeframe,
    direction: setup.direction,
    setupKind,
    sourceType: setup.sourceType,
    sourceId: setup.sourceId,
    sourceLabel: setup.sourceLabel,
    levelStrength: setup.levelStrength,
    levelTier: setup.levelTier,
    entryPrice: setup.entryPrice,
    entryZone: { ...setup.entryZone },
    stopLoss: setup.stopLoss,
    tp1: setup.tp1,
    tp2: setup.tp2,
    riskRewardRatio: setup.riskRewardRatio,
    tp2RiskReward: setup.tp2RiskReward,
    confluenceScore: setup.confluenceScore,
    mtfAligned,
    mtfTrend: setup.mtfTrend,
    paPattern: setup.paPattern,
    clearToTp1,
    isAPlus,
    entryTime,
    detectedAt: setup.detectedAt,
    updatedAt: Date.now(),
    outcome: 'OPEN',
    tp1Hit: false,
    tp1HitAt: null,
    tp2HitAt: null,
    slHitAt: null,
    exitTime: null,
    exitPrice: null,
    realizedR: null,
    maxFavorableR: 0,
    maxAdverseR: 0,
    barsToOutcome: null,
    outcomeSource,
    statusLabel: 'Open · Monitoring TP1 & Stop Loss',
  };
}

export function isResolvedSignalOutcome(outcome: SRSignalOutcome): boolean {
  return (
    outcome === 'TP2_HIT' ||
    outcome === 'BE_AFTER_TP1' ||
    outcome === 'SL_HIT' ||
    outcome === 'EXPIRED'
  );
}

/**
 * Strictly causal forward grading of an S&R/PA signal against subsequent closed candles.
 * Conservative intra-bar policy:
 * - Before TP1 hits: SL is checked BEFORE TP1 on the same candle so win rate is never inflated.
 * - After TP1 hits (50% closed at +TP1 RR, remainder protected at entry breakeven):
 *   Breakeven stop at entryPrice is checked BEFORE TP2 on the same candle.
 */
export function gradeSRSignalAgainstBar(
  record: SRSignalHistoryRecord,
  bar: Candle,
  source: SRSignalHistoryRecord['outcomeSource'] = 'live_candle'
): { record: SRSignalHistoryRecord; changed: boolean } {
  if (isResolvedSignalOutcome(record.outcome)) {
    return { record, changed: false };
  }

  const barTimeMs = bar.time * 1000;
  if (barTimeMs <= record.entryTime) {
    return { record, changed: false };
  }

  const risk = Math.abs(record.entryPrice - record.stopLoss);
  if (!(risk > 0)) {
    return { record, changed: false };
  }

  const isBuy = record.direction === 'BUY';
  const r1 = Math.max(0.5, Math.abs(record.tp1 - record.entryPrice) / risk);
  const r2 = Math.max(r1, Math.abs(record.tp2 - record.entryPrice) / risk);

  const barFavR = isBuy
    ? Math.max(0, (bar.high - record.entryPrice) / risk)
    : Math.max(0, (record.entryPrice - bar.low) / risk);
  const barAdvR = isBuy
    ? Math.max(0, (record.entryPrice - bar.low) / risk)
    : Math.max(0, (bar.high - record.entryPrice) / risk);

  const nextMfe = round2(Math.max(record.maxFavorableR, barFavR));
  const nextMae = round2(Math.max(record.maxAdverseR, barAdvR));

  const tfMs = (TIMEFRAME_SECONDS[record.timeframe] ?? 900) * 1000;
  const elapsedBars = Math.max(1, Math.round((barTimeMs - record.entryTime) / tfMs));

  const touchedSl = isBuy ? bar.low <= record.stopLoss : bar.high >= record.stopLoss;
  const touchedBe = isBuy ? bar.low <= record.entryPrice : bar.high >= record.entryPrice;
  const touchedTp1 = isBuy ? bar.high >= record.tp1 : bar.low <= record.tp1;
  const touchedTp2 = isBuy ? bar.high >= record.tp2 : bar.low <= record.tp2;

  if (!record.tp1Hit) {
    // Check SL conservatively first before TP1 on an unseen/same candle
    if (touchedSl) {
      return {
        changed: true,
        record: {
          ...record,
          outcome: 'SL_HIT',
          slHitAt: barTimeMs,
          exitTime: barTimeMs,
          exitPrice: record.stopLoss,
          realizedR: -1,
          maxFavorableR: nextMfe,
          maxAdverseR: Math.max(nextMae, 1),
          barsToOutcome: elapsedBars,
          outcomeSource: source,
          updatedAt: barTimeMs,
          statusLabel: 'Stop Loss Hit (-1.00R)',
        },
      };
    }

    if (touchedTp1) {
      // If TP2 is also reached inside this same clean candle (SL wasn't touched)
      if (touchedTp2) {
        const combinedR = round2(0.5 * r1 + 0.5 * r2);
        return {
          changed: true,
          record: {
            ...record,
            outcome: 'TP2_HIT',
            tp1Hit: true,
            tp1HitAt: barTimeMs,
            tp2HitAt: barTimeMs,
            exitTime: barTimeMs,
            exitPrice: record.tp2,
            realizedR: combinedR,
            maxFavorableR: Math.max(nextMfe, round2(r2)),
            maxAdverseR: nextMae,
            barsToOutcome: elapsedBars,
            outcomeSource: source,
            updatedAt: barTimeMs,
            statusLabel: `Target 2 Hit (+${combinedR.toFixed(2)}R)`,
          },
        };
      }

      const partialR = round2(0.5 * r1);
      return {
        changed: true,
        record: {
          ...record,
          outcome: 'TP1_HIT',
          tp1Hit: true,
          tp1HitAt: barTimeMs,
          realizedR: partialR,
          maxFavorableR: Math.max(nextMfe, round2(r1)),
          maxAdverseR: nextMae,
          barsToOutcome: elapsedBars,
          outcomeSource: source,
          updatedAt: barTimeMs,
          statusLabel: `Target 1 Hit (+${partialR.toFixed(2)}R locked · Runner to TP2)`,
        },
      };
    }
  } else {
    // TP1 already secured on an earlier bar — stop moved to breakeven at entryPrice
    if (touchedBe) {
      const securedR = round2(0.5 * r1);
      return {
        changed: true,
        record: {
          ...record,
          outcome: 'BE_AFTER_TP1',
          exitTime: barTimeMs,
          exitPrice: record.entryPrice,
          realizedR: securedR,
          maxFavorableR: nextMfe,
          maxAdverseR: nextMae,
          barsToOutcome: record.barsToOutcome ?? elapsedBars,
          outcomeSource: source,
          updatedAt: barTimeMs,
          statusLabel: `TP1 Won (+${securedR.toFixed(2)}R · Remainder at BE)`,
        },
      };
    }

    if (touchedTp2) {
      const combinedR = round2(0.5 * r1 + 0.5 * r2);
      return {
        changed: true,
        record: {
          ...record,
          outcome: 'TP2_HIT',
          tp2HitAt: barTimeMs,
          exitTime: barTimeMs,
          exitPrice: record.tp2,
          realizedR: combinedR,
          maxFavorableR: Math.max(nextMfe, round2(r2)),
          maxAdverseR: nextMae,
          barsToOutcome: elapsedBars,
          outcomeSource: source,
          updatedAt: barTimeMs,
          statusLabel: `Target 2 Hit (+${combinedR.toFixed(2)}R)`,
        },
      };
    }

    if (elapsedBars >= 72) {
      const securedR = round2(0.5 * r1);
      return {
        changed: true,
        record: {
          ...record,
          outcome: 'BE_AFTER_TP1',
          exitTime: barTimeMs,
          exitPrice: record.entryPrice,
          realizedR: securedR,
          maxFavorableR: nextMfe,
          maxAdverseR: nextMae,
          barsToOutcome: record.barsToOutcome ?? elapsedBars,
          outcomeSource: source,
          updatedAt: barTimeMs,
          statusLabel: `TP1 Won (+${securedR.toFixed(2)}R · Runner Timed Out)`,
        },
      };
    }
  }

  if (!record.tp1Hit && elapsedBars >= 48) {
    return {
      changed: true,
      record: {
        ...record,
        outcome: 'EXPIRED',
        exitTime: barTimeMs,
        exitPrice: bar.close,
        realizedR: 0,
        maxFavorableR: nextMfe,
        maxAdverseR: nextMae,
        barsToOutcome: elapsedBars,
        outcomeSource: source,
        updatedAt: barTimeMs,
        statusLabel: 'Expired · Timed Out After 48 Bars',
      },
    };
  }

  const mfeChanged = nextMfe !== record.maxFavorableR || nextMae !== record.maxAdverseR;
  if (!mfeChanged) return { record, changed: false };
  return {
    changed: true,
    record: {
      ...record,
      maxFavorableR: nextMfe,
      maxAdverseR: nextMae,
      updatedAt: barTimeMs,
    },
  };
}

export function gradeSRSignalAgainstCandles(
  record: SRSignalHistoryRecord,
  candles: Candle[],
  source: SRSignalHistoryRecord['outcomeSource'] = 'candle_replay'
): { record: SRSignalHistoryRecord; changed: boolean } {
  let current = record;
  let anyChanged = false;
  for (const bar of candles) {
    if (isResolvedSignalOutcome(current.outcome)) break;
    const step = gradeSRSignalAgainstBar(current, bar, source);
    if (step.changed) {
      current = step.record;
      anyChanged = true;
    }
  }
  return { record: current, changed: anyChanged };
}

export function gradeSRSignalAgainstLivePrice(
  record: SRSignalHistoryRecord,
  livePrice: number,
  nowMs = Date.now()
): { record: SRSignalHistoryRecord; changed: boolean } {
  if (!Number.isFinite(livePrice) || livePrice <= 0) {
    return { record, changed: false };
  }
  if (isResolvedSignalOutcome(record.outcome) || nowMs <= record.entryTime) {
    return { record, changed: false };
  }
  const syntheticBar: Candle = {
    time: Math.floor(nowMs / 1000),
    open: livePrice,
    high: livePrice,
    low: livePrice,
    close: livePrice,
    volume: 0,
    isClosed: true,
  };
  return gradeSRSignalAgainstBar(record, syntheticBar, 'live_quote');
}

function isPositiveWin(r: SRSignalHistoryRecord): boolean {
  return r.outcome === 'TP1_HIT' || r.outcome === 'TP2_HIT' || r.outcome === 'BE_AFTER_TP1';
}

function buildBreakdown(
  records: SRSignalHistoryRecord[],
  keyFn: (r: SRSignalHistoryRecord) => string,
  labelFn: (key: string) => string
): SRAccuracyBreakdownRow[] {
  const buckets = new Map<string, SRSignalHistoryRecord[]>();
  for (const r of records) {
    const k = keyFn(r);
    const list = buckets.get(k);
    if (list) list.push(r);
    else buckets.set(k, [r]);
  }
  const rows: SRAccuracyBreakdownRow[] = [];
  for (const [key, group] of buckets.entries()) {
    const wins = group.filter(isPositiveWin).length;
    const tp2Wins = group.filter((r) => r.outcome === 'TP2_HIT').length;
    const losses = group.filter((r) => r.outcome === 'SL_HIT').length;
    const open = group.filter((r) => r.outcome === 'OPEN').length;
    const resolvedOrTp1 = wins + losses;
    const rVals = group
      .filter((r) => r.realizedR !== null && Number.isFinite(r.realizedR))
      .map((r) => r.realizedR as number);

    rows.push({
      key,
      label: labelFn(key),
      total: group.length,
      wins,
      tp2Wins,
      losses,
      open,
      winRate: resolvedOrTp1 > 0 ? round2((wins / resolvedOrTp1) * 100) : 0,
      avgR:
        rVals.length > 0
          ? round2(rVals.reduce((acc, v) => acc + v, 0) / rVals.length)
          : 0,
    });
  }
  return rows.sort((a, b) => b.total - a.total || b.winRate - a.winRate);
}

const SETUP_KIND_LABELS: Record<string, string> = {
  breakout_retest: 'Break & Retest',
  bounce_reversal: 'Zone Bounce / Sweep',
  trendline_retest: 'Trendline Retest',
};

export function computeSRAccuracyStats(records: SRSignalHistoryRecord[]): SRAccuracyStats {
  const totalSignals = records.length;
  const openSignals = records.filter((r) => r.outcome === 'OPEN').length;
  const expiredCount = records.filter((r) => r.outcome === 'EXPIRED').length;
  const closedSignals = records.filter(
    (r) =>
      r.outcome === 'TP2_HIT' ||
      r.outcome === 'BE_AFTER_TP1' ||
      r.outcome === 'SL_HIT' ||
      r.outcome === 'TP1_HIT'
  ).length;

  const tp1Wins = records.filter(isPositiveWin).length;
  const tp2Wins = records.filter((r) => r.outcome === 'TP2_HIT').length;
  const beAfterTp1Wins = records.filter((r) => r.outcome === 'BE_AFTER_TP1').length;
  const losses = records.filter((r) => r.outcome === 'SL_HIT').length;

  const judgedCount = tp1Wins + losses;
  const winRate = judgedCount > 0 ? round2((tp1Wins / judgedCount) * 100) : 0;
  const tp2HitRate = judgedCount > 0 ? round2((tp2Wins / judgedCount) * 100) : 0;
  const lossRate = judgedCount > 0 ? round2((losses / judgedCount) * 100) : 0;

  const realizedRs = records
    .filter((r) => r.outcome !== 'OPEN' && r.outcome !== 'EXPIRED' && r.realizedR !== null)
    .map((r) => r.realizedR as number);

  const avgRealizedR =
    realizedRs.length > 0
      ? round2(realizedRs.reduce((sum, v) => sum + v, 0) / realizedRs.length)
      : 0;

  const grossWinR = realizedRs.filter((r) => r > 0).reduce((s, v) => s + v, 0);
  const grossLossR = Math.abs(realizedRs.filter((r) => r < 0).reduce((s, v) => s + v, 0));
  const profitFactor =
    grossLossR > 0 ? round2(grossWinR / grossLossR) : grossWinR > 0 ? round2(grossWinR) : null;

  const avgMfeR =
    records.length > 0
      ? round2(records.reduce((s, r) => s + r.maxFavorableR, 0) / records.length)
      : 0;
  const avgMaeR =
    records.length > 0
      ? round2(records.reduce((s, r) => s + r.maxAdverseR, 0) / records.length)
      : 0;

  const barsList = records
    .map((r) => r.barsToOutcome)
    .filter((b): b is number => b !== null && Number.isFinite(b));
  const avgBarsToOutcome =
    barsList.length > 0
      ? round2(barsList.reduce((s, b) => s + b, 0) / barsList.length)
      : null;

  return {
    totalSignals,
    closedSignals,
    openSignals,
    tp1Wins,
    tp2Wins,
    beAfterTp1Wins,
    losses,
    expiredCount,
    winRate,
    tp2HitRate,
    lossRate,
    avgRealizedR,
    profitFactor,
    avgMfeR,
    avgMaeR,
    avgBarsToOutcome,
    bySetupKind: buildBreakdown(
      records,
      (r) => r.setupKind,
      (k) => SETUP_KIND_LABELS[k] ?? k
    ),
    byTier: buildBreakdown(
      records,
      (r) => (r.levelStrength === 'Strong' ? 'Strong' : 'Weak'),
      (k) => (k === 'Strong' ? 'Strong Levels (S/A)' : 'Weak Levels (B/C)')
    ),
    byMtfAlignment: buildBreakdown(
      records,
      (r) => (r.mtfAligned ? 'aligned' : 'counter'),
      (k) => (k === 'aligned' ? 'With MTF Trend' : 'Counter / Sideways MTF')
    ),
    bySymbol: buildBreakdown(
      records,
      (r) => r.symbol,
      (k) => getInstrumentMeta(k as SRSignalHistoryRecord['symbol'])?.symbol ?? k
    ),
    byTimeframe: buildBreakdown(
      records,
      (r) => r.timeframe,
      (k) => k
    ),
  };
}
