"""Outputs for the people who do not open dashboards: the accountant and the EU buyer."""
from __future__ import annotations

import csv
import io
from collections import defaultdict
from xml.sax.saxutils import escape

from . import config as C


def energy_cost_by_sku(batches, days, tariff=C.TARIFF_RS_PER_KWH):
    """Allocate the whole line's energy (incl. idle and aux) to SKUs by batch kWh share."""
    total_line = sum(d["total_kwh"] for d in days)
    total_batch = sum(b["kwh"] for b in batches)
    by = defaultdict(lambda: {"kwh": 0.0, "tonnes": 0.0})
    for b in batches:
        by[b["sku"]]["kwh"] += b["kwh"] / total_batch * total_line
        by[b["sku"]]["tonnes"] += b["weight_kg"] / 1000
    rows = []
    for sku, v in sorted(by.items()):
        rows.append({"sku": sku, "tonnes": round(v["tonnes"], 2), "kwh": round(v["kwh"], 0),
                     "rs": round(v["kwh"] * tariff, 0),
                     "rs_per_t": round(v["kwh"] * tariff / v["tonnes"], 0)})
    return rows


def tally_journal_xml(rows, company="Reference Fasteners Pvt Ltd", date="20261205",
                      expense_ledger="Power & Fuel - Heat Treatment",
                      contra_ledger="Electricity Charges Payable"):
    """TallyPrime import envelope: one journal voucher, energy cost split by SKU cost centre.

    Posted to Tally's local XML/HTTP server (default port 9000). Ledger and cost
    centre names must exist in the company; check against the client's chart of
    accounts before going live.
    """
    total = sum(r["rs"] for r in rows)
    alloc = "".join(
        f"<COSTCENTREALLOCATIONS.LIST><NAME>{escape(r['sku'])}</NAME>"
        f"<AMOUNT>-{r['rs']:.2f}</AMOUNT></COSTCENTREALLOCATIONS.LIST>" for r in rows)
    return (
        "<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA>"
        "<REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME><STATICVARIABLES>"
        f"<SVCURRENTCOMPANY>{escape(company)}</SVCURRENTCOMPANY></STATICVARIABLES></REQUESTDESC>"
        "<REQUESTDATA><TALLYMESSAGE xmlns:UDF=\"TallyUDF\">"
        "<VOUCHER VCHTYPE=\"Journal\" ACTION=\"Create\">"
        f"<DATE>{date}</DATE><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>"
        "<NARRATION>BatchBand weekly energy cost by SKU</NARRATION>"
        f"<ALLLEDGERENTRIES.LIST><LEDGERNAME>{escape(expense_ledger)}</LEDGERNAME>"
        f"<ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-{total:.2f}</AMOUNT>"
        f"<CATEGORYALLOCATIONS.LIST><CATEGORY>Primary Cost Category</CATEGORY>"
        f"<ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>{alloc}</CATEGORYALLOCATIONS.LIST>"
        "</ALLLEDGERENTRIES.LIST>"
        f"<ALLLEDGERENTRIES.LIST><LEDGERNAME>{escape(contra_ledger)}</LEDGERNAME>"
        f"<ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>{total:.2f}</AMOUNT></ALLLEDGERENTRIES.LIST>"
        "</VOUCHER></TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>"
    )


def cbam_lot_ledger(batches, days, grid=C.GRID_TCO2_PER_MWH):
    """Lot-level heat-treatment energy and emissions record for an EU buyer's verifier.

    For iron and steel goods CBAM prices direct emissions; an all-electric line has
    near-zero direct emissions at this step, so indirect (Scope 2) is reported for
    information. Gas-fired lines add metered fuel x emission factor as direct.
    """
    line_per_batch = sum(d["total_kwh"] for d in days) / sum(b["kwh"] for b in batches)
    lots = defaultdict(lambda: {"batches": 0, "tonnes": 0.0, "kwh": 0.0})
    for b in batches:
        lot = f"LOT-{b['day']:02d}-{b['sku']}"
        lots[lot]["batches"] += 1
        lots[lot]["tonnes"] += b["weight_kg"] / 1000
        lots[lot]["kwh"] += b["kwh"] * line_per_batch
        lots[lot]["sku"] = b["sku"]
        lots[lot]["cn_code"] = "7318 15"
    out = []
    for lot, v in sorted(lots.items()):
        out.append({"lot": lot, "sku": v["sku"], "cn_code": v["cn_code"], "batches": v["batches"],
                    "tonnes": round(v["tonnes"], 3), "electricity_mwh": round(v["kwh"] / 1000, 4),
                    "direct_tco2": 0.0,
                    "indirect_tco2": round(v["kwh"] / 1000 * grid, 4),
                    "indirect_kgco2_per_t": round(v["kwh"] / 1000 * grid * 1000 / v["tonnes"], 1)})
    return out


def to_csv(rows) -> str:
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=list(rows[0]))
    w.writeheader()
    w.writerows(rows)
    return buf.getvalue()
