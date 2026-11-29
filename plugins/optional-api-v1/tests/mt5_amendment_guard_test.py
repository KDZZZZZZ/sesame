"""Production MT5 last-mile guard, synthetic terminal only."""
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace as Row
import unittest

spec = spec_from_file_location("sesame_amend_guard", Path(__file__).parents[1] / "packages/mt5/backend/execution_guard.py")
module = module_from_spec(spec)
spec.loader.exec_module(module)


class Terminal:
    TRADE_ACTION_SLTP, TRADE_ACTION_MODIFY, TRADE_ACTION_REMOVE = 6, 7, 8
    POSITION_TYPE_BUY, POSITION_TYPE_SELL = 0, 1
    ORDER_TYPE_BUY_LIMIT, ORDER_TYPE_SELL_LIMIT = 2, 3
    ORDER_STATE_PLACED, ORDER_STATE_PARTIAL = 1, 3

    def __init__(self):
        self.sends, self.checks = 0, 0
        self.after_check = lambda: None
        self.position = Row(ticket=99, type=0, symbol="EURUSD", volume=0.01, sl=0, tp=0)
        self.order = Row(ticket=55, type=2, state=1, symbol="EURUSD", volume_current=0.01, sl=0, tp=0,
                         price_open=1.079, comment="fixture")
        self.account = Row(login=123, server="FTMO-Demo", trade_mode=0, trade_allowed=True, trade_expert=True)

    def account_info(self): return self.account
    def terminal_info(self): return Row(connected=True, trade_allowed=True, tradeapi_disabled=False)
    def positions_get(self, ticket): return [self.position] if ticket == self.position.ticket else []
    def orders_get(self, ticket): return [self.order] if ticket == self.order.ticket else []
    def symbol_info(self, _symbol): return Row(trade_tick_size=0.00001, point=0.00001, trade_stops_level=10, trade_freeze_level=2)
    def symbol_info_tick(self, _symbol): return Row(bid=1.08, ask=1.081, time_msc=2000000000000)
    def order_check(self, _request):
        self.checks += 1
        self.after_check()
        return Row(retcode=0)

    def order_send(self, _request):
        self.sends += 1
        return Row(retcode=10009)


def inputs(kind="protect"):
    now = 2000000000000
    protect = kind == "protect"
    guard = dict(account="123", server="FTMO-Demo", environment="demo", expires_at=now + 3000,
                 kind=kind, symbol="EURUSD", side="buy", ticket="99" if protect else "55",
                 quantity="0.01", stop_loss=None, take_profit=None)
    if protect:
        request = dict(action=6, symbol="EURUSD", position=99, sl=1.07, tp=1.09)
    else:
        guard.update(limit_price="1.079", remark="fixture")
        if kind == "modify":
            guard.update(price_boundary="1.079")
        request = dict(action=8, order=55) if kind == "cancel" else dict(action=7, order=55, symbol="EURUSD",
                      price=1.078, sl=1.07, tp=1.09, type_time=0, expiration=0)
    return request, guard, lambda: now


class Tests(unittest.TestCase):
    def test_all_three_native_mutations_recheck_before_one_fixture_send(self):
        for kind in ("protect", "modify", "cancel"):
            with self.subTest(kind=kind):
                terminal = Terminal()
                _, evidence = module.guarded_amend(terminal, *inputs(kind))
                self.assertEqual((terminal.checks, terminal.sends), (1, 1))
                self.assertEqual(evidence["verified_ticket"], "99" if kind == "protect" else "55")

    def test_native_state_changes_after_check_fail_before_send(self):
        for kind, field, value in (("protect", "volume", 0.02), ("protect", "type", 1), ("protect", "sl", 1.05),
                                   ("modify", "price_open", 1.06), ("cancel", "volume_current", 0.005)):
            with self.subTest(kind=kind, field=field):
                terminal = Terminal()
                native = terminal.position if kind == "protect" else terminal.order
                terminal.after_check = lambda: setattr(native, field, value)
                with self.assertRaises(module.GuardRejected):
                    module.guarded_amend(terminal, *inputs(kind))
                self.assertEqual(terminal.sends, 0)

    def test_wrong_account_or_environment_stops_stop_and_target_amendment(self):
        for field, value in (("trade_mode", 2), ("login", 456), ("server", "other")):
            terminal = Terminal()
            terminal.after_check = lambda: setattr(terminal.account, field, value)
            with self.assertRaises(module.GuardRejected):
                module.guarded_amend(terminal, *inputs())
            self.assertEqual(terminal.sends, 0)

    def test_wrong_price_side_price_step_distance_and_expiry_never_send(self):
        for stop in (1.081, 1.070001, 1.07999):
            terminal = Terminal()
            request, guard, clock = inputs()
            request["sl"] = stop
            with self.assertRaises(module.GuardRejected):
                module.guarded_amend(terminal, request, guard, clock)
            self.assertEqual(terminal.sends, 0)
        terminal = Terminal()
        request, guard, clock = inputs()
        guard["expires_at"] = clock() - 1
        with self.assertRaises(module.GuardRejected):
            module.guarded_amend(terminal, request, guard, clock)
        self.assertEqual(terminal.sends, 0)


if __name__ == "__main__":
    unittest.main()
