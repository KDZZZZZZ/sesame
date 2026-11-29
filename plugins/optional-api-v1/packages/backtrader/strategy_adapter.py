"""Run an archived on_event program on the actual Cerebro broker and account."""

import heapq
import importlib
import importlib.metadata
import importlib.util
import inspect
import itertools
import math
import sys
from copy import deepcopy
from decimal import Decimal, InvalidOperation
from pathlib import Path, PurePosixPath

import backtrader as bt

from strategy_context import Context, Fields, digest, encoded, instant, stamp


def positive(value, name):
    try:
        number = Decimal(str(value))
    except InvalidOperation as error:
        raise ValueError(name + " must be a finite positive number") from error
    if not number.is_finite() or number <= 0 or not math.isfinite(float(number)) or float(number) == 0:
        raise ValueError(name + " must be a finite positive number")
    return number


def number_text(value):
    return format(Decimal(str(value)), "f")


def callback_ref(value):
    path, sep, name = value.rpartition(":")
    if not sep or not name.isidentifier() or not path.endswith(".py"):
        raise ValueError("A program entry must name path.py:function")
    return path, name


class Bundle:
    def __init__(self, program):
        self.root = (Path(program["workdir"]) / "program").resolve()
        self.root.mkdir()
        self.manifest = program["manifest"]
        seen = set()
        for name, text in program["files"].items():
            parts = name.split("/")
            if (not isinstance(text, str) or "\\" in name or ":" in name or PurePosixPath(name).is_absolute()
                    or any(not p or p in (".", "..") or p.rstrip(". ") != p or Path(p).is_reserved() for p in parts)
                    or name.casefold() in seen):
                raise ValueError("Invalid program file path")
            seen.add(name.casefold())
            path = self.root.joinpath(*parts)
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("x", encoding="utf-8", newline="") as target:
                target.write(text)
        for dist, version in self.manifest.get("distributions", {}).items():
            if importlib.metadata.version(dist) != version:
                raise ValueError("Installed strategy dependency differs from pinned version: " + dist)
        entry = self.manifest.get("entry") or self.manifest["implementation"]["program"]["entry"]
        modules = self.manifest.get("modules", [])
        if isinstance(modules, dict):
            modules = [{**(value if isinstance(value, dict) else {"entry": value}), "id": key} for key, value in modules.items()]
        primary = next((part for part in modules if part.get("entry") == entry), {})
        self.entries = [(primary.get("id", "strategy"), entry, primary.get("triggers", self.manifest.get("triggers")))]
        for part in modules:
            if part is not primary:
                self.entries.append((part["id"], part["entry"], part.get("triggers", self.manifest.get("triggers"))))
        if len({name for name, _, _ in self.entries}) != len(self.entries):
            raise ValueError("Duplicate strategy module id")
        self.files = set(program["files"])
        sys.path.insert(0, str(self.root))

    def load(self):
        # A parameter search has several strategies in this same interpreter.
        # Reload local helpers and callbacks so module globals are fresh per pass.
        for name, module in list(sys.modules.items()):
            location = getattr(module, "__file__", None)
            if location and Path(location).is_relative_to(self.root):
                sys.modules.pop(name, None)
        cache, handlers = {}, []
        for owner, entry, triggers in self.entries:
            path, callback = callback_ref(entry)
            if path not in self.files:
                raise ValueError("Missing frozen module " + path)
            if path not in cache:
                module_name = ".".join(PurePosixPath(path).with_suffix("").parts)
                spec = importlib.util.spec_from_file_location(module_name, self.root / path)
                module = importlib.util.module_from_spec(spec)
                sys.modules[spec.name] = module
                spec.loader.exec_module(module)
                cache[path] = module
            handler = getattr(cache[path], callback)
            if not callable(handler):
                raise ValueError("Invalid callback " + entry)
            handlers.append((owner, cache[path], handler, triggers))
        return handlers


