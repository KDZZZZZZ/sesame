"""Optional final-mile checks for the fixed official order_send bridge.

No transport, configuration discovery, retries, or arbitrary code execution.
Decision times are UTC epoch milliseconds. Raw current-tick time is converted
only by the bounded, independently resolved server clock rule below.
"""
import decimal
import math
import re
import time
import importlib.util
from pathlib import Path

_clock_spec = importlib.util.spec_from_file_location("sesame_quote_clock", Path(__file__).with_name("quote_clock.py"))
_quote_clock = importlib.util.module_from_spec(_clock_spec)
_clock_spec.loader.exec_module(_quote_clock)


class GuardRejected(Exception):
    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details


def need(condition, code, message):
    if not condition:
        raise GuardRejected(code, message)


def number(value):
    try:
        result = decimal.Decimal(str(value))
        need(result.is_finite() and result > 0, "INVALID_ARGUMENT", "Expected a positive finite amount")
        return result
    except (decimal.InvalidOperation, TypeError, ValueError):
        raise GuardRejected("INVALID_ARGUMENT", "Expected a positive finite amount")


def guarded_amend(mt5, request, guard, clock=lambda: int(time.time() * 1000)):
    """Bind an order change or position SL/TP to the native ticket and still-open quantity."""
    fields = {"account", "server", "environment", "expires_at", "kind", "symbol", "side", "ticket", "quantity", "stop_loss", "take_profit"}
    need(isinstance(guard, dict) and guard.get("kind") in ("protect", "modify", "cancel"), "INVALID_ARGUMENT", "Unknown amendment")
    protect = guard["kind"] == "protect"
    expected_fields = fields if protect else fields | {"limit_price", "remark"}
    if guard["kind"] == "modify":
        expected_fields = expected_fields | {"price_boundary"}
    need(set(guard) == expected_fields, "INVALID_ARGUMENT", "Incomplete amendment guard")
    need(guard["environment"] in ("demo", "live") and guard["side"] in ("buy", "sell") and isinstance(guard["ticket"], str)
         and re.fullmatch(r"[1-9]\d{0,19}", guard["ticket"]) and int(guard["ticket"]) < 2**64, "INVALID_ARGUMENT", "Invalid binding")
    action = {"protect": mt5.TRADE_ACTION_SLTP, "modify": mt5.TRADE_ACTION_MODIFY, "cancel": mt5.TRADE_ACTION_REMOVE}[guard["kind"]]
    request_fields = {"action", "position", "symbol", "sl", "tp"} if protect else ({"action", "order"} if guard["kind"] == "cancel" else {"action", "order", "symbol", "price", "sl", "tp", "type_time", "expiration"})
    need(set(request) == request_fields and request["action"] == action and str(request["position" if protect else "order"]) == guard["ticket"]
         and request.get("symbol", guard["symbol"]) == guard["symbol"], "INVALID_ARGUMENT", "Unexpected native amendment request")
    quantity = number(guard["quantity"])

    def same_level(current, expected):
        return (expected is None and current == 0) or (expected is not None and current and number(current) == number(expected))

    def verify():
        now = clock()
        need(type(guard["expires_at"]) is int and 0 < guard["expires_at"] - now <= 60000, "SIGNAL_EXPIRED", "Amendment authorization expired")
        a, t = mt5.account_info(), mt5.terminal_info()
        need(a and t and str(a.login) == guard["account"] and a.server == guard["server"]
             and a.trade_mode == (0 if guard["environment"] == "demo" else 2), "ACCOUNT_MISMATCH", "Account changed before amendment")
        need(a.trade_allowed and a.trade_expert and t.connected and t.trade_allowed and t.tradeapi_disabled is False,
             "FORBIDDEN", "Native trading permissions are unavailable")
        ticket = int(guard["ticket"])
        rows = mt5.positions_get(ticket=ticket) if protect else mt5.orders_get(ticket=ticket)
        need(isinstance(rows, (tuple, list)) and len(rows) == 1, "ORDER_CHANGED", "Target no longer exists uniquely")
        row = rows[0]
        kind = (mt5.POSITION_TYPE_BUY if guard["side"] == "buy" else mt5.POSITION_TYPE_SELL) if protect else (mt5.ORDER_TYPE_BUY_LIMIT if guard["side"] == "buy" else mt5.ORDER_TYPE_SELL_LIMIT)
        need(row.ticket == ticket and row.symbol == guard["symbol"] and row.type == kind and number(row.volume if protect else row.volume_current) == quantity
             and same_level(row.sl, guard["stop_loss"]) and same_level(row.tp, guard["take_profit"]), "ORDER_CHANGED", "Native side, quantity or protection changed")
        if not protect:
            need(row.state in (mt5.ORDER_STATE_PLACED, mt5.ORDER_STATE_PARTIAL) and row.comment == guard["remark"] and number(row.price_open) == number(guard["limit_price"]),
                 "ORDER_CHANGED", "Native pending order changed")
        if guard["kind"] != "cancel":
            s, tick = mt5.symbol_info(row.symbol), mt5.symbol_info_tick(row.symbol)
            need(s is not None and tick is not None, "SOURCE_UNAVAILABLE", "Instrument rules unavailable")
            step = number(s.trade_tick_size or s.point)
            reference = number((tick.bid if guard["side"] == "buy" else tick.ask) if protect else request["price"])
            if guard["kind"] == "modify":
                boundary = number(guard["price_boundary"])
                need(reference % step == 0 and (reference <= boundary if guard["side"] == "buy" else reference >= boundary),
                     "PRICE_LIMIT", "Modified price violates the tick size or approved boundary")
            distance = max(getattr(s, "trade_stops_level", 0), getattr(s, "trade_freeze_level", 0)) * number(s.point)
            for field in ("sl", "tp"):
                level = request[field]
                if level:
                    price = number(level)
                    below = (field == "sl") == (guard["side"] == "buy")
                    need(price % step == 0 and ((price < reference and reference - price >= distance) if below else (price > reference and price - reference >= distance)),
                         "INVALID_PROTECTION", "Native protection price violates tick size or stop/freeze distance")
        return now

    verify()
    checked = mt5.order_check(request)
    need(checked is not None and checked.retcode == 0, "ORDER_CHECK_REJECTED", "Native amendment preflight failed")
    sent = verify()
    result = mt5.order_send(request)
    return result, {"send_started_at": sent, "receipt_at": clock(), "verified_ticket": guard["ticket"]}


