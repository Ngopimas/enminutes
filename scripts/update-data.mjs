#!/usr/bin/env node
/**
 * Pouvoir d'Achat - Data Update Script
 *
 * Fetches the latest SMIC rates, product prices, and CPI inflation data
 * from INSEE, then updates salary-rates.ts, macroeconomics.ts and products.ts.
 *
 * Usage:
 *   node scripts/update-data.mjs              # dry-run (prints what would change)
 *   node scripts/update-data.mjs --write      # write updated data files
 *
 * Data sources (all from INSEE SDMX API - no auth required):
 *   - SMIC monthly net:   idbank 000879878
 *   - Product prices:     IPC/IRL + "Prix moyens annuels" series
 *   - CPI inflation:      IPC ensemble (base 100 = 2025), idbank 011814640
 *
 * The script is intentionally conservative:
 *   - It only ADDS new years, never modifies historical data
 *   - If a fetch fails, it skips that source (no partial corruption)
 *   - All changes are logged for review before committing
 */

import { readFileSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import {
  officialAnnualValues, projectNewPrices,
} from "./insee-ipc.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
// After the data split, salary/macro data lives in these files:
const SALARY_FILE = resolve(__dirname, "../client/src/lib/salary-rates.ts");
const MACRO_FILE = resolve(__dirname, "../client/src/lib/macroeconomics.ts");
const PRODUCTS_FILE = resolve(__dirname, "../client/src/lib/products.ts");
const WRITE_MODE = process.argv.includes("--write");

// ─── Configuration ─────────────────────────────────────────────

/**
 * SMIC monthly net (after CSG/CRDS) - INSEE series 000879878
 * Monthly data for 151.67h (35h/week). We take January value for each year,
 * then divide by 151.67 to get the net hourly rate.
 * Source: https://www.insee.fr/fr/statistiques/serie/000879878
 */
const SMIC_IDBANK = "000879878";
const SMIC_MONTHLY_HOURS = 151.67;

/**
 * CPI inflation - IPC ensemble, base 100 = 2025, idbank 011814640
 * INSEE publishes the annual change in the average CPI directly (percent).
 * Source: https://www.insee.fr/fr/statistiques/serie/011814640
 * Monthly base-2025 counterpart: https://www.insee.fr/fr/statistiques/serie/011814630
 */
const CPI_IDBANK = "011814640";

/**
 * Mean salary net annual EQTP (all workers) - INSEE DADS, idbank 010752366
 * Annual net salary in euros, converted to hourly by dividing by 1820h.
 * Source: https://www.insee.fr/fr/statistiques/serie/010752366
 */
const MEAN_SALARY_IDBANK = "010752366";

/**
 * Median salary net annual EQTP (all workers) - INSEE DADS, idbank 010752342
 * Annual net salary in euros, converted to hourly by dividing by 1820h.
 * Available from 1996 onward.
 * Source: https://www.insee.fr/fr/statistiques/serie/010752342
 */
const MEDIAN_SALARY_IDBANK = "010752342";

const HOURS_PER_YEAR = 1820; // Standard full-time equivalent hours

/**
 * METHOD A: Products with "Prix moyens annuels de vente au détail" series.
 * These return ACTUAL retail prices in EUR - the most accurate method.
 * idbanks from: https://www.insee.fr/fr/statistiques/series/103157792
 */
const DIRECT_PRICE_MAP = {
  // INSEE publishes €/kg for metropolitan France; this item is one 250 g baguette.
  baguette: { idbank: "000442615", multiplier: 0.25, minYear: 2026 },
  tomates: { idbank: "000641464" },
  oranges: { idbank: "000641386" },
  pommes: { idbank: "000641388" },
};

// METHOD B: reviewed base-2025 annual CPI category proxies, not observed prices.
const ANNUAL_IPC_PRICE_MAP = {
  oeufs: { idbank: "011814922", category: "Œufs" },
  pommes_de_terre: { idbank: "011815078", category: "Pommes de terre fraîches ou de conservation" },
  sucre: { idbank: "011815122", category: "Sucre de canne ou de betterave" },
};

// The old IDs were for unrelated HICP categories such as personal care and
// social protection. Unreviewed replacements stay manual; never change history.
const PRODUCTS_REQUIRING_SOURCE_REVIEW = [
  "essence", "lait", "boeuf", "beurre", "poulet",
  "pates", "huile", "camembert", "vin", "yaourt",
];

/**
 * METHOD C: Products using INSEE IRL (Indice de Référence des Loyers) index.
 * IRL is the legal quarterly rent revision index published by INSEE.
 * idbank 001515333 = IRL national quarterly (base 100 = Q4 2022 reference).
 * We take annual averages and project from an anchor price.
 *
 * IMPORTANT: IRL reflects sitting-tenant rent increases. Market rent estimates
 * (new leases) closely follow IRL in the medium term. Reviewer should spot-check
 * against Observatoire des Loyers (OLAP) and CLAMEUR annual reports.
 * To find idbanks: https://www.insee.fr/fr/statistiques/series/102342213
 */
const IRL_RENT_MAP = {
  loyer_national: { idbank: "001515333", anchorYear: 2015, anchorPrice: 12.0 },
};

// ─── INSEE API fetching ────────────────────────────────────────

const INSEE_BASE = "https://api.insee.fr/series/BDM/V1/data/SERIES_BDM";

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 2000;

async function fetchInseeXml(idbank, startYear = 2015) {
  const url = `${INSEE_BASE}/${idbank}?startPeriod=${startYear}-01`;
  let lastError;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: { Accept: "application/xml" },
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const text = await resp.text();
      if (!text || text.length < 100)
        throw new Error("Empty or invalid response");
      return text;
    } catch (err) {
      lastError = err;
      if (attempt < MAX_RETRIES) {
        console.warn(
          `  ⚠ Attempt ${attempt}/${MAX_RETRIES} failed: ${err.message}. Retrying in ${RETRY_DELAY_MS}ms...`,
        );
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * attempt));
      }
    }
  }
  throw lastError;
}