def source_rows(source, rows):
    for raw in rows:
        row = dict(raw)
        # data-access publishes bar opening datetime and a separate closing end_time.
        if source.spec["kind"] == "bars" and "end_time" in row:
            if row.get("is_closed") is False:
                raise ValueError("A declared closed-bar source included a forming bar")
            row["openTime"], row["datetime"] = stamp(row["datetime"]), stamp(row["end_time"])
        published = row.get("availableAt") or row.get("available_at")
        available = published or row.get("retrieved_at")
        semantic = source.spec["kind"] == "semantic_events"
        if available is None and source.spec["kind"] == "bars":
            available = row.get("datetime")
        when = instant(available)
        event_time = row.get("eventTime") or row.get("occurredAt") or row.get("publishedAt") or row.get("datetime")
        # Source-only dates and unknown publication times cannot establish intraday visibility.
        when_event = instant(event_time) if event_time is not None else when
        row["eventTime"], row["availableAt"] = stamp(when_event), stamp(when)
        if "data" in row and "content_available_at" in row:
            content_at = row.get("content_available_at") or row.get("retrieved_at")
            if not content_at:
                raise ValueError("Research row lacks a known availability time for its content")
            row["fieldAvailableAt"] = {**row.get("fieldAvailableAt", {}), "data": stamp(content_at)}
            if row.get("retrieved_at"):
                row["fieldAvailableAt"]["retrieved_at"] = stamp(row["retrieved_at"])
                row["fieldAvailableAt"]["content_available_at"] = stamp(content_at)
        key = row.get("id")
        if not key and semantic:
            if not row.get("source_url"):
                raise ValueError("A semantic event requires a stable id or research source URL")
            # A URL may describe an entire series; preserve distinct observations.
            key = digest([row["source_url"], row.get("observed_at", row["eventTime"]), row["availableAt"], row.get("sequence", 0)])
        key = str(key or row["eventTime"])
        if semantic and not row.get("id"):
            row["id"] = key
        sequence = row.get("sequence", 0)
        if type(sequence) is not int or sequence < 0:
            raise ValueError("Event sequence must be a nonnegative integer")
        # Only hand a released field to the context. A later body gets another
        # event and an updated projection, even when both came in one archive row.
        clocks = {k: instant(v) for k, v in row.pop("fieldAvailableAt", {}).items()}
        for clock in sorted({when, *(v for v in clocks.values() if v > when)}):
            visible = {k:v for k, v in row.items() if k not in clocks or clocks[k] <= clock}
            yield clock, sequence, key, when_event, visible


def quote_source_ms(observation):
    source = observation.get("sourceTimeMs")
    return source if source is not None else round(instant(observation["asOf"]).timestamp() * 1000)


