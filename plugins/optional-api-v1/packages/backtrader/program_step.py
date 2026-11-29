"""Advance an archived strategy by one observed event; the host owns the checkpoint."""

from copy import deepcopy
from datetime import timedelta

from strategy_adapter import Bundle, dispatch_event, external_event, order_intent, parameter_defaults, source_rows
from strategy_context import Context, digest, encoded, instant, stamp


KINDS = {"timer", "quote", "bar_closed", "semantic_event", "data_update", "model_result", "order_update", "fill", "position_update"}


def visible_sources(ctx, program, rows, now):
    for name, source in ctx._sources.items():
        primary = name == program["primary"]
        observations = rows if primary else program["side"][name]["rows"]
        releases = sorted(source_rows(source, observations), key=lambda item: (item[0], item[1]))
        for available, _, key, at, row in releases:
            if available > now:
                break
            if primary and source.spec.get("symbol") and row.get("symbol") and row["symbol"] != source.spec["symbol"]:
                raise ValueError("Primary feed symbol differs from its declared instrument")
            source.apply(key, at, row, available)


def resolve_model(ctx, result, when):
    key = result.get("requestKey")
    request = ctx.model._requests.get(key)
    if request is None or request["status"] != "pending":
        raise ValueError("Model result does not match a pending request in this instance")
    cfg = ctx._manifest["modelNodes"][request["node"]]
    requested = instant(request["asOf"])
    available = instant(result.get("availableAt") or when)
    if not requested <= available <= when:
        raise ValueError("Model availability is outside its observed request interval")
    deadline = requested + timedelta(milliseconds=cfg["timeoutMs"])
    expiry = requested + timedelta(milliseconds=cfg["ttlMs"])
    if result.get("expiresAt"):
        expiry = min(expiry, instant(result["expiresAt"]))
    choice, reason = cfg["fallbackChoice"], "recorded"
    if result.get("status") in ("timed_out", "timeout") or available > deadline:
        reason = "timed_out"
    elif available > expiry:
        reason = "expired"
    elif result.get("status") not in (None, "ready", "ok", "completed", "succeeded", "recorded") or result.get("choice") not in cfg["choices"]:
        reason = "invalid_result"
    else:
        choice = result["choice"]
    if request["epoch"] != ctx.state.get("epoch", 0):
        reason = "epoch_changed"
    elif when > expiry:
        reason = "expired_at_dispatch"
    usable = reason == "recorded"
    request["status"] = "ready" if usable else "failed"
    return {"node": request["node"], "requestKey": key, "decisionId": request["decisionId"],
            "sourceEventId": request["eventId"], "eventKey": request["eventKey"], "epoch": request["epoch"],
            "choice": choice, "reason": reason, "usable": usable, "availableAt": stamp(available),
            "processedAt": stamp(when), "expiresAt": stamp(expiry),
            **({"quote": result["quote"]} if result.get("quote") is not None else {})}


class OnlineProgram:
    def __init__(self, request, checkpoint, params, binding):
        program = request["program"]
        self.program = program
        self.handlers = Bundle(program).load()
        self.trace, self.intents, self.trace_size = [], [], 0
        self.ctx = Context(program, {}, params, self.unexpected_schedule, self.write_trace, live_models=True)
        self.ctx.state = deepcopy(checkpoint.get("state", {}))
        self.ctx._run_scope = binding
        # Context derives market-only feedback from the exact fixed feed and
        # instrument, so the same timed observation can replay its recorded answer.
        # Account feedback and outgoing intents remain isolated by instance.
        self.ctx._account_path = checkpoint.get("accountPath", binding)
        self.ctx._account_values = deepcopy(checkpoint.get("account"))
        self.ctx._observed_quote = deepcopy(checkpoint.get("quote"))
        self.ctx.model._requests = deepcopy(checkpoint.get("pending", {}))
        self.known_intents = set(checkpoint.get("intentIds", []))

    @staticmethod
    def unexpected_schedule(*args):
        raise ValueError("An online callback cannot schedule a simulated broker event")

    def write_trace(self, value):
        self.trace_size += len(encoded(value))
        if self.trace_size > 4 * 1024 * 1024:
            raise ValueError("Online step trace exceeds 4MiB")
        self.trace.append(value)

    def submit(self, action, owner, index):
        if action["kind"] == "cancel_intent":
            original = action.get("intentId")
            if original not in self.known_intents:
                raise ValueError("Cancellation needs an original intent from this online instance")
            self.intents.append({"kind": "cancel_intent", "intentId": original, "module": owner,
                                 "eventId": self.ctx.event.id, "asOf": stamp(self.ctx.clock.as_of)})
            return
        ctx = self.ctx
        spec = ctx.instrument_spec
        intent = order_intent(ctx, action, owner, index, spec, spec.get("symbol"))
        if intent["intentId"] in self.known_intents:
            raise ValueError("Two different order intents share an event-local id")
        self.known_intents.add(intent["intentId"])
        self.intents.append(intent)
        ctx._trace("intent_emitted", intentId=intent["intentId"], module=owner)