/**
 * Fetch SMIC net hourly from INSEE (monthly net / 151.67h).
 * Returns { year: rate } using the January value of each year.
 */
async function fetchSmicRates(startYear = 2015) {
  console.log(`  Fetching SMIC net monthly (${SMIC_IDBANK})...`);
  try {
    const xml = await fetchInseeXml(SMIC_IDBANK, startYear);
    const obsRegex = /TIME_PERIOD="(\d{4}-\d{2})"\s+OBS_VALUE="([^"]+)"/g;
    const byYearMonth = {};
    let match;
    while ((match = obsRegex.exec(xml)) !== null) {
      const [, period, value] = match;
      const val = parseFloat(value);
      if (!isNaN(val)) byYearMonth[period] = val;
    }

    // For each year, take the January value (when new SMIC typically takes effect)
    // Convert from monthly net to hourly net: monthly / 151.67
    const rates = {};
    for (const [period, val] of Object.entries(byYearMonth)) {
      const [yearStr, month] = period.split("-");
      const year = parseInt(yearStr);
      if (month === "01" && year >= startYear) {
        rates[year] = +(val / SMIC_MONTHLY_HOURS).toFixed(2);
      }
    }
    return rates;
  } catch (err) {
    console.warn(`  ⚠ Failed to fetch SMIC: ${err.message}`);
    return null;
  }
}

/**
 * Fetch official annual CPI inflation rates (% YoY).
 */
async function fetchInflationRates(startYear = 2015) {
  console.log(`  Fetching CPI inflation (${CPI_IDBANK})...`);
  try {
    const xml = await fetchInseeXml(CPI_IDBANK, startYear);
    return officialAnnualValues(xml);
  } catch (err) {
    console.warn(`  ⚠ Failed to fetch CPI inflation: ${err.message}`);
    return null;
  }
}

/**
 * Fetch direct annual prices from INSEE "Prix moyens annuels" series.
 */
async function fetchDirectPrices(idbank, startYear = 2015, multiplier = 1) {
  console.log(`  Fetching INSEE ${idbank} (direct prices)...`);
  try {
    const xml = await fetchInseeXml(idbank, startYear);
    const prices = Object.fromEntries(
      Object.entries(officialAnnualValues(xml, { positiveOnly: true }))
        .filter(([year]) => Number(year) >= startYear)
        .map(([year, price]) => [year, +(price * multiplier).toFixed(2)]),
    );
    return Object.keys(prices).length > 0 ? prices : null;
  } catch (err) {
    console.warn(`  ⚠ Failed to fetch ${idbank}: ${err.message}`);
    return null;
  }
}

