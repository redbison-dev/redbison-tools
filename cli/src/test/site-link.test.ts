import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { siteLink } from '../site-link';
import { TOOLS } from '../catalog';
import { toolHelp } from '../help';

describe('siteLink', () => {
  it('tags a tool page with the CLI as its source', () => {
    expect(siteLink('https://redbison.dev/hash-generator')).toBe(
      'https://redbison.dev/hash-generator?utm_source=cli&utm_medium=app',
    );
  });

  it('keeps an existing query and fragment', () => {
    expect(siteLink('https://redbison.dev/plugins?tab=vscode#install')).toBe(
      'https://redbison.dev/plugins?tab=vscode&utm_source=cli&utm_medium=app#install',
    );
  });

  it('leaves other hosts, already tagged links and non-URLs alone', () => {
    for (const url of [
      'https://mcp.redbison.dev',
      'https://example.com/redbison.dev',
      'https://redbison.dev.example.com/x',
      'http://redbison.dev/x',
      'https://redbison.dev/x?utm_source=blog',
      'not a url',
    ]) {
      expect(siteLink(url), url).toBe(url);
    }
  });

  it('every catalogue URL comes out tagged and still points at the same page', () => {
    for (const tool of TOOLS) {
      const tagged = new URL(siteLink(tool.url));
      const bare = new URL(tool.url);
      expect(tagged.origin + tagged.pathname, tool.id).toBe(bare.origin + bare.pathname);
      expect(tagged.searchParams.get('utm_source'), tool.id).toBe('cli');
    }
  });
});

describe('where the tag is used', () => {
  it('the catalogue itself stays bare, because scripts read it', () => {
    for (const tool of TOOLS) expect(tool.url, tool.id).not.toContain('utm_');
  });

  it('help prints the tagged page link', () => {
    const tool = TOOLS.find((t) => t.id === 'hash')!;
    expect(toolHelp(tool)).toContain(`Online: ${siteLink(tool.url)}`);
  });

  it('the browser is opened through siteLink', () => {
    const app = readFileSync(resolve(__dirname, '../tui/app.ts'), 'utf8');
    expect(app).toContain('deps.open(siteLink(effect.url))');
  });
});