def dispatch_event(self, kind, when, event_id, details, tradable, broker_clock=None):
    ctx = self.ctx
    ctx.clock.as_of, ctx._windows, ctx.quote = when, {}, None
    now_ms = round(when.timestamp() * 1000)
    if ctx._observed_quote is not None and now_ms - quote_source_ms(ctx._observed_quote) > 5000:
        ctx._observed_quote = None
    observation = details if kind == "quote" else details.get("quote")
    if observation is not None:
        candidate = {**deepcopy(observation), "asOf": stamp(observation.get("observedAt", when))}
        source = quote_source_ms(candidate)
        stale = now_ms - source > 5000
        if stale or (ctx._observed_quote is not None and source < quote_source_ms(ctx._observed_quote)):
            if kind == "quote":
                ctx.event = Fields(kind=kind, id=event_id)
                ctx._trace("quote_skipped", reason="stale" if stale else "older_source_time", sourceTimeMs=source)
                return
            # The timer or model result still runs, without the outdated attached quote.
            details = {k: v for k, v in details.items() if k != "quote"}
        else:
            ctx._observed_quote = candidate
    ctx.event = Fields(kind=kind, id=event_id, outputs=[], **details)
    if ctx._observed_quote is not None:
        raw = deepcopy(ctx._observed_quote)
        window = {"name": "quote", "rows": [raw], "coverage": {"asOf": stamp(when)}, "complete": True}
        window["ref"] = digest(window)
        ctx._windows[window["ref"]] = window
        ctx.quote = Fields({**deepcopy(raw), "ref": window["ref"]})
    ctx.event.setdefault("eventKey", event_id)
    before = digest(ctx.state)
    ctx._feedback_scope = digest({"feedback": "account", "statePath": ctx._account_path, "account": ctx._account_values,
                                 "state": before, "run": ctx._run_scope})
    ctx._trace(kind if kind in ("model_result", "order_update") else "event", eventKind=kind, **details)
    lifecycle = set()
    for stage, (owner, module, fn, triggers) in enumerate(self.handlers):
        if kind in ("start", "finish"):
            fn = getattr(module, "on_" + kind, None)
            if not fn or fn in lifecycle:
                continue
            lifecycle.add(fn)
        elif triggers is not None and kind not in triggers:
            continue
        args = (ctx,) if kind in ("start", "finish") and len(inspect.signature(fn).parameters) == 1 else (ctx, ctx.event)
        actions = fn(*args) or []
        if not isinstance(actions, (tuple, list)) or len(actions) > 64:
            raise ValueError("A callback returns at most 64 actions")
        ctx._trace("module_evaluated", module=owner, outputCount=len(actions))
        for index, action in enumerate(actions):
            if not isinstance(action, dict) or not isinstance(action.get("kind"), str):
                raise ValueError("Each stage output needs a kind")
            ctx.event.outputs.append(deepcopy(action))
            if action["kind"] in ("order_intent", "cancel_intent"):
                if not tradable or stage != len(self.handlers) - 1:
                    raise ValueError("Only the terminal execution stage can submit a trading intent during an event")
                if kind == "model_result" and (not details["usable"] or instant(details["expiresAt"]) < broker_clock):
                    ctx._trace("intent_skipped", reason="unusable_model_result", modelReason=details["reason"], module=owner)
                    continue
                self.submit(action, owner, index)
            else:
                ctx._trace("module_output", module=owner, output=action)
    state = encoded(ctx.state)
    if len(state) > 1024 * 1024:
        raise ValueError("Strategy state exceeds 1MiB")
    after = digest(ctx.state)
    if after != before:
        ctx._trace("state", previousDigest=before, stateDigest=after, state=deepcopy(ctx.state))


def external_event(event, allowed, symbol=None):
    kind, key = event["kind"], event["id"]
    if kind not in allowed or not isinstance(key, str) or not 1 <= len(key) <= 256:
        raise ValueError("Invalid event identity or trigger kind")
    when, details = instant(event["asOf"]), event.get("payload", {})
    if not isinstance(details, dict) or {"kind", "id", "asOf", "outputs", "eventId", "eventKey", "eventKind"} & details.keys():
        raise ValueError("Invalid event payload or reserved event fields")
    quote = details if kind == "quote" else details.get("quote")
    if quote is not None:
        if not isinstance(quote, dict) or not isinstance(quote.get("symbol"), str) or not quote["symbol"] or (symbol and quote["symbol"] != symbol):
            raise ValueError("Quote symbol differs from the strategy instrument")
        if positive(quote.get("bid"), "bid") > positive(quote.get("ask"), "ask"):
            raise ValueError("Quote bid exceeds ask")
        observed = instant(quote.get("observedAt", when))
        ms = quote.get("sourceTimeMs")
        if observed > when or (ms is not None and (type(ms) is not int or ms > int(observed.timestamp() * 1000 + 0.5))):
            raise ValueError("A quote from the future cannot wake an earlier event")
    return when, kind, key, details


