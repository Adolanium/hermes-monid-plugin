"""Monid plugin — bundles the official Monid skill.

Monid (https://monid.ai) connects your agent to third-party tools and APIs
(web search and scraping, people and company data, social media, media
generation, email and phone) through one integration. The agent discovers,
compares and runs tools at runtime, paid per call from one Monid balance.
Discovery and inspection are free; every run spends the user's balance, and
the skill requires the user's confirmation of the price before each run.

The skill registers as ``monid:monid`` and is loaded explicitly with
``skill_view("monid:monid")``. It drives either the ``monid`` CLI (works
with the built-in terminal tool, no Hermes configuration needed) or the
hosted Monid MCP server (``mcp_servers.monid`` with ``auth: oauth``).

The plugin also adds one free tool, ``monid_quote``, which prices a run from the
endpoint's published price and the exact input. In Hermes Desktop that quote
shows as a card the user confirms with a click (``desktop/plugin.js``), next to
a pane of recent runs and a balance chip in the status bar. Those surfaces read
through ``dashboard/plugin_api.py``; nothing in this plugin starts a paid run.

A ``pre_tool_call`` hook (``guard.py``) enforces the confirmation: a tool call
that would start a paid Monid run is blocked, or sent to Hermes's approval
prompt, unless its quote was confirmed.
"""

from pathlib import Path

_SKILL_MD = Path(__file__).parent / "skills" / "monid" / "SKILL.md"


def register(ctx):
    from .tools import register_tools

    from .guard import register_guard

    # monid_quote: free, prices a run and never starts one (see tools.py).
    register_tools(ctx)
    # The spend guard: a paid run without a confirmed quote does not start (see guard.py).
    register_guard(ctx)
    ctx.register_skill(
        "monid",
        _SKILL_MD,
        description=(
            "Monid connects the agent to third-party tools and APIs "
            "(search, scraping, people/company data, social media, media "
            "generation) paid per call from the user's Monid balance. "
            "Load only when the user explicitly asks to use Monid."
        ),
    )
