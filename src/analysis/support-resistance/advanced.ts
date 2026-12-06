import type {
  AdvancedSRReport,
  AdvancedSRRoleStatus,
  AdvancedSRZone,
  AnalysisSnapshot,
  Candle,
  DynamicSRIndicatorSummary,
  DynamicSRPoint,
  FibonacciConfluenceLevel,
  InstrumentSymbol,
  MtfSRLane,
  PivotLevelItem,
  RoundNumberLevel,
  SessionLevelItem,
  SmartAlertConfig,
  SRConfluenceSource,
  SRReactionType,
  SRZoneFreshness,
  SRZoneTier,
  Timeframe,
  VolumeProfileBin,
  VolumeProfileData,
} from '../../shared/types/index.ts';
import { evaluateBreakoutRetestSystem } from '../breakout-retest/index.ts';
import { runCausalSRBacktest } from '../sr-signals/causal-backtest.ts';
import { computeSRAccuracyStats } from '../sr-signals/history.ts';

interface RawConfluenceCandidate {
  price: number;
  upper?: number;
  lower?: number;
  time: number;
  timeframe: Timeframe;
  source: SRConfluenceSource;
  label: string;
  weight: number;
}

export function getAdaptiveMtfLaneTimeframes(timeframe: Timeframe): Timeframe[] {
  if (timeframe === '1m' || timeframe === '3m' || timeframe === '5m') {
    return ['5m', '15m', '1H', '4H'];
  }
  if (timeframe === '15m' || timeframe === '30m' || timeframe === '1H' || timeframe === '2H') {
    return ['15m', '1H', '4H', '1D'];
  }
  if (timeframe === '4H' || timeframe === '6H' || timeframe === '12H' || timeframe === '1D') {
    return ['1H', '4H', '1D', '1W'];
  }
  return ['4H', '1D', '1W', '1M'];
}

function roundStepForInstrument(
  symbol: InstrumentSymbol,
  currentPrice: number,
  timeframe: Timeframe
): number {
  const isScalp = timeframe === '1m' || timeframe === '3m' || timeframe === '5m';
  const isIntraday =
    timeframe === '15m' || timeframe === '30m' || timeframe === '1H' || timeframe === '2H';

  switch (symbol) {
    case 'XAUUSD':
      if (isScalp) return currentPrice > 2000 ? 10 : 5;
      if (isIntraday) return currentPrice > 2000 ? 25 : 20;
      return 50;
    case 'XAGUSD':
      if (isScalp) return 0.5;
      if (isIntraday) return 1;
      return 2;
    case 'BTCUSDT':
      if (isScalp) return currentPrice > 50000 ? 500 : 250;
      if (isIntraday) return currentPrice > 50000 ? 1000 : 500;
      return currentPrice > 50000 ? 2500 : 1000;
    case 'ETHUSDT':
      if (isScalp) return currentPrice > 2000 ? 25 : 20;
      if (isIntraday) return currentPrice > 2000 ? 50 : 25;
      return currentPrice > 2000 ? 100 : 50;
    default:
      return Math.max(1, Number((currentPrice * (isScalp ? 0.005 : 0.01)).toPrecision(1)));
  }
}

function computeEMA(candles: Candle[], period: number): number[] {
  if (candles.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = new Array(candles.length);
  let ema = candles[0].close;
  out[0] = ema;
  for (let i = 1; i < candles.length; i++) {
    ema = candles[i].close * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function getUtcWeekKey(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const diffToMon = (d.getUTCDay() + 6) % 7;
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon));
  return mon.toISOString().slice(0, 10);
}

function computeDynamicSeries(
  candles: Candle[],
  currentPrice: number,
  atr: number
): {
  series: DynamicSRPoint[];
  summaries: DynamicSRIndicatorSummary[];
  avwapHighTime: number;
  avwapLowTime: number;
} {
  if (candles.length === 0) {
    return { series: [], summaries: [], avwapHighTime: 0, avwapLowTime: 0 };
  }

  const ema20Arr = computeEMA(candles, 20);
  const ema50Arr = computeEMA(candles, 50);
  const ema200Arr = computeEMA(candles, 200);

  // Find highest major swing high & lowest major swing low in active window for Swing-Anchored VWAPs
  const anchorStart = Math.max(0, candles.length - 260);
  let swingHighIdx = anchorStart;
  let swingLowIdx = anchorStart;
  for (let i = anchorStart + 1; i < candles.length - 1; i++) {
    if (candles[i].high > candles[swingHighIdx].high) swingHighIdx = i;
    if (candles[i].low < candles[swingLowIdx].low) swingLowIdx = i;
  }

  let cumPV = 0;
  let cumV = 0;
  let cumPV2 = 0;
  let prevResetKey = '';
  const barIntervalSec = candles.length >= 2 ? Math.max(60, candles[1].time - candles[0].time) : 900;
  const vwapMode: 'daily' | 'weekly' | 'monthly' =
    barIntervalSec < 4 * 3600 ? 'daily' : barIntervalSec < 86400 ? 'weekly' : 'monthly';

  let avwapHighPV = 0;
  let avwapHighV = 0;
  let avwapLowPV = 0;
  let avwapLowV = 0;

  const series: DynamicSRPoint[] = [];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const resetKey =
      vwapMode === 'daily'
        ? new Date(c.time * 1000).toISOString().slice(0, 10)
        : vwapMode === 'weekly'
          ? getUtcWeekKey(c.time)
          : new Date(c.time * 1000).toISOString().slice(0, 7);
    if (resetKey !== prevResetKey) {
      cumPV = 0;
      cumV = 0;
      cumPV2 = 0;
      prevResetKey = resetKey;
    }

    const typical = (c.high + c.low + c.close) / 3;
    const vol = c.volume > 0 ? c.volume : Math.max(1, Math.abs(c.high - c.low) * 100);
    cumPV += typical * vol;
    cumV += vol;
    cumPV2 += typical * typical * vol;

    const vwap = cumV > 0 ? cumPV / cumV : typical;
    const variance = cumV > 0 ? Math.max(0, cumPV2 / cumV - vwap * vwap) : 0;
    const stdDev = Math.sqrt(variance);

    let avwapHigh: number | null = null;
    if (i >= swingHighIdx) {
      avwapHighPV += typical * vol;
      avwapHighV += vol;
      avwapHigh = avwapHighV > 0 ? avwapHighPV / avwapHighV : typical;
    }

    let avwapLow: number | null = null;
    if (i >= swingLowIdx) {
      avwapLowPV += typical * vol;
      avwapLowV += vol;
      avwapLow = avwapLowV > 0 ? avwapLowPV / avwapLowV : typical;
    }

    series.push({
      time: c.time,
      vwap,
      vwapUpper1: vwap + stdDev,
      vwapLower1: vwap - stdDev,
      vwapUpper2: vwap + stdDev * 2,
      vwapLower2: vwap - stdDev * 2,
      avwapHigh,
      avwapLow,
      ema20: ema20Arr[i] ?? c.close,
      ema50: ema50Arr[i] ?? c.close,
      ema200: ema200Arr[i] ?? c.close,
    });
  }

  const latest = series[series.length - 1];
  const safePrice = Math.max(1e-8, currentPrice);
  const safeAtr = Math.max(1e-8, atr);

  const summarize = (
    id: DynamicSRIndicatorSummary['id'],
    label: string,
    value: number
  ): DynamicSRIndicatorSummary => {
    const diff = currentPrice - value;
    const distPct = Number(((Math.abs(diff) / safePrice) * 100).toFixed(3));
    const distAtr = Number((Math.abs(diff) / safeAtr).toFixed(2));
    const role: DynamicSRIndicatorSummary['role'] =
      Math.abs(diff) <= safeAtr * 0.15
        ? 'neutral'
        : diff > 0
          ? 'support'
          : 'resistance';
    return {
      id,
      label,
      value,
      role,
      distancePercent: distPct,
      distanceAtr: distAtr,
    };
  };

  const vwapLabel =
    vwapMode === 'daily' ? 'Session VWAP' : vwapMode === 'weekly' ? 'Weekly VWAP' : 'Monthly VWAP';

  const summaries: DynamicSRIndicatorSummary[] = [
    summarize('vwap', vwapLabel, latest.vwap),
    ...(latest.avwapHigh !== null
      ? [summarize('avwap_high', 'Anchored VWAP (Swing High)', latest.avwapHigh)]
      : []),
    ...(latest.avwapLow !== null
      ? [summarize('avwap_low', 'Anchored VWAP (Swing Low)', latest.avwapLow)]
      : []),
    summarize('ema20', 'EMA 20 (Fast Dynamic)', latest.ema20),
    summarize('ema50', 'EMA 50 (Medium Dynamic)', latest.ema50),
    summarize('ema200', 'EMA 200 (Macro Trend)', latest.ema200),
  ];

  return {
    series,
    summaries,
    avwapHighTime: candles[swingHighIdx]?.time ?? candles[0].time,
    avwapLowTime: candles[swingLowIdx]?.time ?? candles[0].time,
  };
}

