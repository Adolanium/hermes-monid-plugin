"""Shared by the agent tool (tools.py) and the Desktop backend (dashboard/plugin_api.py).

Three jobs:

- run the ``monid`` CLI for calls that cost nothing (balance, runs, inspect). A paid run is never
  started from here: ``monid run`` stays in the agent's turn, after the person said yes;
- turn an endpoint's price and the exact input into an estimate the person can read;
- keep price quotes on disk so a card in the chat and the tool that made it see the same numbers.

The CLI holds the API key in its own config. This module never reads, stores or prints it.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
from pathlib import Path

CLI_TIMEOUT = 25
QUOTE_TTL_SECONDS = 30 * 60        # a quote older than this can no longer be confirmed
QUOTE_KEEP_SECONDS = 7 * 24 * 3600
QUOTE_KEEP_MAX = 300
TERMINAL = ("COMPLETED", "FAILED", "BLOCKED", "STOPPED", "TIMED_OUT")

_PROVIDER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
_ENDPOINT = re.compile(r"^/[^\s\x00-\x1f]{0,299}$")
_RUN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")
_QUOTE_ID = re.compile(r"^q_[a-f0-9]{12}$")

# Input fields that usually cap how many results an endpoint returns, most specific first.
_LIMIT_KEYS = ("maxItems", "max_items", "maxResults", "max_results", "resultsLimit", "results_limit",
               "maxPosts", "max_posts", "limit", "count", "num", "top_k", "topK")


class MonidError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message

    def as_dict(self) -> dict:
        return {"code": self.code, "message": self.message}


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _search_path() -> str:
    home = Path.home()
    extra = ["/opt/homebrew/bin", "/usr/local/bin", str(home / ".local" / "bin"),
             str(home / ".npm-global" / "bin"), str(home / ".volta" / "bin"), str(home / ".bun" / "bin")]
    parts = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    return os.pathsep.join(parts + [p for p in extra if p not in parts])


def cli_path() -> str | None:
    override = os.environ.get("MONID_CLI")
    if override and Path(override).is_file():
        return override
    return shutil.which("monid", path=_search_path())


def cli(*args: str, timeout: int = CLI_TIMEOUT):
    """Run ``monid <args> --json`` and return the parsed output."""
    exe = cli_path()
    if not exe:
        raise MonidError("CLI_MISSING", "The monid CLI is not installed.")
    env = {**os.environ, "PATH": _search_path(), "NO_COLOR": "1"}
    try:
        done = subprocess.run([exe, *args, "--json"], capture_output=True, text=True, timeout=timeout,
                              env=env, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        raise MonidError("TIMEOUT", "Monid did not answer in time.") from None
    except OSError as exc:
        raise MonidError("CLI_FAILED", f"Could not start the monid CLI: {exc}") from None

    text = (done.stdout or "").strip()
    data = None
    if text:
        try:
            data = json.loads(text)
        except ValueError:
            data = None
    if isinstance(data, dict) and isinstance(data.get("error"), dict):
        err = data["error"]
        raise MonidError(str(err.get("code") or "ERROR"), str(err.get("message") or "Monid returned an error."))
    if done.returncode != 0 or data is None:
        detail = (done.stderr or text or "").strip().splitlines()
        message = detail[-1][:300] if detail else "The monid CLI failed."
        lowered = message.lower()
        code = "NO_KEY" if "api key" in lowered or "unauthorized" in lowered or "401" in lowered else "CLI_FAILED"
        raise MonidError(code, message)
    return data


_cache: dict[str, tuple[float, object]] = {}
_cache_lock = threading.Lock()


def _cached(key: str, ttl: float, load):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
    value = load()
    with _cache_lock:
        _cache[key] = (time.monotonic(), value)
    return value


def cli_version() -> str | None:
    def load():
        exe = cli_path()
        if not exe:
            return None
        try:
            out = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=10,
                                 env={**os.environ, "PATH": _search_path(), "NO_COLOR": "1"},
                                 stdin=subprocess.DEVNULL).stdout
        except (OSError, subprocess.TimeoutExpired):
            return None
        found = re.search(r"\d+\.\d+\.\d+", out or "")
        return found.group(0) if found else None

    return _cached("version", 300, load)


def balance(max_age: float = 4) -> dict:
    return _cached("balance", max_age, lambda: cli("balance"))


def runs(limit: int = 20, max_age: float = 2) -> list[dict]:
    limit = max(1, min(int(limit), 50))
    data = _cached(f"runs:{limit}", max_age, lambda: cli("runs", "list", "-l", str(limit)))
    return list(data.get("items") or [])


def run_detail(run_id: str) -> dict:
    if not _RUN_ID.match(run_id or ""):
        raise MonidError("BAD_INPUT", "That is not a run id.")
    return cli("runs", "get", "-r", run_id)


def stop_run(run_id: str) -> dict:
    if not _RUN_ID.match(run_id or ""):
        raise MonidError("BAD_INPUT", "That is not a run id.")
    return cli("runs", "stop", "-r", run_id)


def inspect(provider: str, endpoint: str) -> dict:
    if not _PROVIDER.match(provider or ""):
        raise MonidError("BAD_INPUT", "provider must be the provider slug from monid discover.")
    if not _ENDPOINT.match(endpoint or ""):
        raise MonidError("BAD_INPUT", "endpoint must be the path from monid discover, starting with '/'.")
    return _cached(f"inspect:{provider}:{endpoint}", 60, lambda: cli("inspect", "-p", provider, "-e", endpoint))


def recent_tools(limit: int = 50) -> list[dict]:
    """The endpoints this workspace has run, most recent first, from its own run history."""
    tools: dict[tuple, dict] = {}
    for run in runs(limit=limit, max_age=20):
        key = (run.get("provider"), run.get("endpoint"))
        if not key[0] or not key[1]:
            continue
        cost = (run.get("cost") or {}).get("value")
        cost = float(cost) if isinstance(cost, (int, float)) and not isinstance(cost, bool) else 0.0
        entry = tools.get(key)
        if entry is None:
            # Runs arrive newest first, so the first one seen for an endpoint is its latest.
            entry = tools[key] = {
                "provider": key[0], "providerName": run.get("providerName") or key[0], "endpoint": key[1],
                "runs": 0, "spent": 0.0, "lastRunId": run.get("runId"), "lastAt": run.get("createdAt"),
                "lastCost": cost, "lastStatus": run.get("status")}
        entry["runs"] += 1
        entry["spent"] += cost
    return list(tools.values())


def run_input(run_id: str) -> dict:
    """The input a past run was started with, and nothing else from it."""
    return clean_input(run_detail(run_id).get("input"))


def discover(query: str, limit: int = 24) -> dict:
    """Search the catalog. Free."""
    text = re.sub(r"[\x00-\x1f]+", " ", str(query or "")).strip().lstrip("-").strip()[:200]
    if not text:
        raise MonidError("BAD_INPUT", "Type what you are looking for.")
    limit = max(1, min(int(limit), 50))
    return _cached(f"discover:{limit}:{text.lower()}", 120, lambda: cli("discover", "-q", text, "-l", str(limit)))


# ---------------------------------------------------------------------------
# Price estimates
# ---------------------------------------------------------------------------

def _amount(price: dict | None) -> float | None:
    value = ((price or {}).get("amount") or {}).get("value")
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _part(run_input: dict, where: str) -> dict:
    key = {"body": "body", "query": "queryParams", "queryParams": "queryParams",
           "path": "pathParams", "pathParams": "pathParams"}.get(where, "body")
    value = run_input.get(key)
    return value if isinstance(value, dict) else {}


def infer_units(run_input: dict) -> int | None:
    """Best guess at the most results this input can return: a limit field times the queries sent.

    Many endpoints apply the limit per query, so three search terms with a limit of 10 can bill 30.
    """
    limit = None
    for part in (_part(run_input, "body"), _part(run_input, "queryParams")):
        for key in _LIMIT_KEYS:
            value = part.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and value > 0:
                limit = value
                break
        if limit:
            break
    if not limit:
        return None
    queries = 1
    for part in (_part(run_input, "body"), _part(run_input, "queryParams")):
        for value in part.values():
            if isinstance(value, list) and len(value) > 1 and all(isinstance(v, str) for v in value):
                queries = max(queries, len(value))
    return limit * queries


def _money(value: float) -> str:
    if value == 0:
        return "$0"
    if value >= 1:
        return f"${value:,.2f}"
    text = f"{value:.5f}".rstrip("0")
    if len(text.split(".")[1]) < 2:
        text = f"{value:.2f}"
    return f"${text}"


def estimate(price: dict | None, run_input: dict, max_results: int | None = None) -> dict:
    """What this run should cost, from the endpoint's price and the exact input.

    ``exact`` is true only when the price does not depend on what comes back. ``min``/``max`` are
    None when the endpoint's price cannot be turned into a number.
    """
    price = price or {}
    kind = str(price.get("type") or "")
    base = _amount(price)
    notes = [str(n) for n in (price.get("notes") or []) if isinstance(n, str)][:4]

    def out(low, high, exact, basis, **extra):
        return {"type": kind, "min": low, "max": high, "exact": bool(exact), "basis": basis,
                "currency": ((price.get("amount") or {}).get("currency") or "USD"), "notes": notes, **extra}

    if kind == "PER_CALL" and base is not None:
        return out(base, base, True, f"{_money(base)} per call")

    if kind == "PER_RESULT" and base is not None:
        units = max_results if isinstance(max_results, int) and max_results > 0 else infer_units(run_input)
        flat = _amount({"amount": price.get("flatFee")}) or 0.0
        each = f"{_money(base)} per result" + (f" plus {_money(flat)} per call" if flat else "")
        if units:
            return out(flat, flat + base * units, False, f"{each}, up to {units} results",
                       unitPrice=base, units=units)
        return out(None, None, False, f"{each}, and this input sets no limit on results", unitPrice=base)

    if kind == "PER_UNIT_MATRIX":
        selectors = [s for s in (price.get("selectors") or []) if isinstance(s, dict) and s.get("key")]
        variants = [v for v in (price.get("variants") or []) if isinstance(v, dict)]
        chosen = {s["key"]: _part(run_input, str(s.get("in") or "body")).get(s["key"]) for s in selectors}
        def fits(key, wanted):
            # Monid writes `false` for "this field is not set": the variant that applies by default.
            return chosen.get(key) is None if wanted is False else chosen.get(key) == wanted

        for variant in variants:
            when = variant.get("when") or {}
            if when and all(fits(k, v) for k, v in when.items()):
                inner = estimate(variant.get("price"), run_input, max_results)
                picked = ", ".join(
                    f"{s.get('label') or s['key']}: {chosen[s['key']] if chosen.get(s['key']) is not None else 'default'}"
                    for s in selectors)
                inner["type"] = kind
                inner["basis"] = f"{inner['basis']} ({picked})"
                inner["notes"] = notes or inner.get("notes") or []
                return inner
        amounts = [a for a in (_amount(v.get("price")) for v in variants) if a is not None]
        labels = ", ".join(str(s.get("label") or s["key"]) for s in selectors) or "the input"
        if amounts:
            listed = f"; listed at {_money(base)}" if base is not None else ""
            return out(min(amounts), max(amounts), False,
                       f"Depends on {labels}, which this input does not set{listed}")
        return out(base, base, False, f"Depends on {labels}")

    if kind == "TIERED":
        default = price.get("default") if isinstance(price.get("default"), dict) else None
        start = _amount(default) if default else base
        extras = []
        for tier in price.get("tiers") or []:
            if not isinstance(tier, dict):
                continue
            amount = _amount(tier.get("price"))
            label = tier.get("label") or (tier.get("selector") or {}).get("label")
            if amount is not None and label:
                extras.append(f"{_money(amount)} per {str(label).lower()}")
        if start is not None:
            basis = f"{_money(start)} per call" + (f", plus {', '.join(extras)}" if extras else "")
            return out(start, None if extras else start, not extras, basis)

    if base is not None:
        return out(base, None, False, f"From {_money(base)}; the final price depends on the run")
    return out(None, None, False, "This endpoint did not report a price")


# ---------------------------------------------------------------------------
# Quotes
# ---------------------------------------------------------------------------

def _home() -> Path:
    home = Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")
    path = home / "plugin-data" / "monid" / "quotes"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _quote_file(quote_id: str) -> Path:
    if not _QUOTE_ID.match(quote_id or ""):
        raise MonidError("BAD_INPUT", "That is not a quote id.")
    return _home() / f"{quote_id}.json"


def _write(path: Path, data: dict) -> None:
    tmp = path.with_suffix(f".{secrets.token_hex(4)}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def _prune() -> None:
    files = sorted(_home().glob("q_*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    cutoff = time.time() - QUOTE_KEEP_SECONDS
    for index, path in enumerate(files):
        if index >= QUOTE_KEEP_MAX or path.stat().st_mtime < cutoff:
            try:
                path.unlink()
            except OSError:
                pass


def clean_input(run_input) -> dict:
    """Keep only the three parts ``monid run`` takes, each a JSON object."""
    if not isinstance(run_input, dict):
        return {}
    return {key: run_input[key] for key in ("body", "queryParams", "pathParams")
            if isinstance(run_input.get(key), dict) and run_input[key]}


def create_quote(provider: str, endpoint: str, run_input, max_results: int | None = None,
                 session_id: str | None = None) -> dict:
    detail = inspect(provider, endpoint)
    payload = clean_input(run_input)
    if len(json.dumps(payload, ensure_ascii=False)) > 20_000:
        raise MonidError("BAD_INPUT", "The input is too large to quote. Write it to a file and describe it instead.")
    wallet = None
    try:
        wallet = balance()
    except MonidError:
        pass
    quote = {
        "id": "q_" + secrets.token_hex(6),
        "createdAt": time.time(),
        "provider": detail.get("provider") or provider,
        "providerName": detail.get("providerName") or provider,
        "endpoint": detail.get("endpoint") or endpoint,
        "description": str(detail.get("description") or "")[:300],
        "method": detail.get("method"),
        "docUrl": detail.get("docUrl"),
        "input": payload,
        "price": detail.get("price"),
        "estimate": estimate(detail.get("price"), payload, max_results),
        "metrics": detail.get("metrics"),
        "balanceAtQuote": ((wallet or {}).get("balance") or {}).get("value"),
        "state": "open",
        "runId": None,
        "sessionId": session_id or None,
    }
    _prune()
    _write(_quote_file(quote["id"]), quote)
    return quote


def load_quote(quote_id: str) -> dict | None:
    path = _quote_file(quote_id)
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def set_quote_state(quote_id: str, state: str) -> dict | None:
    if state not in ("confirmed", "dismissed"):
        raise MonidError("BAD_INPUT", "state must be confirmed or dismissed.")
    quote = load_quote(quote_id)
    if not quote:
        return None
    if quote.get("state") == "open":
        quote["state"] = state
        quote["decidedAt"] = time.time()
        _write(_quote_file(quote_id), quote)
    return quote


def _epoch(stamp) -> float | None:
    if not isinstance(stamp, str):
        return None
    try:
        from datetime import datetime

        return datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _claimed_run_ids(except_quote: str) -> set[str]:
    claimed = set()
    for path in _home().glob("q_*.json"):
        if path.stem == except_quote:
            continue
        try:
            run_id = json.loads(path.read_text(encoding="utf-8")).get("runId")
        except (OSError, ValueError):
            continue
        if run_id:
            claimed.add(run_id)
    return claimed


def quote_view(quote_id: str) -> dict | None:
    """A quote as the card shows it: the stored quote, whether it can still be confirmed, and the
    run it led to once that run exists."""
    quote = load_quote(quote_id)
    if not quote:
        return None
    now = time.time()
    quote["expired"] = quote.get("state") == "open" and now - float(quote.get("createdAt") or 0) > QUOTE_TTL_SECONDS
    quote["run"] = None

    # A run let through by Hermes's approval prompt (a typed yes, no click on the card) leaves the
    # quote open; it counts as confirmed from the moment that run shows up.
    approved = quote.get("state") == "open" and bool(quote.get("usedAt"))
    if quote.get("state") == "confirmed" or approved:
        try:
            recent = runs(limit=20)
        except MonidError:
            recent = []
        match = None
        if quote.get("runId"):
            match = next((r for r in recent if r.get("runId") == quote["runId"]), None)
        else:
            taken = _claimed_run_ids(quote_id)
            since = float(quote.get("usedAt") or quote.get("decidedAt") or quote.get("createdAt") or 0) - 5
            candidates = [r for r in recent
                          if r.get("provider") == quote.get("provider") and r.get("endpoint") == quote.get("endpoint")
                          and r.get("runId") not in taken and (_epoch(r.get("createdAt")) or 0) >= since]
            if candidates:
                match = min(candidates, key=lambda r: _epoch(r.get("createdAt")) or 0)
                quote["runId"] = match.get("runId")
                stored = load_quote(quote_id) or {}
                stored["runId"] = quote["runId"]
                if approved:
                    stored["state"] = quote["state"] = "confirmed"
                    stored["decidedAt"] = quote["decidedAt"] = quote.get("usedAt")
                    quote["expired"] = False
                _write(_quote_file(quote_id), stored)
        quote["run"] = match

    try:
        quote["balance"] = (balance().get("balance") or {}).get("value")
    except MonidError:
        quote["balance"] = quote.get("balanceAtQuote")
    return quote


def metrics_by_run() -> dict[str, dict]:
    """Typical and tail run times for runs that came from a quote, keyed by run id."""
    found = {}
    for path in _home().glob("q_*.json"):
        try:
            quote = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if quote.get("runId") and isinstance(quote.get("metrics"), dict):
            found[quote["runId"]] = quote["metrics"]
    return found
