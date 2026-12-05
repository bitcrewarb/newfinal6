import { TIMEFRAME_SECONDS, DEFAULT_SMART_ALERT_CONFIG, DEFAULT_TECHNICAL_SETTINGS } from '../../shared/constants/index.ts';
import type {
  AdvancedSRZone,
  Candle,
  InstrumentSymbol,
  SRAccuracyStats,
  SRConfluenceSource,
  SRSignalHistoryRecord,
  SRZoneFreshness,
  SRZoneTier,
  SignalDirection,
  SmartAlertConfig,
  SmartTradeSetupAlert,
  TechnicalSettings,
  Timeframe,
} from '../../shared/types/index.ts';
import {
  buildSRSignalRecordFromSetup,
  computeSRAccuracyStats,
  gradeSRSignalAgainstCandles,
  isStrictAPlusSRSetup,
} from './history.ts';
import {
  computeCausalRegimeSeriesSafe,
  computeCausalStructureTrendSeries,
  isCostRatioAcceptable,
  isRegimeCompatibleForSR,
} from './edge-filters.ts';

export interface CausalSRBacktestInput {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  candles: Candle[];
  dailyCandles?: Candle[];
  mtfCandles?: Array<{ timeframe: Timeframe; candles: Candle[] }>;
  settings?: TechnicalSettings;
  config?: SmartAlertConfig;
  aPlusOnly?: boolean;
  maxRecords?: number;
}

export interface CausalSRBacktestResult {
  signals: SRSignalHistoryRecord[];
  strictAPlusSignals: SRSignalHistoryRecord[];
  accuracy: SRAccuracyStats;
  strictAPlusAccuracy: SRAccuracyStats;
  barsEvaluated: number;
  warmupBars: number;
}

interface RawCausalCandidate {
  price: number;
  upper?: number;
  lower?: number;
  time: number;
  timeframe: Timeframe;
  source: SRConfluenceSource;
  label: string;
  weight: number;
}

interface PrecomputedCausalSwing {
  price: number;
  candleTime: number;
  confirmTime: number;
  kind: 'high' | 'low';
  scope: 'external' | 'internal';
}

function roundPrice(value: number, referencePrice: number): number {
  if (!Number.isFinite(value)) return referencePrice;
  const abs = Math.abs(referencePrice);
  const decimals = abs >= 1000 ? 2 : abs >= 10 ? 2 : 4;
  return Number(value.toFixed(decimals));
}

function getUtcDayKey(epochSec: number): string {
  return new Date(epochSec * 1000).toISOString().slice(0, 10);
}

function getUtcWeekStartSec(epochSec: number): number {
  const d = new Date(epochSec * 1000);
  const diffToMon = (d.getUTCDay() + 6) % 7;
  return Math.floor(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon) / 1000
  );
}

function getUtcMonthStartSec(epochSec: number): number {
  const d = new Date(epochSec * 1000);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000);
}

/**
 * Strictly causal swing detector:
 * A swing at index `i` is confirmed at `i + confirmRight` checking ONLY
 * `[i - left .. i - 1]` and `[i + 1 .. i + confirmRight]`, so future bars
 * after `i + confirmRight` can never retroactively alter or erase the swing.
 */
function precomputeCausalSwings(
  candles: Candle[],
  leftExt: number,
  confirmRight: number
): PrecomputedCausalSwing[] {
  const out: PrecomputedCausalSwing[] = [];
  if (candles.length < leftExt + confirmRight + 2) return out;

  const scan = (left: number, right: number, scope: 'external' | 'internal') => {
    for (let i = left; i < candles.length - right; i++) {
      const cand = candles[i];
      let isHigh = true;
      let isLow = true;
      for (let j = i - left; j < i; j++) {
        if (candles[j].high >= cand.high) isHigh = false;
        if (candles[j].low <= cand.low) isLow = false;
        if (!isHigh && !isLow) break;
      }
      if (!isHigh && !isLow) continue;
      for (let j = i + 1; j <= i + right; j++) {
        if (candles[j].high > cand.high) isHigh = false;
        if (candles[j].low < cand.low) isLow = false;
        if (!isHigh && !isLow) break;
      }
      if (!isHigh && !isLow) continue;
      const confirmTime = candles[i + right].time;
      if (isHigh) {
        out.push({
          price: cand.high,
          candleTime: cand.time,
          confirmTime,
          kind: 'high',
          scope,
        });
      }
      if (isLow) {
        out.push({
          price: cand.low,
          candleTime: cand.time,
          confirmTime,
          kind: 'low',
          scope,
        });
      }
    }
  };

  scan(leftExt, confirmRight, 'external');
  const intLeft = Math.max(2, Math.floor(leftExt / 2));
  if (intLeft < leftExt) {
    scan(intLeft, Math.max(1, Math.min(confirmRight, intLeft)), 'internal');
  }
  return out.sort((a, b) => a.confirmTime - b.confirmTime);
}

function computeCausalAtrSeries(candles: Candle[], period = 14): number[] {
  const out = new Array<number>(candles.length);
  if (candles.length === 0) return out;
  const trs = new Array<number>(candles.length);
  trs[0] = Math.max(1e-8, candles[0].high - candles[0].low);
  for (let i = 1; i < candles.length; i++) {
    const prevClose = candles[i - 1].close;
    trs[i] = Math.max(
      1e-8,
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - prevClose),
      Math.abs(candles[i].low - prevClose)
    );
  }
  let rollingSum = 0;
  for (let i = 0; i < candles.length; i++) {
    rollingSum += trs[i];
    if (i >= period) {
      rollingSum -= trs[i - period];
    }
    const denom = Math.min(period, i + 1);
    out[i] = Math.max(candles[i].close * 0.0005, rollingSum / denom);
  }
  return out;
}

function getAdaptiveCausalLanes(tf: Timeframe): Timeframe[] {
  if (tf === '1m' || tf === '3m' || tf === '5m') return ['5m', '15m', '1H', '4H'];
  if (tf === '15m' || tf === '30m' || tf === '1H' || tf === '2H') return ['15m', '1H', '4H', '1D'];
  if (tf === '4H' || tf === '6H' || tf === '12H' || tf === '1D') return ['1H', '4H', '1D', '1W'];
  return ['4H', '1D', '1W', '1M'];
}

function laneWeight(tf: Timeframe): number {
  if (tf === '1M') return 3.5;
  if (tf === '1W') return 3;
  if (tf === '1D') return 2.5;
  if (tf === '4H') return 2;
  if (tf === '1H') return 1.25;
  return 0.75;
}

function htfSourceForTf(tf: Timeframe): SRConfluenceSource | null {
  if (tf === '1H') return 'HTF 1H';
  if (tf === '4H') return 'HTF 4H';
  if (tf === '1D') return 'HTF 1D';
  if (tf === '1W') return 'HTF 1W';
  if (tf === '1M') return 'HTF 1M';
  return null;
}

function roundStepForInstrument(
  symbol: InstrumentSymbol,
  price: number,
  timeframe: Timeframe
): number {
  const isScalp = timeframe === '1m' || timeframe === '3m' || timeframe === '5m';
  const isIntraday = timeframe === '15m' || timeframe === '30m' || timeframe === '1H' || timeframe === '2H';
  switch (symbol) {
    case 'XAUUSD':
      if (isScalp) return price > 2000 ? 10 : 5;
      if (isIntraday) return price > 2000 ? 25 : 20;
      return 50;
    case 'XAGUSD':
      if (isScalp) return 0.5;
      if (isIntraday) return 1;
      return 2;
    case 'BTCUSDT':
      if (isScalp) return price > 50000 ? 500 : 250;
      if (isIntraday) return price > 50000 ? 1000 : 500;
      return price > 50000 ? 2500 : 1000;
    case 'ETHUSDT':
      if (isScalp) return price > 2000 ? 25 : 20;
      if (isIntraday) return price > 2000 ? 50 : 25;
      return price > 2000 ? 100 : 50;
    default:
      return Math.max(1, Number((price * (isScalp ? 0.005 : 0.01)).toPrecision(1)));
  }
}