function computeProfileSlice(
  windowCandles: Candle[],
  binCount: number
): { poc: number; vah: number; val: number; hvnLevels: number[]; lvnLevels: number[]; totalVolume: number; bins: VolumeProfileBin[] } {
  if (windowCandles.length === 0) {
    return { poc: 0, vah: 0, val: 0, hvnLevels: [], lvnLevels: [], totalVolume: 0, bins: [] };
  }

  let minLow = Infinity;
  let maxHigh = -Infinity;
  for (const c of windowCandles) {
    if (c.low < minLow) minLow = c.low;
    if (c.high > maxHigh) maxHigh = c.high;
  }

  if (!Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow) {
    const p = windowCandles[windowCandles.length - 1]?.close ?? 0;
    return { poc: p, vah: p, val: p, hvnLevels: [], lvnLevels: [], totalVolume: 0, bins: [] };
  }

  const step = (maxHigh - minLow) / binCount;
  const bins: VolumeProfileBin[] = Array.from({ length: binCount }, (_, idx) => {
    const priceLow = minLow + idx * step;
    const priceHigh = priceLow + step;
    return {
      priceLow,
      priceHigh,
      priceMid: (priceLow + priceHigh) / 2,
      totalVolume: 0,
      upVolume: 0,
      downVolume: 0,
      isPoc: false,
      isValueArea: false,
      nodeType: 'NORMAL',
    };
  });

  let totalVolume = 0;
  for (const c of windowCandles) {
    const rawVol = c.volume > 0 ? c.volume : Math.max(1, (c.high - c.low) * 100);
    const isUp = c.close >= c.open;

    // 70% volume concentrated inside the candle body [open..close], 30% across full [low..high]
    const bodyLow = Math.min(c.open, c.close);
    const bodyHigh = Math.max(c.open, c.close);
    const bStart = Math.max(0, Math.min(binCount - 1, Math.floor((bodyLow - minLow) / step)));
    const bEnd = Math.max(0, Math.min(binCount - 1, Math.floor((bodyHigh - minLow) / step)));
    const bSpan = Math.max(1, bEnd - bStart + 1);

    const wStart = Math.max(0, Math.min(binCount - 1, Math.floor((c.low - minLow) / step)));
    const wEnd = Math.max(0, Math.min(binCount - 1, Math.floor((c.high - minLow) / step)));
    const wSpan = Math.max(1, wEnd - wStart + 1);

    const bodySlice = (rawVol * 0.7) / bSpan;
    const wickSlice = (rawVol * 0.3) / wSpan;

    for (let b = wStart; b <= wEnd; b++) {
      bins[b].totalVolume += wickSlice;
      if (isUp) bins[b].upVolume += wickSlice;
      else bins[b].downVolume += wickSlice;
    }
    for (let b = bStart; b <= bEnd; b++) {
      bins[b].totalVolume += bodySlice;
      if (isUp) bins[b].upVolume += bodySlice;
      else bins[b].downVolume += bodySlice;
    }
    totalVolume += rawVol;
  }

  let pocIdx = 0;
  for (let i = 1; i < bins.length; i++) {
    if (bins[i].totalVolume > bins[pocIdx].totalVolume) pocIdx = i;
  }
  bins[pocIdx].isPoc = true;
  bins[pocIdx].isValueArea = true;
  bins[pocIdx].nodeType = 'POC';

  const targetAreaVol = totalVolume * 0.7;
  let areaVol = bins[pocIdx].totalVolume;
  let loIdx = pocIdx;
  let hiIdx = pocIdx;

  while (areaVol < targetAreaVol && (loIdx > 0 || hiIdx < binCount - 1)) {
    const prevVol = loIdx > 0 ? bins[loIdx - 1].totalVolume : -1;
    const nextVol = hiIdx < binCount - 1 ? bins[hiIdx + 1].totalVolume : -1;
    if (nextVol >= prevVol && hiIdx < binCount - 1) {
      hiIdx++;
      bins[hiIdx].isValueArea = true;
      areaVol += bins[hiIdx].totalVolume;
    } else if (loIdx > 0) {
      loIdx--;
      bins[loIdx].isValueArea = true;
      areaVol += bins[loIdx].totalVolume;
    } else {
      break;
    }
  }

  const avgBinVol = totalVolume / Math.max(1, binCount);
  const hvnLevels: number[] = [];
  const lvnLevels: number[] = [];
  for (let i = 1; i < binCount - 1; i++) {
    if (i === pocIdx) continue;
    const v = bins[i].totalVolume;
    const left = bins[i - 1].totalVolume;
    const right = bins[i + 1].totalVolume;
    if (v >= avgBinVol * 1.32 && v >= left && v >= right) {
      bins[i].nodeType = 'HVN';
      hvnLevels.push(bins[i].priceMid);
    } else if (v <= avgBinVol * 0.55 && v <= left && v <= right && v > 0) {
      bins[i].nodeType = 'LVN';
      lvnLevels.push(bins[i].priceMid);
    }
  }

  return {
    poc: bins[pocIdx].priceMid,
    vah: bins[hiIdx].priceHigh,
    val: bins[loIdx].priceLow,
    hvnLevels,
    lvnLevels,
    totalVolume,
    bins,
  };
}

function computeVolumeProfile(
  symbol: InstrumentSymbol,
  candles: Candle[],
  binCount = 48
): VolumeProfileData {
  const barIntervalSec = candles.length >= 2 ? Math.max(60, candles[1].time - candles[0].time) : 900;
  const profileLookback = barIntervalSec <= 300 ? 480 : 240;
  const recentWindow = candles.slice(-profileLookback);
  const positiveVolCount = recentWindow.filter((c) => c.volume > 0).length;
  const positiveRatio = recentWindow.length > 0 ? positiveVolCount / recentWindow.length : 0;
  const volumeSource: VolumeProfileData['volumeSource'] =
    (symbol === 'BTCUSDT' || symbol === 'ETHUSDT') && positiveRatio >= 0.75
      ? 'exchange'
      : 'tick_or_estimated';

  const main = computeProfileSlice(recentWindow, binCount);

  let priorDayPoc: number | null = null;
  let priorDayVah: number | null = null;
  let priorDayVal: number | null = null;
  const nakedPocs: number[] = [];

  // Build Daily profiles on <= 4H charts and Weekly profiles on 1D charts
  if (candles.length >= 16 && barIntervalSec <= 86400) {
    const groupWeekly = barIntervalSec > 4 * 3600;
    const byPeriod = new Map<string, Candle[]>();
    for (const c of candles) {
      const key = groupWeekly
        ? getUtcWeekKey(c.time)
        : new Date(c.time * 1000).toISOString().slice(0, 10);
      const arr = byPeriod.get(key) ?? [];
      arr.push(c);
      byPeriod.set(key, arr);
    }
    const periodKeys = Array.from(byPeriod.keys()).sort();
    if (periodKeys.length >= 2) {
      const prevKey = periodKeys[periodKeys.length - 2];
      const prevSlice = computeProfileSlice(byPeriod.get(prevKey)!, 28);
      priorDayPoc = prevSlice.poc || null;
      priorDayVah = prevSlice.vah || null;
      priorDayVal = prevSlice.val || null;

      // Scan historical completed periods for Naked POCs (never revisited by subsequent periods)
      for (let d = 0; d < periodKeys.length - 1; d++) {
        const periodBars = byPeriod.get(periodKeys[d])!;
        if (periodBars.length < 4) continue;
        const prof = computeProfileSlice(periodBars, 24);
        if (!prof.poc) continue;
        let touchedLater = false;
        for (let after = d + 1; after < periodKeys.length; after++) {
          for (const cb of byPeriod.get(periodKeys[after])!) {
            if (cb.low <= prof.poc && cb.high >= prof.poc) {
              touchedLater = true;
              break;
            }
          }
          if (touchedLater) break;
        }
        if (!touchedLater) {
          nakedPocs.push(prof.poc);
        }
      }
    }
  }

  return {
    ...main,
    volumeSource,
    priorDayPoc,
    priorDayVah,
    priorDayVal,
    nakedPocs: nakedPocs.slice(-4),
  };
}

