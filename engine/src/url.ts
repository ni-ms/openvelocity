// One strict gate for every web address the agent opens or reads. Catches malformed input
// like TLDs with digits, stray quotes or punctuation, missing schemes,
// credentials in URLs, non-web schemes, and hosts that don't exist (DNS lookup).
import dns from "node:dns/promises";

const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/i;
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/i;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Clean up and validate; returns the normalized URL or throws a message the agent can act on. */
export function normalizeUrl(input: string): string {
  let raw = String(input ?? "").trim().replace(/^[<"'`(\[]+/, "").replace(/[>"'`]+$/, "");
  // Trailing sentence punctuation, and an unbalanced closing bracket, are never part of the address.
  for (let prev = ""; prev !== raw;) {
    prev = raw;
    raw = raw.replace(/[.,;:!?>"'`]+$/, "");
    for (const [o, c] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
      if (raw.endsWith(c) && raw.split(o).length < raw.split(c).length) raw = raw.slice(0, -1);
    }
  }
  if (/\s/.test(raw)) throw new Error(`"${input}" is not a web address (it contains spaces). Search for it instead.`);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^:]+:\d+(\/|$)/.test(raw)) throw new Error(`Only http(s) links can be opened, not "${input}".`);
    raw = "https://" + raw.replace(/^\/+/, "");
  }
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`"${input}" is not a valid web address.`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`Only http(s) links can be opened, not ${u.protocol}`);
  if (u.username || u.password) throw new Error("Links with a username or password in them are not opened.");
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || IPV4.test(host) || host.startsWith("[")) return u.toString();
  const labels = host.split(".");
  if (labels.length < 2) throw new Error(`"${host}" is not a full domain (expected something like name.com).`);
  if (!labels.every((l) => LABEL.test(l))) throw new Error(`"${host}" has characters a domain can't have.`);
  const tld = labels[labels.length - 1];
  if (!TLD.test(tld)) throw new Error(`"${host}" ends in ".${tld}", which is not a real domain ending (endings are letters only). Fix the address.`);
  return u.toString();
}

/** normalizeUrl plus a DNS lookup, so a typo fails here instead of opening a broken page. */
export async function checkUrl(input: string, timeoutMs = 3000): Promise<string> {
  const url = normalizeUrl(input);
  const host = new URL(url).hostname;
  if (host === "localhost" || IPV4.test(host) || host.startsWith("[")) return url;
  const found = await Promise.race([
    dns.lookup(host).then(() => true, (e: any) => (e?.code === "ENOTFOUND" ? false : true)), // other DNS errors: don't block
    new Promise<boolean>((r) => setTimeout(() => r(true), timeoutMs)),                       // slow DNS: don't block
  ]);
  if (!found) throw new Error(`"${host}" doesn't exist (no such site). Check the spelling or search for it.`);
  return url;
}
