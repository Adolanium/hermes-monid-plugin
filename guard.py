"""The spend guard: no Monid run starts without the person's yes for that run.

The skill tells the agent to confirm the price first, but a skill is advice a model can skip, and
another Monid skill on the machine may not say it at all. This is the rule in code. It is a
``tool.before_call`` hook that looks at every tool call and acts only on one that would start a paid
Monid run (``monid run`` in a shell or script, or the ``monid_run`` MCP tool):

- a quote for that endpoint was confirmed on its card in the last ten minutes: the run goes ahead,
  once;
- the person gave this chat an allowance and the quoted run's worst case fits in what is left: the
  run goes ahead, and the amount comes off the allowance;
- a quote exists but nobody clicked it (a typed yes, or a surface with no card): the call goes to
  Hermes's own approval prompt, which works everywhere;
- no quote: the call is blocked, and the message tells the agent to quote first.

It is a guard against a skipped step, not a sandbox: a command built to hide what it runs is out of
scope. It reads only the tools that can start a process; a search or a message that merely contains
the words `monid run` is not a run. Free calls (discover, inspect, balance, runs, the sfs file store) are never touched.

A run of a tool Monid publishes at $0 per call (its free social and search tools) needs no quote:
there is nothing to confirm. That is decided by the price Monid reports for the endpoint at that
moment, never by the endpoint's name, and anything short of a clear "$0 per call" is treated as
paid.

Hermes blocks a tool whose hook raises, so nothing in here may raise on an ordinary call.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from pathlib import Path

from hermes_sdk import Plugin, tool
from hermes_sdk.hooks import RequestApproval, ToolBlock

from . import core

CONFIRM_WINDOW = 10 * 60   # how long a click on Run stays good for
PLAN_WINDOW = 20 * 60      # a plan runs its steps one after another, so its yes lasts longer
RELEASE_WINDOW = 3 * 60    # a run that never started gives its confirmation back within this
FREE_PROVIDERS = {"sfs"}   # the workspace file store: signing an upload or a download is free
FREE_TIER_PROVIDERS = {"sft"}   # Monid's own free tools; their price is still read before a pass

# `monid run`, `npx @monid-ai/cli run`, the CLI's own script run through node
# (`node .../@monid-ai/cli/dist/index.js run`), and the argv form scripts use: ["monid", "run", ...].
# `monid runs get` is a free read and must not match.
_RUN = re.compile(
    r"""(?<![\w.@-])monid(?:\.cmd|\.exe)?["']?\s*(?:,\s*)?["']?run(?![\w-])"""
    r"""|@monid-ai/cli(?:@[\w.\-]+)?(?:/[\w./\-]*)?["']?\s*(?:,\s*)?["']?run(?![\w-])""")
_PROVIDER = re.compile(r"""(?:(?<![\w-])-p|--provider)["']?[\s,=]+["']?([A-Za-z0-9][A-Za-z0-9._-]*)""")
_ENDPOINT = re.compile(r"""(?:(?<![\w-])-e|--endpoint)["']?[\s,=]+["']?(/[^\s"',;|&)]*)""")
_RUN_ID = re.compile(r"\b[0-9A-HJKMNP-TV-Z]{26}\b")
# The parts of a run's input, as `monid run` takes them: the body (-i, or -f for a file), --query
# and --path, each a JSON object. The separator also allows the argv form: "-i", '{...}'.
_SEP = r"""["']?(?:\s*,\s*|\s+|=)"""
_INPUT_FLAGS = {
    "body": re.compile(r"(?<![\w-])(?:-i|--input)(?![\w-])" + _SEP),
    "file": re.compile(r"(?<![\w-])(?:-f|--input-file)(?![\w-])" + _SEP),
    "queryParams": re.compile(r"(?<![\w-])--query(?![\w-])" + _SEP),
    "pathParams": re.compile(r"(?<![\w-])--path(?![\w-])" + _SEP),
}
INPUT_FILE_MAX = 1_000_000


