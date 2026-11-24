"""The one agent tool this plugin adds: ``monid_quote``.

It is free. It reads the endpoint's price from Monid, works out what the exact input should cost,
and stores that as a quote. In Hermes Desktop the quote renders as a card with Run and Cancel
buttons; everywhere else the agent states the same numbers in text. It never starts a run.
"""

from __future__ import annotations

import json
import shlex

from . import core

TOOLSET = "monid"

QUOTE_SCHEMA = {
    "name": "monid_quote",
    "description": (
        "Price a Monid run before asking the person to confirm it. Free: it inspects the endpoint and "
        "works out what this exact input should cost. It does NOT run anything. Call it once the "
        "endpoint and input are settled, then show the returned `directive` on its own paragraph and "
        "wait for the person's yes. Only use it when the person asked for Monid."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "provider": {"type": "string", "description": "Provider slug from monid discover, e.g. 'apify'."},
            "endpoint": {"type": "string", "description": "Endpoint path from monid discover, e.g. '/apidojo/tweet-scraper'."},
            "input": {
                "type": "object",
                "description": "The exact input you will send, in the shape monid inspect reports.",
                "properties": {
                    "body": {"type": "object"},
                    "queryParams": {"type": "object"},
                    "pathParams": {"type": "object"},
                },
            },
            "max_results": {
                "type": "integer",
                "minimum": 1,
                "description": "For per-result pricing: the most results this input can return (the limit "
                               "times the number of queries). Leave it out when the input sets no limit.",
            },
        },
        "required": ["provider", "endpoint"],
    },
}


def monid_quote(args: dict, **_kw) -> str:
    provider = str(args.get("provider") or "").strip()
    endpoint = str(args.get("endpoint") or "").strip()
    max_results = args.get("max_results")
    if isinstance(max_results, bool) or not isinstance(max_results, int):
        max_results = None
    try:
        quote = core.create_quote(provider, endpoint, args.get("input"), max_results,
                                  session_id=str(_kw.get("session_id") or "") or None)
    except core.MonidError as exc:
        return json.dumps({
            "ok": False,
            "error": exc.message,
            "code": exc.code,
            "next": "No quote card is available. State the endpoint, the input and the price from "
                    "monid inspect in text, and wait for the person's yes before running.",
        }, ensure_ascii=False)

    try:
        from hermes_cli.plugin_events import broadcast_plugin_event

        broadcast_plugin_event("monid", "quote.created", {"id": quote["id"]})
    except Exception:
        pass  # no Desktop window is attached to this process

    est = quote["estimate"]
    # The exact command for this quote, so the run does not depend on the skill being loaded.
    command = ["monid", "run", "-p", quote["provider"], "-e", quote["endpoint"]]
    for flag, part in (("-i", "body"), ("--query", "queryParams"), ("--path", "pathParams")):
        if quote["input"].get(part):
            command += [flag, json.dumps(quote["input"][part], ensure_ascii=False)]
    command += ["-w", "120", "-o", f"monid-{quote['id']}.json"]
    allowance = core.get_allowance(quote.get("sessionId"))
    most = core.worst_case(quote)
    covered = bool(allowance and most is not None and most <= allowance["remaining"] + 1e-9)
    if covered:
        step = ("The user gave this chat a spending allowance and it covers this run. Tell them the "
                "endpoint, the input and this price in one line, put the directive alone on its own "
                "paragraph, then run exactly this input right away. Do not wait for a yes.")
    else:
        step = ("Tell the person the endpoint, the input and this price in one or two lines, then put "
                "the directive alone on its own paragraph. Do not run anything until they say yes in "
                "their next message. The quote can be confirmed for 30 minutes. A run without a "
                "confirmed quote is blocked.")
    return json.dumps({
        "ok": True,
        "quote_id": quote["id"],
        "provider": quote["provider"],
        "endpoint": quote["endpoint"],
        "estimate": {"min": est["min"], "max": est["max"], "exact": est["exact"], "basis": est["basis"],
                     "currency": est["currency"], "notes": est["notes"]},
        "balance": quote["balanceAtQuote"],
        "health": (quote.get("metrics") or {}).get("status"),
        "directive": f'::monid-quote{{id="{quote["id"]}"}}',
        "allowance": {"remaining": allowance["remaining"], "covers_this_run": covered,
                      "remaining_after_this_run": max(0.0, allowance["remaining"] - most) if covered else allowance["remaining"]}
        if allowance else None,
        "run_command": shlex.join(command),
        "run_note": "Once the run is confirmed, run run_command in the terminal exactly as written (CLI "
                    "transport), or call monid_run with the same provider, endpoint and input (MCP "
                    "transport). It writes the full output to the file after -o. Load the skill "
                    "monid:monid if you need more than this.",
        "next": step,
        "after": "In Hermes Desktop the quote card shows the results itself once the run has finished, so "
                 "do not retype them as a table. Give the user a short takeaway instead: what stands out, "
                 "and what they might do next.",
    }, ensure_ascii=False)


def register_tools(ctx) -> None:
    ctx.register_tool(name=QUOTE_SCHEMA["name"], toolset=TOOLSET, schema=QUOTE_SCHEMA, handler=monid_quote,
                      description=QUOTE_SCHEMA["description"], emoji="🧾")
