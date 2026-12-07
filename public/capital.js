export const CAPITAL_GROUPS = ["全部", "沪深300", "上证50", "中证500", "中证1000", "科创50", "创业板", "其他宽基"];
const valid = value => typeof value === "number" && Number.isFinite(value);
const fact = row => row && valid(row[1]) && row[1] >= 0 && valid(row[2]) && row[2] > 0;

export function fundCapital(current, previous) {
  const assets = fact(current) ? current[1] * current[2] : null;
  if (!fact(current) || !fact(previous)) return { assets, flow: null, reason: "缺少对齐的份额或单位净值" };
  const shareRatio = previous[1] > 0 ? current[1] / previous[1] : null;
  const navRatio = current[2] / previous[2];
  if (shareRatio && Math.abs(navRatio - 1) > .2 && Math.abs(shareRatio - 1) > .2 && Math.abs(shareRatio * navRatio - 1) < .1)
    return { assets, flow: null, reason: "疑似份额折算，暂不估算申赎" };
  return { assets, flow: (current[1] - previous[1]) * current[2], reason: "" };
}

export function capitalSeries(data, group = "全部", benchmark = "sh000300") {
  const funds = data.funds.filter(f => group === "全部" || f.group === group);
  if (!funds.length) return [];
  const maps = funds.map(f => new Map(f.records.map(row => [row[0], row])));
  const index = new Map(data.benchmarks?.[benchmark] || []);
  // Use the disclosed trading calendar; never bridge a missing date by differencing
  // against the previous *available* record or replacing a missing fund with zero.
  return data.calendar.map((date, position) => {
    const rows = funds.map((fund, i) => ({ ...fund, ...fundCapital(maps[i].get(date), maps[i].get(data.calendar[position - 1])) }));
    const assetsCovered = rows.filter(r => r.assets !== null).length;
    const flowCovered = rows.filter(r => r.flow !== null).length;
    return { date, assets: assetsCovered === funds.length ? rows.reduce((n, r) => n + r.assets, 0) : null,
      flow: flowCovered === funds.length ? rows.reduce((n, r) => n + r.flow, 0) : null,
      index: valid(index.get(date)) ? index.get(date) : null,
      assetsCovered, flowCovered, expected: funds.length, rows };
  });
}

export function capitalPeriod(series, count) {
  const values = series.slice(-count);
  const complete = values.length === count && values.every(p => p.flow !== null);
  return { count, complete, flow: complete ? values.reduce((n, p) => n + p.flow, 0) : null,
    coveredDays: values.filter(p => p.flow !== null).length,
    from: values[0]?.date || "", to: values.at(-1)?.date || "" };
}

export function capitalRanks(series, count, byFund = false) {
  const values = series.slice(-count);
  const keys = [...new Set(values.flatMap(p => p.rows.map(r => byFund ? r.code : r.group)))];
  return keys.map(key => {
    const rows = values.map(point => point.rows.filter(r => (byFund ? r.code : r.group) === key));
    const complete = values.length === count && rows.every(items => items.length && items.every(r => r.flow !== null));
    const sample = rows.flat()[0];
    return { key, name: byFund ? sample?.name || key : key,
      flow: complete ? rows.flat().reduce((n, r) => n + r.flow, 0) : null };
  }).sort((a, b) => (b.flow === null ? -1 : Math.abs(b.flow)) - (a.flow === null ? -1 : Math.abs(a.flow)));
}

export function aggregateCapital(series, resolution = "day") {
  if (resolution === "day") return series;
  const groups = new Map();
  for (const point of series) {
    const date = new Date(`${point.date}T00:00:00Z`);
    if (resolution === "week") date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    const key = resolution === "month" ? point.date.slice(0, 7) : date.toISOString().slice(0, 10);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(point);
  }
  return [...groups.values()].map(values => ({ ...values.at(-1), from: values[0].date, count: values.length,
    flow: values.every(p => p.flow !== null) ? values.reduce((n, p) => n + p.flow, 0) : null,
    flowCovered: Math.min(...values.map(p => p.flowCovered)),
    label: `${values[0].date}–${values.at(-1).date}` }));
}
