import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fundCapital, capitalSeries, capitalPeriod, capitalRanks, aggregateCapital } from "../public/capital.js";

const calendar = ["2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02"];
const sample = () => ({ calendar, funds: [
  { code: "a", name: "A", group: "沪深300", records: calendar.map((d, i) => [d, 100 + 10 * i, 2]) },
  { code: "b", name: "B", group: "上证50", records: calendar.map((d, i) => [d, 80 - 5 * i, 4]) },
], benchmarks: { sh000300: [[calendar[0], 4000], [calendar[2], 4100]] } });

test("net creations price share changes with current unit NAV, independent of asset changes", () => {
  assert.deepEqual(fundCapital([calendar[1], 120, 3], [calendar[0], 100, 2]), { assets: 360, flow: 60, reason: "" });
  assert.equal(fundCapital([calendar[1], 100, 3], [calendar[0], 100, 2]).flow, 0);
  assert.equal(fundCapital([calendar[1], 80, 3], [calendar[0], 100, 2]).flow, -60);
});

test("unknown facts stay unknown while observed zero shares remain valid", () => {
  for (const nav of [null, undefined, NaN, 0, -1]) assert.equal(fundCapital([calendar[1], 120, nav], [calendar[0], 100, 2]).flow, null);
  assert.equal(fundCapital([calendar[1], null, 3], [calendar[0], 100, 2]).assets, null);
  assert.equal(fundCapital([calendar[1], 0, 3], [calendar[0], 100, 2]).flow, -300);
});

test("inverse share and NAV changes flag a possible split instead of invented inflows", () => {
  const result = fundCapital([calendar[1], 200, 1], [calendar[0], 100, 2]);
  assert.equal(result.assets, 200);
  assert.equal(result.flow, null);
  assert.match(result.reason, /折算/);
});

test("calendar alignment never bridges a missing fund date or forward-fills an index", () => {
  const data = sample();
  data.funds[0].records.splice(1, 1);
  const rows = capitalSeries(data);
  assert.equal(rows[0].flow, null);
  assert.equal(rows[1].assets, null);
  assert.equal(rows[1].flow, null);
  assert.equal(rows[2].flow, null);
  assert.equal(rows[3].flow, 0);
  assert.equal(rows[1].index, null);
  assert.equal(rows[3].index, null);
  assert.equal(rows[1].flowCovered, 1);
});

test("a missing NAV prevents partial-pool sums but a fully covered subgroup remains usable", () => {
  const data = sample();
  data.funds[1].records[2][2] = null;
  assert.equal(capitalSeries(data)[2].flow, null);
  assert.equal(capitalSeries(data)[2].assets, null);
  assert.equal(capitalSeries(data, "沪深300")[2].flow, 20);
  assert.deepEqual(capitalSeries(data, "不存在"), []);
});

test("period totals require all requested trading dates, including valid zero-flow days", () => {
  const rows = capitalSeries(sample());
  assert.equal(capitalPeriod(rows, 3).flow, 0);
  assert.equal(capitalPeriod(rows, 3).complete, true);
  assert.equal(capitalPeriod(rows, 4).flow, null);
  assert.equal(capitalPeriod(rows, 5).complete, false);
  rows[2].flow = null;
  assert.equal(capitalPeriod(rows, 3).flow, null);
  assert.equal(capitalPeriod(rows, 3).coveredDays, 2);
});

test("group and individual contributions reconcile with the complete portfolio", () => {
  const rows = capitalSeries(sample());
  for (const byFund of [true, false]) {
    const ranks = capitalRanks(rows, 3, byFund);
    assert.equal(ranks.reduce((n, r) => n + r.flow, 0), capitalPeriod(rows, 3).flow);
    assert.deepEqual(ranks.map(r => r.flow).sort((a, b) => a - b), [-60, 60]);
  }
  rows[3].rows[1].flow = null;
  assert.equal(capitalRanks(rows, 3).find(r => r.key === "上证50").flow, null);
});

test("weekly and monthly bars sum actual dates while scale and index use the terminal date", () => {
  const rows = capitalSeries(sample());
  rows[1].flow = 10; rows[2].flow = -3; rows[3].flow = 5;
  const weeks = aggregateCapital(rows, "week");
  assert.equal(weeks.length, 2);
  assert.equal(weeks[0].flow, null);
  assert.equal(weeks[1].flow, 12);
  assert.equal(weeks[1].from, calendar[1]);
  assert.equal(weeks[1].assets, rows[3].assets);
  assert.equal(weeks[1].index, null);
  const months = aggregateCapital(rows, "month");
  assert.equal(months[0].flow, null);
  assert.equal(months[1].flow, 2);
  rows[2].flow = null;
  assert.equal(aggregateCapital(rows, "week")[1].flow, null);
});

test("published source facts cover the declared 23-fund pool and reconcile every complete period", async () => {
  const data = JSON.parse(await readFile(new URL("../public/data/capital-flow.json", import.meta.url)));
  const pool = JSON.parse(await readFile(new URL("../public/pool.json", import.meta.url)));
  assert.equal(data.version, 1);
  assert.deepEqual(data.funds.map(f => f.code).sort(), pool.map(f => f.code).sort());
  assert.deepEqual([...new Set(data.calendar)].sort(), data.calendar);
  const rows = capitalSeries(data);
  assert.ok(rows.length >= 21);
  assert.ok(rows.some(p => p.flow !== null));
  for (const fund of data.funds) {
    assert.equal(new Set(fund.records.map(r => r[0])).size, fund.records.length);
    for (const [date, shares, nav] of fund.records) {
      assert.ok(data.calendar.includes(date));
      assert.ok(shares === null || Number.isFinite(shares) && shares >= 0);
      assert.ok(nav === null || Number.isFinite(nav) && nav > 0);
    }
  }
  for (const count of [1, 5, 20]) {
    const total = capitalPeriod(rows, count);
    const ranks = capitalRanks(rows, count);
    if (total.complete) assert.ok(Math.abs(ranks.reduce((n, r) => n + r.flow, 0) - total.flow) < 1);
    else assert.equal(total.flow, null);
  }
});