def _strings(value, out: list[str], budget: list[int]) -> None:
    if budget[0] <= 0:
        return
    if isinstance(value, str):
        out.append(value[: budget[0]])
        budget[0] -= len(value)
    elif isinstance(value, dict):
        for item in value.values():
            _strings(item, out, budget)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _strings(item, out, budget)


# The tools that can start a process. Only these are read for a `monid run` command.
_EXEC_TOOLS = {"terminal", "execute_code"}
_EXEC_HINTS = ("terminal", "shell", "bash", "exec_command", "run_command")


def _command_part(segment: str) -> str:
    """The run's own words: up to the first unquoted ``;``, ``|`` or ``&``, so a flag on the next
    command is not read as part of this run."""
    quote = None
    index = 0
    while index < len(segment):
        char = segment[index]
        if quote:
            if char == "\\" and quote == '"':
                index += 1
            elif char == quote:
                quote = None
        elif char in "'\"":
            quote = char
        elif char in ";|&":
            return segment[:index]
        index += 1
    return segment


def _word(text: str) -> str | None:
    """One shell or argv word at the start of ``text``: quoted (single quotes literal, double quotes
    with backslash escapes, as in a shell or a Python string) or bare. None when a quote never ends."""
    if not text:
        return None
    quote = text[0]
    if quote not in "'\"":
        bare = re.match(r"[^\s;|&)\]]+", text)
        return bare.group(0) if bare else None
    out = []
    index = 1
    while index < len(text):
        char = text[index]
        if char == "\\" and quote == '"' and index + 1 < len(text):
            out.append(text[index + 1])
            index += 2
            continue
        if char == quote:
            return "".join(out)
        out.append(char)
        index += 1
    return None


def _flag_value(segment: str, flag: re.Pattern) -> tuple[bool, str | None]:
    """(given, value) for the last time ``flag`` appears, as the CLI keeps the last one."""
    hits = list(flag.finditer(segment))
    if not hits:
        return False, None
    return True, _word(segment[hits[-1].end():])


def _json_object(text: str | None):
    try:
        value = json.loads(text) if text is not None else None
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _read_input_file(name: str, workdir) -> str | None:
    path = Path(os.path.expanduser(name))
    if not path.is_absolute():
        base = workdir if isinstance(workdir, str) and workdir else os.getcwd()
        path = Path(os.path.expanduser(base)) / path
    try:
        if path.stat().st_size > INPUT_FILE_MAX:
            return None
        return path.read_text(encoding="utf-8")
    except (OSError, ValueError):
        return None


def _shell_input(segment: str, workdir) -> dict | None:
    """The input a shell `monid run` sends, in the shape a quote keeps, or None when it cannot be
    read from the command (not JSON, built at run time, or a file that cannot be read now)."""
    segment = _command_part(segment)
    parts = {}
    given, body = _flag_value(segment, _INPUT_FLAGS["body"])
    if not given:
        given, name = _flag_value(segment, _INPUT_FLAGS["file"])
        body = _read_input_file(name, workdir) if given and name else None
    if given:
        parts["body"] = _json_object(body)
        if parts["body"] is None:
            return None
    for key in ("queryParams", "pathParams"):
        given, raw = _flag_value(segment, _INPUT_FLAGS[key])
        if given:
            parts[key] = _json_object(raw)
            if parts[key] is None:
                return None
    return core.clean_input(parts)


def _runs_commands(name: str) -> bool:
    lowered = name.lower()
    return lowered in _EXEC_TOOLS or (not lowered.startswith("browser") and any(h in lowered for h in _EXEC_HINTS))


def published_free(provider, endpoint) -> bool:
    """Whether Monid publishes this endpoint at $0 per call right now.

    Only asked for the tools Monid offers as free (its ``sft`` provider and ``/free/`` paths), so
    an ordinary paid run is not held up by a lookup. No CLI, no answer, or any price at all is a
    "no", and the run needs a quote like any other. Never raises: a hook that raises blocks."""
    try:
        if not provider or not endpoint:
            return False
        if provider not in FREE_TIER_PROVIDERS and not str(endpoint).startswith("/free/"):
            return False
        return core.is_free(core.inspect(str(provider), str(endpoint)).get("price"))
    except Exception:
        return False


