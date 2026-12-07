"""Collect exchange-published ETF shares and dated unit NAV. No trading-flow substitutions."""
import argparse
import concurrent.futures
import datetime as dt
import io
import json
import math
import pathlib
import random
import re
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from decimal import Decimal

ROOT = pathlib.Path(__file__).resolve().parents[1]
POOL = json.loads((ROOT / "public/pool.json").read_text(encoding="utf-8"))
SSE = "https://query.sse.com.cn/commonQuery.do"
SZSE = "https://www.szse.cn/api/report/ShowReport"
NAV = "https://api.fund.eastmoney.com/f10/lsjz"
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36"
NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def number(value):
    try:
        value = float(str(value).replace(",", ""))
        return value if math.isfinite(value) and value >= 0 else None
    except (ValueError, TypeError):
        return None


def fetch_bytes(url, referer, timeout=12, attempts=2):
    for attempt in range(attempts):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Referer": referer})
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read()
        except Exception:
            if attempt + 1 == attempts:
                raise
            time.sleep(.5)


def parse_sse(payload, date, codes):
    """TOT_VOL is ten-thousand units. Convert exactly once; reject mismatched dates."""
    result = {}
    for row in payload.get("result") or []:
        if row.get("SEC_CODE") not in codes or row.get("STAT_DATE") != date:
            continue
        raw = number(row.get("TOT_VOL"))
        if raw is not None:
            result[row["SEC_CODE"]] = int(Decimal(str(row["TOT_VOL"]).replace(",", "")) * 10000)
    return result


def sse_day(date):
    params = {"isPagination": "true", "pageHelp.pageSize": "10000", "pageHelp.pageNo": "1",
              "pageHelp.beginPage": "1", "pageHelp.endPage": "1", "pageHelp.cacheSize": "1",
              "sqlId": "COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L", "STAT_DATE": date}
    raw = fetch_bytes(SSE + "?" + urllib.parse.urlencode(params), "https://www.sse.com.cn/")
    return date, parse_sse(json.loads(raw), date, {f["code"] for f in POOL if f["symbol"].startswith("sh")})


def xlsx_rows(raw):
    """Read plain xlsx values without installing office or executing spreadsheet content."""
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            shared = ["".join(node.itertext()) for node in ET.fromstring(archive.read("xl/sharedStrings.xml")).findall("m:si", NS)]
        tree = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
    output = []
    for row in tree.findall(".//m:row", NS):
        values = {}
        for cell in row.findall("m:c", NS):
            column = re.sub(r"\d", "", cell.get("r", ""))
            value = cell.find("m:v", NS)
            inline = cell.find("m:is", NS)
            if cell.get("t") == "s" and value is not None:
                values[column] = shared[int(value.text)]
            elif inline is not None:
                values[column] = "".join(inline.itertext())
            elif value is not None:
                values[column] = value.text
        output.append(values)
    return output


def parse_szse(raw, codes, start, end):
    rows = xlsx_rows(raw)
    headers = next((r for r in rows if "基金代码" in r.values() and "日期" in r.values()), None)
    if not headers:
        raise ValueError("SZSE scale headers are missing")
    columns = {value: key for key, value in headers.items()}
    scale = columns.get("基金规模(份)") or columns.get("基金份额")
    if not scale:
        raise ValueError("SZSE share unit is not confirmed as units")
    output = {}
    for row in rows:
        code = str(row.get(columns["基金代码"], "")).zfill(6)
        date = str(row.get(columns["日期"], ""))[:10]
        if code not in codes or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date) or not start <= date <= end:
            continue
        shares = number(row.get(scale))
        if shares is not None:
            output.setdefault(code, {})[date] = int(Decimal(str(row[scale]).replace(",", "")))
    return output


def szse_range(start, end):
    params = {"SHOWTYPE": "xlsx", "CATALOGID": "scsj_fund_jjgm", "TABKEY": "tab1",
              "txtStart": start, "txtEnd": end, "jjlb": "ETF", "random": str(random.random())}
    raw = fetch_bytes(SZSE + "?" + urllib.parse.urlencode(params), "https://www.szse.cn/market/fund/volume/etf/index.html")
    return parse_szse(raw, {f["code"] for f in POOL if f["symbol"].startswith("sz")}, start, end)


