"""Backend for the Monid surfaces in Hermes Desktop, mounted at ``/api/plugins/monid/``.

Every route here is free: balance, run history, quotes, catalog search. Nothing in this file
starts a paid run.
Stopping a run is the one action, and it only happens when the person clicks Stop.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

from fastapi import APIRouter, Body

PLUGIN_DIR = Path(__file__).resolve().parent.parent


def _core():
    name = "hermes_monid_core"
    module = sys.modules.get(name)
    if module is None:
        spec = importlib.util.spec_from_file_location(name, PLUGIN_DIR / "core.py")
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
    return module


router = APIRouter()


def _slim(run: dict) -> dict:
    """A run without its input and output: the pane and the card only draw status, time and cost."""
    out = {key: run.get(key) for key in ("runId", "provider", "providerName", "endpoint", "status", "price",
                                        "cost", "resultCount", "billedUnits", "createdAt", "startedAt",
                                        "completedAt", "stoppable", "metrics")}
    response = run.get("providerResponse")
    out["httpStatus"] = response.get("httpStatus") if isinstance(response, dict) else None
    return out


@router.get("/overview")
def overview(limit: int = 20) -> dict:
    """Everything the status-bar chip and the runs pane draw, in one call."""
    core = _core()
    out = {"cli": {"installed": core.cli_path() is not None, "version": core.cli_version()},
           "wallet": None, "runs": [], "error": None}
    if not out["cli"]["installed"]:
        out["error"] = {"code": "CLI_MISSING", "message": "The monid CLI is not installed."}
        return out
    try:
        wallet = core.balance()
        out["wallet"] = {"balance": (wallet.get("balance") or {}).get("value"),
                         "held": (wallet.get("held") or {}).get("value"),
                         "currency": (wallet.get("balance") or {}).get("currency") or "USD"}
        items = core.runs(limit=limit)
    except core.MonidError as exc:
        out["error"] = exc.as_dict()
        return out

    metrics = core.metrics_by_run()
    for run in items:
        if run.get("status") not in core.TERMINAL:
            # Only a run still in flight is worth a second call, to learn whether it can be stopped.
            try:
                run["stoppable"] = bool(core.run_detail(str(run.get("runId"))).get("stoppable"))
            except core.MonidError:
                run["stoppable"] = False
        run["metrics"] = metrics.get(run.get("runId"))
        out["runs"].append(_slim(run))
    return out


@router.get("/quotes/{quote_id}")
def quote(quote_id: str) -> dict:
    core = _core()
    try:
        found = core.quote_view(quote_id)
    except core.MonidError as exc:
        return {"quote": None, "error": exc.as_dict()}
    if found and found.get("run"):
        found["run"] = _slim(found["run"])
    return {"quote": found, "error": None if found else {"code": "NOT_FOUND", "message": "No such quote."}}


@router.post("/quotes/{quote_id}/state")
def quote_state(quote_id: str, body: dict = Body(...)) -> dict:
    core = _core()
    try:
        found = core.set_quote_state(quote_id, str(body.get("state") or ""))
    except core.MonidError as exc:
        return {"quote": None, "error": exc.as_dict()}
    return {"quote": found, "error": None if found else {"code": "NOT_FOUND", "message": "No such quote."}}


@router.post("/runs/{run_id}/stop")
def stop(run_id: str) -> dict:
    core = _core()
    try:
        return {"ok": True, "result": core.stop_run(run_id)}
    except core.MonidError as exc:
        return {"ok": False, "error": exc.as_dict()}


def _tool(item: dict) -> dict:
    """A catalog entry as the page draws it. Hints are left out: they are commands suggested by
    the server, and the page never offers one to run."""
    return {key: item.get(key) for key in ("provider", "providerName", "endpoint", "description", "summary",
                                          "price", "metrics", "tags", "categories", "score", "method",
                                          "docUrl", "notes", "input")}


@router.get("/discover")
def discover(q: str = "", limit: int = 24) -> dict:
    core = _core()
    try:
        found = core.discover(q, limit)
    except core.MonidError as exc:
        return {"results": [], "error": exc.as_dict()}
    results = [_tool(item) for item in (found.get("results") or []) if isinstance(item, dict)]
    for item in results:
        item["estimate"] = core.estimate(item.get("price"), {})
    return {"results": results, "query": found.get("query") or q, "error": None}


@router.post("/inspect")
def inspect(body: dict = Body(...)) -> dict:
    core = _core()
    try:
        detail = core.inspect(str(body.get("provider") or ""), str(body.get("endpoint") or ""))
    except core.MonidError as exc:
        return {"tool": None, "error": exc.as_dict()}
    return {"tool": _tool(detail), "error": None}


@router.post("/estimate")
def estimate(body: dict = Body(...)) -> dict:
    """What an input would cost, without storing a quote. The page calls it as the form changes."""
    core = _core()
    try:
        detail = core.inspect(str(body.get("provider") or ""), str(body.get("endpoint") or ""))
    except core.MonidError as exc:
        return {"estimate": None, "error": exc.as_dict()}
    return {"estimate": core.estimate(detail.get("price"), core.clean_input(body.get("input"))), "error": None}


@router.get("/recent")
def recent() -> dict:
    """The tools this workspace has already used, for the page's starting view."""
    core = _core()
    try:
        return {"tools": core.recent_tools(), "error": None}
    except core.MonidError as exc:
        return {"tools": [], "error": exc.as_dict()}


@router.get("/runs/{run_id}/input")
def past_input(run_id: str) -> dict:
    """What a past run was sent, so "Use again" can fill the form with it."""
    core = _core()
    try:
        return {"input": core.run_input(run_id), "error": None}
    except core.MonidError as exc:
        return {"input": None, "error": exc.as_dict()}
