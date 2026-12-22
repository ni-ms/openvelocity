import { config } from "./config.ts";
import { PNG } from "pngjs";
import type { Desktop } from "./desktop.ts";
import type { Pt } from "./draw.ts";

export type Region = [number, number, number, number];
export interface Expectation { region?: Region; visible?: string; absent?: string; app?: string }
export function expectation(value: unknown): Expectation | undefined {
  if (!value || typeof value !== "object") return;
  const out: Expectation = {};
  for (const key of ["visible", "absent", "app"] as const) {
    const v = (value as Expectation)[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || !v.trim()) return;
    out[key] = v.trim();
  }
  const region = (value as Expectation).region;
  if (Array.isArray(region) && region.length === 4 && region.every(Number.isFinite) && region[2] > 0 && region[3] > 0) out.region = region;
  else if (region !== undefined) return;
  return Object.keys(out).length ? out : undefined;
}

const norm = (s: string) => s.replace(/\p{Cf}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
// Evidence comes from actual control names, values and the focused window.
// The model also sees ids, geometry and other windows, which cannot prove a change.
export interface UIState { app: string; fields: string[]; complete: boolean }
export function uiState(app: string, fields: string[], complete: boolean): UIState {
  return { app, fields: [...new Set(fields.map(norm).filter(Boolean))], complete };
}

function contains(fields: string[], quote: string): boolean {
  const needle = norm(quote);
  if (!needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u");
  return fields.some(field => field === needle || pattern.test(field));
}

export function matches(goal: Expectation, state: UIState, pixels = false): boolean {
  return (!goal.region || pixels)
    && (!goal.app || norm(state.app) === norm(goal.app))
    && (!goal.visible || contains(state.fields, goal.visible))
    && (!goal.absent || (state.complete && !contains(state.fields, goal.absent)));
}

export function checkBaseline(goal: Expectation, state: UIState): string | undefined {
  if (goal.absent && !contains(state.fields, goal.absent))
    return "The text to remove was not observed before the action. Choose an observable result.";
  if (matches(goal, state))
    return "This condition is already satisfied. Check whether anything remains to do before sending input.";
}

export function newContent(before: UIState, after: UIState): string[] {
  const old = new Set(before.fields);
  return after.fields.filter(field => !old.has(field));
}

export function supportsEvidence(lines: string[], quote: unknown, before: UIState): boolean {
  return typeof quote === "string" && contains(lines, quote) && !contains(before.fields, quote);
}

// Keep pixel data local to this check. Screen coordinates are logical desktop points.
export async function sampleScreen(desktop: Desktop) {
  const shot = await desktop.callFull("screenshot", { max_width: 1920, preserve_mapping: true });
  const dims = /logical screen (\d+)x(\d+) at origin (-?\d+),(-?\d+)/.exec(shot.text);
  if (/Screen Recording permission is missing/.test(shot.text)) throw new Error("Screen Recording permission is missing, so visual results can't be checked. Allow it in System Settings > Privacy & Security, then restart the app.");
  if (!dims || !shot.images[0] || /WARNING/.test(shot.text)) throw new Error("Cannot verify the target display. Check Screen Recording access and display selection.");
  const [, w, h, x, y] = dims.map(Number);
  const png = PNG.sync.read(Buffer.from(shot.images[0], "base64"));
  return { w, h, x, y, png };
}
export type Frame = Awaited<ReturnType<typeof sampleScreen>>;

export function inside(frame: Frame, [x,y]: Pt) {
  return x >= frame.x && y >= frame.y && x < frame.x + frame.w && y < frame.y + frame.h;
}

// Sample along the intended path, ignoring changes elsewhere (clocks, toolbars, etc.).
export function pathChanged(a: Frame, b: Frame, points: Pt[]): boolean {
  const {width, height} = a.png;
  if (a.w !== b.w || a.h !== b.h || a.x !== b.x || a.y !== b.y || width !== b.png.width || height !== b.png.height) return false;
  let checked = 0, changed = 0;
  const rx = Math.ceil(config.pathRadius*width/a.w), ry = Math.ceil(config.pathRadius*height/a.h);
  for (let i = 1; i < points.length; i++) {
    const [x,y] = points[i-1], dx = points[i][0]-x, dy = points[i][1]-y;
    const count = Math.min(100, Math.max(1, Math.ceil(Math.hypot(dx,dy)/4)));
    for (let j = 0; j < count; j++) {
      const px = Math.floor((x + dx*j/count - a.x)*width/a.w);
      const py = Math.floor((y + dy*j/count - a.y)*height/a.h);
      checked++;
      let hit = false;
      for (let yy = Math.max(0,py-ry); yy <= Math.min(height-1,py+ry) && !hit; yy++)
        for (let xx = Math.max(0,px-rx); xx <= Math.min(width-1,px+rx) && !hit; xx++) {
          const k = (yy*width+xx)*4;
          for (let c = k; c < k+3; c++) if (Math.abs(a.png.data[c]-b.png.data[c]) >= config.pixelDelta) hit = true;
        }
      if (hit) changed++;
    }
  }
  return checked > 0 && changed >= Math.ceil(checked * config.pathCoverage);
}

export function requireRegion(frame: Frame, [x,y,w,h]: Region): void {
  if (!inside(frame,[x,y]) || x+w > frame.x+frame.w+1 || y+h > frame.y+frame.h+1) // 1 point: rounding from image pixels
    throw new Error("The requested region is outside the captured display. Recheck its bounds.");
}

export function regionChanged(a: Frame, b: Frame, region: Region): boolean {
  requireRegion(a, region);
  const { width, height } = a.png;
  if (a.w !== b.w || a.h !== b.h || a.x !== b.x || a.y !== b.y || width !== b.png.width || height !== b.png.height) return false;
  const [x,y,w,h] = region;
  const left = Math.floor((x-a.x)*width/a.w), top = Math.floor((y-a.y)*height/a.h);
  const right = Math.min(width, Math.ceil((x+w-a.x)*width/a.w)), bottom = Math.min(height, Math.ceil((y+h-a.y)*height/a.h));
  const threshold = Math.max(1,Math.ceil((right-left)*(bottom-top)*config.regionCoverage));
  let changes = 0;
  for (let row = top; row < bottom; row++) for (let col = left; col < right; col++) {
    const k = 4*(row*width+col);
    for (let c = k; c < k+3; c++) {
      if (Math.abs(a.png.data[c]-b.png.data[c]) >= config.pixelDelta) {
        if (++changes >= threshold) return true;
        break;
      }
    }
  }
  return false;
}

/** The input was sent, but the pixel check couldn't confirm all of it. */
export class Unconfirmed extends Error {}

/** Did anything change on the path itself (a mark), or in the area it covers (a moved or selected object)? */
function changedAround(a: Frame, b: Frame, path: Pt[]): boolean {
  if (pathChanged(a, b, path)) return true;
  const r = config.pathRadius, xs = path.map(p => p[0]), ys = path.map(p => p[1]);
  const x = Math.max(a.x, Math.min(...xs) - r), y = Math.max(a.y, Math.min(...ys) - r);
  const right = Math.min(a.x + a.w, Math.max(...xs) + r), bottom = Math.min(a.y + a.h, Math.max(...ys) + r);
  return regionChanged(a, b, [x, y, right - x, bottom - y]);
}

/** Execute pointer paths with a checkpoint before continuing a series of gestures. */
export async function performPaths(desktop: Desktop, paths: Pt[][], send: (points: Pt[], index: number) => Promise<void>) {
  const before = await sampleScreen(desktop);
  if (paths.some(path => path.some(pt => !inside(before, pt)))) throw new Error("Target outside the captured display. Recheck bounds.");
  const observe = async () => {
    await new Promise(resolve => setTimeout(resolve, config.settleMs));
    return sampleScreen(desktop);
  };
  await send(paths[0], 0);
  let first = await observe();
  for (let i = 0; i < 2 && !changedAround(before, first, paths[0]); i++) first = await observe(); // slow to render
  if (!changedAround(before, first, paths[0])) {
    // One path may legitimately leave nothing to see; a series is stopped before it repeats a mistake.
    if (paths.length === 1) throw new Unconfirmed("No visible change around the path. Check focus, input mode and target before retrying.");
    throw new Error("No visible change around the first path. Check focus, input mode and target before retrying.");
  }
  if (paths.length === 1) return;
  for (let i = 1; i < paths.length; i++) await send(paths[i], i);
  const last = await observe();
  const missing = paths.slice(1).flatMap((path,i) => changedAround(first, last, path) ? [] : [i+2]);
  if (missing.length) throw new Unconfirmed(`Could not verify paths ${missing.join(", ")}. Inspect before correcting. Do not repeat the entire batch.`);
}