def nav_history(code, start, end):
    rows = {}
    for page in range(1, 5):
        params = {"fundCode": code, "pageIndex": str(page), "pageSize": "20", "startDate": start, "endDate": end}
        raw = fetch_bytes(NAV + "?" + urllib.parse.urlencode(params), "https://fundf10.eastmoney.com/")
        payload = json.loads(raw)
        values = (payload.get("Data") or {}).get("LSJZList") or []
        if payload.get("ErrCode") != 0 or (values and int(payload.get("PageIndex", page)) != page):
            raise ValueError("NAV paging/date contract failed")
        for item in values:
            date, nav = item.get("FSRQ", ""), number(item.get("DWJZ"))
            if re.fullmatch(r"\d{4}-\d{2}-\d{2}", date) and start <= date <= end and nav and nav > 0:
                rows[date] = nav  # Unit NAV only; cumulative/adjusted NAV must never price creations.
        if not values or page * int(payload.get("PageSize") or 20) >= int(payload.get("TotalCount") or len(values)):
            break
    if not rows:
        raise ValueError("No dated unit NAV")
    return code, rows


def benchmark(symbol, end):
    url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={symbol},day,,,320,"
    payload = json.loads(fetch_bytes(url, "https://gu.qq.com/"))
    rows = (payload.get("data") or {}).get(symbol, {}).get("day") or []
    return symbol, [[r[0], float(r[2])] for r in rows if r[0] <= end and number(r[2])]


def load_cache(paths):
    candidates = []
    for path in paths:
        if path and path.exists():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if data.get("version") == 1 and data.get("funds") and data.get("calendar"):
                    candidates.append(data)
            except (OSError, ValueError):
                continue
    if not candidates:
        return {}
    candidates.sort(key=lambda r: r.get("generatedAt", ""))
    # A newer seed or partial refresh must not discard older durable evidence.
    funds, indices, calendar = {}, {}, set()
    for data in candidates:
        calendar.update(data["calendar"])
        for fund in data["funds"]:
            saved = funds.setdefault(fund["code"], {**fund, "records": {}})
            for row in fund["records"]:
                prior = saved["records"].get(row[0], [row[0], None, None])
                saved["records"][row[0]] = [row[0], *[row[i] if row[i] is not None else prior[i] for i in (1, 2)]]
        for symbol, rows in data.get("benchmarks", {}).items():
            indices.setdefault(symbol, {}).update(dict(rows))
    return {**candidates[-1], "calendar": sorted(calendar),
            "funds": [{**fund, "records": [row for _, row in sorted(fund["records"].items())]} for fund in funds.values()],
            "benchmarks": {symbol: sorted(rows.items()) for symbol, rows in indices.items()}}


def atomic_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    temporary.replace(path)