_ANY_PROVIDER = re.compile(r"(?<![\w-])-p|--provider")
_ANY_ENDPOINT = re.compile(r"(?<![\w-])-e|--endpoint")
_SINGLE_QUOTED = re.compile(r"'[^']*'")


def _named_once(segment: str) -> bool:
    """One provider and one endpoint in the run's own words, written out plainly.

    The CLI keeps the last of a repeated flag, so a run that names two is not waved through on the
    first. That counts every way of writing the flag, the attached `-papify` included, and a name
    the shell would fill in (`$tool`, a backtick) is not a name this can vouch for. Anything
    unclear is simply not a free pass: the run then needs a quote like any other."""
    words = _command_part(segment)
    if len(_ANY_PROVIDER.findall(words)) != 1 or len(_ANY_ENDPOINT.findall(words)) != 1:
        return False
    if len(_PROVIDER.findall(words)) != 1 or len(_ENDPOINT.findall(words)) != 1:
        return False
    return not re.search(r"[$`]", _SINGLE_QUOTED.sub("", words))


def find_run(tool_name: str, args) -> dict | None:
    """The paid run this tool call would start, or None. ``provider``/``endpoint`` are None when
    the call does not spell them out."""
    name = str(tool_name or "")
    if name.endswith("monid_run"):
        args = args if isinstance(args, dict) else {}
        provider = str(args.get("provider") or "") or None
        endpoint = str(args.get("endpoint") or "") or None
        if provider in FREE_PROVIDERS or published_free(provider, endpoint):
            return None
        return {"provider": provider, "endpoint": endpoint, "count": 1,
                "input": core.clean_input(args.get("input"))}
    if not _runs_commands(name):
        # Anything else only carries text: a search, a note, a message. Words in it start nothing.
        return None

    parts: list[str] = []
    _strings(args, parts, [200_000])
    blob = "\n".join(parts)
    if "monid" not in blob:
        return None
    hits = list(_RUN.finditer(blob))
    if not hits:
        return None
    runs = []
    for index, hit in enumerate(hits):
        end = hits[index + 1].start() if index + 1 < len(hits) else len(blob)
        segment = blob[hit.end():end]
        provider = _PROVIDER.search(segment)
        endpoint = _ENDPOINT.search(segment)
        runs.append((provider.group(1) if provider else None, endpoint.group(1) if endpoint else None, segment))
    paid = [run for run in runs if run[0] not in FREE_PROVIDERS
            and not (_named_once(run[2]) and published_free(run[0], run[1]))]
    if not paid:
        return None
    workdir = args.get("workdir") if isinstance(args, dict) else None
    return {"provider": paid[0][0], "endpoint": paid[0][1], "count": len(paid),
            "input": _shell_input(paid[0][2], workdir)}


