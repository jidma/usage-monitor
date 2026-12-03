// Layout helpers of the "Pace · last 7 days" chart (W2.164). DISPLAY ONLY: the monitor computes the series (6 h rolling provider pace,
// the same S1-S5 rules as the pace tabs); here a point becomes a coordinate, a null rate breaks the line and a hover finds the nearest point.
import type { PaceHistory, PacePoint } from '../stores/usage';

export const VB_W = 100;   // the SVG is drawn in a 100 x VB_H box and stretched (preserveAspectRatio="none"; strokes are non-scaling)
export const VB_H = 40;

/** A "nice" upper bound for the vertical axis: 1, 2, 2.5, 5 or 10 times a power of ten, at least `max` and with a little headroom. */
export function niceMax(max: number): number {
  if (!(max > 0) || !Number.isFinite(max)) return 1;
  const target = max * 1.08, pow = 10 ** Math.floor(Math.log10(target));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * pow >= target) return m * pow;
  return 10 * pow;
}

export interface ChartGeometry {
  /** Vertical axis maximum, in the monitor's points per hour. */
  yMax: number;
  x(t: string): number;
  y(rate: number): number;
}

/** `noOut` joins the maximum so its line is always inside the chart. */
export function geometry(h: PaceHistory, noOut: number | null | undefined): ChartGeometry {
  const t0 = Date.parse(h.from), t1 = Date.parse(h.to), span = Math.max(1, t1 - t0);
  const rates = h.points.flatMap((p) => (p.rate === null ? [] : [p.rate]));
  const yMax = niceMax(Math.max(0, ...rates, typeof noOut === 'number' && Number.isFinite(noOut) ? noOut : 0));
  return { yMax, x: (t) => Math.max(0, Math.min(VB_W, ((Date.parse(t) - t0) / span) * VB_W)), y: (r) => VB_H - Math.max(0, Math.min(1, r / yMax)) * VB_H };
}

const f = (n: number): string => String(Math.round(n * 100) / 100);

/**
 * The line as two paths: solid segments (both ends reliable) and faint ones (either end graded "low": too few 1% steps or partly covered).
 * A null rate is a gap: no segment crosses it. A point with no neighbours is drawn as a dot (a zero-length segment with round caps).
 */
export function linePaths(points: readonly PacePoint[], g: ChartGeometry): { solid: string; faint: string } {
  let solid = '', faint = '';
  const at = (p: PacePoint): [number, number] => [g.x(p.t), g.y(p.rate!)];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.rate === null) continue;
    const next = points[i + 1], prev = points[i - 1];
    if (next && next.rate !== null) {
      const [x0, y0] = at(p), [x1, y1] = at(next), d = `M${f(x0)} ${f(y0)}L${f(x1)} ${f(y1)}`;
      if (p.grade === 'low' || next.grade === 'low') faint += d; else solid += d;
    } else if (!(prev && prev.rate !== null)) {
      const [x0, y0] = at(p), d = `M${f(x0)} ${f(y0)}h0.01`;
      if (p.grade === 'low') faint += d; else solid += d;
    }
  }
  return { solid, faint };
}

/** Where the monitor had no usable readings: from the last good point to the next good point (or the edge), in percent of the width. */
export function gaps(points: readonly PacePoint[], g: ChartGeometry): { left: number; width: number; from: string; to: string }[] {
  const out: { left: number; width: number; from: string; to: string }[] = [];
  for (let i = 0; i < points.length; i++) {
    if (points[i].rate !== null) continue;
    let j = i;
    while (j + 1 < points.length && points[j + 1].rate === null) j++;
    const from = points[Math.max(0, i - 1)].t, to = points[Math.min(points.length - 1, j + 1)].t;
    out.push({ left: g.x(from), width: Math.max(0.4, g.x(to) - g.x(from)), from, to });
    i = j;
  }
  return out;
}

/** The index of the point nearest to `fraction` (0..1) of the width. */
export function nearest(points: readonly PacePoint[], g: ChartGeometry, fraction: number): number {
  if (!points.length) return -1;
  const want = Math.max(0, Math.min(1, fraction)) * VB_W;
  let best = 0, bestD = Infinity;
  points.forEach((p, i) => { const d = Math.abs(g.x(p.t) - want); if (d < bestD) { bestD = d; best = i; } });
  return best;
}

/** The newest point that has a rate (the readout before any hover). */
export function lastWithRate(points: readonly PacePoint[]): number {
  for (let i = points.length - 1; i >= 0; i--) if (points[i].rate !== null) return i;
  return -1;
}