def collect(previous, today):
    errors = []
    history = {f["code"]: {r[0]: {"shares": r[1], "nav": r[2]} for r in f.get("records", [])} for f in previous.get("funds", [])}
    for fund in POOL:
        history.setdefault(fund["code"], {})
    start = previous.get("calendar", [])[-5] if len(previous.get("calendar", [])) >= 5 else (today - dt.timedelta(days=60)).isoformat()
    end = today.isoformat()
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
        futures = {executor.submit(nav_history, fund["code"], start, end): fund["code"] for fund in POOL}
        for future in concurrent.futures.as_completed(futures):
            code = futures[future]
            try:
                _, navs = future.result()
                for date, nav in navs.items():
                    history[code].setdefault(date, {})["nav"] = nav
            except Exception as error:
                errors.append(f"NAV {code}: {type(error).__name__}")
    # Any pool fund's published NAV can establish a disclosure date. A failed
    # reference-fund request must not hide an intervening date and bridge a gap.
    dates = sorted({date for rows in history.values() for date, row in rows.items() if row.get("nav")})
    if not dates:
        if previous:
            return previous
        raise RuntimeError("No dated NAV calendar. Existing data preserved.")
    # Catch up every new date after an outage, as well as rechecking recent facts.
    requested = sorted(set(dates[-5:]) | (set(dates) - set(previous.get("calendar", [])))) if previous else dates[-26:]
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as executor:
        futures = {executor.submit(sse_day, date): date for date in requested}
        for future in concurrent.futures.as_completed(futures):
            date = futures[future]
            try:
                _, values = future.result()
                if not values:
                    errors.append(f"SSE {date}: empty disclosure")
                for code, shares in values.items():
                    history[code].setdefault(date, {})["shares"] = shares
            except Exception as error:
                errors.append(f"SSE {date}: {type(error).__name__}")
    try:
        values = szse_range(requested[0], requested[-1])
        for code, rows in values.items():
            for date, shares in rows.items():
                history[code].setdefault(date, {})["shares"] = shares
    except Exception as error:
        errors.append(f"SZSE: {type(error).__name__}")
    # Keep the original source facts: null is unknown, not zero. Retain historical dates.
    calendar = sorted(set(previous.get("calendar", [])) | set(requested))
    indices = dict(previous.get("benchmarks", {}))
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as executor:
        futures = {executor.submit(benchmark, symbol, calendar[-1]): symbol for symbol in ["sh000001", "sh000300", "sh000688", "sz399006"]}
        for future in concurrent.futures.as_completed(futures):
            symbol = futures[future]
            try:
                _, values = future.result()
                if values:
                    retained = dict(indices.get(symbol, []))
                    retained.update(dict(values))
                    indices[symbol] = sorted(retained.items())
            except Exception as error:
                errors.append(f"Index {symbol}: {type(error).__name__}")
    funds = [{**fund, "records": [[date, row.get("shares"), row.get("nav")] for date, row in sorted(history[fund["code"]].items()) if date in calendar]} for fund in POOL]
    available = sum(any(r[1] is not None and r[2] for r in fund["records"]) for fund in funds)
    if not available:
        if previous:
            return previous
        raise RuntimeError("No coherent share/NAV records. Refusing to publish placeholder capital flows.")
    return {"version": 1, "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(), "calendar": calendar,
            "funds": funds, "benchmarks": indices, "errors": errors,
            "sources": {"sse": {"url": "https://www.sse.com.cn/assortment/fund/etf/list/scale/", "unit": "TOT_VOL in 10,000 units; normalized to units"},
                        "szse": {"url": "https://www.szse.cn/market/fund/volume/etf/index.html", "unit": "Fund scale in units; no multiplier"},
                        "nav": {"url": "https://fundf10.eastmoney.com/jjjz_510300.html", "field": "DWJZ: dated unit NAV, yuan per unit"},
                        "index": "https://gu.qq.com/sh000300"},
            "method": "Disclosure-date share change times same-date unit NAV. Estimated primary-market net creations/redemptions, not account identity or secondary-market order flow."}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=pathlib.Path, default=ROOT / "public/data/capital-flow.json")
    parser.add_argument("--archive-dir", type=pathlib.Path)
    parser.add_argument("--refresh", action="store_true")
    args = parser.parse_args()
    archive = args.archive_dir / "capital-flow.json" if args.archive_dir else None
    previous = load_cache([archive, args.output, ROOT / "public/data/capital-flow.json"])
    today = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=8)).date()
    data = collect(previous, today) if args.refresh or not previous else previous
    atomic_json(args.output, data)
    if archive:
        atomic_json(archive, data)
    last = data["calendar"][-1]
    coverage = sum(any(r[0] == last and r[1] is not None and r[2] for r in f["records"]) for f in data["funds"])
    print(f"Capital facts: {len(data['calendar'])} disclosure dates, {coverage}/{len(POOL)} dated shares/NAV on {last}, {len(data.get('errors', []))} source warnings.")


if __name__ == "__main__":
    main()
