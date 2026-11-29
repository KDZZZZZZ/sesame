"""Actual Cerebro bar simulation with a separate Analyzer; no broker gateway."""

import importlib.metadata
import importlib.util
import json
import math
import sys
import itertools
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

import backtrader as bt


def text(value):
    if not math.isfinite(float(value)):
        raise ValueError("Nonfinite engine output")
    return format(Decimal(str(value)), "f")


def engine_time(value):
    if not value:
        return None
    return bt.num2date(value).replace(tzinfo=timezone.utc).isoformat()


class ReceiptAnalyzer(bt.Analyzer):
    """Observe official analyzer callbacks without replacing Strategy hooks."""

    def start(self):
        self.equity = []
        self.orders = []
        self.trades = []
        self.program = {}
        if hasattr(self.strategy, "ctx") and hasattr(self.strategy, "trace_rows") and hasattr(self.strategy, "intent_rows"):
            self.program = {"program_trace": self.strategy.trace_rows, "intents": self.strategy.intent_rows}

    def next(self):
        self.equity.append(
            {
                "time": engine_time(self.data.datetime[0]),
                "value": text(self.strategy.broker.getvalue()),
                "cash": text(self.strategy.broker.getcash()),
            }
        )

    def prenext(self):
        self.next()

    def nextstart(self):
        self.next()

    def notify_order(self, order):
        receipt = {
                "orderId": str(order.ref),
                "status": order.getstatusname(),
                "size": text(order.size),
                "executedSize": text(order.executed.size),
                "executedPrice": text(order.executed.price),
                "commission": text(order.executed.comm),
                "notificationBarTime": engine_time(self.data.datetime[0]),
                "executedTime": engine_time(order.executed.dt),
            }
        if self.program and order.info.get("intentId"):
            receipt["intentId"] = order.info["intentId"]
            if order.executed.dt and order.exectype == bt.Order.Market:
                row = self.strategy.primary_bars[len(self.data) - 1]
                if row.get("openTime"):
                    receipt["nativeBarTime"] = receipt["executedTime"]
                    receipt["executedTime"] = row["openTime"]
                    receipt["executionTimeBasis"] = "next_bar_open"
        self.orders.append(receipt)

    def notify_trade(self, trade):
        if trade.isclosed:
            self.trades.append(
                {
                    "tradeId": str(trade.ref),
                    "pnl": text(trade.pnl),
                    "pnlAfterCommission": text(trade.pnlcomm),
                    "commission": text(trade.commission),
                    "openTime": engine_time(trade.dtopen),
                    "closeTime": engine_time(trade.dtclose),
                }
            )

    def get_analysis(self):
        return {"equity": self.equity, "orders": self.orders, "trades": self.trades, **self.program}