def guarded_cancel(mt5, request, guard, clock=lambda: int(time.time() * 1000)):
    """Verify the configured account and unique live pending order in this worker."""
    need(isinstance(guard, dict) and set(guard) == {"expected_account", "expected_server", "symbol", "remark", "order", "side"}, "INVALID_ARGUMENT", "Invalid cancellation guard")
    need(all(isinstance(guard[k], str) and guard[k] for k in guard) and guard["side"] in ("buy", "sell") and guard["order"].isdigit() and 0 < int(guard["order"]) < 2**64, "INVALID_ARGUMENT", "Explicit cancellation ownership required")
    need(set(request) == {"action", "order"} and request["action"] == mt5.TRADE_ACTION_REMOVE and str(request["order"]) == guard["order"], "INVALID_ARGUMENT", "Cancellation request must contain only action=TRADE_ACTION_REMOVE and order matching cancellation_guard.order; put symbol and remark ownership in cancellation_guard, not request")
    def account_matches():
        account, terminal = mt5.account_info(), mt5.terminal_info()
        need(account is not None and terminal is not None and str(account.login) == guard["expected_account"] and account.server == guard["expected_server"], "ACCOUNT_MISMATCH", "Cancellation account changed")
        need(getattr(account, "trade_allowed", None) is True and getattr(account, "trade_expert", None) is True and getattr(terminal, "connected", None) is True and getattr(terminal, "trade_allowed", None) is True and getattr(terminal, "tradeapi_disabled", True) is False, "FORBIDDEN", "Cancellation channel is not permitted")
    account_matches()
    rows = mt5.orders_get(symbol=guard["symbol"])
    need(isinstance(rows, (list, tuple)), "SOURCE_UNAVAILABLE", "Cannot verify current pending orders")
    matched = [row for row in rows if row.symbol == guard["symbol"] and row.comment == guard["remark"]]
    need(len(matched) == 1, "ORDER_CHANGED", "Cancellation requires one exact native order")
    row = matched[0]
    expected_type = mt5.ORDER_TYPE_BUY_LIMIT if guard["side"] == "buy" else mt5.ORDER_TYPE_SELL_LIMIT
    need(str(row.ticket) == guard["order"] and row.type == expected_type and row.state in (mt5.ORDER_STATE_PLACED, mt5.ORDER_STATE_PARTIAL) and number(row.volume_current) > 0, "ORDER_CHANGED", "Pending order changed or is no longer active")
    account_matches()  # A slow native order query cannot bypass a changed account.
    sent = clock()
    result = mt5.order_send(request)
    completed = clock()
    return result, {"cancellation_verified_at":sent,"send_started_at":sent,"receipt_at":completed,"send_to_receipt_ms":completed-sent}


