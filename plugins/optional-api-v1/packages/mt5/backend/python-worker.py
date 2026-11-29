"""Trusted persistent JSON-lines bridge. Only official MetaTrader5 functions, never eval."""
import datetime
import json
import math
import sys
import time
import importlib.util
from pathlib import Path

import MetaTrader5 as mt5
import numpy as np

_guard_spec = importlib.util.spec_from_file_location("sesame_execution_guard", Path(__file__).with_name("execution_guard.py"))
_guard = importlib.util.module_from_spec(_guard_spec)
_guard_spec.loader.exec_module(_guard)
_quote_clock = _guard._quote_clock

ALLOWED = set('initialize login shutdown version last_error account_info terminal_info symbols_total symbols_get symbol_info symbol_info_tick symbol_select market_book_add market_book_get market_book_release copy_rates_from copy_rates_from_pos copy_rates_range copy_ticks_from copy_ticks_range orders_total orders_get order_calc_margin order_calc_profit order_check order_send positions_total positions_get history_orders_total history_orders_get history_deals_total history_deals_get'.split())
POSITIONAL = {
    'symbol_info': ['symbol'], 'symbol_info_tick': ['symbol'], 'symbol_select': ['symbol', 'enable'],
    'market_book_add': ['symbol'], 'market_book_get': ['symbol'], 'market_book_release': ['symbol'],
    'copy_rates_from': ['symbol', 'timeframe', 'date_from', 'count'],
    'copy_rates_from_pos': ['symbol', 'timeframe', 'start_pos', 'count'],
    'copy_rates_range': ['symbol', 'timeframe', 'date_from', 'date_to'],
    'copy_ticks_from': ['symbol', 'date_from', 'count', 'flags'],
    'copy_ticks_range': ['symbol', 'date_from', 'date_to', 'flags'],
    'order_calc_margin': ['action', 'symbol', 'volume', 'price'],
    'order_calc_profit': ['action', 'symbol', 'volume', 'price_open', 'price_close'],
    'order_check': ['request'], 'order_send': ['request'],
    'history_orders_total': ['date_from', 'date_to'], 'history_deals_total': ['date_from', 'date_to'],
}
IDS = {'ticket', 'order', 'deal', 'position', 'position_id', 'position_by', 'identifier', 'magic', 'login'}
ENUMS = {'timeframe', 'flags', 'action', 'type', 'type_time', 'type_filling'}
# MqlTradeRequest doubles; JSON may encode an integral price such as 157.0 as 157.
REQUEST_DOUBLES = {'volume', 'price', 'stoplimit', 'sl', 'tp'}


def convert_input(value, key=''):
    if isinstance(value, dict):
        converted = {k: convert_input(v, k) for k, v in value.items()}
        if key == 'request':
            for field in REQUEST_DOUBLES:
                if type(converted.get(field)) is int:
                    number = float(converted[field])
                    if number != converted[field]:
                        raise ValueError('MT5 request double is not exactly representable')
                    converted[field] = number
        return converted
    if key in ENUMS and isinstance(value, str):
        if not value.isupper() or not isinstance(getattr(mt5, value, None), int):
            raise ValueError('Unknown MT5 enum constant')
        return getattr(mt5, value)
    if key in IDS:
        value = int(value)
        if not 0 <= value <= 2**64 - 1:
            raise ValueError('Ticket out of range')
    if key in {'date_from', 'date_to'}:
        value = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
        if value.tzinfo is None:
            raise ValueError('Datetime must include timezone')
        return value.astimezone(datetime.timezone.utc)
    return value


def clean(value, key=''):
    if hasattr(value, '_asdict'):
        return clean(value._asdict())
    if isinstance(value, np.ndarray):
        if len(value) > 100000:
            raise ValueError('Result exceeds 100000 rows; use a smaller time range')
        return [clean(dict(zip(value.dtype.names, row))) for row in value] if value.dtype.names else clean(value.tolist())
    if isinstance(value, np.generic):
        return clean(value.item(), key)
    if isinstance(value, dict):
        return {k: clean(v, k) for k, v in value.items()}
    if isinstance(value, (tuple, list)):
        return [clean(v) for v in value]
    if isinstance(value, int) and (key in IDS or abs(value) > 2**53 - 1):
        return str(value)
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def quote_account_identity():
    """Side-read failure must not replace the ordinary tick's native result/error."""
    try:
        account = mt5.account_info()
        return {'login': getattr(account, 'login', None), 'server': getattr(account, 'server', None)}
    except Exception:
        return None


