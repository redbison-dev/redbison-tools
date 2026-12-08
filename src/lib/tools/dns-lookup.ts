/**
 * Accept what people paste (URLs, mixed case, a trailing root dot) and
 * return a bare hostname, or null if it cannot be a DNS name.
 *
 * The host is cut out the way the WHATWG URL Standard's authority state does
 * for http(s): it ends at the first "/", backslash, "?" or "#" (browsers treat a
 * backslash as a slash in special-scheme URLs, the "invalid-reverse-solidus"
 * case), and everything up to the LAST "@" is userinfo. So
 * "https://evil.test" + backslash + "@bank.example/" is evil.test and "https://a@b@evil.test/"
 * is evil.test, as a browser would connect. A backslash is never valid in a
 * hostname, so splitting on it is safe for inputs without a scheme too.
 */
export function normalizeDomainInput(input: string): string | null {
  let v = input.trim().toLowerCase();
  if (!v) return null;
  v = v.replace(/^[a-z][a-z0-9+.-]*:[/\\]+/, ''); // scheme and its slashes (or backslashes)
  v = v.split(/[/\\?#]/)[0]; // path, query, fragment; a backslash ends the host like "/"
  const at = v.lastIndexOf('@');
  if (at >= 0) v = v.slice(at + 1); // userinfo runs to the last "@"
  v = v.replace(/:\d+$/, ''); // port
  v = v.replace(/\.$/, ''); // root dot
  if (v.length === 0 || v.length > 253) return null;
  const labels = v.split('.');
  const ok = labels.every((l) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(l) || /^xn--[a-z0-9-]+$/.test(l));
  return ok ? v : null;
}

export interface DohRequest {
  url: string;
  method: 'GET';
  headers: Record<string, string>;
}

/**
 * DNS JSON API request. Google, Cloudflare and Quad9 all take
 * GET ?name=&type= with Accept: application/dns-json; a POST to these
 * endpoints must carry binary RFC 8484 wire format, not JSON.
 */
export function buildDohRequest(provider: string, name: string, typeNum: number): DohRequest {
  return {
    url: `${provider}?name=${encodeURIComponent(name)}&type=${typeNum}`,
    method: 'GET',
    headers: { Accept: 'application/dns-json' },
  };
}