function computeCausalProfileSlice(
  windowCandles: Candle[],
  binCount = 32
): { poc: number; vah: number; val: number; hvnLevels: number[] } {
  if (windowCandles.length === 0) return { poc: 0, vah: 0, val: 0, hvnLevels: [] };
  let minLow = Infinity;
  let maxHigh = -Infinity;
  for (const c of windowCandles) {
    if (c.low < minLow) minLow = c.low;
    if (c.high > maxHigh) maxHigh = c.high;
  }
  if (!Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow) {
    const p = windowCandles[windowCandles.length - 1]?.close ?? 0;
    return { poc: p, vah: p, val: p, hvnLevels: [] };
  }
  const step = (maxHigh - minLow) / binCount;
  const vols = new Float64Array(binCount);
  let totalVol = 0;

  for (const c of windowCandles) {
    const rawVol = c.volume > 0 ? c.volume : Math.max(1, (c.high - c.low) * 100);
    const bodyLow = Math.min(c.open, c.close);
    const bodyHigh = Math.max(c.open, c.close);
    const bStart = Math.max(0, Math.min(binCount - 1, Math.floor((bodyLow - minLow) / step)));
    const bEnd = Math.max(0, Math.min(binCount - 1, Math.floor((bodyHigh - minLow) / step)));
    const wStart = Math.max(0, Math.min(binCount - 1, Math.floor((c.low - minLow) / step)));
    const wEnd = Math.max(0, Math.min(binCount - 1, Math.floor((c.high - minLow) / step)));
    const bodySlice = (rawVol * 0.7) / Math.max(1, bEnd - bStart + 1);
    const wickSlice = (rawVol * 0.3) / Math.max(1, wEnd - wStart + 1);
    for (let b = wStart; b <= wEnd; b++) vols[b] += wickSlice;
    for (let b = bStart; b <= bEnd; b++) vols[b] += bodySlice;
    totalVol += rawVol;
  }

  let pocIdx = 0;
  for (let i = 1; i < binCount; i++) {
    if (vols[i] > vols[pocIdx]) pocIdx = i;
  }
  const targetArea = totalVol * 0.7;
  let area = vols[pocIdx];
  let lo = pocIdx;
  let hi = pocIdx;
  while (area < targetArea && (lo > 0 || hi < binCount - 1)) {
    const pv = lo > 0 ? vols[lo - 1] : -1;
    const nv = hi < binCount - 1 ? vols[hi + 1] : -1;
    if (nv >= pv && hi < binCount - 1) {
      hi++;
      area += vols[hi];
    } else if (lo > 0) {
      lo--;
      area += vols[lo];
    } else {
      break;
    }
  }

  const avgBin = totalVol / binCount;
  const hvnLevels: number[] = [];
  for (let i = 1; i < binCount - 1; i++) {
    if (i === pocIdx) continue;
    if (vols[i] >= avgBin * 1.35 && vols[i] >= vols[i - 1] && vols[i] >= vols[i + 1]) {
      hvnLevels.push(minLow + (i + 0.5) * step);
    }
  }

  return {
    poc: minLow + (pocIdx + 0.5) * step,
    vah: minLow + (hi + 1) * step,
    val: minLow + lo * step,
    hvnLevels,
  };
}

interface CompletedDaySummary {
  dayKey: string;
  startSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
  poc: number;
  vah: number;
  val: number;
}