function computePivots(snapshot: AnalysisSnapshot, currentPrice: number): PivotLevelItem[] {
  const { sessionAnchors } = snapshot;
  const items: PivotLevelItem[] = [];
  const safePrice = Math.max(1e-8, currentPrice);

  const pushPivot = (family: PivotLevelItem['family'], label: string, price: number | null) => {
    if (price === null || !Number.isFinite(price)) return;
    const role: PivotLevelItem['role'] =
      Math.abs(price - currentPrice) / safePrice < 0.0005
        ? 'pivot'
        : price < currentPrice
          ? 'support'
          : 'resistance';
    items.push({
      id: `${family}:${label}`,
      family,
      label,
      price,
      role,
      distancePercent: Number(((Math.abs(currentPrice - price) / safePrice) * 100).toFixed(3)),
    });
  };

  pushPivot('Anchor', 'PDH (Prev Day High)', sessionAnchors.prevDayHigh);
  pushPivot('Anchor', 'PDL (Prev Day Low)', sessionAnchors.prevDayLow);
  pushPivot('Anchor', 'PWH (Prev Week High)', sessionAnchors.prevWeekHigh);
  pushPivot('Anchor', 'PWL (Prev Week Low)', sessionAnchors.prevWeekLow);
  pushPivot('Anchor', 'PMH (Prev Month High)', sessionAnchors.prevMonthHigh);
  pushPivot('Anchor', 'PML (Prev Month Low)', sessionAnchors.prevMonthLow);
  pushPivot('Anchor', 'Daily Open', sessionAnchors.dailyOpen);
  pushPivot('Anchor', 'Weekly Open', sessionAnchors.weeklyOpen);

  const prevClose = sessionAnchors.prevDayClose ?? sessionAnchors.dailyOpen;
  if (
    sessionAnchors.prevDayHigh !== null &&
    sessionAnchors.prevDayLow !== null &&
    prevClose !== null
  ) {
    const h = sessionAnchors.prevDayHigh;
    const l = sessionAnchors.prevDayLow;
    const c = prevClose;
    const range = h - l;
    const pp = (h + l + c) / 3;

    pushPivot('Classic', 'Pivot PP', pp);
    pushPivot('Classic', 'Classic R1', 2 * pp - l);
    pushPivot('Classic', 'Classic R2', pp + range);
    pushPivot('Classic', 'Classic R3', h + 2 * (pp - l));
    pushPivot('Classic', 'Classic S1', 2 * pp - h);
    pushPivot('Classic', 'Classic S2', pp - range);
    pushPivot('Classic', 'Classic S3', l - 2 * (h - pp));

    pushPivot('Camarilla', 'Camarilla H3', c + (range * 1.1) / 4);
    pushPivot('Camarilla', 'Camarilla H4', c + (range * 1.1) / 2);
    pushPivot('Camarilla', 'Camarilla L3', c - (range * 1.1) / 4);
    pushPivot('Camarilla', 'Camarilla L4', c - (range * 1.1) / 2);
  }

  return items.sort((a, b) => b.price - a.price);
}

function computeRoundNumbers(
  symbol: InstrumentSymbol,
  timeframe: Timeframe,
  candles: Candle[],
  currentPrice: number,
  atr: number
): RoundNumberLevel[] {
  if (candles.length === 0) return [];
  const stepSize = roundStepForInstrument(symbol, currentPrice, timeframe);
  const base = Math.floor(currentPrice / stepSize) * stepSize;
  const tol = Math.max(stepSize * 0.08, atr * 0.25);
  const precision = stepSize < 1 || symbol === 'XAGUSD' ? 2 : 0;

  const levels: RoundNumberLevel[] = [];
  for (let m = -3; m <= 4; m++) {
    const price = Number((base + m * stepSize).toFixed(precision));
    if (price <= 0) continue;
    let touches = 0;
    for (const c of candles) {
      if (c.low <= price + tol && c.high >= price - tol) touches++;
    }
    levels.push({
      price,
      label: `$${price.toLocaleString('en-US', { minimumFractionDigits: precision, maximumFractionDigits: precision })}`,
      stepSize,
      kind: currentPrice >= price ? 'support' : 'resistance',
      touches,
      distancePercent: Number(
        ((Math.abs(currentPrice - price) / Math.max(1e-8, currentPrice)) * 100).toFixed(3)
      ),
    });
  }

  return levels.sort((a, b) => b.price - a.price);
}

function computeFibLevels(
  snapshot: AnalysisSnapshot,
  currentPrice: number
): FibonacciConfluenceLevel[] {
  const dr = snapshot.dealingRange;
  if (!dr || dr.rangeHigh <= dr.rangeLow) return [];
  const span = dr.rangeHigh - dr.rangeLow;
  const isBull = dr.lowTime <= dr.highTime;
  const safePrice = Math.max(1e-8, currentPrice);

  const ratios = [
    { ratio: 0.236, label: 'Fib 0.236', gp: false, ote: false },
    { ratio: 0.382, label: 'Fib 0.382', gp: false, ote: false },
    { ratio: 0.5, label: 'Equilibrium (0.50)', gp: false, ote: false },
    { ratio: 0.618, label: 'Golden Pocket (0.618)', gp: true, ote: false },
    { ratio: 0.65, label: 'Golden Pocket (0.650)', gp: true, ote: false },
    { ratio: 0.705, label: 'OTE Sweet Spot (0.705)', gp: false, ote: true },
    { ratio: 0.786, label: 'OTE Deep (0.786)', gp: false, ote: true },
  ];

  return ratios
    .map((r) => {
      const price = isBull ? dr.rangeHigh - span * r.ratio : dr.rangeLow + span * r.ratio;
      const role: FibonacciConfluenceLevel['role'] =
        r.ratio === 0.5
          ? 'equilibrium'
          : currentPrice >= price
            ? 'support'
            : 'resistance';
      return {
        ratio: r.ratio,
        label: r.label,
        price,
        isGoldenPocket: r.gp,
        isOte: r.ote,
        role,
        distancePercent: Number(((Math.abs(currentPrice - price) / safePrice) * 100).toFixed(3)),
      };
    })
    .sort((a, b) => b.price - a.price);
}

function computeSessionLevels(
  snapshot: AnalysisSnapshot,
  currentPrice: number
): SessionLevelItem[] {
  const safePrice = Math.max(1e-8, currentPrice);
  const targets: Array<'Asian' | 'London' | 'New York'> = ['Asian', 'London', 'New York'];
  const out: SessionLevelItem[] = [];

  for (const sName of targets) {
    const matching = snapshot.sessions.filter((s) => s.session === sName);
    const latest = matching[matching.length - 1];
    if (!latest) continue;
    out.push(
      {
        id: `${latest.id}:H`,
        session: sName,
        label: `${sName} High`,
        price: latest.highPrice,
        kind: currentPrice >= latest.highPrice ? 'support' : 'resistance',
        swept: latest.sweptPrevHigh,
        startTime: latest.startTime,
        distancePercent: Number(
          ((Math.abs(currentPrice - latest.highPrice) / safePrice) * 100).toFixed(3)
        ),
      },
      {
        id: `${latest.id}:L`,
        session: sName,
        label: `${sName} Low`,
        price: latest.lowPrice,
        kind: currentPrice >= latest.lowPrice ? 'support' : 'resistance',
        swept: latest.sweptPrevLow,
        startTime: latest.startTime,
        distancePercent: Number(
          ((Math.abs(currentPrice - latest.lowPrice) / safePrice) * 100).toFixed(3)
        ),
      }
    );
  }
  return out.sort((a, b) => b.price - a.price);
}