def order_intent(ctx, action, owner, index, spec, expected_symbol):
    side, symbol, order_type = action.get("side"), action.get("symbol"), action.get("orderType")
    if order_type == "market" or (order_type is None and action.get("price") is None):
        raise ValueError("MARKET_ORDER_FORBIDDEN: Market orders are forbidden; supply limit or stop_limit with an explicit price")
    if order_type is None:
        order_type = "limit"
    if order_type not in ("limit", "stop_limit"):
        raise ValueError("Use limit or stop_limit with an explicit price")
    if side not in ("buy", "sell") or not isinstance(symbol, str) or not symbol.strip() or len(symbol) > 128:
        raise ValueError("Order requires an instrument symbol and buy/sell side")
    if expected_symbol and symbol != expected_symbol:
        raise ValueError("Order instrument differs from the primary feed")
    qty = positive(action.get("quantity"), "quantity")
    unit = action.get("quantityUnit", spec.get("quantityUnit", "units"))
    native_units = {"shares": "share", "lots": "lot", "units": "base_asset"}
    expected_unit = spec.get("quantityUnit", unit)
    if not isinstance(unit, str) or not unit or native_units.get(expected_unit, expected_unit) != native_units.get(unit, unit):
        raise ValueError("Order quantity unit differs from the declared primary instrument")
    price = positive(action.get("price"), "price")
    if order_type == "stop_limit" and action.get("priceLimit") is None:
        raise ValueError("stop_limit requires both a trigger price and an explicit priceLimit")
    slot = action.get("id", index)
    if not ((type(slot) is int and slot >= 0) or (isinstance(slot, str) and 0 < len(slot) <= 128)):
        raise ValueError("An intent id must be a stable name or nonnegative integer")
    slot = str(slot)
    key = digest([ctx._run_scope, ctx.event.id, owner, slot])
    output = {"kind": "order_intent", "intentId": key, "eventId": ctx.event.id, "eventKey": ctx.event.eventKey,
              "module": owner, "slot": slot, "asOf": stamp(ctx.clock.as_of),
              "programDigest": ctx._program_digest, "symbol": symbol, "side": side, "quantity": number_text(qty),
              "quantityUnit": unit, "orderType": order_type, "price": number_text(price)}
    for field in ("priceLimit", "stopLoss", "takeProfit"):
        if field in action:
            output[field] = number_text(positive(action[field], field))
    if "reduceOnly" in action:
        if not isinstance(action["reduceOnly"], bool):
            raise ValueError("reduceOnly must be a boolean")
        output["reduceOnly"] = action["reduceOnly"]
    if "positionId" in action:
        if not isinstance(action["positionId"], str) or not action["positionId"].strip() or len(action["positionId"]) > 160:
            raise ValueError("positionId must identify a native position")
        output["positionId"] = action["positionId"]
    if "tif" in action:
        tif = action["tif"]
        if not isinstance(tif, str) or not tif.isascii() or not tif.isalnum() or len(tif) > 32:
            raise ValueError("tif must identify a time in force")
        output["tif"] = tif
    return output


def parameter_defaults(manifest, params):
    defaults = {key: value.get("default") if isinstance(value, dict) else value for key, value in manifest.get("parameters", {}).items()}
    if params - defaults.keys():
        raise ValueError("Unknown strategy program parameter: " + ", ".join(sorted(params - defaults.keys())))
    if any(not key.isidentifier() or key.startswith("_") for key in defaults):
        raise ValueError("Invalid program parameter name")
    return defaults


