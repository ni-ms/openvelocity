// Settings, shown inside the panel. Switches save at once and text fields when you leave them.
// The planner has its own Save button, because half a change there would break the next request.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { api, known, load, post, remember, tauri } from "./api";
import Icon, { type IconName } from "./Icon";
import Lessons from "./Lessons";
import { tip } from "./shortcuts";

const TABS = [["Planner", "planner"], ["Desktop", "screen"], ["Voice", "mic"], ["Memory", "book"], ["Logs", "file"]] as const satisfies readonly (readonly [string, IconName])[];
type Tab = typeof TABS[number][0];
let lastTab: Tab = "Planner"; // reopen where you left off
export const showTab = (tab: Tab): void => { lastTab = tab; };

export default function Settings({ onBack }: { onBack: () => void }) {
  const [tab, setTab] = useState<Tab>(lastTab);
  const [s, setS] = useState<any>(() => known("/api/settings") ?? null);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const say = useCallback((text: string, bad = false) => {
    clearTimeout(timer.current);
    setNote({ text, bad });
    if (!bad) timer.current = setTimeout(() => setNote(null), 1500);
  }, []);
  useEffect(() => { load("/api/settings").then(setS, (e) => say(e.message, true)); return () => clearTimeout(timer.current); }, [say]);

  const save = useCallback(async (patch: Record<string, unknown>) => {
    let before: any;
    setS((cur: any) => { before = cur; return { ...cur, ...patch }; }); // show it at once
    try { setS(remember("/api/settings", await api("/api/settings", { method: "PUT", body: patch }))); say("Saved"); return true; }
    catch (e: any) { setS(before); say(`Not saved. ${e.message}`, true); return false; }
  }, [say]);

  const pick = (t: Tab) => { lastTab = t; setTab(t); };
  const keys = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    const n = (TABS.findIndex(([t]) => t === tab) + step + TABS.length) % TABS.length;
    pick(TABS[n][0]);
    (e.currentTarget.children[n] as HTMLElement).focus();
  };
  return (<>
    <div className="head">
      <button className="gbtn plain square" aria-label="Back" {...tip("Back")} onClick={onBack}><Icon name="chevron" point="left" /></button>
      <h1>Settings</h1>
      <span className={note?.bad ? "error-text" : "hint"} role="status">{note?.text}</span>
      <button className="gbtn" onClick={() => tauri("quit_app")}>Quit OpenVelocity</button>
    </div>
    <div className="toolbar" role="tablist" aria-label="Settings sections" onKeyDown={keys}>
      {TABS.map(([t, icon]) => (
        <button key={t} role="tab" id={`tab-${t}`} aria-selected={t === tab} aria-controls="settings-body" tabIndex={t === tab ? 0 : -1} onClick={() => pick(t)}>
          <Icon name={icon} size={20} />{t}
        </button>))}
    </div>
    <div className="settings" key={tab} id="settings-body" role="tabpanel" aria-labelledby={`tab-${tab}`}>
      {!s ? <span className="hint">Loading</span>
        : tab === "Memory" ? <Memory s={s} save={save} /> : tab === "Planner" ? <Planner saved={s} save={save} /> : tab === "Desktop" ? <Desktop s={s} save={save} say={say} />
        : tab === "Voice" ? <Voice s={s} save={save} /> : <Logs s={s} save={save} />}
    </div>
  </>);
}

type Save = (patch: Record<string, unknown>) => Promise<boolean>;

function Row({ id, label, hint, wide, children }: { id: string; label: string; hint?: ReactNode; wide?: boolean; children: ReactNode }) {
  return (
    <div className="row">
      <label htmlFor={id}>{label}{hint && <span className="hint">{hint}</span>}</label>
      <div className={wide ? "control wide" : "control"}>{children}</div>
    </div>
  );
}

function Switch({ id, label, hint, on, set }: { id: string; label: string; hint: string; on: boolean; set: (on: boolean) => void }) {
  return <Row id={id} label={label} hint={hint}><input id={id} type="checkbox" role="switch" className="switch" checked={on} onChange={(e) => set(e.target.checked)} /></Row>;
}

function Select({ id, value, set, children }: { id: string; value: string; set: (v: string) => void; children: ReactNode }) {
  return <span className="select"><select id={id} className="input" value={value} onChange={(e) => set(e.target.value)}>{children}</select><Icon name="chevron" point="down" /></span>;
}

