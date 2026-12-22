// Keyboard shortcuts that work anywhere. They are registered in src-tauri/src/lib.rs; keep both in step.
const ALT = /Mac/i.test(globalThis.navigator?.platform ?? "") ? "Option" : "Alt";
export const KEYS = {
  panel: `${ALT}+Space`, draw: `${ALT}+D`,
  mic: `Ctrl+${ALT}+M`, newTask: `Ctrl+${ALT}+N`, tasks: `Ctrl+${ALT}+T`, settings: `Ctrl+${ALT}+S`,
  stop: "Esc Esc",
};
/** For an element that shows a hint while you point at it: what it does, and its shortcut. */
export const tip = (text: string, keys?: string) => ({ "data-tip": text, "data-keys": keys });