function htfSourceForTf(tf: Timeframe): SRConfluenceSource | null {
  if (tf === '1H') return 'HTF 1H';
  if (tf === '4H') return 'HTF 4H';
  if (tf === '1D') return 'HTF 1D';
  if (tf === '1W') return 'HTF 1W';
  if (tf === '1M') return 'HTF 1M';
  return null;
}

export function buildAdvancedSRReport(params: {
  activeSnapshot: AnalysisSnapshot;
  mtfSnapshots: Array<{ timeframe: Timeframe; snapshot: AnalysisSnapshot | null }>;
  dailyCandles?: Candle[];
  backtestCandles?: Candle[];
  backtestDailyCandles?: Candle[];
  backtestMtfCandles?: Array<{ timeframe: Timeframe; candles: Candle[] }>;
  smartAlertConfig?: SmartAlertConfig;
  includeCausalBacktest?: boolean;
}): AdvancedSRReport {
  const {
    activeSnapshot,
    mtfSnapshots,
    dailyCandles = [],
    backtestCandles,
    backtestDailyCandles,
    backtestMtfCandles,
    smartAlertConfig,
    includeCausalBacktest = true,
  } = params;
  const { symbol, timeframe, candles, atr, sessionAnchors } = activeSnapshot;
  const currentPrice =
    activeSnapshot.quote?.price && activeSnapshot.quote.price > 0
      ? activeSnapshot.quote.price
      : candles[candles.length - 1]?.close ?? 0;

  const safeAtr = Math.max(1e-8, atr);
  const safePrice = Math.max(1e-8, currentPrice);

  const volumeProfile = computeVolumeProfile(symbol, candles, 48);
  const {
    series: dynamicSeries,
    summaries: dynamicSummaries,
    avwapHighTime,
    avwapLowTime,
  } = computeDynamicSeries(candles, currentPrice, safeAtr);
  const pivots = computePivots(activeSnapshot, currentPrice);
  const roundNumbers = computeRoundNumbers(symbol, timeframe, candles, currentPrice, safeAtr);
  const fibLevels = computeFibLevels(activeSnapshot, currentPrice);
  const sessionLevels = computeSessionLevels(activeSnapshot, currentPrice);

  // Collect multi-source institutional & MTF candidates
  const candidates: RawConfluenceCandidate[] = [];
  const firstTime = candles[0]?.time ?? Math.floor(Date.now() / 1000);
  const dayAnchorTime = Math.max(firstTime, sessionAnchors.dailyOpenTime ?? firstTime);
  const weekAnchorTime = Math.max(firstTime, sessionAnchors.weeklyOpenTime ?? firstTime);
  const fibAnchorTime = activeSnapshot.dealingRange
    ? Math.max(firstTime, Math.min(activeSnapshot.dealingRange.highTime, activeSnapshot.dealingRange.lowTime))
    : firstTime;
  const barIntervalSec = candles.length >= 2 ? Math.max(60, candles[1].time - candles[0].time) : 900;
  const vpLookback = barIntervalSec <= 300 ? 480 : 240;
  const vpStartTime = Math.max(
    firstTime,
    candles[Math.max(0, candles.length - vpLookback)]?.time ?? firstTime
  );
  const vpPeriodAnchorTime = barIntervalSec > 4 * 3600 ? weekAnchorTime : dayAnchorTime;

  for (const sr of activeSnapshot.supportResistance) {
    if (sr.source === 'session_hl') continue;
    candidates.push({
      price: sr.midpoint,
      upper: sr.upper,
      lower: sr.lower,
      time: sr.firstDetection,
      timeframe,
      source: sr.source === 'pivot' ? 'Pivot' : 'LTF Swing',
      label: sr.label,
      weight: Math.round(sr.strengthScore * 0.4),
    });
  }
  for (const sw of activeSnapshot.marketStructure.swings) {
    if (sw.confirmationStatus !== 'confirmed') continue;
    candidates.push({
      price: sw.price,
      time: sw.candleTime,
      timeframe,
      source: 'LTF Swing',
      label: sw.scope === 'external' ? 'External Swing' : 'Internal Swing',
      weight: sw.scope === 'external' ? 22 : 11,
    });
  }
  for (const ob of activeSnapshot.orderBlocks) {
    if (!ob.valid || ob.mitigated) continue;
    candidates.push({
      price: ob.midpoint,
      upper: ob.upper,
      lower: ob.lower,
      time: ob.originTime,
      timeframe,
      source: 'Order Block',
      label: ob.kind === 'bullish_ob' ? 'Bullish OB' : 'Bearish OB',
      weight: 24,
    });
  }
  for (const sd of activeSnapshot.supplyDemand) {
    if (sd.freshness === 'invalidated' || sd.freshness === 'fully_mitigated') continue;
    candidates.push({
      price: sd.midpoint,
      upper: Math.max(sd.proximal, sd.distal),
      lower: Math.min(sd.proximal, sd.distal),
      time: sd.originCandleTime,
      timeframe,
      source: 'Supply/Demand',
      label: `${sd.kind === 'demand' ? 'Demand' : 'Supply'} (${sd.patternType})`,
      weight: 22,
    });
  }
  for (const fvg of activeSnapshot.fairValueGaps) {
    if (fvg.status === 'fully_filled' || fvg.status === 'inverted') continue;
    candidates.push({
      price: fvg.consequentEncroachment,
      upper: fvg.upper,
      lower: fvg.lower,
      time: fvg.originTime,
      timeframe,
      source: 'FVG Imbalance',
      label: fvg.kind === 'bullish_fvg' ? 'Bullish FVG' : 'Bearish FVG',
      weight: 18,
    });
  }
  for (const lp of activeSnapshot.liquidityPools) {
    if (lp.swept) continue;
    candidates.push({
      price: lp.price,
      time: lp.originTimes[0] ?? firstTime,
      timeframe,
      source: 'Liquidity Pool',
      label: lp.label,
      weight: 19,
    });
  }

  // Multi-Timeframe S&R & External Swings (15m, 1H, 4H, 1D)
  for (const entry of mtfSnapshots) {
    if (!entry.snapshot || entry.timeframe === timeframe) continue;
    const htfSource = htfSourceForTf(entry.timeframe) ?? 'LTF Swing';
    const tfWeight =
      entry.timeframe === '1M'
        ? 42
        : entry.timeframe === '1W'
          ? 40
          : entry.timeframe === '1D'
            ? 36
            : entry.timeframe === '4H'
              ? 30
              : entry.timeframe === '1H'
                ? 24
                : 14;
    for (const sr of entry.snapshot.supportResistance) {
      if (sr.source === 'session_hl') continue;
      candidates.push({
        price: sr.midpoint,
        upper: sr.upper,
        lower: sr.lower,
        time: Math.max(firstTime, sr.firstDetection),
        timeframe: entry.timeframe,
        source: htfSource,
        label: `${entry.timeframe} ${sr.label}`,
        weight: tfWeight,
      });
    }
    for (const sw of entry.snapshot.marketStructure.swings) {
      if (sw.confirmationStatus !== 'confirmed' || sw.scope !== 'external') continue;
      candidates.push({
        price: sw.price,
        time: Math.max(firstTime, sw.candleTime),
        timeframe: entry.timeframe,
        source: htfSource,
        label: `${entry.timeframe} Major Swing`,
        weight: Math.round(tfWeight * 0.8),
      });
    }
  }

  // Volume Profile POC, HVN, Prior Day VA & Naked POCs
  if (volumeProfile.poc > 0) {
    candidates.push({
      price: volumeProfile.poc,
      time: vpStartTime,
      timeframe,
      source: 'Volume POC',
      label: 'Volume POC',
      weight: 28,
    });
  }
  for (const hvn of volumeProfile.hvnLevels) {
    candidates.push({
      price: hvn,
      time: vpStartTime,
      timeframe,
      source: 'High-Vol Node',
      label: 'High-Vol Node',
      weight: 18,
    });
  }
  const isWeeklyVpPeriod = barIntervalSec > 4 * 3600;
  const vpPeriodTf: Timeframe = isWeeklyVpPeriod ? '1W' : '1D';
  const vpPeriodPrefix = isWeeklyVpPeriod ? 'Prior Week' : 'Prior Day';
  for (const npoc of volumeProfile.nakedPocs) {
    candidates.push({
      price: npoc,
      time: vpPeriodAnchorTime,
      timeframe: vpPeriodTf,
      source: 'Naked POC',
      label: 'Naked POC (nPOC)',
      weight: 30,
    });
  }
  if (volumeProfile.priorDayPoc) {
    candidates.push({
      price: volumeProfile.priorDayPoc,
      time: vpPeriodAnchorTime,
      timeframe: vpPeriodTf,
      source: 'Prior Day VA',
      label: `${vpPeriodPrefix} POC`,
      weight: 24,
    });
  }
  if (volumeProfile.priorDayVah) {
    candidates.push({
      price: volumeProfile.priorDayVah,
      time: vpPeriodAnchorTime,
      timeframe: vpPeriodTf,
      source: 'Prior Day VA',
      label: `${vpPeriodPrefix} VAH`,
      weight: 18,
    });
  }
  if (volumeProfile.priorDayVal) {
    candidates.push({
      price: volumeProfile.priorDayVal,
      time: vpPeriodAnchorTime,
      timeframe: vpPeriodTf,
      source: 'Prior Day VA',
      label: `${vpPeriodPrefix} VAL`,
      weight: 18,
    });
  }

  // Fibonacci Golden Pocket & Equilibrium
  for (const fib of fibLevels) {
    if (fib.isGoldenPocket || fib.ratio === 0.5) {
      candidates.push({
        price: fib.price,
        time: fibAnchorTime,
        timeframe,
        source: 'Golden Pocket',
        label: fib.label,
        weight: fib.isGoldenPocket ? 22 : 16,
      });
    }
  }

  // Session Highs / Lows (deduplicated per session anchor label so only 1 zone per session H/L anchor)
  const seenSessionLabels = new Set<string>();
  for (const sl of sessionLevels) {
    const norm = sl.label.trim().toLowerCase();
    if (seenSessionLabels.has(norm)) continue;
    seenSessionLabels.add(norm);
    candidates.push({
      price: sl.price,
      time: Math.max(firstTime, sl.startTime ?? firstTime),
      timeframe,
      source: 'Session High/Low',
      label: sl.label,
      weight: 20,
    });
  }

  // Dynamic Swing-Anchored VWAPs
  const latestDyn = dynamicSeries[dynamicSeries.length - 1];
  if (latestDyn?.avwapHigh) {
    candidates.push({
      price: latestDyn.avwapHigh,
      time: Math.max(firstTime, avwapHighTime),
      timeframe,
      source: 'AVWAP',
      label: 'AVWAP High',
      weight: 20,
    });
  }
  if (latestDyn?.avwapLow) {
    candidates.push({
      price: latestDyn.avwapLow,
      time: Math.max(firstTime, avwapLowTime),
      timeframe,
      source: 'AVWAP',
      label: 'AVWAP Low',
      weight: 20,
    });
  }

  // Institutional Anchors
  if (sessionAnchors.prevDayHigh !== null) {
    candidates.push({ price: sessionAnchors.prevDayHigh, time: dayAnchorTime, timeframe: '1D', source: 'PDH/PDL', label: 'PDH', weight: 28 });
  }
  if (sessionAnchors.prevDayLow !== null) {
    candidates.push({ price: sessionAnchors.prevDayLow, time: dayAnchorTime, timeframe: '1D', source: 'PDH/PDL', label: 'PDL', weight: 28 });
  }
  if (sessionAnchors.prevWeekHigh !== null) {
    candidates.push({ price: sessionAnchors.prevWeekHigh, time: weekAnchorTime, timeframe: '1W', source: 'PWH/PWL', label: 'PWH', weight: 32 });
  }
  if (sessionAnchors.prevWeekLow !== null) {
    candidates.push({ price: sessionAnchors.prevWeekLow, time: weekAnchorTime, timeframe: '1W', source: 'PWH/PWL', label: 'PWL', weight: 32 });
  }
  if (sessionAnchors.prevMonthHigh !== null) {
    candidates.push({ price: sessionAnchors.prevMonthHigh, time: firstTime, timeframe: '1M', source: 'PMH/PML', label: 'PMH', weight: 34 });
  }
  if (sessionAnchors.prevMonthLow !== null) {
    candidates.push({ price: sessionAnchors.prevMonthLow, time: firstTime, timeframe: '1M', source: 'PMH/PML', label: 'PML', weight: 34 });
  }
  if (sessionAnchors.dailyOpen !== null) {
    candidates.push({ price: sessionAnchors.dailyOpen, time: Math.max(firstTime, sessionAnchors.dailyOpenTime ?? firstTime), timeframe: '1D', source: 'Daily/Weekly Open', label: 'Daily Open', weight: 19 });
  }
  if (sessionAnchors.weeklyOpen !== null) {
    candidates.push({ price: sessionAnchors.weeklyOpen, time: Math.max(firstTime, sessionAnchors.weeklyOpenTime ?? firstTime), timeframe: '1W', source: 'Daily/Weekly Open', label: 'Weekly Open', weight: 21 });
  }

  // 1. Centroid/Density Clustering (No chaining drift: sort by authority weight first, anchor to seed)
  const clusterRadius = Math.max(safePrice * 0.001, safeAtr * 0.55);
  const sortedCandidates = [...candidates].sort((a, b) => b.weight - a.weight || a.price - b.price);

  const clusters: Array<{ seedPrice: number; items: RawConfluenceCandidate[] }> = [];
  for (const cand of sortedCandidates) {
    let bestCluster: { seedPrice: number; items: RawConfluenceCandidate[] } | null = null;
    let bestDist = Infinity;
    for (const cl of clusters) {
      const d = Math.abs(cand.price - cl.seedPrice);
      if (d <= clusterRadius && d < bestDist) {
        bestDist = d;
        bestCluster = cl;
      }
    }
    if (bestCluster) {
      bestCluster.items.push(cand);
    } else {
      clusters.push({ seedPrice: cand.price, items: [cand] });
    }
  }

  const maxZoneThickness = Math.max(safePrice * 0.0045, safeAtr * 0.95);
  const halfZoneMin = Math.max(safePrice * 0.0005, safeAtr * 0.18);
  const nearTol = safeAtr * 0.55;
  const approachTol = safeAtr * 1.4;
  const zones: AdvancedSRZone[] = [];

  for (const cluster of clusters) {
    const group = cluster.items;
    const totalWeight = group.reduce((s, c) => s + c.weight, 0);
    const uniqueSources = Array.from(new Set(group.map((g) => g.source)));
    const uniqueTfs = Array.from(new Set(group.map((g) => g.timeframe)));

    if (group.length === 1 && totalWeight < 20) continue;

    // Weight-averaged center anchored to highest-authority candidates
    const midpoint =
      group.reduce((s, g) => s + g.price * g.weight, 0) / Math.max(1, totalWeight);

    const firstCandleTime = Math.min(...group.map((g) => g.time));
    const dTime = new Date(firstCandleTime * 1000);
    const utcHour = dTime.getUTCHours();
    const isAsianSession = utcHour >= 0 && utcHour < 8;
    const isLondonSession = utcHour >= 8 && utcHour < 16;
    const isNewYorkSession = utcHour >= 13 && utcHour < 21;
    const isSparseCluster = group.length <= 2 || uniqueSources.length <= 1;
    let effectiveMaxThickness = maxZoneThickness;
    if (isAsianSession || (isSparseCluster && !isLondonSession && !isNewYorkSession)) {
      effectiveMaxThickness = Math.min(maxZoneThickness, safeAtr * 0.70);
    }

    // Refine structural wick-to-body boundaries from candles touching the zone
    let rawLower = Math.min(...group.map((g) => g.lower ?? g.price));
    let rawUpper = Math.max(...group.map((g) => g.upper ?? g.price));
    rawLower = Math.min(rawLower, midpoint - halfZoneMin);
    rawUpper = Math.max(rawUpper, midpoint + halfZoneMin);

    if (rawUpper - rawLower > effectiveMaxThickness) {
      rawLower = midpoint - effectiveMaxThickness / 2;
      rawUpper = midpoint + effectiveMaxThickness / 2;
    }

    // Snap proximal edge toward median body touches near midpoint based on each candle's side
    const supportBodies: number[] = [];
    const resistanceBodies: number[] = [];
    for (const c of candles) {
      if (c.low <= rawUpper && c.high >= rawLower) {
        const bLo = Math.min(c.open, c.close);
        const bHi = Math.max(c.open, c.close);
        if (c.close >= midpoint) {
          if (bLo >= rawLower - safeAtr * 0.25 && bLo <= rawUpper + safeAtr * 0.25) supportBodies.push(bLo);
        } else {
          if (bHi >= rawLower - safeAtr * 0.25 && bHi <= rawUpper + safeAtr * 0.25) resistanceBodies.push(bHi);
        }
      }
    }
    let lower = rawLower;
    let upper = rawUpper;
    if (currentPrice >= midpoint && supportBodies.length >= 2) {
      supportBodies.sort((a, b) => a - b);
      const medBody = supportBodies[Math.floor(supportBodies.length / 2)];
      if (medBody > lower && medBody <= upper + safeAtr * 0.2) {
        upper = Math.min(midpoint + effectiveMaxThickness * 0.55, Math.max(upper, medBody));
      }
    } else if (currentPrice < midpoint && resistanceBodies.length >= 2) {
      resistanceBodies.sort((a, b) => a - b);
      const medBody = resistanceBodies[Math.floor(resistanceBodies.length / 2)];
      if (medBody < upper && medBody >= lower - safeAtr * 0.2) {
        lower = Math.max(midpoint - effectiveMaxThickness * 0.55, Math.min(lower, medBody));
      }
    }

    const firstDetection = Math.min(...group.map((g) => g.time));

    // 2. Institutional Reaction Tracer: Sweep & Reclaim vs Displacement Breakout vs Rejection
    let touches = 0;
    let rejections = 0;
    let breakouts = 0;
    let sweeps = 0;
    const touchTimes: number[] = [];
    const rejectionTimes: number[] = [];
    const breakoutTimes: number[] = [];
    const sweepTimes: number[] = [];
    const reactionExcursionsAtr: number[] = [];
    let lastTest: number | null = null;
    let lastReactionType: SRReactionType = 'Untested';

    const firstBarAfter = candles.find((c) => c.time >= firstDetection) ?? candles[0];
    const originalKind: 'support' | 'resistance' =
      (firstBarAfter?.close ?? currentPrice) >= midpoint ? 'support' : 'resistance';
    let rollingRole: 'support' | 'resistance' = originalKind;
    let flippedAtTime: number | null = null;
    let postFlipRetests = 0;
    let consecutiveOutside = 0;

    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      if (c.time < firstDetection || !c.isClosed) continue;
      const range = Math.max(1e-8, c.high - c.low);
      const body = Math.abs(c.close - c.open);
      const bodyRatio = body / range;

      const overlaps = c.low <= upper && c.high >= lower;
      if (overlaps) {
        touches++;
        lastTest = c.time;
        touchTimes.push(c.time);

        if (rollingRole === 'support') {
          const sweptBelowAndReclaimed = c.low < lower - safeAtr * 0.05 && c.close > lower;
          const strongBreakBelow =
            c.close < lower - safeAtr * 0.22 && (bodyRatio >= 0.3 || consecutiveOutside >= 1);

          if (sweptBelowAndReclaimed) {
            sweeps++;
            rejections++;
            sweepTimes.push(c.time);
            rejectionTimes.push(c.time);
            lastReactionType = 'Sweep & Reclaim';
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close > upper) {
            rejections++;
            rejectionTimes.push(c.time);
            const lowerWick = Math.min(c.open, c.close) - c.low;
            lastReactionType =
              flippedAtTime !== null
                ? 'Flip Retest'
                : lowerWick >= body * 1.1
                  ? 'Pin Rejection'
                  : 'Absorption';
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (strongBreakBelow) {
            breakouts++;
            breakoutTimes.push(c.time);
            rollingRole = 'resistance';
            flippedAtTime = c.time;
            lastReactionType = 'Impulsive Break';
            consecutiveOutside = 0;
          } else if (c.close < lower) {
            consecutiveOutside++;
          } else {
            consecutiveOutside = 0;
          }
        } else {
          const sweptAboveAndReclaimed = c.high > upper + safeAtr * 0.05 && c.close < upper;
          const strongBreakAbove =
            c.close > upper + safeAtr * 0.22 && (bodyRatio >= 0.3 || consecutiveOutside >= 1);

          if (sweptAboveAndReclaimed) {
            sweeps++;
            rejections++;
            sweepTimes.push(c.time);
            rejectionTimes.push(c.time);
            lastReactionType = 'Sweep & Reclaim';
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close < lower) {
            rejections++;
            rejectionTimes.push(c.time);
            const upperWick = c.high - Math.max(c.open, c.close);
            lastReactionType =
              flippedAtTime !== null
                ? 'Flip Retest'
                : upperWick >= body * 1.1
                  ? 'Pin Rejection'
                  : 'Absorption';
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (strongBreakAbove) {
            breakouts++;
            breakoutTimes.push(c.time);
            rollingRole = 'support';
            flippedAtTime = c.time;
            lastReactionType = 'Impulsive Break';
            consecutiveOutside = 0;
          } else if (c.close > upper) {
            consecutiveOutside++;
          } else {
            consecutiveOutside = 0;
          }
        }

        // Measure 4-bar forward reaction bounce excursion in ATR
        if (lastReactionType !== 'Impulsive Break') {
          let maxBounce = 0;
          for (let k = i + 1; k <= Math.min(candles.length - 1, i + 4); k++) {
            const exc =
              rollingRole === 'support'
                ? candles[k].high - upper
                : lower - candles[k].low;
            if (exc > maxBounce) maxBounce = exc;
          }
          if (maxBounce > 0) reactionExcursionsAtr.push(maxBounce / safeAtr);
        }
      } else {
        // Displacement cross without bar overlap (gap / huge impulse)
        if (rollingRole === 'support' && c.close < lower - safeAtr * 0.22 && c.open >= lower) {
          breakouts++;
          breakoutTimes.push(c.time);
          rollingRole = 'resistance';
          flippedAtTime = c.time;
          lastReactionType = 'Impulsive Break';
          consecutiveOutside = 0;
        } else if (rollingRole === 'resistance' && c.close > upper + safeAtr * 0.22 && c.open <= upper) {
          breakouts++;
          breakoutTimes.push(c.time);
          rollingRole = 'support';
          flippedAtTime = c.time;
          lastReactionType = 'Impulsive Break';
          consecutiveOutside = 0;
        }
      }
    }

    const kind: 'support' | 'resistance' = currentPrice >= midpoint ? 'support' : 'resistance';
    const proximal = kind === 'support' ? upper : lower;
    const distal = kind === 'support' ? lower : upper;
    const invalidationPrice =
      kind === 'support' ? distal - safeAtr * 0.25 : distal + safeAtr * 0.25;

    const isFlip = flippedAtTime !== null && kind === rollingRole && kind !== originalKind;
    const flipDirection = isFlip
      ? originalKind === 'support'
        ? 'S_TO_R'
        : 'R_TO_S'
      : null;

    const distAbs =
      currentPrice > upper ? currentPrice - upper : currentPrice < lower ? lower - currentPrice : 0;
    const distancePercent = Number(((distAbs / safePrice) * 100).toFixed(3));
    const distanceAtr = Number((distAbs / safeAtr).toFixed(2));
    const lastClosed = candles[candles.length - 1];

    const holdRatePercent =
      rejections + breakouts > 0
        ? Math.round((rejections / (rejections + breakouts)) * 100)
        : 100;

    const isRepeatedlyBroken =
      (breakouts >= 4 && rejections === 0) ||
      (breakouts >= 3 && holdRatePercent < 35 && (!isFlip || postFlipRetests === 0));

    let status: AdvancedSRRoleStatus = 'Active';
    if (isRepeatedlyBroken) {
      status = 'Invalidated';
    } else if (lastClosed && lastClosed.low <= upper && lastClosed.high >= lower) {
      if (
        (kind === 'support' && lastClosed.low < lower && lastClosed.close > lower) ||
        (kind === 'resistance' && lastClosed.high > upper && lastClosed.close < upper)
      ) {
        status = 'Swept & Reclaimed';
      } else if (
        (kind === 'support' && lastClosed.close > upper) ||
        (kind === 'resistance' && lastClosed.close < lower)
      ) {
        status = 'Rejected';
      } else if (
        (kind === 'support' && lastClosed.close < lower - safeAtr * 0.2) ||
        (kind === 'resistance' && lastClosed.close > upper + safeAtr * 0.2)
      ) {
        status = 'Broken';
      } else {
        status = 'Touched';
      }
    } else if (isFlip && (postFlipRetests > 0 || distAbs <= nearTol)) {
      status = distAbs <= nearTol ? 'Retesting' : 'Flip Confirmed';
    } else if (distAbs <= nearTol) {
      status = 'Near';
    } else if (distAbs <= approachTol) {
      status = 'Approaching';
    }

    const volumeBacked =
      uniqueSources.includes('Volume POC') ||
      uniqueSources.includes('High-Vol Node') ||
      uniqueSources.includes('Naked POC') ||
      uniqueSources.includes('Prior Day VA') ||
      (volumeProfile.poc >= lower && volumeProfile.poc <= upper);

    const matchingRound = roundNumbers.find((r) => r.price >= lower && r.price <= upper);
    if (matchingRound && !uniqueSources.includes('Round Number')) {
      uniqueSources.push('Round Number');
    }

    // Freshness & Liquidity Exhaustion Logic
    const freshness: SRZoneFreshness =
      touches === 0
        ? 'Fresh'
        : touches === 1
          ? '1st Retest'
          : touches <= 3
            ? 'Tested'
            : 'Exhausted';

    const freshnessBonus =
      freshness === 'Fresh' ? 6 : freshness === '1st Retest' ? 5 : freshness === 'Exhausted' ? -10 : 1;

    const avgReactionAtr =
      reactionExcursionsAtr.length > 0
        ? Number(
            (
              reactionExcursionsAtr.reduce((s, v) => s + v, 0) / reactionExcursionsAtr.length
            ).toFixed(2)
          )
        : 0;

    const rawStrength =
      Math.min(28, totalWeight * 0.28) +
      Math.min(18, uniqueSources.length * 4.5) +
      Math.min(14, Math.max(0, uniqueTfs.length - 1) * 7) +
      Math.min(12, rejections * 4) +
      Math.min(10, sweeps * 5) +
      freshnessBonus +
      (isFlip && postFlipRetests > 0 ? 8 : isFlip ? 4 : 0) +
      (volumeBacked ? 6 : 0) +
      Math.min(8, avgReactionAtr * 3) -
      Math.max(0, breakouts - 1) * 7 -
      (rejections + breakouts >= 2 && holdRatePercent < 50 ? 10 : 0);

    const strengthScore = Math.max(20, Math.min(100, Math.round(rawStrength)));
    const tier: SRZoneTier =
      strengthScore >= 82 ? 'S' : strengthScore >= 68 ? 'A' : strengthScore >= 52 ? 'B' : 'C';

    const priorityOrder: SRConfluenceSource[] = [
      'HTF 1M',
      'HTF 1W',
      'HTF 1D',
      'HTF 4H',
      'Naked POC',
      'Volume POC',
      'PMH/PML',
      'PWH/PWL',
      'PDH/PDL',
      'Order Block',
      'Supply/Demand',
      'FVG Imbalance',
      'HTF 1H',
      'Golden Pocket',
      'Prior Day VA',
      'Liquidity Pool',
      'High-Vol Node',
      'Session High/Low',
      'AVWAP',
      'Pivot',
      'Daily/Weekly Open',
      'Round Number',
      'Session H/L',
      'LTF Swing',
    ];
    uniqueSources.sort((a, b) => priorityOrder.indexOf(a) - priorityOrder.indexOf(b));

    const isSessionLeadLabel = (lbl: string) =>
      /^(Asian|London|New York)\s+(High|Low)$/i.test(lbl.trim());
    const preferredLead =
      group.find((g) => g.source !== 'LTF Swing' && !isSessionLeadLabel(g.label)) ??
      group.find((g) => g.source !== 'LTF Swing') ??
      group[0];
    const sessionLead = group.find((g) => isSessionLeadLabel(g.label));
    const leadCandidate = sessionLead && preferredLead.source === 'LTF Swing' ? sessionLead : preferredLead;
    const baseName = isFlip
      ? `${flipDirection === 'R_TO_S' ? 'R→S Flip' : 'S→R Flip'} · ${leadCandidate.label}`
      : leadCandidate.label;

    const priceUnit = Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, safePrice))) - 3);
    const stableStep = Math.max(1e-5, priceUnit * 5);
    const stableBucket = Math.round(midpoint / stableStep);

    zones.push({
      id: `${symbol}:${timeframe}:advsr:${stableBucket}`,
      symbol,
      timeframe,
      kind,
      originalKind,
      isFlip,
      flipDirection,
      flippedAtTime,
      label: uniqueSources.length > 1 ? `${baseName} (+${uniqueSources.length - 1})` : baseName,
      upper,
      lower,
      midpoint,
      proximal,
      distal,
      invalidationPrice,
      strengthScore,
      tier,
      freshness,
      avgReactionAtr,
      holdRatePercent,
      lastReactionType,
      volumeBacked,
      mtfCount: uniqueTfs.length,
      timeframes: uniqueTfs,
      confluenceSources: uniqueSources,
      touches,
      rejections,
      breakouts,
      sweeps,
      touchTimes: touchTimes.slice(-20),
      rejectionTimes: rejectionTimes.slice(-20),
      breakoutTimes: breakoutTimes.slice(-10),
      sweepTimes: sweepTimes.slice(-10),
      firstDetection,
      lastTest,
      distancePercent,
      distanceAtr,
      status,
    });
  }

  // Prefer higher quality & active zones with strict [lower, upper] interval non-overlap and midpoint separation
  zones.sort(
    (a, b) =>
      (b.status === 'Invalidated' ? 0 : 1) - (a.status === 'Invalidated' ? 0 : 1) ||
      (b.isFlip ? 1 : 0) - (a.isFlip ? 1 : 0) ||
      b.strengthScore - a.strengthScore ||
      a.distanceAtr - b.distanceAtr
  );
  const separatedZones: AdvancedSRZone[] = [];
  const minAnyDist = Math.max(safePrice * 0.0015, safeAtr * 0.85);
  const minSameKindDist = Math.max(safePrice * 0.0022, safeAtr * 1.15);
  const minEdgeGap = Math.max(safePrice * 0.0003, safeAtr * 0.12);
  const usedSessionBaseAnchors = new Set<string>();
  const extractSessionAnchor = (label: string): string | null => {
    const m = label.match(/(Asian|London|New York)\s+(High|Low)/i);
    return m ? `${m[1].toLowerCase()}:${m[2].toLowerCase()}` : null;
  };
  for (const z of zones) {
    const tooClose = separatedZones.some((kept) => {
      const intervalsOverlap = !(z.lower > kept.upper + minEdgeGap || z.upper < kept.lower - minEdgeGap);
      if (intervalsOverlap) return true;
      const dist = Math.abs(kept.midpoint - z.midpoint);
      if (dist < minAnyDist) return true;
      if (kept.kind === z.kind && !kept.isFlip && !z.isFlip && dist < minSameKindDist) return true;
      return false;
    });
    if (tooClose) continue;
    const sessKey = extractSessionAnchor(z.label);
    if (sessKey && usedSessionBaseAnchors.has(sessKey)) {
      continue;
    }
    if (sessKey) usedSessionBaseAnchors.add(sessKey);
    separatedZones.push(z);
  }

  // Balance top clear Supports below price and top clear Resistances above price
  const scoreRank = (z: AdvancedSRZone) =>
    z.strengthScore + (z.isFlip ? 10 : 0) + (z.distanceAtr <= 4 ? 8 : 0) - Math.min(18, z.distanceAtr * 1.2);

  const balancedSupports = separatedZones
    .filter((z) => z.kind === 'support' && z.status !== 'Invalidated')
    .sort((a, b) => scoreRank(b) - scoreRank(a))
    .slice(0, 7);
  const balancedResistances = separatedZones
    .filter((z) => z.kind === 'resistance' && z.status !== 'Invalidated')
    .sort((a, b) => scoreRank(b) - scoreRank(a))
    .slice(0, 7);

  const selectedIds = new Set<string>();
  const dedupedZones: AdvancedSRZone[] = [];
  for (const z of [...balancedSupports, ...balancedResistances]) {
    if (!selectedIds.has(z.id)) {
      selectedIds.add(z.id);
      dedupedZones.push(z);
    }
  }

  dedupedZones.sort((a, b) => b.midpoint - a.midpoint);

  const activeSupports = dedupedZones
    .filter((z) => z.kind === 'support' && z.status !== 'Invalidated')
    .sort((a, b) => b.midpoint - a.midpoint);
  const activeResistances = dedupedZones
    .filter((z) => z.kind === 'resistance' && z.status !== 'Invalidated')
    .sort((a, b) => a.midpoint - b.midpoint);

  const nearestSupport = activeSupports[0] ?? null;
  const nearestResistance = activeResistances[0] ?? null;

  const roomToSupportPercent = nearestSupport
    ? Number((((currentPrice - nearestSupport.upper) / safePrice) * 100).toFixed(3))
    : null;
  const roomToResistancePercent = nearestResistance
    ? Number((((nearestResistance.lower - currentPrice) / safePrice) * 100).toFixed(3))
    : null;

  const rrRoomRatio =
    roomToResistancePercent !== null &&
    roomToSupportPercent !== null &&
    roomToSupportPercent > 0.02
      ? Number((roomToResistancePercent / roomToSupportPercent).toFixed(2))
      : null;

  let marketPosition: AdvancedSRReport['marketPosition'] = 'Mid-Range Equilibrium';
  if (
    nearestSupport &&
    (nearestSupport.status === 'Retesting' ||
      nearestSupport.status === 'Swept & Reclaimed' ||
      (nearestSupport.isFlip && nearestSupport.distanceAtr <= 0.7))
  ) {
    marketPosition = 'Breakout Retest';
  } else if (
    nearestResistance &&
    (nearestResistance.status === 'Retesting' ||
      nearestResistance.status === 'Swept & Reclaimed' ||
      (nearestResistance.isFlip && nearestResistance.distanceAtr <= 0.7))
  ) {
    marketPosition = 'Breakout Retest';
  } else if (nearestSupport && nearestSupport.distanceAtr <= 0.65) {
    marketPosition = 'Testing Support';
  } else if (nearestResistance && nearestResistance.distanceAtr <= 0.65) {
    marketPosition = 'Testing Resistance';
  } else if (
    roomToResistancePercent !== null &&
    roomToSupportPercent !== null &&
    roomToResistancePercent < roomToSupportPercent * 0.65
  ) {
    marketPosition = 'Upper Range';
  } else if (
    roomToResistancePercent !== null &&
    roomToSupportPercent !== null &&
    roomToSupportPercent < roomToResistancePercent * 0.65
  ) {
    marketPosition = 'Lower Range';
  }

  const laneTimeframes: Timeframe[] = getAdaptiveMtfLaneTimeframes(timeframe);
  const mtfLanes: MtfSRLane[] = laneTimeframes.map((tf) => {
    const snap = mtfSnapshots.find((m) => m.timeframe === tf)?.snapshot ?? null;
    if (!snap || snap.candles.length === 0) {
      return {
        timeframe: tf,
        available: false,
        trend: 'consolidation',
        nearestSupport: null,
        nearestResistance: null,
        supportStrength: null,
        resistanceStrength: null,
        gapPercent: null,
      };
    }
    const sup = snap.supportResistance
      .filter((s) => s.kind === 'support' && s.midpoint <= currentPrice * 1.002)
      .sort((a, b) => b.midpoint - a.midpoint)[0];
    const res = snap.supportResistance
      .filter((s) => s.kind === 'resistance' && s.midpoint >= currentPrice * 0.998)
      .sort((a, b) => a.midpoint - b.midpoint)[0];
    const gapPercent =
      sup && res
        ? Number((((res.midpoint - sup.midpoint) / safePrice) * 100).toFixed(2))
        : null;
    return {
      timeframe: tf,
      available: true,
      trend: snap.marketStructure.trend,
      nearestSupport: sup ? sup.midpoint : null,
      nearestResistance: res ? res.midpoint : null,
      supportStrength: sup ? sup.strengthScore : null,
      resistanceStrength: res ? res.strengthScore : null,
      gapPercent,
    };
  });

  const breakoutRetest = evaluateBreakoutRetestSystem({
    symbol,
    timeframe,
    candles,
    atr: safeAtr,
    currentPrice,
    zones: dedupedZones,
    trendlines: activeSnapshot.trendlines,
    marketStructure: activeSnapshot.marketStructure,
    candlestickPatterns: activeSnapshot.candlestickPatterns,
    mtfLanes,
    config: smartAlertConfig,
  });

  const resolvedDailyCandles =
    backtestDailyCandles && backtestDailyCandles.length > 0
      ? backtestDailyCandles
      : dailyCandles.length > 0
        ? dailyCandles
        : timeframe === '1D'
          ? candles
          : mtfSnapshots.find((m) => m.timeframe === '1D')?.snapshot?.candles ?? [];

  const causalBacktestCandles =
    backtestCandles && backtestCandles.length > candles.length ? backtestCandles : candles;

  const causalBacktestMtf =
    backtestMtfCandles && backtestMtfCandles.length > 0
      ? backtestMtfCandles
      : mtfSnapshots
          .filter((m) => m.snapshot && m.snapshot.candles.length > 0)
          .map((m) => ({
            timeframe: m.timeframe,
            candles: m.snapshot!.candles,
          }));

  const causalBacktest = includeCausalBacktest
    ? runCausalSRBacktest({
        symbol,
        timeframe,
        candles: causalBacktestCandles,
        dailyCandles: resolvedDailyCandles,
        mtfCandles: causalBacktestMtf,
        config: smartAlertConfig,
        maxRecords: 80,
      })
    : null;

  return {
    symbol,
    timeframe,
    currentPrice,
    atr: safeAtr,
    marketPosition,
    nearestSupport,
    nearestResistance,
    roomToSupportPercent,
    roomToResistancePercent,
    rrRoomRatio,
    zones: dedupedZones,
    volumeProfile,
    dynamicSeries,
    dynamicSummaries,
    pivots,
    roundNumbers,
    fibLevels,
    sessionLevels,
    dealingRange: activeSnapshot.dealingRange,
    mtfLanes,
    candles,
    trendlines: activeSnapshot.trendlines,
    liquidityPools: activeSnapshot.liquidityPools,
    orderBlocks: activeSnapshot.orderBlocks,
    supplyDemand: activeSnapshot.supplyDemand,
    fairValueGaps: activeSnapshot.fairValueGaps,
    sessionAnchors,
    marketStructure: activeSnapshot.marketStructure,
    breakoutRetestMarkers: breakoutRetest.markers,
    trendlineConfluences: breakoutRetest.trendlineConfluences,
    smartSetups: breakoutRetest.setups,
    marketContext: breakoutRetest.marketContext,
    historicalSignals: causalBacktest ? causalBacktest.signals : [],
    historicalAccuracy: causalBacktest ? causalBacktest.accuracy : computeSRAccuracyStats([]),
    generatedAt: Date.now(),
  };
}