/**
 * Fetch monthly IPC index values and return annual averages.
 */
async function fetchInseeAnnualIndex(idbank, startYear = 2015) {
  console.log(`  Fetching INSEE ${idbank} (IPC index)...`);
  try {
    const xml = await fetchInseeXml(idbank, startYear);
    const obsRegex = /TIME_PERIOD="(\d{4}(?:-\d{2})?)"\s+OBS_VALUE="([^"]+)"/g;
    const monthly = {};
    let match;
    while ((match = obsRegex.exec(xml)) !== null) {
      const year = parseInt(match[1].slice(0, 4));
      const val = parseFloat(match[2]);
      if (!isNaN(val)) {
        if (!monthly[year]) monthly[year] = [];
        monthly[year].push(val);
      }
    }

    const annual = {};
    for (const [year, values] of Object.entries(monthly)) {
      const yr = parseInt(year);
      if (yr < startYear || values.length < 6) continue;
      annual[yr] = +(values.reduce((a, b) => a + b, 0) / values.length).toFixed(
        2,
      );
    }
    return Object.keys(annual).length > 0 ? annual : null;
  } catch (err) {
    console.warn(`  ⚠ Failed to fetch ${idbank}: ${err.message}`);
    return null;
  }
}

function indexToPrice(indexByYear, anchorYear, anchorPrice) {
  const baseIndex = indexByYear[anchorYear];
  if (!baseIndex) return {};
  const prices = {};
  for (const [year, idx] of Object.entries(indexByYear)) {
    prices[parseInt(year)] = +((anchorPrice * idx) / baseIndex).toFixed(2);
  }
  return prices;
}

// ─── File parsing and updating ────────────────────────────────

function readSalaryFile() {
  return readFileSync(SALARY_FILE, "utf-8");
}

function readMacroFile() {
  return readFileSync(MACRO_FILE, "utf-8");
}

function readProductsFile() {
  return readFileSync(PRODUCTS_FILE, "utf-8");
}

function extractPrices(content, productId) {
  const productRegex = new RegExp(
    `${productId}:\\s*\\{[^}]*prices:\\s*\\{([^}]+)\\}`,
    "s",
  );
  const match = content.match(productRegex);
  if (!match) return null;
  const prices = {};
  const pairRegex = /(\d{4})\s*:\s*([\d.]+)/g;
  let m;
  while ((m = pairRegex.exec(match[1])) !== null) {
    prices[parseInt(m[1])] = parseFloat(m[2]);
  }
  return prices;
}

function extractSmicRates(content) {
  const match = content.match(/smicRates[^{]*\{([^}]+)\}/s);
  if (!match) return {};
  const rates = {};
  const pairRegex = /(\d{4})\s*:\s*([\d.]+)/g;
  let m;
  while ((m = pairRegex.exec(match[1])) !== null) {
    rates[parseInt(m[1])] = parseFloat(m[2]);
  }
  return rates;
}

function extractSalaryRates(content, varName) {
  const regex = new RegExp(`${varName}[^{]*\\{([\\s\\S]*?)\\};`, "m");
  const match = content.match(regex);
  if (!match) return {};
  const rates = {};
  const pairRegex = /(\d{4})\s*:\s*([\d.]+)/g;
  let m;
  while ((m = pairRegex.exec(match[1])) !== null) {
    rates[parseInt(m[1])] = parseFloat(m[2]);
  }
  return rates;
}

function replaceSalaryRates(content, varName, newRates) {
  const formatted = formatBlock(newRates);
  const regex = new RegExp(`(${varName}[^{]*)\\{[\\s\\S]*?\\}`, "m");
  return content.replace(regex, `$1${formatted}`);
}

function extractInflationRates(content) {
  const match = content.match(/inflationRates[^{]*\{([^}]+)\}/s);
  if (!match) return {};
  const rates = {};
  const pairRegex = /(\d{4})\s*:\s*([\d.]+)/g;
  let m;
  while ((m = pairRegex.exec(match[1])) !== null) {
    rates[parseInt(m[1])] = parseFloat(m[2]);
  }
  return rates;
}

function formatPrices(prices) {
  const sorted = Object.entries(prices).sort(
    ([a], [b]) => parseInt(a) - parseInt(b),
  );
  return "{" + sorted.map(([y, p]) => `${y}:${p}`).join(",") + "}";
}

