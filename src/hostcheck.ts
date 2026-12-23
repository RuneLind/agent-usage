// The Host and Origin check in front of every route.
//
// The dashboard has no login, so a website that points its own name at this
// machine (DNS rebinding) could read stored prompts from the visitor's browser.
// The browser then sends the website's name as `Host`, which is what this
// refuses. A cross-site POST needs no rebinding, so POST checks `Origin` too.
import { isIPv4, isIPv6 } from "node:net";

/** A `Host` value or an origin's authority, split; null when malformed. */
export function parseAuthority(value: string): { name: string; port: number | null } | null {
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9_.-]+)(?::(\d{0,5}))?$/i.exec(value);
  if (!m) return null;
  // `evil.example.` is the same name as `evil.example`.
  const name = m[1]!.toLowerCase().replace(/\.$/, "");
  return name ? { name, port: m[2] ? Number(m[2]) : null } : null;
}

/**
 * Whether `Host` is an IP address, a name with no dot, `host.docker.internal`,
 * or a name in `allowed`. A dotless name is taken for a machine's own name;
 * that is not proof, as a few top-level domains have addresses of their own and
 * a hostile network's DNS can answer for any name.
 */
export function hostAllowed(host: string | null, allowed: readonly string[] = []): boolean {
  const name = host === null ? undefined : parseAuthority(host)?.name;
  if (name === undefined) return false;
  if (name.startsWith("[")) return isIPv6(name.slice(1, -1));
  return (
    isIPv4(name) ||
    !name.includes(".") || // `localhost`, a bare machine name
    name === "host.docker.internal" || // Prometheus and Grafana in Docker
    allowed.some((a) => parseAuthority(a)?.name === name)
  );
}

/**
 * Whether a POST's `Origin` is this server. The capture scripts send none, and
 * browsers always send one on a POST, so an absent one passes.
 */
export function originAllowed(origin: string | null, host: string | null): boolean {
  if (origin === null) return true;
  const m = /^(https?):\/\/(.+)$/i.exec(origin);
  const from = m && parseAuthority(m[2]!);
  const to = host === null ? null : parseAuthority(host);
  if (!m || !from || !to) return false;
  // Both sides omit the scheme's default port (https: a TLS proxy in front).
  const defaultPort = m[1]!.toLowerCase() === "https" ? 443 : 80;
  return from.name === to.name && (from.port ?? defaultPort) === (to.port ?? defaultPort);
}