def guarded_send(mt5, request, guard, clock=lambda: int(time.time() * 1000), monotonic=time.monotonic):
    """All checks and the single send run in this same serialized native worker."""
    start, mono_start = clock(), monotonic()
    def deadline():
        now = clock()
        need(now >= start and now >= guard["observed_at"], "CLOCK_CHANGED", "Clock moved backwards")
        need(now < guard["expires_at"], "SIGNAL_EXPIRED", "Trading decision expired before native submission")
        need((monotonic() - mono_start) * 1000 < guard["expires_at"] - start, "SIGNAL_EXPIRED", "Native preparation exceeded decision lifetime")
        return now
    required = {"observed_at", "expires_at", "max_quote_age_ms", "max_quote_to_send_ms", "price_limit", "side", "expected_account", "expected_server", "quote_clock_revision"}
    need(isinstance(guard, dict) and required <= set(guard) <= required | {"expected_positions", "expected_orders", "demo_only", "limit_order"}, "INVALID_ARGUMENT", "Invalid execution guard")
    need("demo_only" not in guard or guard["demo_only"] is True, "INVALID_ARGUMENT", "Demo-only guard must be explicit")
    need(all(type(guard[k]) is int for k in ("observed_at", "expires_at", "max_quote_age_ms", "max_quote_to_send_ms")), "INVALID_ARGUMENT", "Guard times must be integer milliseconds")
    need(isinstance(guard["quote_clock_revision"], str) and 0 < len(guard["quote_clock_revision"]) <= 128, "INVALID_ARGUMENT", "A bounded quote clock revision is required")
    max_quote_age_budget = 30000 if guard.get("limit_order") is True else 5000
    need(0 < guard["expires_at"] - guard["observed_at"] <= 60000 and 0 < guard["max_quote_age_ms"] <= max_quote_age_budget and 0 < guard["max_quote_to_send_ms"] <= 1000, "INVALID_ARGUMENT", "Guard exceeds supported latency budgets")
    deadline()
    def verify_account():
        account, terminal = mt5.account_info(), mt5.terminal_info()
        need(account is not None and terminal is not None, "SOURCE_UNAVAILABLE", "Cannot verify account and terminal")
        need(str(account.login) == guard["expected_account"] and account.server == guard["expected_server"], "ACCOUNT_MISMATCH", "Connected account changed")
        if guard.get("demo_only"):
            mode = getattr(account, "trade_mode", None)
            need(type(mode) is int and mode == mt5.ACCOUNT_TRADE_MODE_DEMO, "DEMO_ACCOUNT_REQUIRED", "Test order requires the bound native demo account")
        need(getattr(account, "trade_allowed", None) is True and getattr(account, "trade_expert", None) is True and getattr(terminal, "connected", None) is True and getattr(terminal, "trade_allowed", None) is True and getattr(terminal, "tradeapi_disabled", True) is False, "FORBIDDEN", "Account or terminal does not permit this trading channel")
        return {"login": account.login, "server": account.server}
    verify_account()
    symbol, side = request.get("symbol"), guard["side"]
    need(isinstance(symbol, str) and symbol and side in ("buy", "sell"), "INVALID_ARGUMENT", "Explicit symbol and side required")
    expected_positions = None
    if "expected_positions" in guard:
        expected = guard["expected_positions"]
        need(isinstance(expected, list) and len(expected) <= 20000, "INVALID_ARGUMENT", "Expected positions must be a bounded array")
        expected_positions = []
        for row in expected:
            need(isinstance(row, dict) and set(row) == {"ticket", "type", "volume"}
                 and isinstance(row["ticket"], str) and re.fullmatch(r"[1-9]\d*", row["ticket"]) is not None and int(row["ticket"]) < 2**64
                 and type(row["type"]) is int and row["type"] in (0, 1)
                 and isinstance(row["volume"], str) and re.fullmatch(r"(0|[1-9]\d*)(\.\d+)?", row["volume"]) is not None,
                 "INVALID_ARGUMENT", "Malformed expected native position")
            expected_positions.append((int(row["ticket"]), row["type"], number(row["volume"])))
        need(len({row[0] for row in expected_positions}) == len(expected_positions), "INVALID_ARGUMENT", "Expected position tickets must be unique")
        expected_positions.sort()
    # In a plan, other accounted-for limit orders may still be working.
    # Pin their native identity and size across the final preflight.
    expected_orders = {}
    if "expected_orders" in guard:
        rows = guard["expected_orders"]
        need(guard.get("limit_order") is True and expected_positions is not None and isinstance(rows, list) and len(rows) <= 1000,
             "INVALID_ARGUMENT", "Plan working orders need a bounded portfolio snapshot")
        for row in rows:
            need(isinstance(row, dict) and set(row) == {"ticket", "quantity", "side", "price"} and row["side"] in ("buy", "sell")
                 and isinstance(row["ticket"], str) and re.fullmatch(r"[1-9]\d{0,19}", row["ticket"]) and int(row["ticket"]) < 2**64
                 and row["ticket"] not in expected_orders, "INVALID_ARGUMENT", "Malformed expected working order")
            expected_orders[row["ticket"]] = (mt5.ORDER_TYPE_BUY_LIMIT if row["side"] == "buy" else mt5.ORDER_TYPE_SELL_LIMIT,
                                               number(row["quantity"]), number(row["price"]))
    def verify_portfolio():
        if expected_positions is None:
            return
        positions = mt5.positions_get(symbol=symbol)
        need(isinstance(positions, (list, tuple)), "SOURCE_UNAVAILABLE", "Cannot verify full symbol positions")
        actual = []
        for row in positions:
            ticket = str(getattr(row, "ticket", ""))
            need(getattr(row, "symbol", None) == symbol and re.fullmatch(r"[1-9]\d*", ticket) is not None
                 and int(ticket) < 2**64 and type(getattr(row, "type", None)) is int and row.type in (0, 1),
                 "SOURCE_DATA_INVALID", "Malformed native symbol position")
            actual.append((int(ticket), row.type, number(getattr(row, "volume", None))))
        need(sorted(actual) == expected_positions, "POSITION_CHANGED", "Full symbol positions changed after observation")
        orders = mt5.orders_get(symbol=symbol)
        need(isinstance(orders, (list, tuple)), "SOURCE_UNAVAILABLE", "Cannot verify symbol working orders")
        need(len(orders) == len(expected_orders), "WORKING_ORDERS", "Symbol working orders changed")
        actual_orders = {}
        for row in orders:
            ticket = str(getattr(row, "ticket", ""))
            need(ticket in expected_orders and row.symbol == symbol and row.state in (mt5.ORDER_STATE_PLACED, mt5.ORDER_STATE_PARTIAL),
                 "WORKING_ORDERS", "Native working order changed")
            actual_orders[ticket] = (row.type, number(row.volume_current), number(row.price_open))
        need(actual_orders == expected_orders, "WORKING_ORDERS", "Native working order side, price or size changed")
    deal, pending = request.get("action") == mt5.TRADE_ACTION_DEAL, request.get("action") == mt5.TRADE_ACTION_PENDING
    need("limit_order" not in guard or (guard["limit_order"] is True and pending), "INVALID_ARGUMENT", "Limit-price guard requires a native pending order")
    expected_type = (mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL) if deal else (mt5.ORDER_TYPE_BUY_LIMIT if side == "buy" else mt5.ORDER_TYPE_SELL_LIMIT)
    need((deal or pending) and request.get("type") == expected_type, "UNSUPPORTED_CAPABILITY", "Guard supports market, limit, and position reduction only")
    spec = mt5.symbol_info(symbol)
    need(spec is not None, "SOURCE_UNAVAILABLE", "Symbol specifications unavailable")
    volume = number(request.get("volume"))
    step = number(spec.volume_step)
    need(number(spec.volume_min) <= volume <= number(spec.volume_max) and volume % step == 0, "INVALID_ARGUMENT", "Volume violates native minimum, maximum or step")
    def verify_position():
        if request.get("position"):
            positions = mt5.positions_get(ticket=request["position"])
            need(positions is not None and len(positions) == 1, "POSITION_CHANGED", "Target position is no longer unique")
            p = positions[0]
            need(str(p.ticket) == str(request["position"]) and p.symbol == symbol and volume <= number(p.volume) and p.type == (mt5.POSITION_TYPE_SELL if side == "buy" else mt5.POSITION_TYPE_BUY), "POSITION_CHANGED", "Close request no longer matches position")
    verify_position()
    limit = number(guard["price_limit"])
    def verify_quote_age(proof, now):
        age = now - proof["sourceTimeMs"]
        need(0 <= age <= guard["max_quote_age_ms"], "STALE_QUOTE", "Latest native quote is stale or future-dated (age_ms=%s, raw_time_ms=%s, source_time_ms=%s)" % (age, proof["rawTimeMs"], proof["sourceTimeMs"]))
    def fresh_quote():
        account_before = verify_account()
        before = clock()
        tick = mt5.symbol_info_tick(symbol)
        received_mono = monotonic()
        received = deadline()
        account_after = verify_account()
        proof = _quote_clock.resolve_quote_clock(tick, account_before, account_after)
        need(proof["status"] == "verified", "QUOTE_CLOCK_UNVERIFIED", "Current quote clock is not verified: " + str(proof.get("reason", "unknown")))
        need(proof["ruleRevision"] == guard["quote_clock_revision"], "QUOTE_CLOCK_REVISION_CHANGED", "Current quote clock revision differs from the authorized observation")
        verify_quote_age(proof, received)
        price = number(tick.ask if side == "buy" else tick.bid)
        if not guard.get("limit_order"):
            need(price <= limit if side == "buy" else price >= limit, "PRICE_MOVED", "Executable quote crossed the authorized price boundary")
        return proof, received, received_mono, received - before, price
    proof, received, received_mono, quote_ms, price = fresh_quote()
    request = dict(request)
    if deal:
        request["price"] = float(price)
    else:
        order_price = number(request.get("price"))
        need(order_price <= limit if side == "buy" else order_price >= limit, "INVALID_ARGUMENT", "Limit order exceeds authorized boundary")
    checked = mt5.order_check(request)
    if checked is None or checked.retcode != 0:
        # Capture before another SDK call can replace this check's last_error.
        native_error = mt5.last_error()
        raise GuardRejected("ORDER_CHECK_REJECTED", "Native order_check rejected the request",
                            {"order_check": checked, "last_error": native_error})
    verify_portfolio()
    # order_check may be slow; refresh after it without another model turn.
    proof, received, received_mono, quote_ms, fresh_price = fresh_quote()
    # A native check can outlive an account switch, permission change or position
    # reduction. These last reads are inside the final quote-to-send budget.
    verify_position()
    verify_portfolio()
    verify_account()
    # Keep the checked request unchanged; a moved quote is safe only inside both
    # the absolute limit and the explicit broker deviation. The broker is final.
    send_at = deadline()
    quote_to_send_ms = (monotonic() - received_mono) * 1000
    need(0 <= quote_to_send_ms <= guard["max_quote_to_send_ms"], "LATENCY_BUDGET_EXCEEDED", "Quote-to-send budget exceeded")
    verify_quote_age(proof, send_at)
    result = mt5.order_send(request)
    completed = clock()
    return result, {"source_time_ms": proof["sourceTimeMs"], "raw_source_time_ms": proof["rawTimeMs"], "quote_clock": proof, "quote_received_at": received, "quote_request_ms": quote_ms, "send_started_at": send_at, "quote_to_send_ms": quote_to_send_ms, "decision_age_at_send_ms": send_at-guard["observed_at"], "native_preflight_ms": send_at-start, "receipt_at": completed, "send_to_receipt_ms": completed-send_at, "latest_executable_price": str(fresh_price), "checked_request_price": str(request.get("price")), "fill_price_guaranteed": False}
