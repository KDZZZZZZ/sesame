"""The same frozen callbacks handle intrabar Python steps and Cerebro replays."""

from copy import deepcopy
from datetime import timedelta
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from strategy_program_test import request, run, start, stamp, step as bar_interval
from strategy_context import instant


def fixture():
    req = request()
    p = req["program"]
    p.update(adapterDigest="installed-adapter", programInputs={"news": p["side"]["news"]["ref"]}, primaryTimeframe="15m")
    p["manifest"]["triggers"] = ["timer", "quote", "model_result"]
    p["manifest"]["modules"] = [{"id": "execution", "entry": "execute.py:order"}]
    p["files"]["rules.py"] = """
def on_start(ctx):
    ctx.state['started'] = ctx.state.get('started', 0) + 1
def on_event(ctx, event):
    if event.kind == 'timer':
        bars = ctx.data.window('bars', count=1)
        assert bars.complete and bars.rows[-1].close == 100
        assert ctx.quote and float(ctx.quote.ask) == 101.0
        ctx.state['timer'] = event.id
        ctx.model.choose('gate', inputs=[bars.ref, ctx.quote.ref], decision_id='check')
    if event.kind == 'model_result' and event.usable and event.choice == 'pass' and not ctx.state.get('sent'):
        ctx.state['sent'] = True
        return [{'kind':'signal', 'action':'enter'}]
    return []
"""
    p["files"]["execute.py"] = """
def order(ctx,event):
    if any(x['kind']=='signal' for x in event.outputs):
        return [{'kind':'order_intent','id':'entry','symbol':'DEMO','side':'buy','quantity':'1','quantityUnit':'shares','orderType':'limit','price':'105',
                 'priceLimit':'105','stopLoss':'90','takeProfit':'120','reduceOnly':False,'tif':'GTC'}]
    return []
"""
    p["manifest"]["modelNodes"]["gate"].update(timeoutMs=4000, ttlMs=5000)
    p["primaryCoverage"] = {"complete": True, "from": stamp(start - bar_interval), "to": stamp(start)}
    return req


clock = start + timedelta(minutes=2)
quote_event = {"kind": "quote", "id": "spread-1", "asOf": stamp(clock-timedelta(seconds=1)),
               "payload": {"symbol": "DEMO", "bid": "100.99", "ask": "101", "observedAt": stamp(clock-timedelta(seconds=1))}}
timer_event = {"kind": "timer", "id": "opening/09:32", "asOf": stamp(clock), "payload": {"scheduledAt": stamp(clock)}}


def online(req, event, checkpoint=None, account=None, instance="plan-1"):
    from runner import main
    req = deepcopy(req)
    with tempfile.TemporaryDirectory() as tmp:
        req["program"]["workdir"] = tmp
        req.update(operation="step", instance=instance, event=event, checkpoint=checkpoint, account=account, parameters={})
        return main(req)