function formatBlock(data, perLine = 5) {
  const sorted = Object.entries(data).sort(
    ([a], [b]) => parseInt(a) - parseInt(b),
  );
  const lines = [];
  for (let i = 0; i < sorted.length; i += perLine) {
    const chunk = sorted.slice(i, i + perLine);
    lines.push("  " + chunk.map(([y, r]) => `${y}:${r}`).join(", "));
  }
  return "{\n" + lines.join(",\n") + "\n}";
}

function replacePrices(content, productId, newPrices) {
  const formatted = formatPrices(newPrices);
  const regex = new RegExp(
    `(${productId}:\\s*\\{[^}]*prices:\\s*)\\{[^}]+\\}`,
    "s",
  );
  return content.replace(regex, `$1${formatted}`);
}

function replaceSmicRates(content, newRates) {
  const formatted = formatBlock(newRates);
  return content.replace(/(smicRates[^{]*)\{[^}]+\}/s, `$1${formatted}`);
}

function replaceInflationRates(content, newRates) {
  const formatted = formatBlock(newRates);
  return content.replace(/(inflationRates[^{]*)\{[^}]+\}/s, `$1${formatted}`);
}

// ─── Main ─────────────────────────────────────────────────────

async function main() {
  console.log("Pouvoir d'Achat - Data Updater");
  console.log("==============================\n");

  let salaryContent = readSalaryFile();
  let macroContent = readMacroFile();
  let productsContent = readProductsFile();
  const changes = [];
  const currentYear = new Date().getFullYear();

  // 1. Update SMIC rates (automatically from INSEE API)
  console.log("Step 1: SMIC net hourly rates (INSEE 000879878)");
  const existingSmicRates = extractSmicRates(salaryContent);
  const maxSmicYear = Math.max(...Object.keys(existingSmicRates).map(Number));
  console.log(`  Current data: up to ${maxSmicYear}`);

  const fetchedSmic = await fetchSmicRates(maxSmicYear);
  if (fetchedSmic) {
    let smicUpdated = false;
    for (const [year, rate] of Object.entries(fetchedSmic)) {
      const yr = parseInt(year);
      if (!existingSmicRates[yr]) {
        existingSmicRates[yr] = rate;
        changes.push(`SMIC: added ${yr} → ${rate} €/h`);
        smicUpdated = true;
      }
    }
    if (smicUpdated) {
      // Validate: net hourly should be reasonable (between 5€ and 20€ for recent years)
      for (const [year, rate] of Object.entries(existingSmicRates)) {
        const yr = parseInt(year);
        if (yr >= 2005 && (rate < 5 || rate > 20)) {
          console.error(
            `  ✘ SMIC validation failed: ${yr} → ${rate} €/h is out of range [5-20]. Skipping SMIC update.`,
          );
          smicUpdated = false;
          break;
        }
      }
      if (smicUpdated)
        salaryContent = replaceSmicRates(salaryContent, existingSmicRates);
    } else {
      console.log("  No new SMIC rates available.");
    }
  }

  // 2. Update mean salary rates (INSEE DADS)
  console.log("\nStep 2a: Mean salary net hourly (INSEE 010752366)");
  const existingMeanRates = extractSalaryRates(
    salaryContent,
    "meanSalaryRates",
  );
  const maxMeanYear =
    Object.keys(existingMeanRates).length > 0
      ? Math.max(...Object.keys(existingMeanRates).map(Number))
      : 2024;
  console.log(`  Current data: up to ${maxMeanYear}`);

  try {
    console.log(`  Fetching mean salary (${MEAN_SALARY_IDBANK})...`);
    const meanXml = await fetchInseeXml(MEAN_SALARY_IDBANK, maxMeanYear);
    const meanObsRegex = /TIME_PERIOD="(\d{4})"\s+OBS_VALUE="([^"]+)"/g;
    let meanMatch;
    let meanUpdated = false;
    while ((meanMatch = meanObsRegex.exec(meanXml)) !== null) {
      const year = parseInt(meanMatch[1]);
      const annualNet = parseFloat(meanMatch[2]);
      if (!isNaN(annualNet) && year > maxMeanYear && year <= currentYear) {
        const hourly = +(annualNet / HOURS_PER_YEAR).toFixed(2);
        existingMeanRates[year] = hourly;
        changes.push(
          `Mean salary: added ${year} → ${hourly} €/h (from ${annualNet} €/year)`,
        );
        meanUpdated = true;
      }
    }
    if (meanUpdated) {
      salaryContent = replaceSalaryRates(
        salaryContent,
        "meanSalaryRates",
        existingMeanRates,
      );
    } else {
      console.log("  No new mean salary data available.");
    }
  } catch (err) {
    console.warn(`  ⚠ Failed to fetch mean salary: ${err.message}`);
  }

  // 2b. Update median salary rates (INSEE DADS)
  console.log("\nStep 2b: Median salary net hourly (INSEE 010752342)");
  const existingMedianRates = extractSalaryRates(
    salaryContent,
    "medianSalaryRates",
  );
  const maxMedianYear =
    Object.keys(existingMedianRates).length > 0
      ? Math.max(...Object.keys(existingMedianRates).map(Number))
      : 2024;
  console.log(`  Current data: up to ${maxMedianYear}`);

  try {
    console.log(`  Fetching median salary (${MEDIAN_SALARY_IDBANK})...`);
    const medianXml = await fetchInseeXml(MEDIAN_SALARY_IDBANK, maxMedianYear);
    const medianObsRegex = /TIME_PERIOD="(\d{4})"\s+OBS_VALUE="([^"]+)"/g;
    let medianMatch;
    let medianUpdated = false;
    while ((medianMatch = medianObsRegex.exec(medianXml)) !== null) {
      const year = parseInt(medianMatch[1]);
      const annualNet = parseFloat(medianMatch[2]);
      if (!isNaN(annualNet) && year > maxMedianYear && year <= currentYear) {
        const hourly = +(annualNet / HOURS_PER_YEAR).toFixed(2);
        existingMedianRates[year] = hourly;
        changes.push(
          `Median salary: added ${year} → ${hourly} €/h (from ${annualNet} €/year)`,
        );
        medianUpdated = true;
      }
    }
    if (medianUpdated) {
      salaryContent = replaceSalaryRates(
        salaryContent,
        "medianSalaryRates",
        existingMedianRates,
      );
    } else {
      console.log("  No new median salary data available.");
    }
  } catch (err) {
    console.warn(`  ⚠ Failed to fetch median salary: ${err.message}`);
  }

  // 3. Update CPI inflation rates
  console.log(`\nStep 2: CPI inflation (INSEE ${CPI_IDBANK}, base 2025)`);
  const existingInflation = extractInflationRates(macroContent);
  const maxInflationYear =
    Object.keys(existingInflation).length > 0
      ? Math.max(...Object.keys(existingInflation).map(Number))
      : 2024;
  console.log(`  Current data: up to ${maxInflationYear}`);

  const fetchedInflation = await fetchInflationRates(maxInflationYear);
  if (fetchedInflation) {
    let inflationUpdated = false;
    for (const [year, rate] of Object.entries(fetchedInflation)) {
      const yr = parseInt(year);
      if (
        yr > maxInflationYear &&
        yr <= currentYear &&
        !existingInflation[yr]
      ) {
        existingInflation[yr] = rate;
        changes.push(`Inflation: added ${yr} → ${rate}%`);
        inflationUpdated = true;
      }
    }
    if (inflationUpdated) {
      macroContent = replaceInflationRates(macroContent, existingInflation);
    } else {
      console.log("  No new inflation data available.");
    }
  }

  // 3. Update product prices - Method A (direct prices)
  console.log('\nStep 3a: Direct retail prices (INSEE "Prix moyens annuels")');

  for (const [productId, config] of Object.entries(DIRECT_PRICE_MAP)) {
    console.log(`\n  [${productId}] - direct prices`);

    const existingPrices = extractPrices(productsContent, productId);
    if (!existingPrices) {
      console.warn(
        `  ⚠ Could not find product "${productId}" in products.ts - skipping`,
      );
      continue;
    }

    const maxYear = Math.max(...Object.keys(existingPrices).map(Number));
    console.log(`  Current data: up to ${maxYear}`);

    if (maxYear >= currentYear) {
      console.log(`  Already up to date.`);
      continue;
    }

    const newPrices = await fetchDirectPrices(config.idbank, config.minYear, config.multiplier);
    if (!newPrices) {
      console.log(`  No new data from INSEE.`);
      continue;
    }

    let updated = false;
    for (const [year, price] of Object.entries(newPrices)) {
      if (year > maxYear && year <= currentYear) {
        // Sanity check: direct prices should not jump more than 100% YoY
        const prevYearPrice = existingPrices[year - 1];
        if (
          prevYearPrice &&
          (price / prevYearPrice > 2.0 || price / prevYearPrice < 0.5)
        ) {
          console.warn(
            `  ⚠ ${productId} ${year}: ${price}€ is a ${((price / prevYearPrice - 1) * 100).toFixed(0)}% jump vs ${year - 1} - flagged for review`,
          );
        }
        existingPrices[year] = price;
        changes.push(`${productId}: added ${year} → ${price} € (direct price)`);
        updated = true;
      }
    }

    if (updated) {
      productsContent = replacePrices(
        productsContent,
        productId,
        existingPrices,
      );
      console.log(`  ✓ Updated.`);
    } else {
      console.log(`  No new years available.`);
    }
  }

  // 4. Estimate new prices using the same official index for both years.
  console.log("\nStep 3b: Product estimates from annual CPI indices (base 2025)");
  for (const [productId, { idbank, category }] of Object.entries(ANNUAL_IPC_PRICE_MAP)) {
    const existing = extractPrices(productsContent, productId);
    if (!existing) continue;
    const anchorYear = Math.max(...Object.keys(existing).map(Number));
    if (!Number.isFinite(anchorYear) || anchorYear >= currentYear) continue;
    try {
      const index = officialAnnualValues(await fetchInseeXml(idbank, anchorYear), { positiveOnly: true });
      const estimates = projectNewPrices(index, existing, currentYear);
      for (const [year, price] of Object.entries(estimates)) {
        changes.push(`${productId}: added ${year} → ${price} € (IPC estimate: ${category}, ${idbank}, ${anchorYear} anchor)`);
      }
      if (Object.keys(estimates).length) {
        productsContent = replacePrices(productsContent, productId, { ...existing, ...estimates });
      }
    } catch (err) {
      console.warn(`  ⚠ Failed to fetch ${productId} CPI (${idbank}): ${err.message}`);
    }
  }

  // 5. Update loyer_national via IRL index (Method C)
  console.log("\n\nStep 3c: IRL index-based rent estimates (loyer_national)");
  console.log(
    "  ℹ IRL = Indice de Référence des Loyers (INSEE quarterly). Review against OLAP/CLAMEUR.\n",
  );

  for (const [productId, config] of Object.entries(IRL_RENT_MAP)) {
    console.log(`\n  [${productId}] - IRL estimate`);

    const existingPrices = extractPrices(productsContent, productId);
    if (!existingPrices) {
      console.warn(
        `  ⚠ Could not find product "${productId}" in products.ts - skipping`,
      );
      continue;
    }

    const maxYear = Math.max(...Object.keys(existingPrices).map(Number));
    console.log(`  Current data: up to ${maxYear}`);

    if (maxYear >= currentYear) {
      console.log(`  Already up to date.`);
      continue;
    }

    const indexData = await fetchInseeAnnualIndex(
      config.idbank,
      config.anchorYear,
    );
    if (!indexData) {
      console.log(`  No new data from INSEE IRL.`);
      continue;
    }

    const estimatedPrices = indexToPrice(
      indexData,
      config.anchorYear,
      config.anchorPrice,
    );
    let updated = false;

    for (const [year, price] of Object.entries(estimatedPrices)) {
      if (year > maxYear && year <= currentYear) {
        existingPrices[year] = price;
        changes.push(
          `${productId}: added ${year} → ${price} €/m² (IRL estimate)`,
        );
        updated = true;
      }
    }

    if (updated) {
      productsContent = replacePrices(
        productsContent,
        productId,
        existingPrices,
      );
      console.log(`  ✓ Updated.`);
    } else {
      console.log(`  No new years available.`);
    }
  }

  // 6. Summary
  console.log("\n\n══════════════════════════════════");
  if (changes.length === 0) {
    console.log("No changes detected. Data is up to date.");
  } else {
    console.log(`${changes.length} changes detected:\n`);
    for (const c of changes) {
      console.log(`  + ${c}`);
    }

    if (WRITE_MODE) {
      writeFileSync(SALARY_FILE, salaryContent, "utf-8");
      writeFileSync(MACRO_FILE, macroContent, "utf-8");
      writeFileSync(PRODUCTS_FILE, productsContent, "utf-8");
      console.log(`\n✓ Written to:`);
      console.log(`    ${SALARY_FILE}`);
      console.log(`    ${MACRO_FILE}`);
      console.log(`    ${PRODUCTS_FILE}`);
    } else {
      console.log("\n⚠ Dry run - use --write to save changes.");
    }
  }

  // 6. Manual products checklist
  const MANUAL_SOURCES = {
    ...Object.fromEntries(PRODUCTS_REQUIRING_SOURCE_REVIEW.map((id) => [
      id, "Retired HICP series did not track this product; verify a retail source or appropriate CPI proxy",
    ])),
    cigarettes: "DGDDI / Tabac Info Service",
    cinema: "CNC Bilan annuel (recette moyenne par entrée)",
    medecin: "Assurance Maladie / CNAM (tarif conventionnel secteur 1)",
    metro: "RATP / Île-de-France Mobilités (ticket unitaire t+, pas carnet)",
    timbre:
      "La Poste (tarifs en vigueur - timbres-de-france.com pour historique)",
    journal: "Prix éditeur (Le Monde au numéro)",
    magazine: "Prix éditeur / kiosque (Télé 7 Jours)",
    cafe: "Enquête prix services (INSEE série 000670982 si disponible)",
    biere: "INSEE série 000806957 (demi blonde 25cl détail, moyenne nationale)",
    internet: "ARCEP / opérateurs (offres entrée de gamme)",
    electricite:
      "EDF / CRE (tarifs réglementés - Agence France Électricité historique)",
    loyer: "OLAP / CLAMEUR / INSEE Enquête Logement (parc privé)",
    croissant:
      "INSEE série 000442619 (croissant ordinaire - série arrêtée, puis tendance)",
    gaz: "SDES / Ministère Transition Écologique (rapports annuels prix du gaz - pas CRE spot)",
    loyer_paris:
      "OLAP rapports annuels Paris (Tableau 10/12 - ensemble du parc privé, pas nouveaux baux seuls)",
    consultation_specialiste:
      "DREES Données stat. professions libérales santé (ophtalmologiste secteur 2, honoraires totaux moyens)",
    forfait_mobile: "ARCEP / opérateurs (forfait 5-10 Go entrée de gamme)",
    streaming:
      "Netflix France (abonnement Standard - vérifier dates exactes des hausses)",
    smartphone: "GSM Arena / Lesnumeriques (milieu de gamme référence)",
    voiture_milieu_gamme:
      "Peugeot France (prix catalogue neuf, gamme 205→208→308)",
  };

  const allProductIds = [
    ...productsContent.matchAll(/^\s+(\w+):\s*\{[^}]*id:\s*["'](\w+)["']/gm),
  ].map((m) => m[2]);
  const autoIds = new Set([
    ...Object.keys(DIRECT_PRICE_MAP),
    ...Object.keys(ANNUAL_IPC_PRICE_MAP),
    ...Object.keys(IRL_RENT_MAP),
  ]);
  const manualProducts = allProductIds.filter((id) => !autoIds.has(id));

  // Find last known year for each manual product
  function getLastYear(productId) {
    const re = new RegExp(
      `id:\\s*["']${productId}["'][\\s\\S]*?prices:\\s*\\{([^}]+)\\}`,
      "m",
    );
    const m = productsContent.match(re);
    if (!m) return "?";
    const years = [...m[1].matchAll(/(\d{4}):/g)].map((x) => Number(x[1]));
    return years.length ? Math.max(...years) : "?";
  }

  console.log("\n\n════════════════════════════════════");
  console.log("MANUAL PRODUCTS - reviewer checklist");
  console.log("════════════════════════════════════");
  for (const id of manualProducts) {
    const lastYear = getLastYear(id);
    const source = MANUAL_SOURCES[id] ?? "source à vérifier";
    console.log(`- [ ] ${id} (last: ${lastYear}) - ${source}`);
  }
  console.log("");

  return changes.length;
}

main()
  .then((n) => {
    process.exit(n > 0 && !WRITE_MODE ? 1 : 0);
  })
  .catch((err) => {
    console.error("Fatal error:", err);
    process.exit(2);
  });
