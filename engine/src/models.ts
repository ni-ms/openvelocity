// What a provider says about its models: their names and the thinking levels each one takes.
export interface Level { id: string; name: string; hint?: string }
/** levels: empty when the model has none, undefined when the provider does not say. */
export interface ModelInfo { id: string; name: string; group?: string; isDefault?: boolean; levels?: Level[] }

const ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const rank = (id: string) => (ORDER.indexOf(id) + 1 || ORDER.length + 1);
/** Levels as the provider lists them, from least to most. Names and hints are its own if it has any. */
export function levels(list: (string | { id: string; name?: string; hint?: string })[]): Level[] {
  return list.map((l) => (typeof l === "string" ? { id: l } : l) as Partial<Level> & { id: string })
    .map(({ id, name, hint }) => ({ id, name: name || (id === "xhigh" ? "Extra high" : id[0].toUpperCase() + id.slice(1)), ...(hint ? { hint } : {}) }))
    .sort((a, b) => rank(a.id) - rank(b.id));
}

/** One entry of a GET /models reply. Anthropic and OpenRouter list the levels, most others only ids. */
export function fromApi(m: any): ModelInfo {
  const id = String(m.id ?? m.name ?? ""), effort = m.capabilities?.effort;
  const offered = effort ? Object.keys(effort).filter((k) => effort[k]?.supported === true)
    : m.reasoning?.supported_efforts ?? (Array.isArray(m.supported_parameters) && !m.supported_parameters.includes("reasoning") ? [] : undefined);
  return { id, name: String(m.display_name ?? m.name ?? id), ...(Array.isArray(offered) ? { levels: levels(offered.map(String)) } : {}) };
}