def make_strategy(request):
    program, config = request["program"], request["config"]
    bundle = Bundle(program)
    supplied = set(request.get("parameters", {})) | set(request.get("optimization", {}).get("parameter_space", {}))
    defaults = parameter_defaults(program["manifest"], supplied)

    class ProgramStrategy(bt.Strategy):
        params = tuple(defaults.items())

        def __init__(self):
            self.handlers = bundle.load()
            self.queue, self.serial = [], itertools.count()
            self.trace_rows, self.intent_rows, self.trace_bytes = [], [], 0
            self.applied, self.orders_by_intent = set(), {}
            self.primary_bars = request["rows"]
            self.config = config
            self.ctx = Context(program, config, dict(self.p._getkwargs()), self.schedule, self.write_trace)
            self.ctx._account_values = {"cash": config["capital"], "equity": config["capital"], "position": "0", "pending": []}
            self.primary = program["primary"]
            self.primary_spec = self.ctx._sources[self.primary].spec
            received = {}
            for name in sorted(self.ctx._sources):
                primary = name == self.primary
                src = self.ctx._sources[name]
                rows = self.primary_bars if primary else program["side"][name]["rows"]
                kind = "bar_closed" if primary else "semantic_event" if src.spec["kind"] == "semantic_events" else "data_update"
                for when, seq, key, event_time, row in source_rows(src, rows):
                    if primary and self.primary_spec.get("symbol") and row.get("symbol") and row["symbol"] != self.primary_spec["symbol"]:
                        raise ValueError("Primary feed symbol differs from its declared instrument")
                    event_id = "bar:" + row["eventTime"] if primary else name + ":" + digest([key, row.get("revision"), stamp(when), seq])
                    if event_id in received:
                        if received[event_id] != digest(row):
                            raise ValueError("Conflicting payloads share one event id, timestamp and sequence")
                        continue
                    received[event_id] = digest(row)
                    payload = (name, key, event_time, row)
                    # For tied times use the producer's sequence, then stable source
                    # order. A secondary item without a sequence precedes the bar.
                    self.schedule(when, kind, payload, event_id, seq, 2 if primary else 1)
            start = instant(self.primary_bars[0].get("openTime", self.primary_bars[0]["datetime"]))
            end = instant(self.primary_bars[-1]["datetime"])
            for event in program.get("eventStreamRows", []):
                when, kind, key, details = external_event(event, {"timer", "quote"}, self.primary_spec.get("symbol"))
                if not start <= when <= end:
                    raise ValueError("An explicit event is outside the supplied replay period")
                fingerprint = digest(event)
                if key in received:
                    if received[key] != fingerprint:
                        raise ValueError("Two different replay events share an id")
                    continue
                received[key] = fingerprint
                self.schedule(when, kind, details, key, rank=3 if kind == "quote" else 4)
            self.started = False
            self.last_clock = None

        def schedule(self, when, kind, payload, event_id, sequence=0, rank=3):
            heapq.heappush(self.queue, (when, sequence, rank, next(self.serial), kind, payload, event_id))

        def write_trace(self, value):
            self.trace_bytes += len(encoded(value))
            if self.trace_bytes > 10 * 1024 * 1024:
                raise ValueError("Strategy trace exceeds 10MiB; use a shorter run")
            self.trace_rows.append(value)

        def account_now(self):
            return {"cash": number_text(self.broker.getcash()), "equity": number_text(self.broker.getvalue()),
                    "position": number_text(self.position.size),
                    "pending": sorted(key for key, order in self.orders_by_intent.items() if order.alive())}

        def notify_order(self, order):
            intent = order.info.get("intentId")
            if not intent:
                return
            row = self.primary_bars[len(self.data) - 1]
            when = instant(row["datetime"])
            status = order.getstatusname()
            size = number_text(order.executed.size)
            event_id = "order:" + digest([intent, status, size, stamp(when)])
            event_key = "order:" + digest([order.info.get("eventKey"), status, size, stamp(when)])
            details = {"intentId": intent, "eventKey": event_key, "status": status, "executedSize": size,
                       "executedPrice": number_text(order.executed.price)}
            self.schedule(when, "order_update", details, event_id, rank=0)

        def next(self):
            clock = instant(self.primary_bars[len(self.data) - 1]["datetime"])
            if not self.started:
                self.started = True
                first = instant(self.primary_bars[0].get("openTime", self.primary_bars[0]["datetime"]))
                while self.queue and self.queue[0][0] < first:
                    released, _, _, _, _, payload, event_id = heapq.heappop(self.queue)
                    name, key, event_time, row = payload
                    self.ctx._sources[name].apply(key, event_time, row, released)
                    self.applied.add(event_id)
                self.dispatch("start", first, "start", {}, False)
            while self.queue and self.queue[0][0] <= clock:
                when, _, _, _, kind, payload, event_id = heapq.heappop(self.queue)
                if event_id in self.applied:
                    continue
                self.applied.add(event_id)
                if when == clock:
                    self.ctx._account_values = self.account_now()
                details = payload
                # A recorded intrabar clock can evaluate a choice before the next
                # OHLC close. The broker still fills only on actual primary bars.
                decision_clock = when if program.get("eventStreamRows") else clock
                if kind in ("bar_closed", "data_update", "semantic_event"):
                    name, key, event_time, row = payload
                    if not self.ctx._sources[name].apply(key, event_time, row, when):
                        continue
                    details = {"source": name, "rowId": key, "eventTime": stamp(event_time)}
                elif kind == "model_result":
                    cfg = self.ctx._manifest["modelNodes"][payload["node"]]
                    usable = (payload["reason"] == "recorded" and payload["epoch"] == self.ctx.state.get("epoch", 0) and decision_clock <= instant(payload["expiresAt"])
                              and payload["choice"] in cfg["choices"])
                    details = dict(payload, usable=usable, availableAt=stamp(when), processedAt=stamp(decision_clock))
                    if payload["epoch"] != self.ctx.state.get("epoch", 0):
                        details["reason"] = "epoch_changed"
                    elif decision_clock > instant(payload["expiresAt"]):
                        details["reason"] = "expired_at_dispatch"
                    self.ctx.model._requests[payload["requestKey"]]["status"] = "ready" if usable and payload["reason"] == "recorded" else "failed"
                elif kind == "order_update":
                    self.ctx._account_path = digest([self.ctx._account_path, event_id])
                self.dispatch(kind, when, event_id, details, True, decision_clock)
            self.ctx._account_values, self.last_clock = self.account_now(), clock

        dispatch = dispatch_event

        def submit(self, action, owner, index):
            ctx = self.ctx
            if action["kind"] == "cancel_intent":
                order = self.orders_by_intent.get(action.get("intentId"))
                if not order or not order.alive():
                    raise ValueError("Cancel needs the id of an active strategy order")
                self.cancel(order)
                ctx._trace("cancel_intent", intentId=action["intentId"])
                return
            symbol = self.primary_spec.get("symbol") or self.primary_bars[len(self.data) - 1].get("symbol")
            output = order_intent(ctx, action, owner, index, self.primary_spec, symbol)
            key = output["intentId"]
            if key in self.orders_by_intent:
                raise ValueError("Two different order intents use the same id in one decision")
            types = {"limit": bt.Order.Limit, "stop_limit": bt.Order.StopLimit}
            order = (self.buy if output["side"] == "buy" else self.sell)(
                size=float(output["quantity"]), exectype=types[output["orderType"]],
                price=float(output["price"]), plimit=float(output["priceLimit"]) if output["orderType"] == "stop_limit" else None, intentId=key,
                eventKey=digest([ctx.event.eventKey, owner, output["slot"]]))
            self.orders_by_intent[key] = order
            ctx._account_path = digest([ctx._account_path, key])
            output["brokerOrderId"] = str(order.ref)
            self.intent_rows.append(output)
            ctx._trace("intent_submitted", intentId=key, module=owner)

        def stop(self):
            if self.last_clock:
                self.dispatch("finish", self.last_clock, "finish", {}, False)

    return ProgramStrategy
