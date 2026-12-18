function* definitiveObservations(xml) {
  for (const [tag] of xml.matchAll(/<(?:[\w.-]+:)?Obs\b[^>]*>/g)) {
    const attrs = Object.fromEntries(
      [...tag.matchAll(/\b([A-Z_]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]),
    );
    if (attrs.OBS_STATUS === "P" || ["PRO", "PROV"].includes(attrs.OBS_QUAL)) continue;
    if (!attrs.OBS_VALUE?.trim()) continue;
    const value = Number(attrs.OBS_VALUE);
    if (Number.isFinite(value)) yield [attrs.TIME_PERIOD, value];
  }
}

// These INSEE series are already published at annual frequency. Do not
// derive or accept a calendar-year figure from a partial monthly series.
export function officialAnnualValues(xml, { positiveOnly = false } = {}) {
  const values = new Map();
  for (const [period, value] of definitiveObservations(xml)) {
    if (!/^\d{4}$/.test(period) || (positiveOnly && value <= 0)) continue;
    if (!values.has(period)) values.set(period, value);
    else if (values.get(period) !== value) values.set(period, null);
  }
  return Object.fromEntries([...values].filter(([, value]) => value !== null));
}

export function projectNewPrices(indexByYear, existingPrices, currentYear) {
  const anchorYear = Math.max(...Object.keys(existingPrices).map(Number));
  const anchorPrice = existingPrices[anchorYear];
  const anchorIndex = indexByYear[anchorYear];
  if (!(anchorPrice > 0 && anchorIndex > 0)) return {};

  const estimates = {};
  for (const [yearText, index] of Object.entries(indexByYear)) {
    const year = Number(yearText);
    if (year < 2026 || year <= anchorYear || year > currentYear) continue;
    const price = +((anchorPrice * index) / anchorIndex).toFixed(2);
    const previous = estimates[year - 1] ?? existingPrices[year - 1] ?? anchorPrice;
    if (price / previous >= 0.5 && price / previous <= 2) estimates[year] = price;
  }
  return estimates;
}