/** Saves when you leave the field or press Return, and only if it changed. Escape puts the old text back. */
function Field({ id, value, set, type = "text", placeholder }: { id: string; value: string; set: (v: string) => void; type?: string; placeholder?: string }) {
  return <input key={value} id={id} type={type} className="input" defaultValue={value} placeholder={placeholder} autoComplete="off" spellCheck={false}
    onBlur={(e) => { if (e.target.value !== value) set(e.target.value); }}
    onKeyDown={(e) => {
      if (e.key === "Enter") e.currentTarget.blur();
      if (e.key === "Escape") { e.preventDefault(); e.currentTarget.value = value; e.currentTarget.blur(); }
    }} />;
}

const modelsOf = (provider: string) => `/api/models?provider=${encodeURIComponent(provider)}`;
interface Provider { id: string; label: string; ownLogin: boolean; model: string; hasBaseUrl: boolean }
interface Level { id: string; name: string; hint?: string }
interface Model { id: string; name: string; group?: string; isDefault?: boolean; levels?: Level[] }
/** For providers that list their models without levels. */
const USUAL: Level[] = [{ id: "low", name: "Low" }, { id: "medium", name: "Medium" }, { id: "high", name: "High" }];

function Planner({ saved, save }: { saved: any; save: Save }) {
  const [draft, setDraft] = useState<any>(saved);
  const [providers, setProviders] = useState<Provider[]>(() => known("/api/providers") ?? []);
  const [found, setFound] = useState<{ provider: string; models: Model[]; error?: string } | null>(() => {
    const m = known<{ models?: Model[]; error?: string }>(modelsOf(saved.provider));
    return m ? { provider: saved.provider, models: m.models ?? [], error: m.error } : null;
  });
  const [saving, setSaving] = useState(false);
  const wanted = useRef({}); // only the latest request may fill the list
  const loadModels = useCallback((provider: string) => {
    const latest = wanted.current = {};
    return load(modelsOf(provider)).then((m) => { if (wanted.current === latest) setFound({ provider, models: m.models ?? [], error: m.error }); }).catch(() => {});
  }, []);
  useEffect(() => { void loadModels(saved.provider); load("/api/providers").then(setProviders).catch(() => {}); }, [loadModels, saved.provider]);

  const FIELDS = ["provider", "model", "apiKey", "baseUrl", "thinking"];
  const changed = FIELDS.some((k) => (draft[k] ?? "") !== (saved[k] ?? ""));
  const now = providers.find((p) => p.id === draft.provider);
  const ownLogin = now?.ownLogin; // no key or address to enter, and its models can be listed before saving
  const set = (k: string) => (v: string) => setDraft((d: any) => ({ ...d, [k]: v }));
  const here = found?.provider === draft.provider ? found : null, listed = here?.models ?? [];
  const chosen = listed.find((m) => (draft.model ? m.id === draft.model : m.isDefault));
  const thinking = draft.thinking ?? "auto", offered = chosen?.levels ?? USUAL, level = offered.find((l) => l.id === thinking);
  const groups = [...new Set(listed.map((m) => m.group))];
  // Its default model is saved as "", so that it stays the default when the provider moves on to a newer one.
  const follows = ownLogin && !now?.model ? listed.find((m) => m.isDefault)?.id : undefined;
  const valueOf = (id: string) => (id === follows ? "" : id);
  const pickModel = (id: string) => {
    const next = listed.find((m) => (id ? m.id === id : m.isDefault)), has = !next?.levels || next.levels.some((l) => l.id === thinking);
    setDraft((d: any) => ({ ...d, model: id, thinking: has ? thinking : "auto" })); // every model has its own levels
  };
  const submit = async () => {
    setSaving(true);
    if (await save(Object.fromEntries(FIELDS.map((k) => [k, draft[k] ?? ""])))) await loadModels(draft.provider);
    setSaving(false);
  };
  useEffect(() => setDraft(saved), [saved]);
  const text = (id: string, placeholder: string, type = "text") =>
    <input id={id} name={id} type={type} className="input" value={draft[id] ?? ""} placeholder={placeholder} autoComplete="off" spellCheck={false} onChange={(e) => set(id)(e.target.value)} />;
  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="group">
        <Row id="provider" label="Provider" wide>
          <Select id="provider" value={draft.provider} set={(provider) => {
            const next = providers.find((p) => p.id === provider);
            setDraft({ ...draft, provider, model: next?.model ?? "", apiKey: "", baseUrl: "", thinking: "auto" });
            void loadModels(provider);
          }}>
            {providers.length ? providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>) : <option value={draft.provider}>{draft.provider}</option>}
          </Select>
        </Row>
        <Row id="model" label="Model" hint={here?.error ? <span className="error-text">{here.error}</span> : listed.length || !here || ownLogin || !now ? undefined : "Save your key to load the list."} wide>
          {listed.length || !here ? (
            <Select id="model" value={valueOf(draft.model || "")} set={pickModel}>
              {!follows && (ownLogin && !now?.model || !draft.model) && <option value="">{ownLogin ? "Default" : "Choose a model"}</option>}
              {draft.model && !listed.some((m) => m.id === draft.model) && <option value={draft.model}>{draft.model}</option>}
              {groups.map((g) => {
                const own = listed.filter((m) => m.group === g).map((m) => <option key={m.id} value={valueOf(m.id)}>{m.name}</option>);
                return groups.length > 1 ? <optgroup key={g} label={g}>{own}</optgroup> : own;
              })}
            </Select>
          ) : text("model", ownLogin ? "Default" : "Model id")}
        </Row>
        {offered.length > 0 && <Row id="thinking" label="Thinking" hint={thinking === "auto" ? "Fastest. Thinks longer only after a step goes wrong." : [level?.hint?.replace(/\.?$/, "."), "Applies to every step: higher levels are slower and use up your plan sooner."].filter(Boolean).join(" ")} wide>
          <Select id="thinking" value={thinking} set={set("thinking")}>
            <option value="auto">Automatic</option>
            {!level && thinking !== "auto" && <option value={thinking}>{thinking}</option>}
            {offered.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </Select>
        </Row>}
        {now && !ownLogin && <Row id="apiKey" label="API key" wide>{text("apiKey", "Paste key", "password")}</Row>}
        {now && !ownLogin && <Row id="baseUrl" label="Address" hint={now?.hasBaseUrl ? "Optional" : undefined} wide>{text("baseUrl", now?.hasBaseUrl ? "Provider default" : "https://example.com/v1", "url")}</Row>}
      </div>
      <div className="actions">
        {changed && <button type="button" className="gbtn" onClick={() => setDraft(saved)}>Discard</button>}
        <button type="submit" className="gbtn solid" disabled={!changed || saving}>{saving ? "Saving" : "Save planner"}</button>
      </div>
    </form>
  );
}

