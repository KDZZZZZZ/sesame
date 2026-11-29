"""Point-in-time inputs and recorded decisions for trusted strategy programs."""

import hashlib
import json
import re
from bisect import bisect_left, insort
from copy import copy, deepcopy
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace


def encoded(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def digest(value):
    return "sha256:" + hashlib.sha256(encoded(value)).hexdigest()


def instant(value):
    if isinstance(value, dict) and value.get("basis") == "utc" and type(value.get("unixMs")) is int:
        return datetime.fromtimestamp(value["unixMs"] / 1000, timezone.utc)
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if not isinstance(value, datetime) or value.tzinfo is None:
        raise ValueError("A timestamp requires an explicit UTC offset")
    return value.astimezone(timezone.utc)


def stamp(value):
    return instant(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Fields(dict):
    """A detached result supports both column indexing and row.close."""

    def __getattr__(self, name):
        try:
            return self[name]
        except KeyError as error:
            raise AttributeError(name) from error


class Source:
    def __init__(self, name, spec, ref, coverage, timeframe=None):
        self.name, self.spec, self.ref = name, spec, ref
        self.coverage = coverage
        interval = re.fullmatch(r"([1-9]\d{0,3})([mh])", str(timeframe or spec.get("timeframe", "")))
        self.bar_interval = timedelta(minutes=int(interval[1]) * (60 if interval[2] == "h" else 1)) if interval else None
        self.values, self.dates, self.releases = {}, [], []

    def apply(self, key, at, row, released):
        old = self.values.get(key)
        if old:
            if old[1] == row:
                return False
            # A delayed body from an older release cannot replace a later correction.
            old_revision, new_revision = str(old[1].get("revision", "")), str(row.get("revision", ""))
            if (instant(row["availableAt"]) < instant(old[1]["availableAt"]) or
                    old_revision.isdecimal() and new_revision.isdecimal() and int(new_revision) < int(old_revision)):
                return False
            self.dates.pop(bisect_left(self.dates, (old[0], key)))
        self.values[key] = at, row
        insort(self.dates, (at, key))
        self.releases.append((released, key, at, row))
        return True

    def as_of(self, until):
        if not self.releases or self.releases[-1][0] <= until:
            return self
        view = copy(self)
        view.values, view.dates, view.releases = {}, [], []
        for released, key, at, row in self.releases:
            if released > until:
                break
            view.apply(key, at, row, released)
        return view

    def coverage_bounds(self):
        declared = self.coverage
        if not isinstance(declared, dict) or declared.get("complete") is not True:
            return None
        bounds = declared.get("requested") or declared
        if not isinstance(bounds, dict) or not bounds.get("from") or not bounds.get("to"):
            return None
        try:
            start, end = instant(bounds["from"]), instant(bounds["to"])
        except (ValueError, OverflowError, OSError):
            return None
        return (start, end) if start <= end else None

    def covered_through(self, now):
        bounds = self.coverage_bounds()
        return min(now, bounds[1]) if bounds and bounds[0] <= now else None

    def covered(self, start, end):
        bounds = self.coverage_bounds()
        if not bounds or bounds[0] > start or bounds[1] < end:
            return False
        gaps = self.coverage.get("gaps", [])
        if not isinstance(gaps, list):
            return False
        for gap in gaps:
            interval = gap.get("range", gap) if isinstance(gap, dict) else None
            if not isinstance(interval, dict):
                return False
            try:
                gap_start, gap_end = instant(interval.get("from")), instant(interval.get("to"))
            except (ValueError, OverflowError, OSError):
                return False
            if gap_end < gap_start or gap_start <= end and gap_end >= start:
                return False
        return True

    def slice(self, now, since, count, topics):
        start = instant(since) if since is not None else None
        if (count is None) == (since is None) or count is not None and (type(count) is not int or not 1 <= count <= 100000):
            raise ValueError("Request exactly one bounded count or start time")
        if start is not None and start > now:
            raise ValueError("Requested window starts in the future")
        lower = bisect_left(self.dates, (start, "")) if start else 0
        rows = []
        for index in range(len(self.dates) - 1, lower - 1, -1):
            at, key = self.dates[index]
            row = self.values[key][1]
            if at > now or row.get("retracted") is True:
                continue
            visible = deepcopy(row)
            if topics and not set(topics).intersection(visible.get("topics", [])):
                continue
            if self.spec["kind"] == "bars":
                for k in ("open", "high", "low", "close", "volume"):
                    if k in visible:
                        visible[k] = float(visible[k])
            rows.append(visible)
            if count is not None and len(rows) >= count:
                break
        rows.reverse()
        beginning = start or (instant(rows[0].get("eventTime", rows[0].get("datetime"))) if rows else now)
        complete = self.covered(beginning, now) if since is not None else len(rows) == count
        if count is not None and self.coverage is not None:
            through = now
            if self.spec["kind"] == "bars" and self.bar_interval and rows:
                last_close = instant(rows[-1]["datetime"])
                if last_close <= now < last_close + self.bar_interval:
                    # A verified full sequence of closed M5 bars remains the
                    # most recent closed sequence at 09:32 after its 09:30 close.
                    through = last_close
            complete = complete and self.covered(beginning, through)
        coverage = {"asOf": stamp(now), "from": stamp(beginning), "to": stamp(now), "expected": count, "actual": len(rows),
                    "complete": complete, "timezone": "UTC"}
        if not complete:
            coverage["reason"] = "insufficient_history" if count is not None and len(rows) < count else "coverage_unconfirmed"
        evidence = {"name": self.name, "sourceRef": self.ref, "rows": rows, "complete": complete, "coverage": coverage}
        evidence["ref"] = digest(evidence)
        return evidence


class Windows:
    def __init__(self, context, semantic):
        self._context, self._semantic = context, semantic

    def _source(self, name):
        source = self._context._sources.get(name)
        if source is None or (source.spec.get("kind") == "semantic_events") != self._semantic:
            raise ValueError("Undeclared or wrong input kind: " + str(name))
        return source

    def covered_through(self, name):
        return self._source(name).covered_through(self._context.clock.as_of)

    def window(self, name, *, count=None, since=None, until=None, topics=None):
        ctx = self._context
        source = self._source(name)
        if self._semantic and (since is None or count is not None):
            raise ValueError("Semantic windows require since")
        if topics is not None and (not self._semantic or not isinstance(topics, (list, tuple)) or not all(isinstance(x, str) for x in topics)):
            raise ValueError("topics must be a list of semantic topic names")
        cutoff = instant(until) if until is not None else ctx.clock.as_of
        if cutoff > ctx.clock.as_of:
            raise ValueError("Requested window ends in the future")
        value = source.as_of(cutoff).slice(cutoff, since, count, topics)
        ctx._windows[value["ref"]] = value
        ctx._trace("window", name=name, ref=value["ref"], coverage=value["coverage"])
        return SimpleNamespace(ref=value["ref"], coverage=deepcopy(value["coverage"]), complete=value["complete"],
                               rows=[Fields(deepcopy(row)) for row in value["rows"]])


class Account:
    def __init__(self, ctx):
        self._ctx = ctx

    def snapshot(self):
        ctx = self._ctx
        known = ctx._account_values is not None
        row = deepcopy(ctx._account_values or {})
        row.setdefault("asOf", stamp(ctx.clock.as_of))
        evidence = {"name": "account", "rows": [row] if known else [], "coverage": {"asOf": row["asOf"]}, "complete": known}
        evidence["ref"] = digest(evidence)
        ctx._windows[evidence["ref"]] = evidence
        return Fields({**row, "complete": known, "ref": evidence["ref"]})


class Model:
    def __init__(self, ctx, timeline):
        self._ctx, self._requests = ctx, {}
        recorded = {}
        for row in timeline:
            key = row.get("requestKey")
            if not isinstance(key, str) or not key or key in recorded:
                raise ValueError("Each recorded model result needs a unique requestKey")
            recorded[key] = row
        self._lookup = recorded.get

    def choose(self, node, *, inputs, decision_id):
        ctx = self._ctx
        cfg = ctx._manifest.get("modelNodes", {}).get(node)
        if not cfg or not isinstance(decision_id, str) or not decision_id or not isinstance(inputs, list) or not inputs:
            raise ValueError("A declared decision and its frozen input references are required")
        if not all(isinstance(ref, str) and ref in ctx._windows for ref in inputs):
            raise ValueError("Model input references must come from the current event")
        feedback = cfg.get("feedback", "market")
        if feedback not in ("market", "account"):
            raise ValueError("Unknown model feedback scope")
        if feedback == "market" and any(ctx._windows[ref]["name"] == "account" for ref in inputs):
            raise ValueError("Account evidence requires an account-scoped model decision")
        scope = ctx._feedback_scope if feedback == "account" else ctx._market_scope
        epoch = ctx.state.get("epoch", 0)
        if type(epoch) is not int or epoch < 0:
            raise ValueError("Model epoch must be a nonnegative integer")
        identity = {"node": node, "decisionId": decision_id, "eventId": ctx.event.id, "programDigest": ctx._program_digest,
                    "scopeKey": scope, "epoch": epoch, "feedback": feedback, "asOf": stamp(ctx.clock.as_of)}
        key, inputs_digest = digest(identity), digest(inputs)
        if key in self._requests:
            if self._requests[key]["inputsDigest"] != inputs_digest:
                raise ValueError("One model decision was repeated with different inputs")
            return Fields(requestKey=key, status=self._requests[key]["status"])
        windows = [ctx._windows[ref] for ref in inputs]
        receipt = dict(identity, requestKey=key, inputsDigest=inputs_digest)
        gap = None
        if not all(window["complete"] for window in windows):
            gap = "incomplete_window"
        elif len(encoded(windows)) > 1024 * 1024:
            gap = "model_input_budget"
        if gap:
            ctx._trace("model_skipped", **receipt, inputs=inputs, reason=gap)
        else:
            ctx._trace("model_request", **receipt, inputs=inputs, windows=windows)
        if ctx._live_models:
            # The host observes provider completion and durably delivers its own result event.
            # An absent replay answer is not an immediate failure for an online decision.
            status = "failed" if gap else "pending"
            self._requests[key] = dict(receipt, status=status, eventKey="model:" + digest([
                ctx.event.eventKey, node, ctx.event.eventKey if decision_id == ctx.event.id else decision_id, epoch]))
            return Fields(requestKey=key, status=status)
        record = None if gap else self._lookup(key)
        choice, reason, when = cfg.get("fallbackChoice"), gap or "missing_record", ctx.clock.as_of
        deadline = ctx.clock.as_of + timedelta(milliseconds=cfg.get("timeoutMs", 30000))
        expiry = ctx.clock.as_of + timedelta(milliseconds=cfg.get("ttlMs", 30000))
        if record:
            if any(record.get(k) != v for k, v in receipt.items()):
                raise ValueError("Frozen model choice belongs to different evidence, program or scope")
            available = instant(record["availableAt"])
            if available < ctx.clock.as_of:
                raise ValueError("Recorded result precedes the decision")
            if record.get("expiresAt"):
                expiry = min(expiry, instant(record["expiresAt"]))
            when = min(available, deadline)
            reason = "recorded"
            if available > deadline:
                reason = "timed_out"
            elif available > expiry:
                reason = "expired"
            elif record.get("status") not in (None, "ready", "ok", "completed", "succeeded", "recorded") or record.get("choice") not in cfg["choices"]:
                reason = "invalid_record"
            else:
                choice = record["choice"]
        status = "pending" if record else "failed"
        self._requests[key] = {"inputsDigest": inputs_digest, "status": status}
        local_id = ctx.event.eventKey if decision_id == ctx.event.id else decision_id
        event_key = "model:" + digest([ctx.event.eventKey, node, local_id, epoch])
        ctx._schedule(when, "model_result", {
            "node": node, "choice": choice, "reason": reason, "expiresAt": stamp(expiry), "epoch": epoch,
            "sourceEventId": ctx.event.id, "eventKey": event_key, "requestKey": key, "decisionId": decision_id,
        }, "model:" + key)
        return Fields(requestKey=key, status=status)


class Context:
    def __init__(self, program, config, params, schedule, write_trace, *, live_models=False):
        self._program_digest, self._manifest = program["programDigest"], program["manifest"]
        self._schedule, self._write_trace = schedule, write_trace
        self.parameters, self.state = Fields(deepcopy(params)), {}
        self.clock = SimpleNamespace(as_of=None)
        self._observed_quote, self.quote = None, None
        self._live_models = live_models
        self.event, self._windows, self._account_values = None, {}, {}
        self._run_scope = digest({"primary": program["primaryRef"], "side": program.get("programInputs", {}),
                                 "config": config, "parameters": params, "program": program["programDigest"]})
        inputs = self._manifest.get("inputs", {})
        self.instrument_spec = program.get("instrumentSpec") or inputs.get(program["primary"], {})
        market = {"feedback": "market", "feed": program["primaryRef"], "instrument": self.instrument_spec.get("symbol")}
        if program["primary"] is None:
            market["sourceId"] = self.instrument_spec.get("sourceId")
        self._market_scope = digest(market)
        self._feedback_scope = None
        self._account_path = self._run_scope
        self._sources = {}
        for name, spec in inputs.items():
            data = {"ref": program["primaryRef"], "coverage": program.get("primaryCoverage")} if name == program["primary"] else program["side"][name]
            self._sources[name] = Source(name, spec, data["ref"], data.get("coverage"),
                                         program.get("primaryTimeframe") if name == program["primary"] else None)
        self.data, self.semantic = Windows(self, False), Windows(self, True)
        self.account, self.model = Account(self), Model(self, program.get("timeline", []))

    def _trace(self, kind, **fields):
        self._write_trace({"kind": kind, "eventId": self.event.id, "asOf": stamp(self.clock.as_of), **fields})
