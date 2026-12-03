// The "pts | /100" display toggle of the In-use cards (W2.161). Each provider's points are its own unit (Claude 5,000 a week,
// Codex 10,000), so /100 mode shows every point figure on the two top cards as a share of that provider's total weekly capacity.
// Display only: the monitor's numbers, the snapshot and the MCP replies are unchanged. The choice is kept in this browser's
// localStorage; every read and write is guarded, and anything unknown falls back to pts.
import { ref, type Ref } from 'vue';
import { browserStorage } from './usageSections';
import { pts as fmtPts, r1 } from './runway';

export type PointsUnit = 'pts' | 'per100';
export const POINTS_UNIT_KEY = 'mcp-hub.usage.points-unit';

/** The one /100 formatter: whole numbers from 10 up, one decimal below. */
export function per100(x: number): string {
  if (!Number.isFinite(x)) return '—';
  const one = Number(x.toFixed(1));
  return Math.abs(one) >= 10 ? String(Math.round(x)) : one.toFixed(1);
}

/** `points` as a share of `total`, on a 0–100 scale. */
export const shareOf = (points: number, total: number): number => (points / total) * 100;

export interface PointsView {
  /** The mode actually shown: per100 only when the provider total is known and positive. */
  readonly unit: PointsUnit;
  /** A bare number: "3,850" or "77". */
  n(points: number): string;
  /** A number with its unit: "3,850 pts" or "77 /100". */
  withUnit(points: number): string;
  /** The "out of" part after Left now: "5,000" or "100". */
  readonly of: string;
  /** A pace number: "120.0" or "2.4". */
  rate(perHour: number): string;
  /** The pace unit: "pts/h" or "/100 per h". */
  readonly rateUnit: string;
}

/** The formatter one provider card uses. `total` is that provider's total weekly capacity (forecast.leftNow.fullPoints). */
export function pointsView(unit: PointsUnit, total: number | null | undefined): PointsView {
  if (unit === 'per100' && typeof total === 'number' && Number.isFinite(total) && total > 0) {
    return {
      unit: 'per100', of: '100', rateUnit: '/100 per h',
      n: (p) => per100(shareOf(p, total)),
      withUnit: (p) => `${per100(shareOf(p, total))} /100`,
      rate: (r) => per100(shareOf(r, total)),
    };
  }
  return {
    unit: 'pts', of: '', rateUnit: 'pts/h',
    n: (p) => fmtPts(p),
    withUnit: (p) => `${fmtPts(p)} pts`,
    rate: (r) => r1(r),
  };
}

/** The monitor's week-view sentence names the pace in pts/h; in /100 mode the same sentence is rebuilt here with the /100 rate (backend text unchanged). */
export function assumptionText(text: string, rate: number, pv: PointsView): string {
  if (pv.unit === 'pts') return text;
  const old = `${r1(rate)} pts/h`;
  return text.includes(old) ? text.replace(old, `${pv.rate(rate)} ${pv.rateUnit}`) : text;
}

/** True when /100 was chosen but this provider has no usable total, so the card still shows points. */
export const fallsBackToPts = (unit: PointsUnit, total: number | null | undefined): boolean => unit === 'per100' && pointsView(unit, total).unit === 'pts';

export function readPointsUnit(storage: Storage | null): PointsUnit {
  try {
    return storage?.getItem(POINTS_UNIT_KEY) === 'per100' ? 'per100' : 'pts';
  } catch {
    return 'pts';
  }
}

export function writePointsUnit(storage: Storage | null, unit: PointsUnit): void {
  try {
    storage?.setItem(POINTS_UNIT_KEY, unit);
  } catch {
    // Storage full or blocked: the choice simply isn't remembered.
  }
}

/** A toggle state over one storage; each page load makes a fresh one, so a test can model a reload with a second call. */
export function createPointsUnitState(storage: Storage | null): { unit: Ref<PointsUnit>; set: (u: PointsUnit) => void } {
  const unit = ref<PointsUnit>(readPointsUnit(storage));
  return { unit, set: (u) => { unit.value = u === 'per100' ? 'per100' : 'pts'; writePointsUnit(storage, unit.value); } };
}
