"""Edge agent for the floor terminal (runs on any small Linux box or industrial PC).

Polls the EcoStruxure Panel Server once a minute over local Modbus TCP, runs the
urgent rules (idle hold, soak end, batch verdict) without needing internet, drives
the hooter relay, and queues readings for the cloud when 4G is up.

In this prototype the data source is the simulator replay. `ModbusSource` shows
where the real plant plugs in; register addresses come from config/modbus_map.yaml
and must be checked against the Panel Server's published Modbus register table
for the installed firmware before commissioning.

    python -m batchband.edge_agent --minutes 240 --lang pa
"""
from __future__ import annotations

import argparse
import json
from collections import deque

from . import config as C
from . import simulator
from .rules import IdleRule


class ReplaySource:
    """Turns the simulator's event list into minute readings, like the Panel Server would."""

    def __init__(self, furnace: str):
        self.events = simulator.replay_day()[furnace]

    def reading(self, minute: float) -> dict:
        for e in self.events:
            if e["type"] == "batch":
                end_heat = e["start"] + e["heat_min"]
                end_soak = end_heat + e["soak_min"]
                end = end_soak + e["unload_min"]
                if e["start"] <= minute < end_heat:
                    return {"kw": C.HEATER_KW * 0.92, "temp_c": e["t_target"] - 60, "door_closed": True, "loaded": True}
                if end_heat <= minute < end_soak:
                    return {"kw": C.HOLDING_KW + 6, "temp_c": e["t_target"], "door_closed": True, "loaded": True}
                if end_soak <= minute < end:
                    return {"kw": 8, "temp_c": e["t_target"] - 40, "door_closed": False, "loaded": True}
            elif e["type"] == "changeover" and e["start"] <= minute < e["start"] + e["min"]:
                return {"kw": C.HOLDING_KW, "temp_c": 860, "door_closed": True, "loaded": False}
            elif e["type"] == "idle" and e["start"] <= minute < e["start"] + e["raw_min"]:
                return {"kw": C.HOLDING_KW, "temp_c": 860, "door_closed": True, "loaded": False}
        return {"kw": 0, "temp_c": 40, "door_closed": True, "loaded": False}


class ModbusSource:  # pragma: no cover - needs plant hardware
    def __init__(self, host: str, map_file: str = "config/modbus_map.yaml"):
        raise NotImplementedError(
            "Install pymodbus, fill config/modbus_map.yaml from the Panel Server register table, "
            "then read active power (kW) per PowerTag, controller temperature and the scale's batch flag.")


def run(minutes: int = 240, lang: str = "hi"):
    outbox = deque(maxlen=10_000)            # store-and-forward buffer while 4G is down
    alerts = []
    for fur in C.FURNACES:
        src, rule = ReplaySource(fur), IdleRule(fur)
        for m in range(minutes):
            r = src.reading(m)
            outbox.append({"furnace": fur, "minute": m, **r})
            a = rule.step(m, r["kw"], r["temp_c"], r["door_closed"], r["loaded"], lang=lang)
            if a:
                alerts.append(a)
    return alerts, len(outbox)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=int, default=240)
    ap.add_argument("--lang", choices=["en", "hi", "pa"], default="hi")
    a = ap.parse_args()
    alerts, queued = run(a.minutes, a.lang)
    for x in alerts:
        print(json.dumps(x, ensure_ascii=False))
    print(f"{queued} readings queued for cloud sync")
