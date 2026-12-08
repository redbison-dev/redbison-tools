/**
 * Marks a link to redbison.dev with where it came from, so a visit that
 * starts in the terminal shows up as one in the site's analytics. Without
 * it the browser sends no referrer and the visit is counted as "direct":
 * in the CLI's first three weeks the site could attribute no visits to it.
 *
 * Only links this program opens or prints for clicking are tagged. Catalogue
 * data (`tool.url`, `search --json`) stays the bare page address, because
 * scripts and people copy those on.
 */
const SITE = 'https://redbison.dev';

export function siteLink(url: string, source = 'cli', medium = 'app'): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.origin !== SITE || parsed.searchParams.has('utm_source')) return url;
  parsed.searchParams.set('utm_source', source);
  parsed.searchParams.set('utm_medium', medium);
  return parsed.toString();
}
