"""Regression coverage against the actual native Cerebro, including the second replay."""

import copy
import importlib.util
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from strategy_context import instant, stamp

if importlib.util.find_spec("backtrader"):
    from runner import main


start = datetime(2025, 1, 2, 10, 0, tzinfo=timezone.utc)
step = timedelta(minutes=15)
rules = """
from datetime import timedelta
from helpers import lot
def on_event(ctx, event):
    assert not hasattr(ctx, "program") and not hasattr(ctx, "sources")
    assert not hasattr(ctx.model, "recorded") and not hasattr(ctx.model, "requests")
    if event.kind == "model_result":
        if event.usable and event.choice == "pass":
            return [{"kind":"order_intent","symbol":"DEMO","quantity":lot(ctx.parameters.size),"side":"buy","orderType":"limit","price":"145"}]
        return []
    if event.kind != "bar_closed":
        return []
    bars = ctx.data.window("bars", count=21)
    if not bars.complete or ctx.state.get("asked"):
        return []
    assert bars.rows[-1].close > max(r.high for r in bars.rows[:-1])
    news = ctx.semantic.window("news", since=ctx.clock.as_of-timedelta(hours=2))
    assert news.complete and len(news.rows)==1 and "data" not in news.rows[0]
    ctx.model.choose("gate", inputs=[bars.ref, news.ref], decision_id=event.id)
    ctx.model.choose("gate", inputs=[bars.ref, news.ref], decision_id=event.id)
    ctx.state["asked"] = True
    return []
"""


def request():
    bars = []
    for i in range(26):
        close = start + i * step
        x = 100 + 2 * i
        bars.append({"datetime": stamp(close), "openTime": stamp(close-step), "open": str(x), "high": str(x+1),
                     "low": str(x-1), "close": str(x), "volume": "100"})
    now = start + 20 * step
    research = {"id":"doc1", "source_url":"https://example.test/filing", "available_at":stamp(now-step),
                "content_available_at":stamp(now+step), "retrieved_at":stamp(now+step), "data":{"body":"published later"}}
    program = {"programDigest":"frozen", "primary":"bars", "primaryRef":{"id":"market"},
               "manifest":{"entry":"rules.py:on_event", "parameters":{"size":1}, "inputs":{
                   "bars":{"kind":"bars","symbol":"DEMO","quantityUnit":"shares"}, "news":{"kind":"semantic_events"}},
                   "triggers":["bar_closed","model_result"], "modelNodes":{"gate":{"choices":["pass","wait"],"fallbackChoice":"wait",
                   "timeoutMs":60000,"ttlMs":2000000,"feedback":"market"}}},
               "files":{"rules.py":rules,"helpers.py":"def lot(x): return x\n"},
               "side":{"news":{"ref":{"id":"news"},"rows":[research],"coverage":{"requested":{"from":stamp(start),"to":stamp(start+30*step)},"complete":True}}},
               "timeline":[]}
    return {"program":program, "rows":bars, "config":{"capital":"10000","commission":"0.001","slippage":"0",
                                                       "feed":{"timeframe":"minutes","compression":15}}}


def run(req):
    with tempfile.TemporaryDirectory() as path:
        req = copy.deepcopy(req)
        req["program"]["workdir"] = path
        return main(req)


