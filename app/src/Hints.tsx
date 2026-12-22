// Hints for whatever the mouse or the keyboard focus is on: what it does and its shortcut. The closed bar
// has no room around it, so there a hint takes the place of the bar's text.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { onTauriEvent, until } from "./api";

interface Hint { text: string; keys?: string; at: DOMRect; over?: DOMRect }
const DELAY = 220;

export default function Hints() {
  const [hint, setHint] = useState<Hint | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined, on: Element | null = null, showing = false;
    const hide = () => { clearTimeout(timer); on = null; showing = false; setHint(null); };
    const show = (el: HTMLElement) => {
      if (!el.isConnected) return;
      const over = document.querySelector(".panel") ? undefined : el.closest(".pill-bar")?.querySelector(".bar-text")?.getBoundingClientRect();
      if (!over && !document.querySelector(".panel")) return; // you are typing there
      showing = true;
      setHint({ text: el.dataset.tip!, keys: el.dataset.keys, at: el.getBoundingClientRect(), over });
    };
    const point = (e: Event) => {
      if (e.type === "mouseover" || (e.target as Element).matches?.(":focus-visible")) look(e.target as Element);
    };
    const look = (at: Element | null) => {
      const el = at?.closest?.<HTMLElement>("[data-tip]") ?? null;
      if (el === on) return;
      if (!el) return hide();
      clearTimeout(timer);
      on = el;
      if (showing) show(el); else timer = setTimeout(() => show(el), DELAY);
    };
    // While another app is in front, only the window itself knows where the mouse is.
    const off = until(onTauriEvent<[number, number] | null>("ov://pointer", (p) => (p ? look(document.elementFromPoint(p[0], p[1])) : hide())));
    const away = ["mousedown", "keydown", "focusout", "blur"] as const;
    document.addEventListener("mouseover", point);
    document.addEventListener("focusin", point);
    document.documentElement.addEventListener("mouseleave", hide);
    for (const type of away) window.addEventListener(type, hide, true);
    return () => {
      hide(); off();
      document.removeEventListener("mouseover", point);
      document.removeEventListener("focusin", point);
      document.documentElement.removeEventListener("mouseleave", hide);
      for (const type of away) window.removeEventListener(type, hide, true);
    };
  }, []);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !hint || hint.over) return;
    const { offsetWidth: w, offsetHeight: h } = el, { at } = hint;
    const room = document.querySelector(".pill-win")!.getBoundingClientRect(); // the page is larger than the window
    el.style.left = `${Math.max(room.left + 6, Math.min(room.right - w - 6, at.left + at.width / 2 - w / 2))}px`;
    el.style.top = `${at.top - room.top > h + 10 ? at.top - h - 6 : at.bottom + 6}px`;
  }, [hint]);
  if (!hint) return null;
  const { over } = hint;
  return (
    <div ref={box} key={over ? "over" : "by"} className={over ? "hover-hint over" : "hover-hint"} role="tooltip" style={over && { left: over.left, top: over.top, width: over.width, height: over.height }}>
      <span>{hint.text}</span>{hint.keys && <span className="kb">{hint.keys}</span>}
    </div>
  );
}
