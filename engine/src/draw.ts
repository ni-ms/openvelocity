// Pointer geometry: computed locally, then played as mouse drags on screen.

export type Pt = [number, number];
export interface Geometry { lines: [Pt, Pt][]; width: number; height: number }

/** Polylines from a model: [[x,y],...] in a 0..1000 frame. */
export function fromPaths(paths: number[][][]): Geometry {
  const lines: [Pt, Pt][] = [];
  for (const path of paths) for (let i = 1; i < path.length; i++) lines.push([[path[i - 1][0], path[i - 1][1]], [path[i][0], path[i][1]]]);
  return { lines, width: 1000, height: 1000 };
}

/** Round gentle bends (Catmull-Rom) so a few points make a clean curve. Sharp corners stay sharp. */
export function smooth(points: Pt[], maxTurn = 50, step = 6): Pt[] {
  if (points.length < 4) return points;
  const n = points.length, closed = Math.hypot(points[0][0] - points[n - 1][0], points[0][1] - points[n - 1][1]) < 1;
  const at = (i: number): Pt | undefined => (i >= 0 && i < n ? points[i] : closed ? points[i < 0 ? n - 1 + i : i - n + 1] : undefined);
  const bend = (i: number): boolean => { // is the path gently curved at point i?
    const a = at(i - 1), b = at(i)!, c = at(i + 1);
    if (!a || !c) return false;
    const turn = Math.abs(Math.atan2(c[1] - b[1], c[0] - b[0]) - Math.atan2(b[1] - a[1], b[0] - a[0])) * 180 / Math.PI;
    return Math.min(turn, 360 - turn) <= maxTurn;
  };
  const out: Pt[] = [points[0]];
  for (let i = 0; i < n - 1; i++) {
    const p1 = points[i], p2 = points[i + 1];
    if (!bend(i) && !bend(i + 1)) { out.push(p2); continue; } // straight segment
    const len = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    // Past a sharp corner or an end, aim along the segment itself.
    const p0 = bend(i) ? at(i - 1)! : p1, p3 = bend(i + 1) ? at(i + 2)! : p2;
    const count = Math.max(1, Math.round(len / step));
    for (let k = 1; k <= count; k++) {
      const t = k / count, t2 = t * t, t3 = t2 * t;
      const f = (d: 0 | 1) => 0.5 * (2 * p1[d] + (p2[d] - p0[d]) * t + (2 * p0[d] - 5 * p1[d] + 4 * p2[d] - p3[d]) * t2 + (3 * p1[d] - p0[d] - 3 * p2[d] + p3[d]) * t3);
      out.push(k === count ? p2 : [Math.round(f(0)), Math.round(f(1))]);
    }
  }
  return out;
}

/** Drop points that don't change the shape (each one costs time to play). Spacing stays small
 * enough that apps which smooth strokes still follow edges and corners. */
export function simplify(points: Pt[], tolerance = 0.75, maxGap = 24): Pt[] {
  const out: Pt[] = [points[0]];
  for (let i = 0; i < points.length - 1;) {
    let next = i + 1;
    for (let j = i + 2; j < points.length; j++) {
      const [ax, ay] = points[i], dx = points[j][0] - ax, dy = points[j][1] - ay, len = Math.hypot(dx, dy);
      if (!len || len > maxGap) break;
      const onLine = points.slice(i + 1, j).every(([x, y]) => {
        const along = ((x - ax) * dx + (y - ay) * dy) / len;
        return along >= 0 && along <= len && Math.abs((x - ax) * dy - (y - ay) * dx) / len <= tolerance;
      });
      if (!onLine) break;
      next = j;
    }
    out.push(points[next]);
    i = next;
  }
  return out;
}

export function fit(d: Geometry, box: { x: number; y: number; width: number; height: number }, margin = 16): (p: Pt) => Pt {
  const s = Math.min((box.width - 2 * margin) / d.width, (box.height - 2 * margin) / d.height);
  const ox = box.x + (box.width - d.width * s) / 2, oy = box.y + (box.height - d.height * s) / 2;
  return ([x, y]) => [Math.round(ox + x * s), Math.round(oy + y * s)];
}
