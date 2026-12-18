import assert from "node:assert/strict";
import { test } from "node:test";
import { officialAnnualValues, projectNewPrices } from "./insee-ipc.mjs";

const row = (period, value, quality = "DEF") =>
  `<Obs OBS_VALUE="${value}" OBS_QUAL="${quality}" TIME_PERIOD="${period}"/>`;

test("accepts official signed annual inflation, not monthly or provisional data", () => {
  const xml = row(2024, 2) + row(2025, 0) + row(2026, -0.5) +
    row(2027, 1, "PROV") + row("2027-01", 102) + row(2028, "") +
    '<Obs TIME_PERIOD="2029" OBS_VALUE="108" OBS_STATUS="P"/>';
  assert.deepEqual(officialAnnualValues(xml), { 2024: 2, 2025: 0, 2026: -0.5 });
  assert.deepEqual(officialAnnualValues(xml, { positiveOnly: true }), { 2024: 2 });
});

test("deduplicates annual observations and drops conflicting values", () => {
  const xml = row(2025, 100) + row(2025, 100) + row(2026, 105) + row(2026, 106);
  assert.deepEqual(officialAnnualValues(xml), { 2025: 100 });
});

test("uses a single official annual series for the anchor and new prices", () => {
  const xml = row(2024, 95) + row(2025, 100) + row(2026, 105) +
    row(2027, 108, "PRO") + row("2028-01", 200);
  const existing = Object.freeze({ 2015: 1, 2024: 1.9 });
  const index = officialAnnualValues(xml, { positiveOnly: true });
  assert.deepEqual(index, { 2024: 95, 2025: 100, 2026: 105 });
  assert.deepEqual(projectNewPrices(index, existing, 2026), { 2026: 2.1 });
  assert.deepEqual(projectNewPrices({ 2026: 105 }, existing, 2026), {});
  assert.deepEqual(projectNewPrices({ 2024: 95, 2026: 300 }, existing, 2026), {});
  assert.deepEqual(projectNewPrices(index, { ...existing, 2026: 2.12 }, 2026), {});
});