function buildCausalSRZonesAtBar(params: {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  closedCandles: Candle[];
  barIdx: number;
  atr: number;
  activeSwings: PrecomputedCausalSwing[];
  htfSwings: Array<{ timeframe: Timeframe; tfSec: number; swings: PrecomputedCausalSwing[] }>;
  completedDays: CompletedDaySummary[];
  currentDayOpen: number | null;
  currentDayOpenTime: number | null;
  currentWeekOpen: number | null;
  currentWeekOpenTime: number | null;
}): AdvancedSRZone[] {
  const {
    symbol,
    timeframe,
    closedCandles,
    barIdx,
    atr,
    activeSwings,
    htfSwings,
    completedDays,
    currentDayOpen,
    currentDayOpenTime,
    currentWeekOpen,
    currentWeekOpenTime,
  } = params;

  const currentBar = closedCandles[barIdx];
  const currentPrice = currentBar.close;
  const currentTime = currentBar.time;
  const safePrice = Math.max(1e-8, currentPrice);
  const safeAtr = Math.max(safePrice * 0.0005, atr);
  const barSec = TIMEFRAME_SECONDS[timeframe] ?? 900;
  const firstTime = closedCandles[0].time;

  const candidates: RawCausalCandidate[] = [];

  // 1. Causal confirmed active-TF swings up to currentTime
  for (let i = activeSwings.length - 1; i >= 0; i--) {
    const sw = activeSwings[i];
    if (sw.confirmTime > currentTime) continue;
    candidates.push({
      price: sw.price,
      time: sw.candleTime,
      timeframe,
      source: 'LTF Swing',
      label: sw.scope === 'external' ? 'Major Swing' : 'Swing',
      weight: sw.scope === 'external' ? 24 : 13,
    });
    if (candidates.length >= 36) break;
  }

  // 2. Causal confirmed HTF swings whose confirming candle closed <= currentTime + barSec
  for (const htf of htfSwings) {
    if (htf.timeframe === timeframe) continue;
    const htfSource = htfSourceForTf(htf.timeframe) ?? 'LTF Swing';
    const w =
      htf.timeframe === '1D'
        ? 34
        : htf.timeframe === '4H'
          ? 28
          : htf.timeframe === '1H'
            ? 23
            : 15;
    let added = 0;
    for (let i = htf.swings.length - 1; i >= 0; i--) {
      const sw = htf.swings[i];
      if (sw.confirmTime + htf.tfSec > currentTime + barSec) continue;
      candidates.push({
        price: sw.price,
        time: Math.max(firstTime, sw.candleTime),
        timeframe: htf.timeframe,
        source: htfSource,
        label: `${htf.timeframe} ${sw.scope === 'external' ? 'Major Swing' : 'Swing'}`,
        weight: sw.scope === 'external' ? w : Math.round(w * 0.65),
      });
      added++;
      if (added >= 16) break;
    }
  }

  // 3. Causal Completed Daily / Weekly / Monthly Anchors & Pivots (strictly BEFORE current UTC day)
  if (completedDays.length >= 1) {
    const prevDay = completedDays[completedDays.length - 1];
    candidates.push(
      { price: prevDay.high, time: prevDay.startSec, timeframe: '1D', source: 'PDH/PDL', label: 'PDH', weight: 28 },
      { price: prevDay.low, time: prevDay.startSec, timeframe: '1D', source: 'PDH/PDL', label: 'PDL', weight: 28 }
    );
    const pp = (prevDay.high + prevDay.low + prevDay.close) / 3;
    candidates.push(
      { price: pp, time: prevDay.startSec, timeframe: '1D', source: 'Pivot', label: 'Daily Pivot', weight: 20 },
      { price: 2 * pp - prevDay.low, time: prevDay.startSec, timeframe: '1D', source: 'Pivot', label: 'Pivot R1', weight: 18 },
      { price: 2 * pp - prevDay.high, time: prevDay.startSec, timeframe: '1D', source: 'Pivot', label: 'Pivot S1', weight: 18 }
    );

    if (prevDay.poc > 0) {
      candidates.push(
        { price: prevDay.poc, time: prevDay.startSec, timeframe: '1D', source: 'Prior Day VA', label: 'Prior Day POC', weight: 24 },
        { price: prevDay.vah, time: prevDay.startSec, timeframe: '1D', source: 'Prior Day VA', label: 'Prior Day VAH', weight: 18 },
        { price: prevDay.val, time: prevDay.startSec, timeframe: '1D', source: 'Prior Day VA', label: 'Prior Day VAL', weight: 18 }
      );
    }

    // Causal Naked POCs: completed prior days whose POC was NEVER touched in subsequent bars up to barIdx
    let npocCount = 0;
    for (let d = completedDays.length - 2; d >= 0 && npocCount < 3; d--) {
      const candDay = completedDays[d];
      if (!(candDay.poc > 0)) continue;
      const nextDayStart = completedDays[d + 1].startSec;
      let touched = false;
      for (let k = barIdx; k >= 0; k--) {
        const b = closedCandles[k];
        if (b.time < nextDayStart) break;
        if (b.low <= candDay.poc && b.high >= candDay.poc) {
          touched = true;
          break;
        }
      }
      if (!touched) {
        candidates.push({
          price: candDay.poc,
          time: candDay.startSec,
          timeframe: '1D',
          source: 'Naked POC',
          label: 'Naked POC (nPOC)',
          weight: 30,
        });
        npocCount++;
      }
    }

    const thisWeekStart = getUtcWeekStartSec(currentTime);
    const prevWeekStart = thisWeekStart - 7 * 86400;
    const prevWeekDays = completedDays.filter(
      (d) => d.startSec >= prevWeekStart && d.startSec < thisWeekStart
    );
    if (prevWeekDays.length > 0) {
      const pwh = Math.max(...prevWeekDays.map((d) => d.high));
      const pwl = Math.min(...prevWeekDays.map((d) => d.low));
      candidates.push(
        { price: pwh, time: prevWeekStart, timeframe: '1W', source: 'PWH/PWL', label: 'PWH', weight: 32 },
        { price: pwl, time: prevWeekStart, timeframe: '1W', source: 'PWH/PWL', label: 'PWL', weight: 32 }
      );
    }

    const thisMonthStart = getUtcMonthStartSec(currentTime);
    const dObj = new Date(currentTime * 1000);
    const prevMonthStart = Math.floor(Date.UTC(dObj.getUTCFullYear(), dObj.getUTCMonth() - 1, 1) / 1000);
    const prevMonthDays = completedDays.filter(
      (d) => d.startSec >= prevMonthStart && d.startSec < thisMonthStart
    );
    if (prevMonthDays.length > 0) {
      const pmh = Math.max(...prevMonthDays.map((d) => d.high));
      const pml = Math.min(...prevMonthDays.map((d) => d.low));
      candidates.push(
        { price: pmh, time: prevMonthStart, timeframe: '1M', source: 'PMH/PML', label: 'PMH', weight: 34 },
        { price: pml, time: prevMonthStart, timeframe: '1M', source: 'PMH/PML', label: 'PML', weight: 34 }
      );
    }
  }

  if (currentDayOpen !== null && currentDayOpenTime !== null) {
    candidates.push({
      price: currentDayOpen,
      time: Math.max(firstTime, currentDayOpenTime),
      timeframe: '1D',
      source: 'Daily/Weekly Open',
      label: 'Daily Open',
      weight: 19,
    });
  }
  if (currentWeekOpen !== null && currentWeekOpenTime !== null) {
    candidates.push({
      price: currentWeekOpen,
      time: Math.max(firstTime, currentWeekOpenTime),
      timeframe: '1W',
      source: 'Daily/Weekly Open',
      label: 'Weekly Open',
      weight: 21,
    });
  }

  // 4. Causal Rolling Volume Profile strictly up to barIdx
  const vpLookback = barSec <= 300 ? 360 : 200;
  const vpStartIdx = Math.max(0, barIdx - vpLookback + 1);
  const vpWindow = closedCandles.slice(vpStartIdx, barIdx + 1);
  const vpStartTime = closedCandles[vpStartIdx].time;
  const vp = computeCausalProfileSlice(vpWindow, 36);
  if (vp.poc > 0) {
    candidates.push({
      price: vp.poc,
      time: vpStartTime,
      timeframe,
      source: 'Volume POC',
      label: 'Volume POC',
      weight: 28,
    });
  }
  for (const hvn of vp.hvnLevels) {
    candidates.push({
      price: hvn,
      time: vpStartTime,
      timeframe,
      source: 'High-Vol Node',
      label: 'High-Vol Node',
      weight: 18,
    });
  }

  // 5. Causal Round Numbers near currentPrice
  const stepSize = roundStepForInstrument(symbol, currentPrice, timeframe);
  const rnBase = Math.floor(currentPrice / stepSize) * stepSize;
  const rnPrices: number[] = [];
  for (let m = -2; m <= 3; m++) {
    const p = rnBase + m * stepSize;
    if (p > 0) rnPrices.push(p);
  }

  // Cluster candidates cleanly without look-ahead
  const clusterRadius = Math.max(safePrice * 0.001, safeAtr * 0.55);
  const sorted = [...candidates].sort((a, b) => b.weight - a.weight || a.price - b.price);
  const clusters: Array<{ seedPrice: number; items: RawCausalCandidate[] }> = [];
  for (const cand of sorted) {
    let best: { seedPrice: number; items: RawCausalCandidate[] } | null = null;
    let bestDist = Infinity;
    for (const cl of clusters) {
      const d = Math.abs(cand.price - cl.seedPrice);
      if (d <= clusterRadius && d < bestDist) {
        bestDist = d;
        best = cl;
      }
    }
    if (best) best.items.push(cand);
    else clusters.push({ seedPrice: cand.price, items: [cand] });
  }

  const maxZoneThickness = Math.max(safePrice * 0.0045, safeAtr * 0.95);
  const halfZoneMin = Math.max(safePrice * 0.0005, safeAtr * 0.18);
  const zones: AdvancedSRZone[] = [];

  const traceStartIdx = Math.max(0, barIdx - 180);

  for (const cl of clusters) {
    const group = cl.items;
    const totalWeight = group.reduce((s, c) => s + c.weight, 0);
    const uniqueSources = Array.from(new Set(group.map((g) => g.source)));
    const uniqueTfs = Array.from(new Set(group.map((g) => g.timeframe)));
    if (group.length === 1 && totalWeight < 20) continue;

    const midpoint = group.reduce((s, g) => s + g.price * g.weight, 0) / Math.max(1, totalWeight);
    let lower = Math.min(...group.map((g) => g.lower ?? g.price), midpoint - halfZoneMin);
    let upper = Math.max(...group.map((g) => g.upper ?? g.price), midpoint + halfZoneMin);
    if (upper - lower > maxZoneThickness) {
      lower = midpoint - maxZoneThickness / 2;
      upper = midpoint + maxZoneThickness / 2;
    }

    const firstDetection = Math.min(...group.map((g) => g.time));
    let touches = 0;
    let rejections = 0;
    let breakouts = 0;
    let sweeps = 0;
    let postFlipRetests = 0;
    let flippedAtTime: number | null = null;
    let consecutiveOutside = 0;

    let origIdx = traceStartIdx;
    while (origIdx < barIdx && closedCandles[origIdx].time < firstDetection) origIdx++;
    const originalKind: 'support' | 'resistance' =
      (closedCandles[origIdx]?.close ?? currentPrice) >= midpoint ? 'support' : 'resistance';
    let rollingRole: 'support' | 'resistance' = originalKind;

    for (let k = origIdx; k <= barIdx; k++) {
      const c = closedCandles[k];
      const rng = Math.max(1e-8, c.high - c.low);
      const bodyRatio = Math.abs(c.close - c.open) / rng;
      const overlaps = c.low <= upper && c.high >= lower;
      if (overlaps) {
        touches++;
        if (rollingRole === 'support') {
          if (c.low < lower - safeAtr * 0.05 && c.close > lower) {
            sweeps++;
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close > upper) {
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close < lower - safeAtr * 0.22 && (bodyRatio >= 0.3 || consecutiveOutside >= 1)) {
            breakouts++;
            rollingRole = 'resistance';
            flippedAtTime = c.time;
            consecutiveOutside = 0;
          } else if (c.close < lower) {
            consecutiveOutside++;
          } else {
            consecutiveOutside = 0;
          }
        } else {
          if (c.high > upper + safeAtr * 0.05 && c.close < upper) {
            sweeps++;
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close < lower) {
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close > upper + safeAtr * 0.22 && (bodyRatio >= 0.3 || consecutiveOutside >= 1)) {
            breakouts++;
            rollingRole = 'support';
            flippedAtTime = c.time;
            consecutiveOutside = 0;
          } else if (c.close > upper) {
            consecutiveOutside++;
          } else {
            consecutiveOutside = 0;
          }
        }
      } else {
        if (rollingRole === 'support' && c.close < lower - safeAtr * 0.22 && c.open >= lower) {
          breakouts++;
          rollingRole = 'resistance';
          flippedAtTime = c.time;
          consecutiveOutside = 0;
        } else if (rollingRole === 'resistance' && c.close > upper + safeAtr * 0.22 && c.open <= upper) {
          breakouts++;
          rollingRole = 'support';
          flippedAtTime = c.time;
          consecutiveOutside = 0;
        }
      }
    }

    const kind: 'support' | 'resistance' = currentPrice >= midpoint ? 'support' : 'resistance';
    const isFlip = flippedAtTime !== null && kind === rollingRole && kind !== originalKind;
    const flipDirection = isFlip ? (originalKind === 'support' ? 'S_TO_R' : 'R_TO_S') : null;
    const holdRatePercent =
      rejections + breakouts > 0 ? Math.round((rejections / (rejections + breakouts)) * 100) : 100;
    const isRepeatedlyBroken =
      (breakouts >= 4 && rejections === 0) ||
      (breakouts >= 3 && holdRatePercent < 35 && (!isFlip || postFlipRetests === 0));
    if (isRepeatedlyBroken) continue;

    const volumeBacked =
      uniqueSources.includes('Volume POC') ||
      uniqueSources.includes('High-Vol Node') ||
      uniqueSources.includes('Naked POC') ||
      uniqueSources.includes('Prior Day VA');
    if (rnPrices.some((rp) => rp >= lower && rp <= upper) && !uniqueSources.includes('Round Number')) {
      uniqueSources.push('Round Number');
    }

    const freshness: SRZoneFreshness =
      touches === 0 ? 'Fresh' : touches === 1 ? '1st Retest' : touches <= 3 ? 'Tested' : 'Exhausted';
    const freshnessBonus =
      freshness === 'Fresh' ? 6 : freshness === '1st Retest' ? 5 : freshness === 'Exhausted' ? -10 : 1;

    const rawStrength =
      Math.min(28, totalWeight * 0.28) +
      Math.min(18, uniqueSources.length * 4.5) +
      Math.min(14, Math.max(0, uniqueTfs.length - 1) * 7) +
      Math.min(12, rejections * 4) +
      Math.min(10, sweeps * 5) +
      freshnessBonus +
      (isFlip && postFlipRetests > 0 ? 8 : isFlip ? 4 : 0) +
      (volumeBacked ? 6 : 0) -
      Math.max(0, breakouts - 1) * 7 -
      (rejections + breakouts >= 2 && holdRatePercent < 50 ? 10 : 0);

    const strengthScore = Math.max(20, Math.min(100, Math.round(rawStrength)));
    const tier: SRZoneTier =
      strengthScore >= 82 ? 'S' : strengthScore >= 68 ? 'A' : strengthScore >= 52 ? 'B' : 'C';

    const distAbs =
      currentPrice > upper ? currentPrice - upper : currentPrice < lower ? lower - currentPrice : 0;
    const leadCandidate = group.find((g) => g.source !== 'LTF Swing') ?? group[0];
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
      proximal: kind === 'support' ? upper : lower,
      distal: kind === 'support' ? lower : upper,
      invalidationPrice: kind === 'support' ? lower - safeAtr * 0.25 : upper + safeAtr * 0.25,
      strengthScore,
      tier,
      freshness,
      avgReactionAtr: 0,
      holdRatePercent,
      lastReactionType: isFlip ? 'Flip Retest' : rejections > 0 ? 'Pin Rejection' : 'Untested',
      volumeBacked,
      mtfCount: uniqueTfs.length,
      timeframes: uniqueTfs,
      confluenceSources: uniqueSources,
      touches,
      rejections,
      breakouts,
      sweeps,
      touchTimes: [],
      rejectionTimes: [],
      breakoutTimes: [],
      sweepTimes: [],
      firstDetection,
      lastTest: null,
      distancePercent: Number(((distAbs / safePrice) * 100).toFixed(3)),
      distanceAtr: Number((distAbs / safeAtr).toFixed(2)),
      status: isFlip ? 'Flip Confirmed' : 'Active',
    });
  }

  zones.sort(
    (a, b) =>
      (b.isFlip ? 1 : 0) - (a.isFlip ? 1 : 0) ||
      b.strengthScore - a.strengthScore ||
      a.distanceAtr - b.distanceAtr
  );

  const separated: AdvancedSRZone[] = [];
  const minAnyDist = Math.max(safePrice * 0.0015, safeAtr * 0.85);
  const minSameKindDist = Math.max(safePrice * 0.0022, safeAtr * 1.15);
  const minEdgeGap = Math.max(safePrice * 0.0003, safeAtr * 0.12);
  for (const z of zones) {
    const tooClose = separated.some((kept) => {
      const intervalsOverlap = !(z.lower > kept.upper + minEdgeGap || z.upper < kept.lower - minEdgeGap);
      if (intervalsOverlap) return true;
      const dist = Math.abs(kept.midpoint - z.midpoint);
      if (dist < minAnyDist) return true;
      if (kept.kind === z.kind && !kept.isFlip && !z.isFlip && dist < minSameKindDist) return true;
      return false;
    });
    if (!tooClose) separated.push(z);
  }

  const scoreRank = (z: AdvancedSRZone) =>
    z.strengthScore + (z.isFlip ? 10 : 0) + (z.distanceAtr <= 4 ? 8 : 0) - Math.min(18, z.distanceAtr * 1.2);
  const sups = separated.filter((z) => z.kind === 'support').sort((a, b) => scoreRank(b) - scoreRank(a)).slice(0, 7);
  const ress = separated.filter((z) => z.kind === 'resistance').sort((a, b) => scoreRank(b) - scoreRank(a)).slice(0, 7);
  const seen = new Set<string>();
  const out: AdvancedSRZone[] = [];
  for (const z of [...sups, ...ress]) {
    if (!seen.has(z.id)) {
      seen.add(z.id);
      out.push(z);
    }
  }
  return out.sort((a, b) => b.midpoint - a.midpoint);
}

