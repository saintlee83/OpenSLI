import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("the extension's texts", () => {
  it("are there in every language, for every place that asks for one", () => {
    const en = JSON.parse(read("public/_locales/en/messages.json")) as Record<string, { message: string }>;
    const ko = JSON.parse(read("public/_locales/ko/messages.json")) as typeof en;
    expect(Object.keys(ko)).toEqual(Object.keys(en));
    // src/*.ts is held to the keys by its types; these two are not
    const asked = [...(read("panel.html") + read("public/manifest.json")).matchAll(/data-i18n(?:-label)?="(\w+)"|__MSG_(\w+)__/g)].map((m) => m[1] ?? m[2]!);
    expect(asked.length).toBeGreaterThan(20);
    expect(asked.filter((key) => !(key in en))).toEqual([]);
    // the values put into a text have a place in both
    for (const key in en) expect(ko[key]!.message.match(/\$\d/g), key).toEqual(en[key]!.message.match(/\$\d/g));
  });
});
