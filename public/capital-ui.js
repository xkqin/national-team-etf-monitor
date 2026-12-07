import { capitalSeries, capitalPeriod, capitalRanks, aggregateCapital, CAPITAL_GROUPS } from "./capital.js?v=20261207a";

const $ = id => document.getElementById(id);
const esc = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const money = (value, signed = false, digits = 2) => value === null || !Number.isFinite(value) ? "—" : `${signed && value > 0 ? "+" : ""}${(value / 1e8).toFixed(digits)}`;
const tone = value => value > 0 ? "up" : value < 0 ? "down" : "";
const indices = { sh000300: "沪深300", sh000001: "上证指数", sh000688: "科创50", sz399006: "创业板指" };

function segments(points, field, x, y) {
  let result = "", open = false;
  points.forEach((point, index) => {
    if (!Number.isFinite(point[field])) { open = false; return; }
    result += `${open ? "L" : "M"}${x(index).toFixed(2)},${y(point[field]).toFixed(2)} `;
    open = true;
  });
  return result;
}

export function createCapital() {
  let data = null, group = "全部", resolution = "day", index = "sh000300", range = 60;
  let chartPoints = [], loading = false, loaded = false;
  $("capital-scope").innerHTML = CAPITAL_GROUPS.map(name => `<option value="${esc(name)}">${esc(name === "全部" ? "全部 23 只" : name)}</option>`).join("");

  function render() {
    if (!data) return;
    const series = capitalSeries(data, group, index);
    const latest = series.at(-1);
    if (!latest) return;
    $("capital-date").textContent = `${latest.date} · 申赎覆盖 ${latest.flowCovered} / ${latest.expected} 只`;
    $("capital-scope-note").textContent = `${group === "全部" ? "23只历史持有标签观察池" : `${group} · ${latest.expected}只`} · 份额与净值按披露日对齐 · 日更`;
    $("capital-summary").textContent = latest.flow === null ? `${latest.date} 的披露数据尚未齐全。` : latest.flow > 0
      ? `${latest.date}，观察池净申购估算 ${money(latest.flow)} 亿元。` : latest.flow < 0
        ? `${latest.date}，观察池净赎回估算 ${money(-latest.flow)} 亿元。` : `${latest.date}，观察池申赎接近平衡。`;
    $("capital-assets").textContent = latest.assets === null ? "规模待齐" : `净值资产规模 ${money(latest.assets)} 亿元 · ${latest.assetsCovered} / ${latest.expected} 只`;
    $("capital-cards").innerHTML = [[1, "最新披露日"], [5, "近5个交易日"], [20, "近20个交易日"]].map(([count, label]) => {
      const summary = capitalPeriod(series, count);
      const ranks = capitalRanks(series, count, group !== "全部").filter(row => row.flow !== null).slice(0, 3);
      return `<article class="capital-kpi"><p>${label}<small>${count === 1 ? latest.date : `${summary.from.slice(5)}–${summary.to.slice(5)}`}</small></p><strong class="${tone(summary.flow)}">${money(summary.flow, true)}<small>亿元</small></strong><span>${summary.complete ? "净申赎估算" : `已齐 ${summary.coveredDays} / ${count} 日，暂不求和`}</span><ul>${ranks.map(row => `<li><b>${esc(row.name)}</b><i class="${tone(row.flow)}">${money(row.flow, true, 1)}亿</i></li>`).join("")}</ul></article>`;
    }).join("");
    const visible = range ? series.slice(-range) : series;
    chartPoints = aggregateCapital(visible, resolution);
    renderChart();
    $("capital-chart-note").textContent = `可用历史 ${series[0].date}–${latest.date} · 图示 ${visible.length} 个交易日${resolution !== "day" ? "，周/月为选取区间内汇总，首尾可能不完整" : ""}。净申赎按份额变化估算，缺失处留空。`;
    $("capital-rows").innerHTML = [...chartPoints].reverse().map(point => `<tr><td>${point.label || point.date}</td><td class="num">${point.index === null ? "—" : point.index.toFixed(2)}</td><td class="num">${money(point.assets)}</td><td class="num ${tone(point.flow)}">${money(point.flow, true)}</td><td class="num">${point.flowCovered} / ${point.expected}</td></tr>`).join("");
    $("capital-index-heading").textContent = indices[index];
    const ranks = capitalRanks(series, 1, group !== "全部");
    $("capital-group-rows").innerHTML = ranks.map(row => `<li><span>${esc(row.name)}</span><b class="${tone(row.flow)}">${row.flow === null ? "待齐" : `${money(row.flow, true)} 亿`}</b></li>`).join("");
    $("capital-load-state").textContent = `交易所份额 · 东方财富单位净值 · ${latest.date}${data.errors?.length ? " · 部分来源更新失败，已保留可用数据" : ""}`;
    $("capital-retry").hidden = true;
    $("capital-panel").hidden = false;
  }

  function renderChart() {
    const width = 1000, height = 410, left = 76, right = 28, plot = width - left - right;
    const points = chartPoints;
    let current = points.length - 1;
    const x = i => left + (i + .5) / Math.max(1, points.length) * plot;
    const extent = field => {
      const values = points.map(p => p[field]).filter(Number.isFinite);
      if (!values.length) return [0, 1];
      const min = Math.min(...values), max = Math.max(...values), padding = Math.max((max - min) * .14, Math.abs(max) * .005, 1);
      return [min - padding, max + padding];
    };
    const scale = (field, top, bottom) => { const [a, b] = extent(field); return v => bottom - (v - a) / (b - a) * (bottom - top); };
    const indexY = scale("index", 26, 119), assetY = scale("assets", 164, 251);
    const flowMax = Math.max(1, ...points.map(p => Math.abs(p.flow || 0)));
    const flowY = value => 333 - value / flowMax * 40;
    const labels = [0, Math.floor((points.length - 1) / 2), points.length - 1].filter((v, i, a) => v >= 0 && a.indexOf(v) === i);
    const lineGrid = (field, top, bottom, formatter) => {
      if (!points.some(p => Number.isFinite(p[field]))) return `<text x="${left}" y="${(top+bottom)/2}" class="capital-axis">${field === "index" ? "指数" : "规模"}数据待齐</text>`;
      const [min, max] = extent(field);
      return [min, (min + max) / 2, max].map(v => {
        const y = bottom - (v - min) / (max - min) * (bottom - top);
        return `<line x1="${left}" y1="${y}" x2="${width-right}" y2="${y}" class="capital-gridline"/><text x="${left-10}" y="${y+4}" text-anchor="end" class="capital-axis">${formatter(v)}</text>`;
      }).join("");
    };
    $("capital-chart").innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(indices[index])}指数、观察池净值资产规模与净申赎估算，同一日期轴" tabindex="0">
      <text x="${left}" y="14" class="capital-panel-label">${indices[index]}</text>
      ${lineGrid("index",26,119,v=>Math.round(v))}
      <path d="${segments(points,"index",x,indexY)}" class="capital-index-line"/>
      <text x="${left}" y="151" class="capital-panel-label">净值资产规模 · 亿元</text>
      ${lineGrid("assets",164,251,v=>money(v,false,0))}
      <path d="${segments(points,"assets",x,assetY)}" class="capital-assets-line"/>
      <text x="${left}" y="281" class="capital-panel-label">净申赎估算 · 亿元</text>
      <line x1="${left}" y1="333" x2="${width-right}" y2="333" class="capital-gridline"/>
      ${points.some(p=>p.flow !== null) ? [-flowMax,0,flowMax].map(v=>`<text x="${left-10}" y="${flowY(v)+4}" text-anchor="end" class="capital-axis">${money(v,false,0)}</text>`).join("") : `<text x="${left}" y="320" class="capital-axis">申赎数据待齐</text>`}
      ${points.map((p,i)=>p.flow === null ? "" : `<rect x="${x(i)-Math.max(2,plot/points.length*.3)}" y="${Math.min(flowY(p.flow),333)}" width="${Math.max(4,plot/points.length*.6)}" height="${Math.max(1,Math.abs(flowY(p.flow)-333))}" class="capital-bar ${tone(p.flow)}"/>`).join("")}
      ${labels.map(i=>`<text x="${x(i)}" y="399" text-anchor="middle" class="capital-axis">${points[i].date.slice(5)}</text>`).join("")}
      <line id="capital-cursor" x1="0" x2="0" y1="20" y2="380" class="capital-cursor" visibility="hidden"/>
      ${points.map((p,i)=>`<rect x="${left+i/points.length*plot}" y="18" width="${plot/points.length}" height="362" fill="transparent" data-capital-index="${i}"/>`).join("")}
    </svg>`;
    readout(points.length - 1);
    $("capital-chart").onpointermove = event => {
      const cell = event.target.closest("[data-capital-index]");
      if (cell) readout(Number(cell.dataset.capitalIndex));
    };
    $("capital-chart").querySelector("svg").onkeydown = event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      current = event.key === "Home" ? 0 : event.key === "End" ? points.length-1 : Math.max(0, Math.min(points.length-1, current + (event.key === "ArrowLeft" ? -1 : 1)));
      readout(current);
    };
    function readout(i) {
      const p = points[i];
      if (!p) return;
      current = i;
      $("capital-readout").textContent = `${p.label || p.date} · ${indices[index]} ${p.index === null ? "待齐" : p.index.toFixed(2)} · 规模 ${money(p.assets)} 亿 · 净申赎 ${money(p.flow,true)} 亿 · 覆盖 ${p.flowCovered}/${p.expected}`;
      const cursor = $("capital-cursor");
      cursor.setAttribute("x1", x(i)); cursor.setAttribute("x2", x(i)); cursor.setAttribute("visibility", "visible");
    }
  }

  async function load() {
    if (loading) return;
    loading = true;
    try {
      const response = await fetch(`./data/capital-flow.json?_=${Date.now()}`, { cache: "no-store", signal: AbortSignal.timeout(12_000) });
      if (!response.ok) throw new Error("份额数据暂不可用");
      const next = await response.json();
      if (next.version !== 1 || !next.calendar?.length || !next.funds?.length || new Set(next.funds.map(f=>f.code)).size !== next.funds.length) throw new Error("份额格式不正确");
      data = next;
      loaded = true;
      render();
      window.dispatchEvent(new CustomEvent("capital-data-ready", { detail: data }));
    } catch {
      $("capital-load-state").textContent = loaded ? "份额更新暂时失败，保留已加载的披露数据。" : "份额数据暂时取不到，请重试。盘中行情仍独立更新。";
      $("capital-retry").hidden = false;
    } finally { loading = false; }
  }
  $("capital-scope").addEventListener("change", event => { group=event.target.value; render(); });
  $("capital-index").addEventListener("change", event => { index=event.target.value; render(); });
  $("capital-range").addEventListener("change", event => { range=Number(event.target.value); render(); });
  $("capital-resolution").addEventListener("click", event => {
    const button = event.target.closest("[data-resolution]");
    if (!button) return;
    resolution = button.dataset.resolution;
    for (const item of $("capital-resolution").children) item.setAttribute("aria-pressed", String(item === button));
    render();
  });
  $("capital-retry").addEventListener("click", load);
  load();
  setInterval(load, 10*60_000);
}