function Desktop({ s, save, say }: { s: any; save: Save; say: (text: string, bad?: boolean) => void }) {
  const [access, setAccess] = useState<any>(() => known<any>("/api/status")?.access ?? null);
  const [busy, setBusy] = useState(false);
  const refresh = () => load("/api/status").then((r) => setAccess(r.access ?? {})).catch((e) => say(e.message, true));
  useEffect(() => { void refresh(); }, []);
  const toggle = async () => {
    setBusy(true);
    try { await post("/api/access", { on: !access?.enabled }); await refresh(); } catch (e: any) { say(e.message, true); }
    setBusy(false);
  };
  return (<>
    <div className="group">
      <Row id="access" label="Desktop access" hint={!access ? "Checking" : <>{access.enabled ? "On. Turns off by itself after 1 hour." : "Off. Needed to open or control apps."}{access.accessibility ? "" : " Accessibility permission is not granted."}</>}>
        <button id="access" className="gbtn" disabled={!access || busy} onClick={toggle}>{access?.enabled ? "Turn off" : "Turn on for 1 hour"}</button>
      </Row>
      <Switch id="review" label="Show me the plan before running it" hint="You approve the first batch of steps." on={!s.autoApprove} set={(on) => save({ autoApprove: !on })} />
      <Switch id="takeover" label="Pause when I use the mouse or keyboard" hint={s.background ? "Only when you use the app it is working in." : "Press Resume or give a new instruction to continue."} on={s.takeover} set={(on) => save({ takeover: on })} />
    </div>
    {s.canWorkBehind && <div className="group">
      <Row id="background" label="Where it works" hint={s.background ? "In one window behind yours, with its own cursor. Your mouse and keyboard stay free." : "With your mouse and keyboard. Works with every app."} wide>
        <Select id="background" value={s.background ? "background" : "front"} set={(v) => save({ background: v === "background" })}>
          <option value="front">On my screen</option>
          <option value="background">In the background</option>
        </Select>
      </Row>
      {s.background && <Row id="parallel" label="Windows at once" hint="For separate tasks, and for requests with independent parts." wide>
        <Select id="parallel" value={String(s.parallel)} set={(v) => save({ parallel: Number(v) })}>
          <option value="1">One</option>
          {[2, 3, 4].map((n) => <option key={n} value={n}>Up to {n}</option>)}
        </Select>
      </Row>}
      <Row id="pip" label="Picture in picture" hint="A small live view of its window." wide>
        <Select id="pip" value={s.pip} set={(v) => save({ pip: v })}>
          <option value="background">In the background only</option>
          <option value="always">For every task</option>
          <option value="off">Off</option>
        </Select>
      </Row>
    </div>}
    <div className="group">
      <Row id="blockedApps" label="Apps it must never use" hint="Hide their windows too. A screenshot of another app can still show them." wide>
        <Field id="blockedApps" value={s.blockedApps} set={(v) => save({ blockedApps: v })} placeholder="App names, comma separated" />
      </Row>
    </div>
  </>);
}