def check_validation_account(guard):
    account = mt5.account_info()
    if not account or str(account.login) != guard.get('expected_account') or account.server != guard.get('expected_server'):
        raise _guard.GuardRejected('ACCOUNT_MISMATCH', 'MT5 order check requires the selected account and broker server')
    if 'online' in guard:
        _guard.need(type(getattr(account, 'trade_mode', None)) is int and account.trade_mode == mt5.ACCOUNT_TRADE_MODE_DEMO,
                    'DEMO_ACCOUNT_REQUIRED', 'Online order check requires a native demo account')
    return {'login': account.login, 'server': account.server}


def check_bound_order(request, guard, evidence=None):
    before = check_validation_account(guard)
    if 'online' in guard:
        online = guard['online']
        fields = {'side', 'event_at', 'expires_at', 'quote_clock_revision'}
        _guard.need(isinstance(online, dict) and fields <= set(online) <= fields | {'price_limit'}
                    and online['side'] in ('buy', 'sell') and type(online['event_at']) is int
                    and type(online['expires_at']) is int and 0 < online['expires_at'] - online['event_at'] <= 60000,
                    'INVALID_ARGUMENT', 'Invalid online order_check guard')
        tick = mt5.symbol_info_tick(request['symbol'])
        proof = _quote_clock.resolve_quote_clock(tick, before, check_validation_account(guard))
        _guard.need(proof['status'] == 'verified' and proof['ruleRevision'] == online['quote_clock_revision'],
                    'QUOTE_CLOCK_UNVERIFIED', 'Current order_check tick has an unverified or changed clock')
        now = time.time_ns() // 1000000
        _guard.need(online['event_at'] <= now < online['expires_at'], 'SIGNAL_EXPIRED', 'The online event expired while queued')
        _guard.need(0 <= now - proof['sourceTimeMs'] <= 5000, 'STALE_QUOTE', 'Queued order_check needs a fresh tick')
        buy = online['side'] == 'buy'
        price = _guard.number(tick.ask if buy else tick.bid)
        market = request.get('action') == mt5.TRADE_ACTION_DEAL
        expected_type = (mt5.ORDER_TYPE_BUY if buy else mt5.ORDER_TYPE_SELL) if market else (mt5.ORDER_TYPE_BUY_LIMIT if buy else mt5.ORDER_TYPE_SELL_LIMIT)
        _guard.need((market or request.get('action') == mt5.TRADE_ACTION_PENDING) and request.get('type') == expected_type,
                    'INVALID_ARGUMENT', 'MT5 order_check side or type differs from the guarded intent')
        if market:
            request = {**request, 'price': float(price)}
        if 'price_limit' in online:
            boundary = _guard.number(online['price_limit'])
            _guard.need(all(value <= boundary if buy else value >= boundary for value in (price, _guard.number(request['price']))),
                        'PRICE_LIMIT', 'Executable or pending price crossed the online order boundary')
        if evidence is not None:
            evidence.update(request=request, price=request['price'], nativeTradeMode=mt5.ACCOUNT_TRADE_MODE_DEMO,
                            bid=tick.bid, ask=tick.ask, rawTimeMs=tick.time_msc, clock=proof, checkedAt=now)
    result = mt5.order_check(request)
    native_error = mt5.last_error()
    check_validation_account(guard)
    return result, native_error


