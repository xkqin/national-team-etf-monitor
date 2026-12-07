import copy
import datetime as dt
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location("capital_collector", Path(__file__).resolve().parents[1] / "scripts/collect_capital.py")
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)


def workbook(unit="基金规模(份)"):
    # Mixed shared/inline strings, a missing C column, and numeric shares.
    sheet = '''<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>基金代码</t></is></c><c r="D1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2" t="inlineStr"><is><t>2026-12-04</t></is></c><c r="B2" t="inlineStr"><is><t>159919</t></is></c><c r="D2"><v>21288816676.00</v></c></row>
      <row r="3"><c r="A3" t="inlineStr"><is><t>2026-12-03</t></is></c><c r="B3" t="inlineStr"><is><t>159919</t></is></c><c r="D3"><v>200</v></c></row>
    </sheetData></worksheet>'''
    raw = io.BytesIO()
    with zipfile.ZipFile(raw, "w") as archive:
        archive.writestr("xl/worksheets/sheet1.xml", sheet)
        archive.writestr("xl/sharedStrings.xml", f'<sst xmlns="{collector.NS["m"]}"><si><t>日期</t></si><si><t>{unit}</t></si></sst>')
    return raw.getvalue()


class CapitalCollectorTests(unittest.TestCase):
    def test_newer_partial_cache_cannot_erase_durable_dates_or_known_facts(self):
        old = {"version": 1, "generatedAt": "2026-12-04", "calendar": ["2026-12-03", "2026-12-04"],
               "funds": [{"code": "510300", "records": [["2026-12-03", 100, 2], ["2026-12-04", 110, 3]]}]}
        new = {"version": 1, "generatedAt": "2026-12-05", "calendar": ["2026-12-04"],
               "funds": [{"code": "510300", "records": [["2026-12-04", None, 3.1]]}]}
        with tempfile.TemporaryDirectory() as directory:
            paths = [Path(directory) / name for name in ["old.json", "new.json", "broken.json"]]
            for path, data in zip(paths, [old, new]):
                path.write_text(json.dumps(data), encoding="utf-8")
            paths[2].write_text("{invalid", encoding="utf-8")
            merged = collector.load_cache(paths)
        self.assertEqual(merged["calendar"], old["calendar"])
        self.assertEqual(merged["funds"][0]["records"], [["2026-12-03", 100, 2], ["2026-12-04", 110, 3.1]])

    def test_sse_ten_thousand_units_are_converted_once_and_dates_must_match(self):
        result = collector.parse_sse({"result": [
            {"SEC_CODE": "510300", "STAT_DATE": "2026-12-04", "TOT_VOL": "5,793,438.77"},
            {"SEC_CODE": "510310", "STAT_DATE": "2026-12-03", "TOT_VOL": "2"},
            {"SEC_CODE": "999999", "STAT_DATE": "2026-12-04", "TOT_VOL": "3"},
        ]}, "2026-12-04", {"510300", "510310"})
        self.assertEqual(result, {"510300": 57934387700})

    def test_szse_is_already_in_units_with_missing_columns_preserved(self):
        rows = collector.xlsx_rows(workbook())
        self.assertNotIn("C", rows[1])
        self.assertEqual(collector.parse_szse(workbook(), {"159919"}, "2026-12-04", "2026-12-04"),
                         {"159919": {"2026-12-04": 21288816676}})
        with self.assertRaisesRegex(ValueError, "unit"):
            collector.parse_szse(workbook("基金规模(万元)"), {"159919"}, "2026-12-04", "2026-12-04")

    def test_nav_uses_dated_unit_nav_and_checks_pagination(self):
        payload = {"ErrCode": 0, "PageIndex": 1, "PageSize": 1, "TotalCount": 2, "Data": {"LSJZList": [
            {"FSRQ": "2026-12-04", "DWJZ": "4.0814", "LJJZ": "9.9999"}]}}
        page2 = {**payload, "PageIndex": 2, "Data": {"LSJZList": [{"FSRQ": "2026-12-03", "DWJZ": "4.1366"}]}}
        with patch.object(collector, "fetch_bytes", side_effect=[json.dumps(payload).encode(), json.dumps(page2).encode()]):
            self.assertEqual(collector.nav_history("510300", "2026-12-03", "2026-12-04"),
                             ("510300", {"2026-12-04": 4.0814, "2026-12-03": 4.1366}))
        with patch.object(collector, "fetch_bytes", return_value=json.dumps(payload).encode()):
            with self.assertRaisesRegex(ValueError, "paging"):
                collector.nav_history("510300", "2026-12-03", "2026-12-04")

    def test_failed_refresh_preserves_all_previous_facts_and_their_dates(self):
        previous = {"version": 1, "calendar": ["2026-12-04"], "funds": [
            {**fund, "records": [["2026-12-04", 100, 2]]} for fund in collector.POOL],
            "benchmarks": {"sh000300": [["2026-12-04", 4000]]}}
        untouched = copy.deepcopy(previous)
        with patch.object(collector, "nav_history", side_effect=ConnectionError), \
             patch.object(collector, "sse_day", side_effect=ConnectionError), \
             patch.object(collector, "szse_range", side_effect=ConnectionError), \
             patch.object(collector, "benchmark", side_effect=ConnectionError):
            result = collector.collect(previous, dt.date(2026, 12, 7))
        self.assertEqual(result["calendar"], previous["calendar"])
        self.assertEqual(result["funds"], previous["funds"])
        self.assertEqual(result["benchmarks"], previous["benchmarks"])
        self.assertTrue(result["errors"])
        self.assertEqual(previous, untouched)

    def test_catchup_keeps_every_new_date_even_if_reference_fund_nav_fails(self):
        pool = collector.POOL[:2]
        old = "2026-11-23"
        dates = ["2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30", "2026-12-01", "2026-12-02"]
        previous = {"calendar": [old], "funds": [{**f, "records": [[old, 100, 2]]} for f in pool]}
        def nav(code, start, end):
            if code == pool[0]["code"]:
                raise ConnectionError()
            return code, {d: 2 for d in dates}
        def shares(date):
            return date, {f["code"]: 110 for f in pool}
        with patch.object(collector, "POOL", pool), patch.object(collector, "nav_history", side_effect=nav), \
             patch.object(collector, "sse_day", side_effect=shares), patch.object(collector, "szse_range", return_value={}), \
             patch.object(collector, "benchmark", side_effect=lambda symbol, end: (symbol, [])):
            result = collector.collect(previous, dt.date(2026, 12, 2))
        self.assertEqual(result["calendar"], [old] + dates)
        self.assertEqual(result["funds"][0]["records"][1], [dates[0], 110, None])
        self.assertEqual(len(result["funds"][1]["records"]), 8)


if __name__ == "__main__":
    unittest.main()
