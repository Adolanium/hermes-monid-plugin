"""Backend for the Monid surfaces in Hermes Desktop, mounted at ``/api/plugins/hermes-monid/``.

Every route here is free: balance, run history, quotes, catalog search. Nothing in this file
starts a paid run.
Two things here act. Stopping a run, which only happens when the person clicks Stop. And the
Social page's reads (``/social/run``), which start runs of tools Monid publishes at $0 per call:
the price is read first, and a tool that is not free is not run (``core.run_free``).
"""

from __future__ import annotations

import importlib.util
import sys
from contextvars import ContextVar
from pathlib import Path

from fastapi import APIRouter, Body, HTTPException

PLUGIN_DIR = Path(__file__).resolve().parent.parent


def _load(module_name: str):
    """One of the plugin's own modules. Hermes runs this file again after an update, and a copy from
    before it must not answer then, so each is loaded afresh."""
    name = f"hermes_monid_{module_name}"
    spec = importlib.util.spec_from_file_location(name, PLUGIN_DIR / f"{module_name}.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


shared, results, social = _load("core"), _load("results"), _load("social")

# The data folder of the profile the current request is for. ``_core`` sets it.
_folder: ContextVar[Path] = ContextVar("monid_data_dir")
shared.use_data_dir(_folder.get)

routes = APIRouter()


class _Backend:
    """Hermes mounts the router ``build_router`` returns."""

    dashboard = None

    def build_router(self, dashboard):
        self.dashboard = dashboard
        return routes


dashboard_backend = _Backend()


def _core():
    """core.py, working in the folder of the profile this request is for. Every route starts here."""
    try:
        _folder.set(dashboard_backend.dashboard.services.data_dir)
    except RuntimeError as exc:  # the plugin is not switched on in that profile
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return shared


def _slim(run: dict) -> dict:
    """A run without its input and output: the pane and the card only draw status, time and cost."""
    out = {key: run.get(key) for key in ("runId", "provider", "providerName", "endpoint", "status", "price",
                                        "cost", "resultCount", "billedUnits", "createdAt", "startedAt",
                                        "completedAt", "stoppable", "metrics")}
    response = run.get("providerResponse")
    out["httpStatus"] = response.get("httpStatus") if isinstance(response, dict) else None
    return out


@routes.get("/overview")
def overview(limit: int = 20) -> dict:
    """Everything the status-bar chip and the runs pane draw, in one call."""
    core = _core()
    out = {"cli": {"installed": core.cli_path() is not None, "version": core.cli_version()},
           "wallet": None, "runs": [], "error": None, "sessions": {}, "allowances": {}}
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

    try:
        core.settle_quotes(items)
    except Exception:
        pass  # bookkeeping must never take the overview down
    out["sessions"] = core.spend_by_session()
    out["allowances"] = core.all_allowances()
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


@routes.get("/quotes/{quote_id}")
def quote(quote_id: str) -> dict:
    core = _core()
    try:
        found = core.quote_view(quote_id)
    except core.MonidError as exc:
        return {"quote": None, "error": exc.as_dict()}
    if found and found.get("run"):
        found["run"] = _slim(found["run"])
    return {"quote": found, "error": None if found else {"code": "NOT_FOUND", "message": "No such quote."}}


@routes.post("/quotes/{quote_id}/state")
def quote_state(quote_id: str, body: dict = Body(...)) -> dict:
    core = _core()
    try:
        found = core.set_quote_state(quote_id, str(body.get("state") or ""))
    except core.MonidError as exc:
        return {"quote": None, "error": exc.as_dict()}
    return {"quote": found, "error": None if found else {"code": "NOT_FOUND", "message": "No such quote."}}


@routes.post("/runs/{run_id}/stop")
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


@routes.get("/discover")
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


@routes.post("/inspect")
def inspect(body: dict = Body(...)) -> dict:
    core = _core()
    try:
        detail = core.inspect(str(body.get("provider") or ""), str(body.get("endpoint") or ""))
    except core.MonidError as exc:
        return {"tool": None, "error": exc.as_dict()}
    tool = _tool(detail)
    # So the tool view has a price to show before the form's first estimate comes back.
    tool["estimate"] = core.estimate(detail.get("price"), core.clean_input(body.get("input")))
    return {"tool": tool, "error": None}


@routes.post("/estimate")
def estimate(body: dict = Body(...)) -> dict:
    """What an input would cost, without storing a quote. The page calls it as the form changes."""
    core = _core()
    try:
        detail = core.inspect(str(body.get("provider") or ""), str(body.get("endpoint") or ""))
    except core.MonidError as exc:
        return {"estimate": None, "error": exc.as_dict()}
    return {"estimate": core.estimate(detail.get("price"), core.clean_input(body.get("input"))), "error": None}


@routes.get("/recent")
def recent() -> dict:
    """The tools this workspace has already used, for the page's starting view."""
    core = _core()
    try:
        return {"tools": core.recent_tools(), "error": None}
    except core.MonidError as exc:
        return {"tools": [], "error": exc.as_dict()}


@routes.get("/runs/{run_id}/input")
def past_input(run_id: str) -> dict:
    """What a past run was sent, so "Use again" can fill the form with it."""
    core = _core()
    try:
        return {"input": core.run_input(run_id), "error": None}
    except core.MonidError as exc:
        return {"input": None, "error": exc.as_dict()}


@routes.get("/runs/{run_id}/result")
def result(run_id: str) -> dict:
    """A finished run's output, shaped for the result card. Reading a past run is free."""
    core = _core()
    try:
        return {"result": core._run_result(run_id, results), "error": None}
    except core.MonidError as exc:
        return {"result": None, "error": exc.as_dict()}


@routes.get("/spend")
def spend() -> dict:
    core = _core()
    try:
        return {"spend": core.spend_summary(), "error": None}
    except core.MonidError as exc:
        return {"spend": None, "error": exc.as_dict()}


@routes.post("/quotes/{quote_id}/allowance")
def allowance(quote_id: str, body: dict = Body(...)) -> dict:
    """Set what the quote's chat may spend without asking. 0 clears it."""
    core = _core()
    try:
        quote = core.load_quote(quote_id)
        if not quote:
            return {"allowance": None, "error": {"code": "NOT_FOUND", "message": "No such quote."}}
        return {"allowance": core.set_allowance(str(quote.get("sessionId") or ""), body.get("limit")), "error": None}
    except core.MonidError as exc:
        return {"allowance": None, "error": exc.as_dict()}


@routes.post("/allowance/clear")
def clear_allowance(body: dict = Body(...)) -> dict:
    core = _core()
    try:
        core.set_allowance(str(body.get("session") or ""), 0)
        return {"ok": True, "error": None}
    except core.MonidError as exc:
        return {"ok": False, "error": exc.as_dict()}


@routes.get("/plans/{plan_id}")
def plan(plan_id: str) -> dict:
    core = _core()
    try:
        found = core.plan_view(plan_id)
    except core.MonidError as exc:
        return {"plan": None, "error": exc.as_dict()}
    if found:
        for quote in found["quotes"]:
            if quote.get("run"):
                quote["run"] = _slim(quote["run"])
    return {"plan": found, "error": None if found else {"code": "NOT_FOUND", "message": "No such plan."}}


@routes.post("/plans/{plan_id}/state")
def plan_state(plan_id: str, body: dict = Body(...)) -> dict:
    core = _core()
    try:
        found = core.set_plan_state(plan_id, str(body.get("state") or ""))
    except core.MonidError as exc:
        return {"plan": None, "error": exc.as_dict()}
    return {"plan": found, "error": None if found else {"code": "NOT_FOUND", "message": "No such plan."}}


@routes.get("/studio/options")
def studio(kind: str = "image") -> dict:
    """The generation models the studio can offer for a prompt, each with its price. Free."""
    core = _core()
    try:
        return {"options": core.studio_options(kind), "error": None}
    except core.MonidError as exc:
        return {"options": [], "error": exc.as_dict()}


_SOCIAL_PARAMS = ("query", "handle", "url", "id", "limit", "language")


@routes.get("/social/status")
def social_status() -> dict:
    """What the Social page can read, and how much of the free limit this machine has counted."""
    core = _core()
    out = social.status(core)
    out["cli"] = {"installed": core.cli_path() is not None}
    return out


@routes.post("/social/run")
def social_run(body: dict = Body(...)) -> dict:
    """Start one read of Reddit, TikTok, YouTube or Instagram through a free Monid tool. This is
    the one route that starts runs, and only $0 ones: ``core.run_free`` reads the published price
    first and refuses anything else. It answers at once with a name to ask about again: a read
    can take longer than the Desktop app waits for a route."""
    core = _core()
    params = {key: body.get(key) for key in _SOCIAL_PARAMS if body.get(key) is not None}
    try:
        found = social.begin(core, str(body.get("platform") or ""), str(body.get("action") or ""), params)
        error = None
    except core.MonidError as exc:
        found, error = None, exc.as_dict()
    return {"result": found, "error": error, "usage": social.status(core)["usage"]}


@routes.get("/social/runs/{run_id}")
def social_result(run_id: str, platform: str = "", action: str = "") -> dict:
    """Where a free read stands, or what it found. Reading a run is free."""
    core = _core()
    try:
        found, error = social.result(core, platform, action, run_id), None
    except core.MonidError as exc:
        found, error = None, exc.as_dict()
    return {"result": found, "error": error, "usage": social.status(core)["usage"]}


@routes.post("/social/picture")
def social_picture(body: dict = Body(...)) -> dict:
    """A TikTok thumbnail the page could not draw (HEIC), converted to one it can. Not a run."""
    core = _core()
    try:
        return {"dataUrl": social.picture(core, str(body.get("url") or "")), "error": None}
    except core.MonidError as exc:
        return {"dataUrl": None, "error": exc.as_dict()}


@routes.post("/social/resume")
def social_resume() -> dict:
    """Switch free runs back on after one was charged. Only the person's click calls this."""
    core = _core()
    core.free_resume()
    return {"ok": True, "usage": social.status(core)["usage"]}
