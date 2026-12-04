"""Plant, product and economic settings for the BatchBand reference line.

Every number here is a stated assumption for one reference fastener
heat-treatment line (Ludhiana cluster). In a pilot these are replaced
by the plant's own SKU master, metering and tariff.
"""

SEED = 2026

# ---- Plant ---------------------------------------------------------------
FURNACES = ["F1", "F2"]          # two sealed-quench hardening furnaces
FURNACE_CAPACITY_KG = 550        # rated gross load per batch
HEATER_KW = 120                  # installed heating power per furnace
SUPPLY_V_LL = 415                # three-phase supply, line to line
HEATER_RATED_A = HEATER_KW * 1000 / (3 ** 0.5 * SUPPLY_V_LL)   # about 167 A per phase at full power
# Meter on each heater feeder. PowerTag Energy F160 is for breakers rated up to 160 A, below
# this heater's 167 A, so heater feeders use PowerTag Energy M250 (for Compact NSX 100-250 A).
HEATER_METER = "PowerTag Energy M250"
HEATER_METER_MAX_A = 250
HOLDING_KW = 26.0                # power to hold an empty furnace at ~860 °C
AUX_BASE_KWH_PER_DAY = 150.0     # quench pumps, endo generator, washer, controls
AUX_IDLE_KW = 6.0                # fans/pumps left running while a furnace idles
WORKING_DAYS_PER_WEEK = 6
WORKING_DAYS_PER_YEAR = 300

# ---- Product master (SKU -> family, target temperature, standard soak) ----
FAMILIES = {
    "A": {"label": "M6–M8 · grade 8.8",  "t_target": 860, "w_range": (330, 470)},
    "B": {"label": "M10–M12 · grade 8.8", "t_target": 860, "w_range": (380, 520)},
    "C": {"label": "M16 · grade 10.9",   "t_target": 870, "w_range": (420, 540)},
    "D": {"label": "M20 · grade 10.9",   "t_target": 880, "w_range": (440, 550)},
}
FAMILY_MIX = {"A": 0.30, "B": 0.30, "C": 0.25, "D": 0.15}

SKUS = [
    # sku, family, standard soak (min)
    ("M6x20-8.8", "A", 25), ("M8x25-8.8", "A", 30), ("M8x60-8.8", "A", 35),
    ("M10x40-8.8", "B", 35), ("M12x50-8.8", "B", 40), ("M12x80-8.8", "B", 45),
    ("M16x60-10.9", "C", 45), ("M16x100-10.9", "C", 55),
    ("M20x80-10.9", "D", 55), ("M20x120-10.9", "D", 65),
]

# ---- "True" plant physics used only by the simulator ---------------------
# E = b0 + b1[fam] * W(t) * (T_target - T_charge) + b2 * (T_target - T_init) + b3 * soak
TRUE_B0 = 12.0
TRUE_B1 = {"A": 0.355, "B": 0.345, "C": 0.335, "D": 0.325}   # kWh per tonne-kelvin
TRUE_B2 = 0.085                                              # kWh per kelvin of furnace reheat
TRUE_B3 = 0.43                                               # kWh per minute of soak
NOISE_SIGMA = 0.025                                          # 2.5 % batch-to-batch noise

# ---- Behaviour rates: baseline (no BatchBand) vs with BatchBand ----------
BEHAVIOUR = {
    "baseline": {
        "cold_start_p": 0.18,          # restarts after breaks / power cuts
        "oversoak_p": 0.55, "oversoak_min": (15, 50),   # "a little extra to be safe"
        "excess_p": 0.07, "excess_pct": (0.11, 0.24),   # door open, overshoot, seal leak
        "underload_p": 0.20, "underload_frac": (0.45, 0.68),
        "idle_holds_per_furnace_day": 5.0, "idle_min": (20, 120),
    },
    "batchband": {
        "cold_start_p": 0.12,          # weekly report makes restart cost visible
        "oversoak_p": 0.30, "oversoak_min": (8, 25),     # soak-end alert, not always obeyed
        "excess_p": 0.03, "excess_pct": (0.11, 0.24),    # red verdict -> cause fixed
        "underload_p": 0.12, "underload_frac": (0.50, 0.68),
        "idle_holds_per_furnace_day": 5.0, "idle_min": (20, 120),
    },
}
EXCESS_CAUSES = ["door open during heat-up", "temperature overshoot", "seal or gasket leak"]

# ---- Edge rules ----------------------------------------------------------
BAND_PCT = 0.08                 # band half-width around the predicted kWh
AMBER_FROM_PCT = 0.05           # +5 % to +8 % above prediction is amber
UNDERLOAD_LIMIT = 0.70          # below 70 % of the family's full load is amber
WASTE_LABEL_PCT = 0.05          # simulator ground truth: >5 % avoidable energy = wasteful batch
OVERSOAK_ALERT_MIN = 10
# Between batches the furnace is legitimately hot and empty while the basket is quenched,
# unloaded and the next one charged. A hooter inside that window would sound on every batch.
NORMAL_CHANGEOVER_MIN = (8, 18)  # normal hot-and-empty time after each unload
IDLE_ALERT_MIN = 20             # hooter 20 min after unload: just past the longest normal changeover
RESPONSE_MIN_MEAN = 5           # supervisor reacts ~5 min after the hooter
IGNORED_ALERT_P = 0.10          # 1 in 10 alerts is ignored in the simulation
NEXT_READY_P = 0.50             # half the time the next batch is ready to load
SETBACK_SAVING = 0.50           # otherwise the furnace drops to setback: half the holding power
FIXED_LIMIT_KWH = 215           # a plain meter alarm set near the 95th percentile of past batches

# ---- Economics -----------------------------------------------------------
TARIFF_RS_PER_KWH = 6.0         # PSERC FY2026-27 LS industrial, rounded
GRID_TCO2_PER_MWH = 0.675       # CEA CO2 baseline database v22.0
INSTALL_COST_RS = 406_043       # Bill of materials at MRP (deck slide 8):
                                #   PowerTag Energy M250 3P (LV434020), heater feeders F1, F2: 2 x 43,906
                                #     (MRP, ElectriHub listing, Dec 2026; sells at about 26,344 after a 40% discount)
                                #   PowerTag Energy F160 3P (A9MEM1580), tempering furnace: 1 x 31,666
                                #   PowerTag Energy M63 3P (A9MEM1540), auxiliaries: 3 x 23,624
                                #   EcoStruxure Panel Server Advanced PAS800L: 84,693
                                #   Thermocouple transmitters, scale link, scale, tablet, relay and hooter,
                                #   4G router, installation and commissioning: 131,000 (estimates)
RUNNING_COST_RS_PER_YEAR = 102_000
