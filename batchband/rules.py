"""Edge rules that run on the floor terminal, with or without internet.

The idle rule is a small state machine fed by the PowerTag power reading and the
furnace temperature. It fires the hooter after `alert_min` minutes of the furnace
sitting hot and empty, and logs what each idle minute is costing.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from . import config as C

MESSAGES = {
    "en": "Furnace {f} is idle at {t}°C for {m} min. ₹{rs} lost so far. Load the next batch.",
    "hi": "भट्टी {f} {m} मिनट से {t}°C पर खाली है। अब तक ₹{rs} का नुकसान। अगला बैच लोड करें।",
    "pa": "ਭੱਠੀ {f} {m} ਮਿੰਟ ਤੋਂ {t}°C ਤੇ ਖਾਲੀ ਹੈ। ਹੁਣ ਤੱਕ ₹{rs} ਦਾ ਨੁਕਸਾਨ। ਅਗਲਾ ਬੈਚ ਲੋਡ ਕਰੋ।",
}


@dataclass
class IdleRule:
    furnace: str
    alert_min: float = C.IDLE_ALERT_MIN
    hot_c: float = 750.0
    empty_kw: float = 40.0          # below this the heaters are only holding temperature
    tariff: float = C.TARIFF_RS_PER_KWH
    idle_for: float = 0.0
    alerted: bool = False
    idle_kwh: float = 0.0
    log: list = field(default_factory=list)

    def step(self, minute: float, kw: float, temp_c: float, door_closed: bool, loaded: bool,
             lang: str = "hi"):
        """Call once a minute. Returns an alert dict when the hooter should sound."""
        idle_now = (not loaded) and door_closed and temp_c >= self.hot_c and kw <= self.empty_kw
        if not idle_now:
            if self.idle_for:
                self.log.append({"furnace": self.furnace, "end_min": minute,
                                 "idle_min": self.idle_for, "kwh": round(self.idle_kwh, 1)})
            self.idle_for, self.alerted, self.idle_kwh = 0.0, False, 0.0
            return None
        self.idle_for += 1
        self.idle_kwh += kw / 60
        if self.idle_for >= self.alert_min and not self.alerted:
            self.alerted = True
            # only time beyond the longest normal changeover counts as lost
            rs = round(max(0.0, self.idle_for - C.NORMAL_CHANGEOVER_MIN[1]) * kw / 60 * self.tariff)
            return {"minute": minute, "furnace": self.furnace, "hooter": True,
                    "text": MESSAGES[lang].format(f=self.furnace[-1], t=round(temp_c),
                                                  m=int(self.idle_for), rs=rs)}
        return None


def idle_recovery(holds, alert_min=C.IDLE_ALERT_MIN, response_min=C.RESPONSE_MIN_MEAN,
                  holding_kw=C.HOLDING_KW, setback_saving=C.SETBACK_SAVING, changeovers=()):
    """Energy lost to idle holds without and with the alert.

    holds: list of (waste_minutes, next_ready) or (waste_minutes, next_ready, changeover_minutes).
    The hooter clock starts at unload; the supervisor acts `alert_min + response_min - changeover`
    minutes into the waste. If the next batch is ready the operator loads it when the supervisor responds;
    if not, the furnace goes to setback and the rest of the hold costs `1 - setback_saving`.
    changeovers: every normal changeover of the day as (minutes, followed_by_hold); a hooter
    that sounds during one with no hold after it is a nuisance alarm.
    """
    lost_without = sum(h[0] for h in holds) * holding_kw / 60
    lost_with, minutes_back = 0.0, 0.0
    for h in holds:
        w, ready = h[0], h[1]
        c = h[2] if len(h) > 2 else 0.0
        act = max(0.0, alert_min + response_min - c)
        if w <= act:
            lost_with += w
        elif ready:
            lost_with += act
            minutes_back += w - act
        else:
            lost_with += act + (w - act) * (1 - setback_saving)
    lost_with *= holding_kw / 60
    nuisance = sum(1 for c, followed in changeovers if c >= alert_min and not followed)
    return {"holds": len(holds), "kwh_without": round(lost_without, 1),
            "kwh_with": round(lost_with, 1), "kwh_saved": round(lost_without - lost_with, 1),
            "furnace_minutes_recovered": round(minutes_back, 1),
            "alert_min": alert_min, "changeovers": len(changeovers), "nuisance_hooters": nuisance}