def main(request):
    if "program" in request:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        if request.get("operation") == "step":
            runtime = request.get("requiredRuntime")
            if runtime:
                import struct
                if (sys.platform != runtime["platform"] or sys.version_info.major != 3 or sys.version_info.minor < 11
                        or struct.calcsize("P") != 8 or importlib.metadata.version("backtrader") != runtime["library"]):
                    raise ValueError("Online interpreter differs from the required native Backtrader runtime")
            from program_step import step
            return step(request)
        from strategy_adapter import make_strategy
        strategy = make_strategy(request)
    else:
        spec = importlib.util.spec_from_file_location("sesame_authored_strategy", request["strategy_path"])
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        strategy = getattr(module, request["class_name"])
        if not isinstance(strategy, type) or not issubclass(strategy, bt.Strategy):
            raise ValueError("Class must derive from backtrader.Strategy")

    rows = request["rows"]
    dates = [
        datetime.fromisoformat(row["datetime"].replace("Z", "+00:00"))
        .astimezone(timezone.utc)
        .replace(tzinfo=None)
        for row in rows
    ]
    if any(dates[i] >= dates[i + 1] for i in range(len(dates) - 1)):
        raise ValueError("Input UTC timestamps must strictly increase")

    class FixedFeed(bt.feed.DataBase):
        def start(self):
            super().start()
            self.index = 0

        def _load(self):
            if self.index >= len(rows):
                return False
            index = self.index
            row = rows[index]
            self.index += 1
            self.lines.datetime[0] = bt.date2num(dates[index])
            for key in ["open", "high", "low", "close", "volume"]:
                getattr(self.lines, key)[0] = float(row[key])
            self.lines.openinterest[0] = 0
            return True

    config = request["config"]
    cerebro = bt.Cerebro(stdstats=False)
    feed = config["feed"]
    timeframes = {
        "minutes": bt.TimeFrame.Minutes,
        "days": bt.TimeFrame.Days,
        "weeks": bt.TimeFrame.Weeks,
        "months": bt.TimeFrame.Months,
    }
    if (
        feed.get("timeframe") not in timeframes
        or type(feed.get("compression")) is not int
        or not 1 <= feed["compression"] <= 100000
    ):
        raise ValueError("Explicit supported feed timeframe/compression is required")
    cerebro.adddata(FixedFeed(
        timeframe=timeframes[feed["timeframe"]], compression=feed["compression"]
    ))
    optimization = request.get("optimization")
    parameters = request.get("parameters", {})
    completed = []
    if optimization:
        # Use the engine's optimizer. maxcpus=1 keeps ownership/cancellation in
        # the one managed process and avoids pickling user-defined analyzers.
        vectors = {key: [value] for key, value in parameters.items()}
        vectors.update(optimization["parameter_space"])
        cerebro.optstrategy(strategy, **vectors)

        def observed(items):
            item = items[0]
            receipt = item.analyzers.receipt.get_analysis()
            final = receipt["equity"][-1]
            completed.append({
                "index": len(completed), "status": "completed",
                "parameters": {key: getattr(item.params, key) for key in vectors},
                "statistics": {"finalEquity": final["value"], "finalCash": final["cash"],
                               "closedTrades": len(receipt["trades"])},
                **receipt,
            })
        cerebro.optcallback(observed)
    else:
        cerebro.addstrategy(strategy, **parameters)
    cerebro.addanalyzer(ReceiptAnalyzer, _name="receipt")
    cerebro.broker.setcash(float(config["capital"]))
    cerebro.broker.setcommission(
        commission=float(config["commission"]), stocklike=True, percabs=True
    )
    cerebro.broker.set_slippage_perc(float(config["slippage"]))
    if optimization:
        failure = None
        try:
            cerebro.run(runonce=False, maxcpus=1, optreturn=True)
        except (Exception, SystemExit) as error:
            failure = {"type": type(error).__name__, "message": str(error)}
        planned = [dict(zip(vectors, values)) for values in itertools.product(*vectors.values())]
        passes = completed + [{"index": i, "status": "not-completed", "parameters": values,
                               "reason": "Optimizer stopped before a confirmed pass receipt."}
                              for i, values in enumerate(planned) if i >= len(completed)]
        return {
            "status": "failed" if failure else "completed",
            "engine": {"name": "Backtrader Cerebro.optstrategy", "version": importlib.metadata.version("backtrader")},
            "optimizer": {"native": True, "method": "Cerebro.optstrategy", "maxcpus": 1},
            "passes": passes, "statistics": {"plannedPasses": len(planned), "completedPasses": len(completed)},
            "equity": [], "trades": [], "orders": [],
            **({"error": failure} if failure else {}),
            "limitations": ["Development-only parameter search; no holdout selection or probability is computed.",
                            "Stocklike cash simulation with native floats; no live broker or OS sandbox.",
                            "A strategy exception stops this optimizer; incomplete passes are retained without invented results."],
        }
    strategies = cerebro.run(runonce=False)
    receipt = strategies[0].analyzers.receipt.get_analysis()
    return {
        "status": "completed",
        "engine": {
            "name": "Backtrader Cerebro",
            "version": importlib.metadata.version("backtrader"),
        },
        "feed": feed,
        "statistics": {
            "finalEquity": text(cerebro.broker.getvalue()),
            "finalCash": text(cerebro.broker.getcash()),
            "closedTrades": len(receipt["trades"]),
        },
        **receipt,
        "limitations": [
            "Stocklike cash simulation; no derivative margin or live broker.",
            "Native binary floating-point engine; decimal text is not decimal34 equivalence.",
            "No SVL translation or equivalence is inferred.",
            "Order notificationBarTime is the observation bar; executedTime comes from executed.dt.",
        ],
    }


if __name__ == "__main__":
    output = Path(sys.argv[2])
    try:
        result = main(json.loads(Path(sys.argv[1]).read_text(encoding="utf-8")))
    # Explicit strategy exits are controlled failures, not missing receipts.
    # KeyboardInterrupt and OS termination remain unconfirmed interruptions.
    except (Exception, SystemExit) as error:
        result = {
            "status": "failed",
            "error": {"type": type(error).__name__, "message": str(error)},
            "equity": [],
            "orders": [],
            "trades": [],
        }
    output.write_text(json.dumps(result, allow_nan=False, ensure_ascii=False), encoding="utf-8")
    # A written failed result is a confirmed business outcome. A nonzero process
    # exit is reserved for an interrupted runner with no confirmed receipt;
    # the host propagates those failures through the owning Run tree.