function getCandleConviction(bar: Candle, direction: SignalDirection) {
  const isBuy = direction === 'BUY';
  const range = Math.max(1e-8, bar.high - bar.low);
  const bodyRatio = Math.abs(bar.close - bar.open) / range;
  const closeLocation = isBuy ? (bar.close - bar.low) / range : (bar.high - bar.close) / range;
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const rejRatio = (isBuy ? lowerWick : upperWick) / range;
  const isPinWithStrongClose =
    closeLocation >= 0.58 &&
    ((rejRatio >= 0.45 && closeLocation >= 0.65) || (rejRatio >= 0.36 && bodyRatio >= 0.16));
  const hasStrongConviction = closeLocation >= 0.58 && (bodyRatio >= 0.32 || isPinWithStrongClose);
  return { bodyRatio, closeLocation, hasStrongConviction };
}

function findCausalPaPattern(
  candles: Candle[],
  barIdx: number,
  direction: SignalDirection
): { label: string; scoreBoost: number } | null {
  const bar = candles[barIdx];
  if (!bar) return null;
  const range = Math.max(1e-8, bar.high - bar.low);
  const body = Math.abs(bar.close - bar.open);
  const bodyRatio = body / range;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const prev = barIdx > 0 ? candles[barIdx - 1] : null;

  if (direction === 'BUY') {
    if (prev && prev.close < prev.open && bar.close > bar.open && bar.close >= prev.open && bar.open <= prev.close) {
      return { label: 'Bullish Engulfing Close', scoreBoost: 7 };
    }
    if (lowerWick / range >= 0.42 && bar.close >= bar.open - range * 0.1) {
      return { label: 'Bullish Pin Rejection', scoreBoost: 6 };
    }
    if (bar.close > bar.open && bodyRatio >= 0.65) {
      return { label: 'Bullish Displacement', scoreBoost: 5 };
    }
  } else {
    if (prev && prev.close > prev.open && bar.close < bar.open && bar.close <= prev.open && bar.open >= prev.close) {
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

function isLowEfficiencyChop(candles: Candle[], idx: number, volRatio: number | null): boolean {
  if (idx < 15) return false;
  const start = idx - 15;
  const netMove = Math.abs(candles[idx - 1].close - candles[start].close);
  let pathSum = 0;
  for (let k = start + 1; k <= idx - 1; k++) {
    pathSum += Math.abs(candles[k].close - candles[k - 1].close);
  }
  if (pathSum <= 1e-8) return false;
  return netMove / pathSum < 0.14 && volRatio !== null && volRatio < 1.05;
}

function computeCausalTargets(params: {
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
  const { direction, entryPrice, boundaryLow, boundaryHigh, retestWickExtreme, atr, zones, minRiskReward, referencePrice } = params;
  const safeAtr = Math.max(1e-8, atr);
  const isBuy = direction === 'BUY';

  const rawSl = isBuy
    ? Math.min(boundaryLow, retestWickExtreme) - safeAtr * 0.45
    : Math.max(boundaryHigh, retestWickExtreme) + safeAtr * 0.45;
  const risk = Math.max(safeAtr * 0.48, isBuy ? entryPrice - rawSl : rawSl - entryPrice);
  const stopLoss = isBuy ? entryPrice - risk : entryPrice + risk;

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

  const distFromProximal = isBuy ? Math.max(0, entryPrice - boundaryHigh) : Math.max(0, boundaryLow - entryPrice);
  const isOverextended = distFromProximal > safeAtr * 1.9 || risk > safeAtr * 2.9;

  const nearestOpposingWall = zones
    .filter((z) =>
      isBuy
        ? z.status !== 'Invalidated' && z.kind === 'resistance' && z.lower > entryPrice + safeAtr * 0.25
        : z.status !== 'Invalidated' && z.kind === 'support' && z.upper < entryPrice - safeAtr * 0.25
    )
    .sort((a, b) => (isBuy ? a.lower - b.lower : b.upper - a.upper))[0];

  const wallEdge = nearestOpposingWall ? (isBuy ? nearestOpposingWall.lower : nearestOpposingWall.upper) : null;
  const rawWallClearRR = wallEdge !== null ? Math.abs(wallEdge - entryPrice) / risk : null;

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
    blockedBeforeTp1 = true;
    const structuralTp1 = candidateTargets.find((p) => (isBuy ? p >= minTp1 : p <= minTp1));
    tp1 = structuralTp1 ? (isBuy ? Math.min(structuralTp1, tp1Cap) : Math.max(structuralTp1, tp1Cap)) : minTp1;
  } else if (nearestOpposingWall && wallEdge !== null && rawWallClearRR !== null && rawWallClearRR < minTp1RR) {
    const minAllowedTp1 = isBuy ? entryPrice + risk * 1.1 : entryPrice - risk * 1.1;
    const preWallTarget = isBuy ? wallEdge - safeAtr * 0.1 : wallEdge + safeAtr * 0.1;
    tp1 = isBuy ? Math.max(minAllowedTp1, preWallTarget) : Math.min(minAllowedTp1, preWallTarget);
  } else {
    const structuralTp1 = candidateTargets.find((p) => (isBuy ? p >= minTp1 : p <= minTp1));
    tp1 = structuralTp1 ? (isBuy ? Math.min(structuralTp1, tp1Cap) : Math.max(structuralTp1, tp1Cap)) : minTp1;
  }

  const rawRr1 = Math.abs(tp1 - entryPrice) / risk;
  const tp2CapRR = Math.max(3.5, rawRr1 + 0.75);
  const tp2Cap = isBuy ? entryPrice + risk * tp2CapRR : entryPrice - risk * tp2CapRR;
  const minTp2Raw = isBuy
    ? Math.max(tp1 + risk * 0.75, entryPrice + risk * Math.max(rawRr1 * 1.5, 2.2))
    : Math.min(tp1 - risk * 0.75, entryPrice - risk * Math.max(rawRr1 * 1.5, 2.2));
  const minTp2 = isBuy ? Math.min(minTp2Raw, tp2Cap) : Math.max(minTp2Raw, tp2Cap);

  const structuralTp2 = candidateTargets.find((p) => (isBuy ? p >= minTp2 : p <= minTp2));
  const tp2 = structuralTp2 ? (isBuy ? Math.min(structuralTp2, tp2Cap) : Math.max(structuralTp2, tp2Cap)) : minTp2;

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

  const obstructEdge = obstructingZone ? (isBuy ? obstructingZone.lower : obstructingZone.upper) : null;
  const clearRoomRR = obstructEdge !== null ? Number((Math.abs(obstructEdge - entryPrice) / risk).toFixed(2)) : null;

  return {
    entryZone: { lower: roundPrice(ezLower, referencePrice), upper: roundPrice(ezUpper, referencePrice) },
    entryPrice: roundPrice(entryPrice, referencePrice),
    stopLoss: roundPrice(stopLoss, referencePrice),
    tp1: roundPrice(tp1, referencePrice),
    tp2: roundPrice(tp2, referencePrice),
    riskRewardRatio: rr1,
    tp2RiskReward: rr2,
    obstructionWarning:
      obstructingZone && obstructEdge !== null && clearRoomRR !== null
        ? `${obstructingZone.label} (${obstructingZone.tier}-Tier) sits at ${roundPrice(obstructEdge, referencePrice)} (${clearRoomRR}:1 clear before TP1)`
        : null,
    blockedBeforeTp1,
    isOverextended,
  };
}

/**
 * 100% Strictly Causal Walk-Forward S&R-Only Backtest.
 * - Uses ONLY Support & Resistance zones (no trendlines, no future candles, no end-of-chart labels).
 * - At every bar `t`, zones, swings, anchors, volume profile, ATR, and MTF trend are computed strictly from bars `<= t`.
 * - Every confirmed BUY/SELL signal is graded forward against bars `[t+1 ..]` using conservative SL-first grading.
 */
export function runCausalSRBacktest(input: CausalSRBacktestInput): CausalSRBacktestResult {
  const {
    symbol,
    timeframe,
    candles,
    dailyCandles = [],
    mtfCandles = [],
    settings = DEFAULT_TECHNICAL_SETTINGS,
    maxRecords = 120,
  } = input;

  const config: SmartAlertConfig = {
    ...DEFAULT_SMART_ALERT_CONFIG,
    ...(input.config ?? {}),
    notifyStages: {
      ...DEFAULT_SMART_ALERT_CONFIG.notifyStages,
      ...(input.config?.notifyStages ?? {}),
    },
  };

  const closedCandles = candles.filter((c) => c.isClosed);
  if (closedCandles.length < 80) {
    const empty = computeSRAccuracyStats([]);
    return {
      signals: [],
      strictAPlusSignals: [],
      accuracy: empty,
      strictAPlusAccuracy: empty,
      barsEvaluated: 0,
      warmupBars: closedCandles.length,
    };
  }

  // Fixed warmup index so prefix truncation never shifts bar evaluation boundaries
  const warmupBars = 70;
  const lastClosedIdx = closedCandles.length - 1;
  const barSec = TIMEFRAME_SECONDS[timeframe] ?? 900;

  const atrSeries = computeCausalAtrSeries(closedCandles, 14);
  const leftExt = Math.max(2, settings.swingSensitivity);
  const confirmRight = Math.max(1, settings.pivotConfirmationCandles);
  const activeSwings = precomputeCausalSwings(closedCandles, leftExt, confirmRight);
  const activeTrendSeries = computeCausalStructureTrendSeries(closedCandles, activeSwings);
  const regimeSeries = closedCandles.length >= 40 ? computeCausalRegimeSeriesSafe(closedCandles) : [];

  // Precompute causal HTF swings and causal HTF BOS/CHoCH+EMA structure trend series
  const laneTfs = getAdaptiveCausalLanes(timeframe);
  const htfPrepared = mtfCandles
    .map((entry) => {
      const closed = entry.candles.filter((c) => c.isClosed);
      const swings = precomputeCausalSwings(closed, leftExt, confirmRight);
      return {
        timeframe: entry.timeframe,
        tfSec: TIMEFRAME_SECONDS[entry.timeframe] ?? 900,
        candles: closed,
        trendSeries: computeCausalStructureTrendSeries(closed, swings),
        swings,
      };
    })
    .filter((h) => h.candles.length >= 20);

  // Precompute UTC day summaries from dailyCandles or closedCandles (used ONLY once a day is strictly completed)
  const dayBuckets = new Map<string, Candle[]>();
  const sourceForDays = dailyCandles.length >= 5 ? dailyCandles.filter((c) => c.isClosed) : closedCandles;
  const usingDailyFeed = dailyCandles.length >= 5;
  for (const c of sourceForDays) {
    const dk = getUtcDayKey(c.time);
    const arr = dayBuckets.get(dk) ?? [];
    arr.push(c);
    dayBuckets.set(dk, arr);
  }
  const allDaySummaries: CompletedDaySummary[] = [];
  for (const dk of Array.from(dayBuckets.keys()).sort()) {
    const bars = dayBuckets.get(dk)!;
    const prof = usingDailyFeed
      ? { poc: (bars[0].high + bars[0].low + bars[0].close) / 3, vah: bars[0].high, val: bars[0].low }
      : computeCausalProfileSlice(bars, 24);
    allDaySummaries.push({
      dayKey: dk,
      startSec: bars[0].time,
      open: bars[0].open,
      high: Math.max(...bars.map((b) => b.high)),
      low: Math.min(...bars.map((b) => b.low)),
      close: bars[bars.length - 1].close,
      poc: prof.poc,
      vah: prof.vah,
      val: prof.val,
    });
  }

  // Track active breakouts & cooldowns keyed by stable zone ID
  const activeBreakouts = new Map<
    string,
    {
      idx: number;
      direction: SignalDirection;
      boundary: number;
      zoneLower: number;
      zoneUpper: number;
      zoneMidpoint: number;
      volumeRatio: number | null;
      bodyRatio: number;
      paLabel: string;
    }
  >();
  const lastBounceIdxByZone = new Map<string, number>();
  const zoneDirSlCooldownUntilIdx = new Map<string, number>();
  const openTradesForCausalCooldown: Array<{ zoneDirKey: string; record: SRSignalHistoryRecord }> = [];

  const getCausalMtfConsensus = (barIdx: number, barTime: number): 'bullish' | 'bearish' | 'consolidation' => {
    let bull = 0;
    let bear = 0;
    let availableLanes = 0;
    let h1Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
    let h4Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
    for (const laneTf of laneTfs) {
      if (laneTf === timeframe) {
        availableLanes++;
        const tr = activeTrendSeries[barIdx];
        const w = laneWeight(laneTf);
        if (tr === 'bullish') bull += w;
        else if (tr === 'bearish') bear += w;
        continue;
      }
      const prep = htfPrepared.find((h) => h.timeframe === laneTf);
      if (!prep) continue;
      let lo = 0;
      let hi = prep.candles.length - 1;
      let best = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (prep.candles[mid].time + prep.tfSec <= barTime + barSec) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best >= 24) {
        availableLanes++;
        const tr = prep.trendSeries[best];
        const w = laneWeight(laneTf);
        if (tr === 'bullish') bull += w;
        else if (tr === 'bearish') bear += w;
        if (timeframe === '5m' || timeframe === '15m') {
          if (laneTf === '1H' && tr !== 'consolidation') h1Trend = tr;
          if (laneTf === '4H' && tr !== 'consolidation') h4Trend = tr;
        }
      }
    }
    if (availableLanes === 0) return activeTrendSeries[barIdx];
    const rawConsensus: 'bullish' | 'bearish' | 'consolidation' =
      bull >= bear + 1.5
        ? 'bullish'
        : bear >= bull + 1.5
          ? 'bearish'
          : bull > bear
            ? 'bullish'
            : bear > bull
              ? 'bearish'
              : activeTrendSeries[barIdx];
    if ((timeframe === '5m' || timeframe === '15m') && h1Trend && h4Trend && h1Trend !== h4Trend) {
      return 'consolidation';
    }
    const htfAnchorTrend = h4Trend ?? h1Trend;
    // Prevent short-term 5m/15m whipsaw bounces from overriding a clear opposing 1H/4H anchor
    if ((timeframe === '5m' || timeframe === '15m') && htfAnchorTrend && rawConsensus !== htfAnchorTrend) {
      return 'consolidation';
    }
    return rawConsensus;
  };

  let cachedZones: AdvancedSRZone[] = [];
  let lastZoneRebuildIdx = -100;
  let lastZoneDayKey = '';
  let currentDayOpen: number | null = null;
  let currentDayOpenTime: number | null = null;
  let currentWeekOpen: number | null = null;
  let currentWeekOpenTime: number | null = null;
  let lastWeekStart = -1;
  let seenSwingPtr = 0;
  while (seenSwingPtr < activeSwings.length && activeSwings[seenSwingPtr].confirmTime <= closedCandles[warmupBars - 1].time) {
    seenSwingPtr++;
  }

  const emittedCandidates: Array<{ setup: SmartTradeSetupAlert; entryIdx: number }> = [];
  const tfMs = barSec * 1000;

  for (let i = warmupBars; i <= lastClosedIdx; i++) {
    const c = closedCandles[i];
    const prev = closedCandles[i - 1];
    const safeAtr = atrSeries[i];

    // Causally advance open tracked trades at bar `i` so a stopped-out zone enters cooldown strictly after SL occurs
    for (let tIdx = openTradesForCausalCooldown.length - 1; tIdx >= 0; tIdx--) {
      const ot = openTradesForCausalCooldown[tIdx];
      const graded = gradeSRSignalAgainstCandles(ot.record, [c], 'candle_replay');
      ot.record = graded.record;
      if (ot.record.outcome === 'SL_HIT') {
        zoneDirSlCooldownUntilIdx.set(ot.zoneDirKey, i + 24);
        openTradesForCausalCooldown.splice(tIdx, 1);
      } else if (
        ot.record.outcome === 'TP2_HIT' ||
        ot.record.outcome === 'BE_AFTER_TP1' ||
        ot.record.outcome === 'EXPIRED'
      ) {
        openTradesForCausalCooldown.splice(tIdx, 1);
      }
    }

    const dayKey = getUtcDayKey(c.time);
    const weekStart = getUtcWeekStartSec(c.time);

    if (dayKey !== lastZoneDayKey) {
      currentDayOpen = c.open;
      currentDayOpenTime = c.time;
    }
    if (weekStart !== lastWeekStart) {
      currentWeekOpen = c.open;
      currentWeekOpenTime = c.time;
      lastWeekStart = weekStart;
    }

    let newSwingConfirmed = false;
    while (seenSwingPtr < activeSwings.length && activeSwings[seenSwingPtr].confirmTime <= c.time) {
      seenSwingPtr++;
      newSwingConfirmed = true;
    }

    if (i - lastZoneRebuildIdx >= 4 || dayKey !== lastZoneDayKey || newSwingConfirmed) {
      const completedDays = allDaySummaries.filter((d) => d.dayKey < dayKey);
      cachedZones = buildCausalSRZonesAtBar({
        symbol,
        timeframe,
        closedCandles,
        barIdx: i,
        atr: safeAtr,
        activeSwings,
        htfSwings: htfPrepared.map((h) => ({ timeframe: h.timeframe, tfSec: h.tfSec, swings: h.swings })),
        completedDays,
        currentDayOpen,
        currentDayOpenTime,
        currentWeekOpen,
        currentWeekOpenTime,
      });
      lastZoneRebuildIdx = i;
      lastZoneDayKey = dayKey;
    }

    const zones = cachedZones;
    if (zones.length === 0) continue;

    const barRegimeFeat = regimeSeries.length > i ? regimeSeries[i] : null;
    const barTrend = getCausalMtfConsensus(i, c.time);
    const retestTol = safeAtr * config.retestToleranceAtr;
    const breakoutBuffer = safeAtr * config.breakoutCloseBufferAtr;

    const range = Math.max(1e-8, c.high - c.low);
    const body = Math.abs(c.close - c.open);
    const bodyRatio = body / range;

    let volSum = 0;
    let volCount = 0;
    for (let k = Math.max(0, i - 20); k < i; k++) {
      if (closedCandles[k].volume > 0) {
        volSum += closedCandles[k].volume;
        volCount++;
      }
    }
    const avgVol = volCount >= 5 ? volSum / volCount : 0;
    const volRatio = avgVol > 0 && c.volume > 0 ? Number((c.volume / avgVol).toFixed(2)) : null;

    if (isLowEfficiencyChop(closedCandles, i, volRatio)) {
      for (const [zk, bo] of activeBreakouts.entries()) {
        if (i - bo.idx > config.retestMaxBars) activeBreakouts.delete(zk);
      }
      continue;
    }

    const zoneIdsWithSignalThisBar = new Set<string>();

    // 1. Evaluate existing pending breakouts for retest confirmation or failure
    for (const [zId, bo] of Array.from(activeBreakouts.entries())) {
      if (i - bo.idx > config.retestMaxBars) {
        activeBreakouts.delete(zId);
        continue;
      }
      const isBuy = bo.direction === 'BUY';
      const failedRetest = isBuy
        ? c.close < bo.zoneLower - safeAtr * 0.14 ||
          (c.close < bo.zoneMidpoint - safeAtr * 0.08 && c.close < c.open && bodyRatio >= 0.4)
        : c.close > bo.zoneUpper + safeAtr * 0.14 ||
          (c.close > bo.zoneMidpoint + safeAtr * 0.08 && c.close > c.open && bodyRatio >= 0.4);

      if (failedRetest) {
        activeBreakouts.delete(zId);
        continue;
      }

      const matchedZone = zones.find((z) => z.id === zId) ?? zones.find((z) => Math.abs(z.midpoint - bo.zoneMidpoint) <= safeAtr * 0.6);
      const zoneTier: SRZoneTier = matchedZone?.tier ?? 'A';
      const levelStrength: 'Strong' | 'Weak' = zoneTier === 'S' || zoneTier === 'A' ? 'Strong' : 'Weak';

      const zoneDirKey = `${zId}:${bo.direction}`;
      const slCooldown = zoneDirSlCooldownUntilIdx.get(zoneDirKey) ?? -1;
      if (i < slCooldown) continue;
      if (openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === zoneDirKey)) continue;

      const touchedRetestZone = isBuy
        ? c.low <= bo.zoneUpper + retestTol && c.low >= bo.zoneLower - retestTol * 0.8
        : c.high >= bo.zoneLower - retestTol && c.high <= bo.zoneUpper + retestTol * 0.8;

      if (!touchedRetestZone) continue;

      const paMatch = findCausalPaPattern(closedCandles, i, bo.direction);
      const conviction = getCandleConviction(c, bo.direction);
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
        ? c.close > bo.zoneUpper + safeAtr * 0.04 && strictBodyOrPin
        : c.close < bo.zoneLower - safeAtr * 0.04 && strictBodyOrPin;
      const retestVolOk =
        volRatio === null ||
        volRatio >= 0.85 ||
        (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
      const paOk =
        !config.requirePaConfirmationOnRetest ||
        Boolean(paMatch) ||
        wickConfirm;

      const mtfMatch = (isBuy && barTrend === 'bullish') || (!isBuy && barTrend === 'bearish');
      if (
        directionalClose &&
        conviction.hasStrongConviction &&
        retestVolOk &&
        paOk &&
        (config.includeWeakLevels || levelStrength === 'Strong') &&
        (!config.requireMtfAlignment || mtfMatch)
      ) {
        const targets = computeCausalTargets({
          direction: bo.direction,
          entryPrice: c.close,
          boundaryLow: bo.zoneLower,
          boundaryHigh: bo.zoneUpper,
          retestWickExtreme: isBuy ? c.low : c.high,
          atr: safeAtr,
          zones,
          minRiskReward: config.minRiskReward,
          referencePrice: c.close,
        });

        activeBreakouts.delete(zId);
        if (targets.isOverextended || targets.blockedBeforeTp1) continue;
        const costCheck = isCostRatioAcceptable(symbol, timeframe, targets.entryPrice, targets.stopLoss);
        if (!costCheck.ok) continue;
        if (barRegimeFeat && i >= 35) {
          const regCheck = isRegimeCompatibleForSR({
            regime: barRegimeFeat.regime,
            setupKind: 'breakout_retest',
            timeframe,
            adx: barRegimeFeat.adx,
            efficiencyRatio: barRegimeFeat.efficiencyRatio,
          });
          if (!regCheck.allowed) continue;
        }

        const paText = paMatch?.label ?? (wickConfirm ? 'Wick Rejection Retest' : 'Directional Hold Close');
        const confScore = Math.min(
          99,
          Math.round(
            46 +
              (levelStrength === 'Strong' ? 14 : 6) +
              (mtfMatch ? 20 : 0) +
              (paMatch ? paMatch.scoreBoost : 4) +
              (bo.volumeRatio && bo.volumeRatio >= config.breakoutVolumeMultiplier ? 8 : 0)
          )
        );
        const boTimeSec = closedCandles[bo.idx].time;
        const setup: SmartTradeSetupAlert = {
          id: `${symbol}:${timeframe}:causal:${zId}:${bo.direction}:RETEST_CONFIRMED:${c.time}`,
          dedupeKey: `${symbol}:${timeframe}:${zId}:${bo.direction}:RETEST_CONFIRMED:${boTimeSec}`,
          symbol,
          timeframe,
          direction: bo.direction,
          stage: 'RETEST_CONFIRMED',
          status: 'TRIGGERED',
          setupKind: 'breakout_retest',
          retestOutcome: 'confirmed',
          sourceType: 'sr_zone',
          sourceId: zId,
          sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
          levelStrength,
          levelTier: zoneTier,
          entryZone: targets.entryZone,
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          riskRewardRatio: targets.riskRewardRatio,
          tp2RiskReward: targets.tp2RiskReward,
          confluenceScore: confScore,
          confirmationStatusLabel: `${bo.direction} Breakout & Retest Confirmed`,
          confirmationDetails: [`Causal ${zoneTier}-Tier S&R`, `PA: ${paText}`, `MTF: ${barTrend.toUpperCase()}`],
          obstructionWarning: targets.obstructionWarning,
          marketStructureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
          mtfTrend: barTrend,
          paPattern: paText,
          volumeRatio: volRatio ?? bo.volumeRatio,
          hasTrendlineConfluence: false,
          marketRegime: barRegimeFeat?.regime,
          estimatedCostR: costCheck.costR,
          breakoutTime: boTimeSec * 1000,
          retestTime: c.time * 1000,
          detectedAt: boTimeSec * 1000,
          updatedAt: c.time * 1000,
          triggeredAt: c.time * 1000,
          expiredAt: null,
        };
        emittedCandidates.push({ setup, entryIdx: i });
        openTradesForCausalCooldown.push({
          zoneDirKey,
          record: buildSRSignalRecordFromSetup(setup, 'candle_replay'),
        });
        zoneIdsWithSignalThisBar.add(zId);
      }
    }

    // 2. Scan S&R zones for new Breakouts OR Strong S/A Bounce Reversals
    for (const zone of zones) {
      if (zoneIdsWithSignalThisBar.has(zone.id)) continue;

      if (!activeBreakouts.has(zone.id)) {
        // Bullish breakout above Resistance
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

          if (closedDecisivelyAbove && volPass && upperWick / range < 0.45) {
            const paMatch = findCausalPaPattern(closedCandles, i, 'BUY');
            activeBreakouts.set(zone.id, {
              idx: i,
              direction: 'BUY',
              boundary: zone.upper,
              zoneLower: zone.lower,
              zoneUpper: zone.upper,
              zoneMidpoint: zone.midpoint,
              volumeRatio: volRatio,
              bodyRatio,
              paLabel: paMatch?.label ?? 'Decisive Bullish Close',
            });
            continue;
          }
        }

        // Bearish breakdown below Support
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

          if (closedDecisivelyBelow && volPass && lowerWick / range < 0.45) {
            const paMatch = findCausalPaPattern(closedCandles, i, 'SELL');
            activeBreakouts.set(zone.id, {
              idx: i,
              direction: 'SELL',
              boundary: zone.lower,
              zoneLower: zone.lower,
              zoneUpper: zone.upper,
              zoneMidpoint: zone.midpoint,
              volumeRatio: volRatio,
              bodyRatio,
              paLabel: paMatch?.label ?? 'Decisive Bearish Close',
            });
            continue;
          }
        }
      }

      // Strong S/A S&R Bounce / Sweep-Reclaim Check (6-bar cooldown + post-SL cooldown)
      const levelStrength: 'Strong' | 'Weak' = zone.tier === 'S' || zone.tier === 'A' ? 'Strong' : 'Weak';
      if (levelStrength !== 'Strong') continue;
      const lastBounce = lastBounceIdxByZone.get(zone.id) ?? -100;
      if (i - lastBounce < 6) continue;

      const bounceDir: SignalDirection = zone.kind === 'support' ? 'BUY' : 'SELL';
      const bounceZoneDirKey = `${zone.id}:${bounceDir}`;
      const bounceSlCooldown = zoneDirSlCooldownUntilIdx.get(bounceZoneDirKey) ?? -1;
      if (i < bounceSlCooldown) continue;
      if (openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === bounceZoneDirKey)) continue;

      const mtfMatch =
        (bounceDir === 'BUY' && barTrend === 'bullish') ||
        (bounceDir === 'SELL' && barTrend === 'bearish');
      if (config.requireMtfAlignment && !mtfMatch) continue;

      const paMatch = findCausalPaPattern(closedCandles, i, bounceDir);
      const conviction = getCandleConviction(c, bounceDir);

      const isSweepReclaim =
        bounceDir === 'BUY'
          ? c.low < zone.lower && c.close > zone.upper && c.close > c.open
          : c.high > zone.upper && c.close < zone.lower && c.close < c.open;

      const touchedAndRejected =
        bounceDir === 'BUY'
          ? c.low <= zone.upper + retestTol * 0.4 &&
            c.low >= zone.lower - safeAtr * 1.1 &&
            c.close > c.open &&
            c.close > zone.upper &&
            conviction.hasStrongConviction &&
            (isSweepReclaim || Boolean(paMatch))
          : c.high >= zone.lower - retestTol * 0.4 &&
            c.high <= zone.upper + safeAtr * 1.1 &&
            c.close < c.open &&
            c.close < zone.lower &&
            conviction.hasStrongConviction &&
            (isSweepReclaim || Boolean(paMatch));

      if (!touchedAndRejected) continue;

      const targets = computeCausalTargets({
        direction: bounceDir,
        entryPrice: c.close,
        boundaryLow: zone.lower,
        boundaryHigh: zone.upper,
        retestWickExtreme: bounceDir === 'BUY' ? c.low : c.high,
        atr: safeAtr,
        zones,
        minRiskReward: config.minRiskReward,
        referencePrice: c.close,
      });
      if (targets.isOverextended || targets.blockedBeforeTp1) continue;
      const bounceCostCheck = isCostRatioAcceptable(symbol, timeframe, targets.entryPrice, targets.stopLoss);
      if (!bounceCostCheck.ok) continue;
      if (barRegimeFeat && i >= 35) {
        const regCheck = isRegimeCompatibleForSR({
          regime: barRegimeFeat.regime,
          setupKind: 'bounce_reversal',
          timeframe,
          adx: barRegimeFeat.adx,
          efficiencyRatio: barRegimeFeat.efficiencyRatio,
        });
        if (!regCheck.allowed) continue;
      }

      lastBounceIdxByZone.set(zone.id, i);
      const paText = isSweepReclaim
        ? `${bounceDir === 'BUY' ? 'Sweep & Reclaim' : 'Upside Sweep & Rejection'}${paMatch ? ` · ${paMatch.label}` : ''}`
        : paMatch?.label ?? `${bounceDir === 'BUY' ? 'Support' : 'Resistance'} Pin Rejection`;
      const confScore = Math.min(
        98,
        Math.round(
          48 +
            (zone.tier === 'S' ? 16 : 12) +
            (mtfMatch ? 20 : 0) +
            (paMatch ? paMatch.scoreBoost : 5) +
            (isSweepReclaim ? 7 : 0)
        )
      );

      const setup: SmartTradeSetupAlert = {
        id: `${symbol}:${timeframe}:causal:${zone.id}:${bounceDir}:BOUNCE:${c.time}`,
        dedupeKey: `${symbol}:${timeframe}:${zone.id}:${bounceDir}:RETEST_CONFIRMED:bounce:${c.time}`,
        symbol,
        timeframe,
        direction: bounceDir,
        stage: 'RETEST_CONFIRMED',
        status: 'TRIGGERED',
        setupKind: 'bounce_reversal',
        retestOutcome: 'confirmed',
        sourceType: 'sr_zone',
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
        confirmationStatusLabel: `${bounceDir} Bounce Reversal Confirmed`,
        confirmationDetails: [`Causal ${zone.tier}-Tier ${zone.label}`, `Reaction: ${paText}`],
        obstructionWarning: targets.obstructionWarning,
        marketStructureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
        mtfTrend: barTrend,
        paPattern: paText,
        volumeRatio: volRatio,
        hasTrendlineConfluence: false,
        marketRegime: barRegimeFeat?.regime,
        estimatedCostR: bounceCostCheck.costR,
        breakoutTime: null,
        retestTime: c.time * 1000,
        detectedAt: c.time * 1000,
        updatedAt: c.time * 1000,
        triggeredAt: c.time * 1000,
        expiredAt: null,
      };
      emittedCandidates.push({ setup, entryIdx: i });
      openTradesForCausalCooldown.push({
        zoneDirKey: bounceZoneDirKey,
        record: buildSRSignalRecordFromSetup(setup, 'candle_replay'),
      });
      zoneIdsWithSignalThisBar.add(zone.id);
    }
  }

  // Per-bar causal opposing-direction arbitration, then chronological ascending proximity dedup
  const causalBarPriority = (s: SmartTradeSetupAlert): number => {
    let score = s.confluenceScore;
    if (
      (s.direction === 'BUY' && s.mtfTrend === 'bullish') ||
      (s.direction === 'SELL' && s.mtfTrend === 'bearish')
    ) {
      score += 65;
    }
    if (s.levelTier === 'S') score += 20;
    else if (s.levelTier === 'A') score += 14;
    if (s.setupKind === 'breakout_retest') score += 6;
    return score + Math.min(15, s.riskRewardRatio * 4);
  };
  const bestByBar = new Map<number, { setup: SmartTradeSetupAlert; entryIdx: number }>();
  for (const cand of emittedCandidates) {
    const prevBarCand = bestByBar.get(cand.entryIdx);
    if (!prevBarCand) {
      bestByBar.set(cand.entryIdx, cand);
      continue;
    }
    if (prevBarCand.setup.direction !== cand.setup.direction) {
      if (causalBarPriority(cand.setup) > causalBarPriority(prevBarCand.setup)) {
        bestByBar.set(cand.entryIdx, cand);
      }
    } else if (cand.setup.confluenceScore > prevBarCand.setup.confluenceScore) {
      bestByBar.set(cand.entryIdx, cand);
    }
  }

  const deduped: Array<{ setup: SmartTradeSetupAlert; entryIdx: number }> = [];
  const sorted = Array.from(bestByBar.values()).sort(
    (a, b) => a.entryIdx - b.entryIdx || b.setup.confluenceScore - a.setup.confluenceScore
  );
  for (const cand of sorted) {
    const risk = Math.abs(cand.setup.entryPrice - cand.setup.stopLoss);
    const tol = Math.max(cand.setup.entryPrice * 0.005, risk * 1.1);
    const dup = deduped.some(
      (kept) =>
        kept.setup.direction === cand.setup.direction &&
        Math.abs(kept.entryIdx - cand.entryIdx) <= 2 &&
        Math.abs(kept.setup.entryPrice - cand.setup.entryPrice) <= tol
    );
    if (!dup) deduped.push(cand);
  }

  // Strictly causal forward grading on subsequent closed candles `[entryIdx + 1 .. lastClosedIdx]`
  const recentDeduped = deduped.slice(-maxRecords);
  const allGraded: SRSignalHistoryRecord[] = recentDeduped
    .map((cand) => {
      const base = buildSRSignalRecordFromSetup(cand.setup, 'candle_replay');
      const forwardBars = closedCandles.slice(cand.entryIdx + 1);
      return gradeSRSignalAgainstCandles(base, forwardBars, 'candle_replay').record;
    })
    .sort((a, b) => b.entryTime - a.entryTime);

  const strictList = allGraded.filter((r) => {
    const matchingCand = deduped.find((d) => d.setup.dedupeKey === r.dedupeKey);
    return matchingCand ? isStrictAPlusSRSetup(matchingCand.setup) : false;
  });

  // Also ensure `tfMs` is used cleanly
  void tfMs;

  return {
    signals: allGraded,
    strictAPlusSignals: strictList,
    accuracy: computeSRAccuracyStats(allGraded),
    strictAPlusAccuracy: computeSRAccuracyStats(strictList),
    barsEvaluated: Math.max(0, lastClosedIdx - warmupBars + 1),
    warmupBars,
  };
}