def step(request):
    program, event = request["program"], request["event"]
    params = {**parameter_defaults(program["manifest"], set(request["parameters"])), **request["parameters"]}
    checkpoint = request.get("checkpoint") or {}
    manifest = program["manifest"]
    declared = manifest.get("instrument") or {}
    if isinstance(declared, str):
        declared = {"instrumentId": declared}
    bound = event.get("payload", {}).get("executionInstrument") or checkpoint.get("instrumentSpec", {})
    spec = manifest.get("inputs", {}).get(program["primary"]) or {
        "symbol": declared.get("instrumentId") or declared.get("symbol") or manifest.get("symbol") or bound.get("instrumentId") or bound.get("symbol"),
        "sourceId": declared.get("sourceId") or bound.get("sourceId"),
        "quantityUnit": declared.get("quantityUnit") or declared.get("unit") or manifest.get("quantityUnit") or bound.get("quantityUnit", "units")}
    program = {**program, "instrumentSpec": spec}
    request = {**request, "program": program}
    now, kind, event_id, details = external_event(event, KINDS, spec.get("symbol"))
    identity = [request["instance"], program["programDigest"], program["adapterDigest"], params]
    if program["primary"] is None:
        identity.append(spec)
    binding = digest(identity)
    if checkpoint and (checkpoint.get("version") != 1 or checkpoint.get("binding") != binding):
        raise ValueError("Checkpoint belongs to another instance, program, adapter or parameter binding")
    if checkpoint.get("asOf") and now < instant(checkpoint["asOf"]):
        raise ValueError("Cannot move the strategy event clock backwards")
    # Older time buckets cannot be reapplied. All stable ids in the current
    # millisecond are kept together, regardless of how many callbacks share it.
    seen = dict(checkpoint.get("seenAt", {})) if checkpoint.get("asOf") == stamp(now) else {}
    fingerprint = digest(event)
    if event_id in seen:
        if seen[event_id] != fingerprint:
            raise ValueError("Different observations share an event id")
        return {"status": "completed", "deduplicated": True, "eventId": event_id,
                "checkpoint": checkpoint, "trace": [], "intents": [], "modelRequests": []}
    if len(seen) >= 4096:
        raise ValueError("Too many events at the same strategy timestamp")
    seen[event_id] = fingerprint
    runtime = OnlineProgram(request, checkpoint, params, binding)
    ctx = runtime.ctx
    account = request.get("account")
    if account is not None:
        account_at = instant(account["asOf"])
        if account_at > now or (ctx._account_values and account_at < instant(ctx._account_values["asOf"])):
            raise ValueError("Account snapshot is future-dated or older than the previous observation")
        ctx._account_values = account
    visible_sources(ctx, program, request["rows"], now)
    if not checkpoint:
        dispatch_event(runtime, "start", now, "start", {}, False)
    resolved = dict(checkpoint.get("resolved", {}))
    if kind == "model_result":
        key = details.get("requestKey")
        # A transport retry can carry a new market observation for the same provider answer.
        answer_digest = digest({k: v for k, v in details.items() if k != "quote"})
        if key in resolved:
            if resolved[key] != answer_digest:
                raise ValueError("Conflicting results for a settled model request")
            # A different wrapper event may redeliver a previously settled result.
            seen_checkpoint = dict(checkpoint, seenAt=seen, asOf=stamp(now))
            return {"status": "completed", "deduplicated": True, "eventId": event_id,
                    "checkpoint": seen_checkpoint, "trace": [], "intents": [], "modelRequests": []}
        resolved[key] = answer_digest
        details = resolve_model(ctx, details, now)
    elif kind in {"order_update", "fill", "position_update"}:
        ctx._account_path = digest([ctx._account_path, event_id])
    dispatch_event(runtime, kind, now, event_id, details, True, now)
    # An event already in flight never causes a second provider request after restart.
    pending = {key: row for key, row in ctx.model._requests.items() if row["status"] == "pending"}
    if len(pending) > 256:
        raise ValueError("Exceeded 256 outstanding model decisions")
    if len(runtime.known_intents) > 4096:
        raise ValueError("Exceeded online instance intent history")
    next_checkpoint = {"version": 1, "binding": binding, "asOf": stamp(now), "seenAt": seen, "state": ctx.state,
                       "account": ctx._account_values, "accountPath": ctx._account_path, "quote": ctx._observed_quote,
                       "pending": pending, "resolved": dict(list(resolved.items())[-256:]), "intentIds": sorted(runtime.known_intents),
                       "data": program["primaryRef"], "programInputs": program["programInputs"], "parameters": params}
    if program["primary"] is None:
        next_checkpoint["instrumentSpec"] = spec
    if len(encoded(next_checkpoint)) > 2 * 1024 * 1024:
        raise ValueError("Online instance checkpoint exceeds 2MiB")
    return {"status": "completed", "deduplicated": False, "eventId": event_id, "checkpoint": next_checkpoint,
            "trace": runtime.trace, "intents": runtime.intents,
            "modelRequests": [row for row in runtime.trace if row["kind"] == "model_request"]}


