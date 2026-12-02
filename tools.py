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

        broadcast_plugin_event("hermes-monid", "quote.created", {"id": quote["id"]})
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
                    "hermes-monid:monid if you need more than this.",
        "next": step,
        "after": "In Hermes Desktop the quote card shows the results itself once the run has finished, so "
                 "do not retype them as a table. Give the user a short takeaway instead: what stands out, "
                 "and what they might do next.",
    }, ensure_ascii=False)


def _command(quote: dict) -> str:
    command = ["monid", "run", "-p", quote["provider"], "-e", quote["endpoint"]]
    for flag, part in (("-i", "body"), ("--query", "queryParams"), ("--path", "pathParams")):
        if quote["input"].get(part):
            command += [flag, json.dumps(quote["input"][part], ensure_ascii=False)]
    return shlex.join(command + ["-w", "180", "-o", f"monid-{quote['id']}.json"])


PLAN_SCHEMA = {
    "name": "monid_plan",
    "description": (
        "Price several Monid runs as ONE plan the person confirms once. Free; it runs nothing. Use it "
        "when a request needs more than one paid run: the same prompt on several models, or a chain "
        "where one run feeds the next (find places, then pull reviews for the best one). Show the "
        "returned `directive` on its own paragraph and wait for the person's yes. For a single run "
        "use monid_quote."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "title": {"type": "string", "description": "A few words naming the plan, e.g. 'Ramen in Kyoto, with reviews'."},
            "layout": {
                "type": "string",
                "enum": ["steps", "compare"],
                "description": "'steps' for a chain run in order. 'compare' when every step does the same "
                               "job with a different tool or model, so the results show side by side.",
            },
            "steps": {
                "type": "array",
                "minItems": 2,
                "maxItems": 6,
                "items": {
                    "type": "object",
                    "properties": {
                        "label": {"type": "string", "description": "What this step does, a few words. For 'compare', the model's name."},
                        "provider": {"type": "string"},
                        "endpoint": {"type": "string"},
                        "input": {
                            "type": "object",
                            "description": "The input for this step, as monid inspect reports it. For a step "
                                           "that needs an earlier step's output, fill in what you know.",
                            "properties": {"body": {"type": "object"}, "queryParams": {"type": "object"},
                                           "pathParams": {"type": "object"}},
                        },
                        "input_pending": {
                            "type": "boolean",
                            "description": "True when part of this step's input comes from an earlier step's "
                                           "result and is not known yet.",
                        },
                        "max_results": {"type": "integer", "minimum": 1},
                    },
                    "required": ["provider", "endpoint"],
                },
            },
        },
        "required": ["steps"],
    },
}


def monid_plan(args: dict, **_kw) -> str:
    try:
        plan = core.create_plan(args.get("steps"), session_id=str(_kw.get("session_id") or "") or None,
                                layout=str(args.get("layout") or "steps"), title=args.get("title"))
    except core.MonidError as exc:
        return json.dumps({
            "ok": False, "error": exc.message, "code": exc.code,
            "next": "No plan card is available. Fix the step named in the error, or quote the runs one "
                    "at a time with monid_quote.",
        }, ensure_ascii=False)

    try:
        from hermes_cli.plugin_events import broadcast_plugin_event

        broadcast_plugin_event("hermes-monid", "quote.created", {"id": plan["id"]})
    except Exception:
        pass

    quotes = plan["quotes"]
    total = core.plan_total(quotes)
    allowance = core.get_allowance(plan.get("sessionId"))
    covered = bool(allowance and total["max"] is not None and total["max"] <= allowance["remaining"] + 1e-9)
    if covered:
        step = ("This chat's spending allowance covers the whole plan. Tell the user the steps and the "
                "total in a line or two, put the directive alone on its own paragraph, then run the "
                "steps in order right away.")
    else:
        step = ("Tell the user the steps and the total in a line or two, then put the directive alone on "
                "its own paragraph. Run nothing until they say yes in their next message. One yes covers "
                "every step of this plan, once each, for 20 minutes.")
    return json.dumps({
        "ok": True,
        "plan_id": plan["id"],
        "total": total,
        "steps": [{
            "step": index + 1, "label": quote.get("label"), "provider": quote["provider"],
            "endpoint": quote["endpoint"],
            "estimate": {key: quote["estimate"].get(key) for key in ("min", "max", "exact", "basis")},
            "run_command": _command(quote),
            "input_pending": bool(quote.get("inputPending")),
        } for index, quote in enumerate(quotes)],
        "balance": quotes[0].get("balanceAtQuote"),
        "directive": f'::monid-plan{{id="{plan["id"]}"}}',
        "allowance": {"remaining": allowance["remaining"], "covers_this_plan": covered} if allowance else None,
        "next": step,
        "run_note": "After the yes, run each step's run_command in the terminal, one command per call, in "
                    "order. For a step with input_pending, put the value from the earlier step's output "
                    "file into its -i JSON before running it; keep the provider and endpoint as quoted. "
                    "A step that fails does not stop you from reporting the others.",
        "after": "In Hermes Desktop the plan card shows each step's results itself. Do not retype them; "
                 "give a short takeaway.",
    }, ensure_ascii=False)


def register_tools(ctx) -> None:
    ctx.register_tool(name=PLAN_SCHEMA["name"], toolset=TOOLSET, schema=PLAN_SCHEMA, handler=monid_plan,
                      description=PLAN_SCHEMA["description"], emoji="🧾")
    ctx.register_tool(name=QUOTE_SCHEMA["name"], toolset=TOOLSET, schema=QUOTE_SCHEMA, handler=monid_quote,
                      description=QUOTE_SCHEMA["description"], emoji="🧾")