@unittest.skipUnless(importlib.util.find_spec("backtrader"), "Optional native Backtrader dependency")
class NativeProgramTests(unittest.TestCase):
    def test_model_capture_repeat_time_and_receipt(self):
        req = request()
        first = run(req)
        requests = [r for r in first["program_trace"] if r["kind"] == "model_request"]
        self.assertEqual(len(requests), 1)
        self.assertEqual(first["intents"], [])
        evidence = requests[0]
        self.assertEqual(evidence["windows"][0]["rows"][-1]["close"], 140)
        self.assertNotIn("data", evidence["windows"][1]["rows"][0])
        decision = {k:v for k,v in evidence.items() if k not in ("windows","inputs","kind")}
        decision.update(choice="pass", availableAt=stamp(start+20*step+timedelta(seconds=1)))
        req["program"]["timeline"] = [decision]
        second = run(req)
        self.assertEqual(len(second["intents"]), 1)
        order = second["intents"][0]
        self.assertEqual((order["quantity"],order["quantityUnit"]), ("1","shares"))
        self.assertEqual((order["module"], order["slot"]), ("strategy", "0"))
        fill = next(o for o in second["orders"] if o["status"]=="Completed")
        # The decision is delivered on bar 21. Its limit first matches on bar 22.
        self.assertEqual((fill["intentId"], instant(fill["executedTime"])), (order["intentId"], start+22*step))
        self.assertLessEqual(float(fill["executedPrice"]), float(order["price"]))
        self.assertGreater(float(fill["commission"]), 0)
        self.assertGreater(fill["executedTime"], decision["availableAt"])
        req["program"]["timeline"][0]["inputsDigest"] = "other"
        with self.assertRaisesRegex(ValueError, "different evidence"):
            run(req)

    def test_broker_event_identity_is_stable_across_recaptures(self):
        def observe_and_replay(archive_id):
            req = request()
            req["program"]["primaryRef"]["id"] = archive_id
            row = next(r for r in run(req)["program_trace"] if r["kind"] == "model_request")
            req["program"]["timeline"] = [dict(row, choice="pass", availableAt=stamp(start+20*step+timedelta(seconds=1)))]
            return run(req)["intents"][0]
        a, b = observe_and_replay("capture-1"), observe_and_replay("capture-2")
        self.assertNotEqual(a["intentId"], b["intentId"])
        self.assertNotEqual(a["eventId"], b["eventId"])
        self.assertEqual([a[k] for k in ("eventKey","module","slot")], [b[k] for k in ("eventKey","module","slot")])

    def test_late_original_body_does_not_replace_known_correction(self):
        req = request()
        src = req["program"]["side"]["news"]
        src["rows"] = [
            {"id":"filing", "eventTime":stamp(start), "availableAt":stamp(start), "revision":"1", "headline":"initial",
             "body":"only available on bar 4", "fieldAvailableAt":{"body":stamp(start+3*step)}},
            {"id":"filing", "eventTime":stamp(start), "availableAt":stamp(start+step), "revision":"2", "headline":"corrected"},
        ]
        req["program"]["files"]["rules.py"] = """
from datetime import timedelta
def on_event(ctx,event):
    if event.kind != 'bar_closed': return []
    rows=ctx.semantic.window('news', since=ctx.clock.as_of-timedelta(hours=12)).rows
    if rows and rows[0].headline == 'corrected': ctx.state['corrected']=True
    if ctx.state.get('corrected'): assert rows[0].headline=='corrected'
    assert all('body' not in row for row in rows)
    return []
"""
        self.assertEqual(run(req)["status"], "completed")

    def test_invalid_or_late_choice_never_creates_order(self):
        req = request()
        row = next(r for r in run(req)["program_trace"] if r["kind"]=="model_request")
        for opt, at in [("wrong",start+20*step), ("pass",start+21*step)]:
            req["program"]["timeline"] = [dict(row,choice=opt,availableAt=stamp(at))]
            self.assertEqual(run(req)["intents"], [])

    def test_optimizer_source_isolation_and_account_scope(self):
        req = request()
        req["program"]["manifest"]["modelNodes"]["gate"]["feedback"] = "account"
        req["optimization"] = {"parameter_space":{"size":[1,2]}}
        result = run(req)
        self.assertEqual(result["statistics"]["completedPasses"], 2)
        rows = [next(r for r in arm["program_trace"] if r["kind"]=="model_request") for arm in result["passes"]]
        self.assertNotEqual(rows[0]["scopeKey"], rows[1]["scopeKey"])
        self.assertEqual(rows[0]["inputsDigest"], rows[1]["inputsDigest"])

    def test_no_unverified_empty_news_and_no_path_escape(self):
        req = request()
        req["program"]["side"]["news"]["coverage"] = {"limited":True}
        with self.assertRaises(AssertionError):
            run(req)
        req["program"]["files"]["../outside.py"] = ""
        with self.assertRaisesRegex(ValueError,"Invalid program file"):
            run(req)


if __name__ == "__main__":
    unittest.main()