function Voice({ s, save }: { s: any; save: Save }) {
  const field = (key: string) => ({ id: key, value: s[key] ?? "", set: (v: string) => { void save({ [key]: v }); } });
  return (<>
    <div className="group">
      <Row id="liveEngine" label="Speech recognition" wide>
        <Select id="liveEngine" value={s.liveEngine} set={(v) => save({ liveEngine: v })}>
          <option value="apple">Apple</option>
          <option value="cloud">Cloud API</option>
        </Select>
      </Row>
      {s.liveEngine === "cloud" && <>
        <Row id="sttBaseUrl" label="Address" hint="Any OpenAI-compatible service. Your sentences are sent to it while the mic is on." wide><Field {...field("sttBaseUrl")} type="url" placeholder="https://example.com/v1" /></Row>
        <Row id="sttModel" label="Speech model" wide><Field {...field("sttModel")} placeholder="Model id" /></Row>
        <Row id="sttKey" label="API key" wide><Field {...field("sttKey")} type="password" placeholder="Paste key" /></Row>
      </>}
    </div>
    <div className="group">
      <Row id="knownWords" label="Names to listen for" hint="Separate with commas: people, apps, sites and terms it gets wrong. Installed apps and names from your conversations are known already." wide><Field {...field("knownWords")} placeholder="Names, comma separated" /></Row>
      <Row id="wakeWord" label="Only act when I start with" hint="Leave empty to act on every sentence." wide><Field {...field("wakeWord")} /></Row>
      <Row id="stopWords" label="Stop words" hint="Saying one of these stops the task." wide><Field {...field("stopWords")} /></Row>
    </div>
    <p className="hint">Changes apply the next time you turn the mic on.</p>
  </>);
}

function Memory({ s, save }: { s: any; save: Save }) {
  return (<>
    <div className="group">
      <Switch id="learn" label="Update memory after each request" hint="One short extra model request, for the chat and for later." on={s.learn} set={(on) => save({ learn: on })} />
    </div>
    <Lessons />
  </>);
}

/** Timings, counts and errors, never keys. The file can be opened even while logging is off. */
function Logs({ s, save }: { s: any; save: Save }) {
  const [info, setInfo] = useState<{ dir: string; file: string } | null>(() => known("/api/logs") ?? null);
  const [msg, setMsg] = useState("");
  useEffect(() => { load("/api/logs").then(setInfo).catch(() => {}); }, []);
  const reveal = async () => {
    const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
    try { await revealItemInDir(info!.file); }
    catch {
      try { await revealItemInDir(info!.dir); } // no log yet today
      catch { try { await navigator.clipboard.writeText(info!.dir); setMsg("Folder path copied"); } catch { setMsg("Could not open the folder"); } }
    }
  };
  return (
    <div className="group">
      <Switch id="logging" label="Keep logs" hint="Records timings, results and errors on this Mac to help find problems. Kept for 14 days." on={s.logging} set={(on) => save({ logging: on })} />
      <Row id="reveal" label="Log folder" hint={<span className="path">{info?.dir}</span>}>
        <span className="hint" role="status">{msg}</span><button id="reveal" className="gbtn" disabled={!info} onClick={reveal}>Show</button>
      </Row>
    </div>
  );
}