for line in sys.stdin:
    try:
        command = json.loads(line)
        name = command['tool']
        if name not in ALLOWED:
            raise ValueError('Function not allowed')
        supplied = dict(command.get('arguments', {}))
        execution_guard = supplied.pop('execution_guard', None)
        cancellation_guard = supplied.pop('cancellation_guard', None)
        amendment_guard = supplied.pop('amendment_guard', None)
        validation_guard = supplied.pop('validation_guard', None)
        if validation_guard is not None and (name != 'order_check' or not isinstance(validation_guard, dict)
                                             or not {'expected_account', 'expected_server'} <= set(validation_guard) <= {'expected_account', 'expected_server', 'online'}):
            raise _guard.GuardRejected('INVALID_ARGUMENT', 'Validation guards apply only to order_check')
        if sum(item is not None for item in (execution_guard, cancellation_guard, amendment_guard, validation_guard)) > 1:
            raise _guard.GuardRejected('INVALID_ARGUMENT', 'Execution and cancellation guards are mutually exclusive')
        if any(item is not None for item in (execution_guard, cancellation_guard, amendment_guard)) and name != 'order_send':
            raise _guard.GuardRejected('INVALID_ARGUMENT', 'Guards are only supported for order_send')
        args = convert_input(supplied)
        timing = None
        quote_clock = None
        validation_evidence = {}
        native_error = None
        if 'count' in args and not 1 <= args['count'] <= 100000:
            raise ValueError('count must be 1..100000')
        if name == 'initialize':
            account = command.get('account') or {}
            result = mt5.initialize(command['terminal'], timeout=15000, portable=command['portable'])
            info = mt5.account_info() if result else None
            wanted_login = int(account['login']) if account.get('login') else None
            wanted_server = account.get('server') or None
            already_matched = bool(info and (not wanted_login or info.login == wanted_login) and (not wanted_server or info.server == wanted_server))
            if not already_matched and account:
                credentials = {k: account[k] for k in ['password', 'server'] if account.get(k)}
                if wanted_login:
                    credentials['login'] = wanted_login
                result = mt5.initialize(command['terminal'], timeout=15000, portable=command['portable'], **credentials)
        elif name == 'login':
            account = command.get('account') or {}
            credentials = {k: account[k] for k in ['password', 'server'] if account.get(k)}
            result = mt5.login(int(account['login']), timeout=15000, **credentials)
        elif name == 'order_send' and execution_guard is not None:
            result, timing = _guard.guarded_send(mt5, args['request'], execution_guard)
        elif name == 'order_send' and cancellation_guard is not None:
            result, timing = _guard.guarded_cancel(mt5, args['request'], cancellation_guard)
        elif name == 'order_send' and amendment_guard is not None:
            result, timing = _guard.guarded_amend(mt5, args['request'], amendment_guard)
        elif name == 'order_check' and validation_guard is not None:
            result, native_error = check_bound_order(args['request'], validation_guard, validation_evidence)
        elif name == 'symbol_info_tick':
            symbol = args.pop('symbol')
            account_before = quote_account_identity()
            result = mt5.symbol_info_tick(symbol, **args) if args else mt5.symbol_info_tick(symbol)
            # Capture immediately: account_info may overwrite the SDK's last_error.
            native_error = mt5.last_error()
            account_after = quote_account_identity()
            quote_clock = _quote_clock.resolve_quote_clock(result, account_before, account_after)
        else:
            positional = POSITIONAL.get(name, [])
            if name in {'history_orders_get', 'history_deals_get'} and 'date_from' in args:
                positional = ['date_from', 'date_to']
            values = [args.pop(key) for key in positional]
            # Some SDK C functions distinguish NULL kwargs from an empty dict.
            # Dispatch exactly once and retain real keyword filters.
            result = getattr(mt5, name)(*values, **args) if args else getattr(mt5, name)(*values)
        output = {'result': clean(result), 'last_error': clean(native_error if name == 'symbol_info_tick' or validation_guard is not None else mt5.last_error()), 'package_version': mt5.__version__}
        if quote_clock is not None:
            output['quote_clock'] = quote_clock
        if validation_evidence:
            output['validation_evidence'] = validation_evidence
        if timing is not None:
            output['execution_timing'] = timing
        text = json.dumps(output, ensure_ascii=True, allow_nan=False)
        if len(text) > 8 * 1024 * 1024:
            raise ValueError('Result exceeds 8 MiB; use a smaller time range')
    except _guard.GuardRejected as error:
        text = json.dumps({'error': error.code, 'message': str(error), 'submission_attempted': False,
                           **clean(error.details or {})})
    except Exception as error:
        # Do not echo exceptions containing user credentials or native process arguments.
        text = json.dumps({'error': type(error).__name__, 'message': 'Official Python call failed; check function parameters and terminal connection.'})
    print(text, flush=True)

mt5.shutdown()
