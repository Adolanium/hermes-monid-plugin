"""Monid for Hermes — community Monid integration for Hermes Desktop and CLI.

Monid (https://monid.ai) connects your agent to third-party tools and APIs
(web search and scraping, people and company data, social media, media
generation, email and phone) through one integration. The agent discovers,
compares and runs tools at runtime, paid per call from one Monid balance.
Discovery and inspection are free; a run spends the user's balance, and the
skill requires the user's confirmation of the price before each paid run. The
one exception is the set of tools Monid publishes at $0 per call (its free
social tools), which run without a quote because there is nothing to spend.

The skill registers as ``hermes-monid:monid`` and is loaded explicitly with
``skill_view("hermes-monid:monid")``. It drives either the ``monid`` CLI (works
with the built-in terminal tool, no Hermes configuration needed) or the
hosted Monid MCP server (``mcp_servers.monid`` with ``auth: oauth`` and ``trust: untrusted``).

The plugin adds three free tools. ``monid_quote`` and ``monid_plan`` price
runs from each endpoint's published price and exact input. ``monid_social``
reads Reddit, TikTok, YouTube and Instagram through the $0 tools. In Hermes
Desktop the quotes render as cards the user confirms with a click
(``desktop/plugin.js``), alongside Flow, Studio, Find a tool, Social, a pane of
recent runs, and a balance chip in the status bar. Those surfaces read through
``dashboard/plugin_api.py``. Nothing in this plugin starts a paid run: the only
runs it starts itself are the free social reads, and each one is refused unless
Monid reports its price as exactly $0 per call at that moment (``core.run_free``).

A ``tool.before_call`` hook (``guard.py``) enforces the confirmation: a tool call
that would start a paid Monid run is blocked, or sent to Hermes's approval
prompt, unless its quote was confirmed.
"""

from hermes_sdk import Plugin, SetupContext

from . import core
from .guard import declare_guard
from .tools import declare_tools, use_events

plugin = Plugin()
# monid_quote and monid_plan price a run and never start one; monid_social starts only $0 runs (see tools.py).
declare_tools(plugin)
# The spend guard: a paid run without a confirmed quote does not start (see guard.py).
declare_guard(plugin)
plugin.skill(
    "monid",
    "skills/monid/SKILL.md",
    description=(
        "Monid connects the agent to third-party tools and APIs "
        "(search, scraping, people/company data, social media, media "
        "generation) paid per call from the user's Monid balance, plus a "
        "set of free social tools. Load only when the user explicitly asks "
        "to use Monid."
    ),
)


@plugin.setup
def _setup(ctx: SetupContext) -> None:
    core.use_data_dir(lambda: ctx.services.data_dir)
    use_events(ctx.services.events.emit)
