"""Exercise the same semantic parser and point-in-time windows used by Backtrader."""

import importlib.util
import json
import sys
from pathlib import Path

if importlib.util.find_spec("backtrader") is None:
    sys.exit(77)

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "packages" / "backtrader"))
from strategy_adapter import source_rows
from strategy_context import Source, instant


def at(ms):
    return instant({"basis": "utc", "unixMs": ms})


data = json.load(sys.stdin)
source = Source("news", {"kind": "semantic_events"}, None, data["coverage"])
timeline = sorted(source_rows(source, data["rows"]), key=lambda row: (row[0], row[1]))
for released, sequence, key, event_time, value in timeline:
    source.apply(key, event_time, value, released)

windows = []
for ms in data["times"]:
    now = at(ms)
    window = source.as_of(now).slice(now, at(0), None, [])
    windows.append({"complete": window["complete"], "rows": window["rows"]})

json.dump(windows, sys.stdout)
