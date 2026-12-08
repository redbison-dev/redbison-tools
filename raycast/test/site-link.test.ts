import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { siteLink } from "../src/lib/site-link";

describe("siteLink", () => {
  it("tags a redbison.dev page with Raycast as its source", () => {
    expect(siteLink("https://redbison.dev/hash-generator")).toBe(
      "https://redbison.dev/hash-generator?utm_source=raycast&utm_medium=app",
    );
    expect(siteLink("https://redbison.dev")).toBe("https://redbison.dev/?utm_source=raycast&utm_medium=app");
  });

  it("keeps an existing query and fragment", () => {
    expect(siteLink("https://redbison.dev/plugins?tab=vscode#install")).toBe(
      "https://redbison.dev/plugins?tab=vscode&utm_source=raycast&utm_medium=app#install",
    );
  });

  it("leaves other hosts, tagged links and non-URLs alone", () => {
    for (const url of [
      "https://mcp.redbison.dev",
      "https://redbison.dev.example.com/x",
      "https://redbison.dev/x?utm_source=blog",
      "nope",
    ]) {
      expect(siteLink(url), url).toBe(url);
    }
  });
});

describe("where the tag is used", () => {
  const read = (file: string) => readFileSync(resolve(__dirname, "../src", file), "utf8");

  it("every Open in Browser action goes through siteLink", () => {
    for (const file of [
      "search-tools.tsx",
      "run-utility.tsx",
      "components/OptionsForm.tsx",
      "components/ResultView.tsx",
    ]) {
      const opens = read(file).match(/<Action\.OpenInBrowser[^>]*>/g) ?? [];
      expect(opens.length, file).toBeGreaterThan(0);
      for (const open of opens) expect(open, file).toContain("url={siteLink(");
    }
  });

  it("copied URLs and Markdown links stay bare", () => {
    const search = read("search-tools.tsx");
    expect(search).toContain('<Action.CopyToClipboard title="Copy URL" content={tool.url} />');
    expect(search).toContain("content={`[${tool.name}](${tool.url})`}");
  });
});
