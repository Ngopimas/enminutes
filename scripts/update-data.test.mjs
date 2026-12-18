import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const moduleSource = `const data = {
  "011814640": [["2025", 0.9], ["2026", 1.7], ["2027", 5, "PROV"]],
  "000442615": [["2025", 4.05], ["2026", 4.20]],
  "011814922": [["2025", 100], ["2026", 110]],
  "011815078": [["2024", 100], ["2026", 110]],
  "011815122": [["2026", 108]],
};
globalThis.Date = class extends Date {
  constructor(...args) {
    super(...(args.length ? args : ["2026-12-14T12:00:00Z"]));
  }
};
globalThis.fetch = async (url) => {
  const match = new URL(url).pathname.match(/[0-9]+$/);
  const rows = (data[match[0]] ?? []).map(([period, value, quality = "DEF"]) =>
    '<Obs TIME_PERIOD="' + period + '" OBS_VALUE="' + value + '" OBS_QUAL="' + quality + '"/>'
  ).join("");
  return new Response("<Series " + " ".repeat(120) + ">" + rows + "</Series>");
};`;

function historicalValues(source) {
  return [...source.matchAll(/\b(\d{4}):\s*(-?[\d.]+)/g)]
    .filter(([, year]) => Number(year) <= 2025)
    .map(([, year, value]) => [year, Number(value)]);
}

test("annual updater writes only new valid data and is idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "enminutes-updater-"));
  try {
    cpSync(new URL(".", import.meta.url), join(dir, "scripts"), { recursive: true });
    cpSync(new URL("../client/src/lib/", import.meta.url), join(dir, "client/src/lib"), {
      recursive: true,
    });
    writeFileSync(join(dir, "mock.mjs"), moduleSource);
    const read = (file) => readFileSync(join(dir, "client/src/lib", file), "utf8");
    const run = () => execFileSync(process.execPath,
      ["--import", "./mock.mjs", "scripts/update-data.mjs", "--write"],
      { cwd: dir, encoding: "utf8" },
    );
    const files = ["products.ts", "macroeconomics.ts"];
    const before = files.map((file) => historicalValues(read(file)));
    assert.ok(before.every((values) => values.length > 10));

    const log = run();
    for (const change of [
      "Inflation: added 2026 → 1.7%",
      "baguette: added 2026 → 1.05 €",
      "oeufs: added 2026 → 3.41 €",
      "pommes_de_terre: added 2026 → 1.76 €",
    ]) {
      assert.ok(log.includes(change), change);
    }
    assert.doesNotMatch(log, /sucre: added|001759970|001762\d{3}|added 2027/);
    assert.match(log, /- \[ \] essence .*Retired HICP series/);
    assert.deepEqual(files.map((file) => historicalValues(read(file))), before);
    assert.match(run(), /No changes detected\. Data is up to date/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