def _quotes() -> list[dict]:
    found = []
    for path in core._home().glob("q_*.json"):
        try:
            found.append(json.loads(path.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            continue
    return found


def _same_session(quote: dict, session_id: str) -> bool:
    theirs = quote.get("sessionId")
    return not theirs or not session_id or theirs == session_id


def _price(quote: dict) -> str:
    est = quote.get("estimate") or {}
    low, high = est.get("min"), est.get("max")
    if isinstance(high, (int, float)) and (est.get("exact") or low == high):
        return core._money(high)
    if isinstance(high, (int, float)):
        return f"up to {core._money(high)}"
    if isinstance(low, (int, float)):
        return f"from {core._money(low)}"
    return "an open-ended amount"


def _call(ids: dict) -> str | None:
    """Which tool call this is, or None for one without an id, as a script's calls are."""
    call = ids.get("tool_call_id")
    return f"{ids.get('turn_id') or ''}/{call}" if call else None


def _use(quote: dict, via: str, call: str | None) -> None:
    stored = core.load_quote(quote["id"]) or quote
    stored["usedAt"] = time.time()
    stored["usedVia"] = via
    stored["usedBy"] = call
    core._write(core._quote_file(quote["id"]), stored)


def _covered(quote: dict, call: str | None) -> bool:
    """Let a quoted run through on the chat's allowance: only when the most it can cost is known
    and fits in what is left. The worst case is set aside now and swapped for the real charge
    once the run has finished (core.settle_quotes)."""
    session = quote.get("sessionId")
    most = core.worst_case(quote)
    allowance = core.get_allowance(session)
    if not session or most is None or not allowance or most > allowance["remaining"] + 1e-9:
        return False
    core.charge_allowance(session, most, runs=1)
    stored = core.load_quote(quote["id"]) or quote
    stored.update({"usedAt": time.time(), "usedVia": "allowance", "usedBy": call, "state": "confirmed",
                   "decidedAt": time.time(), "reserved": most})
    core._write(core._quote_file(quote["id"]), stored)
    return True


def _block(message: str) -> dict:
    return {"action": "block", "message": message}


_QUOTE_FIRST = (
    "Blocked by the Monid spend guard: this would start a paid run that the user has not confirmed. "
    "Call monid_quote with this provider, endpoint and input, show its directive on its own "
    "paragraph, and stop. Run it only after the user says yes."
)


def decide(tool_name: str, args, session_id: str = "", call: str | None = None) -> dict | None:
    run = find_run(tool_name, args)
    if run is None:
        return None
    if run["count"] > 1:
        return _block("Blocked by the Monid spend guard: start one paid Monid run per command, each "
                      "with its own confirmed quote.")
    if not run["provider"] or not run["endpoint"]:
        return _block("Blocked by the Monid spend guard: write the provider and endpoint out in the "
                      "command (-p <provider> -e <endpoint>) so the run can be matched to its quote. "
                      "If there is no quote yet, call monid_quote first.")
    if run["input"] is None:
        return _block("Blocked by the Monid spend guard: the run's input could not be read from the "
                      "command, so it cannot be matched to its quote. Write it out as JSON in the command "
                      "(-i '<body>', --query '<json>', --path '<json>'), or pass -f with a JSON file that "
                      "already exists. If there is no quote yet, call monid_quote first.")

    now = time.time()
    mine = [q for q in _quotes()
            if q.get("provider") == run["provider"] and q.get("endpoint") == run["endpoint"]
            and _same_session(q, session_id)]
    mine.sort(key=lambda q: float(q.get("decidedAt") or q.get("createdAt") or 0), reverse=True)
    # The run has to send the input that was quoted, through the MCP tool or the shell alike, so a
    # confirmed card cannot be spent on a larger run. A plan step whose input comes from an earlier
    # step was quoted before that input existed. A step quoted with this exact input goes first, so
    # it is not spent on a pending one.
    same = [q for q in mine if not q.get("inputPending") and (q.get("input") or {}) == run["input"]]
    pending = [q for q in mine if q.get("inputPending")]
    mine = ([q for q in same if not q.get("usedAt")] + pending + [q for q in same if q.get("usedAt")]
            or [dict(q, _input_differs=True) for q in mine])

    fresh = [q for q in mine if not q.get("usedAt") and q.get("state") != "dismissed"]
    for quote in fresh:
        if quote.get("_input_differs"):
            return _block("Blocked by the Monid spend guard: this input is not the one that was quoted. "
                          "Call monid_quote for the input you are about to send, and ask again.")
        window = PLAN_WINDOW if quote.get("planId") else CONFIRM_WINDOW
        if quote.get("state") == "confirmed" and now - float(quote.get("decidedAt") or 0) <= window:
            _use(quote, "card", call)
            return None
    for quote in fresh:
        if quote.get("state") == "open" and now - float(quote.get("createdAt") or 0) <= core.QUOTE_TTL_SECONDS:
            if _covered(quote, call):
                return None
            _use(quote, "approval", call)
            return {"action": "approve",
                    "message": f"Monid run: {quote.get('providerName') or run['provider']} {run['endpoint']}, "
                               f"{_price(quote)} ({(quote.get('estimate') or {}).get('basis') or 'price from Monid'}).",
                    "rule_key": f"monid:run:{quote['id']}"}

    if any(q.get("state") == "dismissed" for q in mine[:1]):
        return _block("Blocked by the Monid spend guard: the user cancelled this run. Do not run it "
                      "unless they ask again; then quote it again with monid_quote.")
    if any(q.get("usedAt") for q in mine):
        return _block("Blocked by the Monid spend guard: that confirmation already covered one run. "
                      "For another run, call monid_quote again and wait for the user's yes.")
    if mine:
        return _block("Blocked by the Monid spend guard: the quote for this run is too old. Call "
                      "monid_quote again and wait for the user's yes.")
    return _block(_QUOTE_FIRST)


_deciding = threading.Lock()   # two calls at the same moment must not both find the same quote unused


def pre_tool_call(tool_name: str = "", args=None, task_id: str = "", **kwargs):
    try:
        run = find_run(tool_name, args)
    except Exception:
        return None  # never stand in the way of a call that is not ours
    if run is None:
        return None
    try:
        with _deciding:
            return decide(tool_name, args, str(kwargs.get("session_id") or ""), _call(kwargs))
    except Exception as exc:
        # A paid run we could not check does not go through.
        return _block(f"Blocked by the Monid spend guard: the quote for this run could not be checked ({exc}). "
                      "Call monid_quote again and wait for the user's yes.")


def post_tool_call(tool_name: str = "", args=None, result=None, **kwargs):
    """A run that never started hands its confirmation back, so a typo does not cost a second click.
    Only the call that used a confirmation can hand it back: a repeated call that was refused must not
    free the one the first run was paid with."""
    try:
        run = find_run(tool_name, args)
        if run is None or not run["provider"] or not run["endpoint"]:
            return None
        text = result if isinstance(result, str) else json.dumps(result, default=str)
        if _RUN_ID.search(text):
            return None  # a run id came back: the run exists
        failed = False
        try:
            data = json.loads(text) if isinstance(result, str) else result
            if isinstance(data, dict):
                code = data.get("exit_code", data.get("returncode"))
                failed = (isinstance(code, int) and code != 0) or bool(data.get("error"))
        except ValueError:
            failed = False
        if not failed:
            return None
        call = _call(kwargs)
        if call is None and kwargs.get("status") == "blocked":
            return None
        now = time.time()
        for quote in _quotes():
            if (quote.get("provider") == run["provider"] and quote.get("endpoint") == run["endpoint"]
                    and quote.get("usedAt") and now - float(quote["usedAt"]) <= RELEASE_WINDOW
                    and quote.get("usedBy") == call and not quote.get("runId")):
                stored = core.load_quote(quote["id"]) or quote
                if stored.get("usedVia") == "allowance" and stored.get("sessionId"):
                    # Nothing ran, so the amount set aside goes back and the quote is open again.
                    core.charge_allowance(stored["sessionId"], -float(stored.get("reserved") or 0), runs=-1)
                    stored["state"] = "open"
                    stored.pop("decidedAt", None)
                    stored.pop("reserved", None)
                stored.pop("usedAt", None)
                stored.pop("usedVia", None)
                stored.pop("usedBy", None)
                core._write(core._quote_file(quote["id"]), stored)
                break
    except Exception:
        pass
    return None


def declare_guard(plugin: Plugin) -> None:
    """Hand both hooks to the functions above. An id Hermes does not have arrives as ``None``."""

    @plugin.on(tool.before_call)
    def before(_ctx, event):
        answer = pre_tool_call(event.tool_name, event.args, session_id=event.session_id,
                               turn_id=event.turn_id, tool_call_id=event.tool_call_id)
        if answer is None:
            return None
        if answer["action"] == "approve":
            return RequestApproval(answer["message"], rule_key=answer["rule_key"])
        return ToolBlock(answer["message"])

    @plugin.on(tool.finished)
    def after(_ctx, event):
        post_tool_call(event.tool_name, event.args, event.result, status=event.status,
                       turn_id=event.turn_id, tool_call_id=event.tool_call_id)