@unittest.skipUnless(importlib.util.find_spec("backtrader"), "Native Backtrader is optional")
class OnlineTests(unittest.TestCase):
    def test_timer_quote_model_same_callbacks_without_intrabar_future_or_simulated_orders(self):
        req = fixture()
        quote = online(req, quote_event)
        first = online(req, timer_event, quote["checkpoint"])
        self.assertEqual(len(first["modelRequests"]), 1)
        self.assertFalse(first["intents"])
        self.assertEqual(first["checkpoint"]["state"]["started"], 1)
        request_key = first["modelRequests"][0]["requestKey"]
        restored = json.loads(json.dumps(first["checkpoint"]))
        duplicate = online(req, timer_event, restored)
        self.assertTrue(duplicate["deduplicated"])
        self.assertFalse(duplicate["modelRequests"])
        with self.assertRaisesRegex(ValueError, "share an event id"):
            online(req, {**timer_event, "payload": {"different": True}}, restored)
        result = {"id": "fresh-answer", "kind": "model_result", "asOf": stamp(clock+timedelta(seconds=1)),
                  "payload": {"requestKey": request_key, "choice": "pass"}}
        ready = online(req, result, restored)
        self.assertEqual(len(ready["intents"]), 1)
        intent = ready["intents"][0]
        self.assertEqual((intent["module"], intent["slot"], intent["quantity"]), ("execution", "entry", "1"))
        self.assertNotIn("brokerOrderId", intent)
        self.assertEqual(ready["checkpoint"]["pending"], {})
        same = online(req, result, ready["checkpoint"])
        self.assertEqual(same["intents"], [])
        late = online(req, {**result, "asOf": stamp(clock+timedelta(seconds=7))}, restored)
        self.assertFalse(late["intents"])
        future = dict(quote_event, payload={**quote_event["payload"], "sourceTimeMs": int((clock+bar_interval).timestamp()*1000)})
        with self.assertRaisesRegex(ValueError, "future"):
            online(req, future)
        with self.assertRaisesRegex(ValueError, "another instance"):
            online(req, result, restored, instance="another-plan")

        req["program"]["eventStreamRows"] = [quote_event, timer_event]
        observed = run(req)
        recorded = next(x for x in observed["program_trace"] if x["kind"] == "model_request")
        self.assertEqual(recorded["requestKey"], request_key)
        self.assertEqual(recorded["inputsDigest"], first["modelRequests"][0]["inputsDigest"])
        req["program"]["timeline"] = [dict(first["modelRequests"][0], choice="pass", availableAt=result["asOf"])]
        replayed = run(req)
        self.assertEqual(len(replayed["intents"]), 1)
        for key in ("module", "slot", "side", "symbol", "quantity", "orderType", "priceLimit", "stopLoss", "takeProfit", "reduceOnly", "tif", "asOf"):
            self.assertEqual(intent[key], replayed["intents"][0][key], key)
        fill = next(row for row in replayed["orders"] if row["status"] == "Completed")
        self.assertGreaterEqual(instant(fill["executedTime"]), instant(result["asOf"]))

    def test_priced_stop_limit_keeps_broker_metadata_online_and_offline(self):
        req = fixture()
        req["program"]["manifest"]["modules"] = []
        req["program"]["manifest"]["triggers"] = ["timer"]
        action = {"kind": "order_intent", "symbol": "DEMO", "side": "buy", "quantity": "1",
                  "orderType": "stop_limit", "price": "101", "priceLimit": "104", "stopLoss": "95",
                  "takeProfit": "110", "positionId": "ticket-23", "reduceOnly": True, "tif": "GTC"}
        callback = "def on_event(ctx,event):\n    return [" + repr(action) + "] if event.kind == 'timer' else []"
        req["program"]["files"]["rules.py"] = callback
        online_intent, = online(req, timer_event)["intents"]
        req["program"]["eventStreamRows"] = [timer_event]
        offline_intent, = run(req)["intents"]
        for field in ("orderType", "price", "priceLimit", "stopLoss", "takeProfit", "positionId", "reduceOnly", "tif"):
            self.assertEqual(online_intent[field], action[field])
            self.assertEqual(offline_intent[field], action[field])
        for invalid in (dict(action, priceLimit=None), dict(action, orderType="market"), dict(action, reduceOnly="true"),
                        dict(action, stopLoss="-1"), dict(action, positionId=""), dict(action, tif={})):
            req["program"]["files"]["rules.py"] = callback.replace(repr(action), repr(invalid))
            with self.assertRaises((ValueError, ArithmeticError)):
                online(req, timer_event)

    def test_account_restore_partial_data_and_newer_evidence(self):
        req = fixture()
        req["program"]["files"]["rules.py"] = """
def on_event(ctx, event):
    acc = ctx.account.snapshot()
    ctx.state['proof'] = [acc.complete, acc.get('cash'), acc.get('asOf')]
    return []
"""
        first = online(req, timer_event)
        self.assertEqual(first["checkpoint"]["state"]["proof"][:2], [False, None])
        ac = {"asOf": stamp(clock), "cash": "24.12", "position": "0.07"}
        next_time = stamp(clock+timedelta(seconds=1))
        later = online(req, {**timer_event, "id": "b", "asOf": next_time}, first["checkpoint"], ac)
        self.assertEqual(later["checkpoint"]["state"]["proof"], [True, "24.12", stamp(clock)])
        future = dict(ac, asOf=stamp(clock+timedelta(hours=2)))
        with self.assertRaisesRegex(ValueError, "future"):
            online(req, timer_event, account=future)
        with self.assertRaisesRegex(ValueError, "backwards"):
            online(req, timer_event, later["checkpoint"])

    def test_unrelated_disclosure_not_visible_to_early_timer(self):
        req = fixture()
        req["program"]["files"]["rules.py"] = """
from datetime import timedelta
def on_event(ctx, event):
    news = ctx.semantic.window("news", since=ctx.clock.as_of - timedelta(minutes=5)).rows
    ctx.state['read'] = [item.get('body') for item in news]
    return []
"""
        req["program"]["side"]["news"]["rows"] = [{"id":"x","eventTime":stamp(clock),
            "availableAt":stamp(clock),"body":"published later","fieldAvailableAt":{"body":stamp(clock+timedelta(seconds=5))}}]
        first = online(req, timer_event)
        self.assertEqual(first["checkpoint"]["state"]["read"], [None])
        second = online(req, {**timer_event, "id": "later", "asOf": stamp(clock+timedelta(seconds=6))}, first["checkpoint"])
        self.assertEqual(second["checkpoint"]["state"]["read"], ["published later"])

    def test_quote_visibility_expires_from_the_tick_in_replay_and_after_restart(self):
        req = fixture()
        req["program"]["files"]["rules.py"] = """
def on_event(ctx, event):
    return [{'kind':'seen_quote', 'ask': ctx.quote.ask if ctx.quote else None,
             'attached': event.get('quote', {}).get('ask')}]
"""
        def event(kind, key, milliseconds, payload):
            return {"kind": kind, "id": key, "asOf": stamp(clock + timedelta(milliseconds=milliseconds)), "payload": payload}
        quote = {"symbol": "DEMO", "bid": "100", "ask": "101", "observedAt": stamp(clock),
                 "sourceTimeMs": round((clock - timedelta(seconds=4)).timestamp() * 1000)}
        fresh = {**quote, "ask": "103", "sourceTimeMs": round((clock + timedelta(seconds=3)).timestamp() * 1000),
                 "observedAt": stamp(clock + timedelta(seconds=3))}
        tape = [event("quote", "first", 0, quote), event("timer", "boundary", 1000, {}),
                event("timer", "expired", 1001, {"quote": quote}), event("quote", "obsolete-notification", 2000, quote),
                event("timer", "new", 3000, {"quote": fresh})]
        captured, checkpoint = [], None
        for row in tape:
            result = online(req, row, checkpoint)
            captured.extend(result["trace"])
            checkpoint = json.loads(json.dumps(result["checkpoint"]))
            if row["id"] == "expired":
                self.assertIsNone(checkpoint["quote"])
        req["program"]["eventStreamRows"] = tape
        for trace in [captured, run(req)["program_trace"]]:
            seen = {r["eventId"]: (r["output"]["ask"], r["output"]["attached"]) for r in trace
                    if r["kind"] == "module_output" and r["output"].get("kind") == "seen_quote"}
            self.assertEqual(seen, {"first": ("101", None), "boundary": ("101", None),
                                    "expired": (None, None), "new": ("103", "103")})
            self.assertTrue(any(r["kind"] == "quote_skipped" and r["eventId"] == "obsolete-notification" for r in trace))

    def test_semantic_cutoff_proof_removes_later_revisions_and_fields(self):
        req = fixture()
        req["program"]["files"]["rules.py"] = """
from datetime import timedelta
def on_event(ctx,event):
    cutoff = ctx.semantic.covered_through('news')
    past = ctx.semantic.window('news', since=cutoff-timedelta(minutes=1), until=cutoff)
    current = ctx.semantic.window('news', since=cutoff-timedelta(minutes=1))
    return [{'kind':'proof', 'complete':past.complete, 'laterComplete':current.complete,
             'rows':list(past.rows), 'latest':list(current.rows)}]
"""
        news = req["program"]["side"]["news"]
        news["coverage"] = {"complete": True, "from": stamp(clock-timedelta(minutes=1)), "to": stamp(clock)}
        previous, later = stamp(clock-timedelta(milliseconds=10)), stamp(clock+timedelta(milliseconds=10))
        news["rows"] = [{"source_url": "https://example.test/one", "availableAt": previous, "body": "later body", "fieldAvailableAt": {"body": later}},
                        {"id": "other", "eventTime": previous, "availableAt": previous, "revision": "1"},
                        {"id": "other", "eventTime": previous, "availableAt": later, "revision": "2"}]
        event = {**timer_event, "asOf": stamp(clock + timedelta(seconds=1))}
        req["program"]["eventStreamRows"] = [event]
        for trace in [online(req, event)["trace"], run(req)["program_trace"]]:
            proof = next(r["output"] for r in trace if r["kind"] == "module_output" and r["output"].get("kind") == "proof")
            self.assertTrue(proof["complete"])
            self.assertFalse(proof["laterComplete"])
            older = {r["id"]: r for r in proof["rows"]}
            newer = {r["id"]: r for r in proof["latest"]}
            source_id = next(k for k in older if k.startswith("sha256:"))
            self.assertNotIn("body", older[source_id])
            self.assertEqual(newer[source_id]["body"], "later body")
            self.assertEqual((older["other"]["revision"], newer["other"]["revision"]), ("1", "2"))

    def test_replay_events_before_market_open_reject_before_warmup(self):
        req = fixture()
        market_open = instant(req["rows"][0]["openTime"])
        for src in [quote_event, timer_event]:
            with self.subTest(kind=src["kind"]):
                at = stamp(market_open - timedelta(milliseconds=1))
                payload = {**src["payload"], **({"observedAt": at} if src["kind"] == "quote" else {})}
                req["program"]["eventStreamRows"] = [{**src, "asOf": at, "payload": payload}]
                with self.assertRaisesRegex(ValueError, 'outside the supplied replay period'):
                    run(req)

    def test_failed_model_cannot_submit_a_permissive_fallback_and_new_quote_reaches_callback(self):
        req = fixture()
        req["program"]["manifest"]["modelNodes"]["gate"]["fallbackChoice"] = "pass"
        req["program"]["files"]["rules.py"] = """
def on_event(ctx, event):
    if event.kind == 'timer':
        ctx.model.choose('gate', inputs=[ctx.data.window('bars', count=1).ref], decision_id='gate')
    if event.kind == 'model_result':
        ctx.state['answer'] = [event.usable, ctx.quote.ask if ctx.quote else None]
        if event.choice == 'pass': return [{'kind':'signal'}]
    return []
"""
        initial = online(req, timer_event)
        row = initial["modelRequests"][0]
        at = stamp(clock + timedelta(seconds=1))
        updated = {"symbol": "DEMO", "bid": "101", "ask": "102", "observedAt": at, "sourceTimeMs": round(instant(at).timestamp()*1000)}
        answer = {"kind": "model_result", "id": "returned", "asOf": at,
                  "payload": {"requestKey": row["requestKey"], "choice": "pass", "quote": updated}}
        valid = online(req, answer, initial["checkpoint"])
        self.assertEqual(valid["checkpoint"]["state"]["answer"], [True, "102"])
        self.assertEqual(len(valid["intents"]), 1)
        req["program"]["eventStreamRows"] = [timer_event]
        for status, choice in [("failed", "pass"), ("timed_out", "pass"), ("budget_exhausted", "pass"),
                               ("superseded", "pass"), ("completed", "undeclared")]:
            with self.subTest(status=status):
                bad = {**answer, "payload": {**answer["payload"], "status": status, "choice": choice}}
                outcome = online(req, bad, initial["checkpoint"])
                self.assertEqual(outcome["checkpoint"]["state"]["answer"], [False, "102"])
                self.assertFalse(outcome["intents"])
                req["program"]["timeline"] = [dict(row, status=status, choice=choice, availableAt=at)]
                replay = run(req)
                self.assertFalse(replay["intents"])
                for trace in [outcome["trace"], replay["program_trace"]]:
                    self.assertTrue(any(r["kind"] == "intent_skipped" and r["reason"] == "unusable_model_result" for r in trace))

if __name__ == "__main__":
    unittest.main()

