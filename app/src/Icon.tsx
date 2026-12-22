// The only icon set in the app. Every arrow is the same chevron, turned to point the right way.
import type { ReactNode } from "react";

const SHAPES = {
  chevron: "M6 3.5 10.5 8 6 12.5",
  check: "M3 8.5 6.5 12 13 4.5",
  close: "M4 4l8 8M12 4l-8 8",
  plus: "M8 3v10M3 8h10",
  alert: "M8 3.5v5.5M8 12v.3",
  sent: "M4.5 11.5 11.5 4.5M6 4.5h5.5V10",
  pause: "M5.5 3.5v9M10.5 3.5v9",
  circle: "M8 4.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7",
  pen: "M3 13l.8-3.2 7-7 2.4 2.4-7 7z",
  box: "M3 3.5h10v9H3z",
  highlight: "M2.5 13h11M5 9.5l5.5-6 2.5 2.3-5.5 6H5z",
  undo: "M5.5 3 2.5 6l3 3M2.5 6h6.5a4 4 0 0 1 0 8H6",
  mic: "M8 1.5A2.5 2.5 0 0 0 5.5 4v3a2.5 2.5 0 0 0 5 0V4A2.5 2.5 0 0 0 8 1.5M3 7.5a5 5 0 0 0 10 0M8 12.5v2",
  settings: "M6.24 3.32L6.49 1.27L9.51 1.27L9.76 3.32L11.17 4.13L13.08 3.33L14.58 5.94L12.93 7.19L12.93 8.81L14.58 10.06L13.08 12.67L11.17 11.87L9.76 12.68L9.51 14.73L6.49 14.73L6.24 12.68L4.83 11.87L2.92 12.67L1.42 10.06L3.07 8.81L3.07 7.19L1.42 5.94L2.92 3.33L4.83 4.13zM8 5.9a2.1 2.1 0 1 0 0 4.2 2.1 2.1 0 0 0 0-4.2",
  planner: "M8 2v3.5M8 10.5V14M2 8h3.5M10.5 8H14M4 4l2 2M10 10l2 2M12 4l-2 2M6 10l-2 2",
  screen: "M3.5 3h9A1.5 1.5 0 0 1 14 4.5v5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 9.5v-5A1.5 1.5 0 0 1 3.5 3M6 13.5h4",
  book: "M3 2.5h8a2 2 0 0 1 2 2v9H5a2 2 0 0 1-2-2zM3 11.5a2 2 0 0 1 2-2h8",
  pointer: "M4 2.5 12.8 7.4 8.8 8.8 7.2 12.8z",
  clock: "M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 0 0 8 2.2M8 5v3.2l2 1.3",
  search: "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9M10.4 10.4 13.5 13.5",
  file: "M4 2h5l3 3v9H4zM6.5 8h3M6.5 11h3",
} as const;
export type IconName = keyof typeof SHAPES;
const TURN = { right: 0, down: 90, left: 180, up: 270 };

export default function Icon({ name, point = "right", size = 16 }: { name: IconName; point?: keyof typeof TURN; size?: number }) {
  return (
    <svg className={`icon icon-${name}`} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={name === "settings" ? 1.3 : 1.75}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={TURN[point] ? { transform: `rotate(${TURN[point]}deg)` } : undefined}>
      <path d={SHAPES[name]} />
    </svg>
  );
}

/** The app's mark, the same drawing as the app icon (src-tauri/icons/icon.svg). */
export function Logo({ size = 24 }: { size?: number }) {
  return (
    <svg className="logo" width={size} height={size} viewBox="100 100 824 824" aria-hidden="true">
      <rect x="100" y="100" width="824" height="824" rx="186" fill="#0d0f12" />
      <g fill="none" strokeWidth="78" strokeLinecap="round" strokeLinejoin="round">
        <path d="M578 317A224 224 0 1 0 578 707" stroke="#f2f3f5" />
        <path d="M640 372 780 512 640 652" stroke="#5b8cff" />
      </g>
    </svg>
  );
}

/** The agent's own cursor. Its tip is at 2,2 of 24. */
export function Pointer({ color, size = 28 }: { color: string; size?: number }) {
  return (
    <svg className="pointer" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5.1 2.3 21.2 9.2c1.7.7 1.6 3.1-.1 3.7l-5.6 1.8a2 2 0 0 0-1.3 1.3l-1.9 5.6c-.6 1.7-3 1.8-3.7.1L2.3 5.1C1.5 3.3 3.3 1.5 5.1 2.3Z" fill={color} stroke="#fff" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}

export function Grip({ onMouseDown }: { onMouseDown: (e: React.MouseEvent) => void }) {
  const dots: ReactNode[] = [2, 7, 12].flatMap(y => [2, 6].map(x => <circle key={`${x}${y}`} cx={x} cy={y} r="1.3" />));
  return (
    <span className="grip" data-tip="Drag to move" onMouseDown={onMouseDown}>
      <svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor" aria-hidden="true">{dots}</svg>
    </span>
  );
}
