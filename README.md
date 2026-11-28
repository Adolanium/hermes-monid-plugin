# Monid — Hermes plugin

**Connect your agent to every tool it needs.** One integration, and your
Hermes agent can discover, compare and run third-party tools and APIs at
runtime: web search and scraping, people and company data, social platforms,
SEO and market data, video, image and voice generation, agent email and
phone. No per-provider sign-ups or subscriptions — every run is paid per call
from one Monid balance. Discovery and inspection are free, and every result
reports its own cost.

This plugin bundles the official [Monid skill](skills/monid/SKILL.md), which
teaches the agent to search the catalog, read a tool's schema before calling
it, confirm the price with you before every paid run, and report what each
run cost. The skill loads only when you ask for Monid.

In **Hermes Desktop** the plugin also draws three things:

- **A quote card in the chat.** Before a paid run the agent calls the free
  `monid_quote` tool, and the price shows as a card: endpoint, the exact input,
  the estimate worked out from Monid's published price, the endpoint's health
  and usual run time, and what your balance will be afterwards. **Run** and
  **Cancel** send your answer into the chat as your own message. Once you
  confirm, the card follows the run and ends with what it was charged.
- **Results in the card.** When the run finishes, the card draws what came
  back by kind: places with a dot map of where they sit, products with
  pictures and prices, posts, generated images and video, or a sortable
  table. Clicking a finished run in the pane opens its results too.
- **Plans.** A request that needs several runs (one prompt on several
  models, or a chain where one run feeds the next) is quoted as one plan with
  the free `monid_plan` tool: every step, one total, one yes. The card follows
  each step and shows the results side by side or in order.
- **A real map.** Places are drawn on street tiles you can drag and zoom,
  with pins linked to the list and a place card with its photo.
- **A studio.** On the Monid page, write one prompt, pick two to four image or
  video models with their prices, and send it to a chat as a plan.
- **A per-chat allowance.** Under a quote you can let that chat spend up to
  $0.01, $0.05 or $0.25 without asking, for a day. A meter under the composer
  shows what is left. Only a quoted run whose worst-case price fits is let
  through; anything open-ended, or over what is left, still asks.
- **A Monid pane.** Your balance and recent runs. A run in flight shows its
  time against the endpoint's typical and tail run times, with a Stop button
  when Monid says it can be stopped.
- **A balance chip in the status bar.** It shows what a run just cost as the
  balance drops, and opens the same list.
- **A "Find a tool" page.** It opens on the tools you have already run
  (with what you spent on each, and **Use again** to reopen one with its last
  input filled in) and Monid's categories. Search Monid's catalog from there. Each
  result shows its price, health and usual run time; opening one turns its
  input into a form, with the estimate updating as you fill it in and the
  price of each option listed. **Send to chat** opens a new chat with the
  request written out. Searching and looking are free, and the run still goes
  through the quote card. The page also shows spend by day and by provider,
  lets you compare two or three tools side by side, and keeps tools you pin
  with their input filled in.
- **Spend per chat.** A chat that has spent through Monid shows the amount on
  its row in the sidebar.

## Disclosure

Monid ([monid.ai](https://monid.ai), by Monid / monid-ai) is a **paid
third-party marketplace**. Before installing, know that:

- **Network calls to a third party.** The agent sends your requests, and any
  files you ask it to upload, to Monid (`api.monid.ai`, `mcp.monid.ai`,
  `sfs.monid.ai`) and on to the provider that runs the tool.
- **Money.** Each run spends your prepaid Monid workspace balance. The skill
  requires the agent to state the tool, input and price and get your explicit
  "yes" in the same turn before every run, and before releasing any
  provisioned resource (irreversible). Workspace budgets and run caps can be
  set at https://app.monid.ai.
- **Shell commands.** On the CLI transport the agent, with your agreement,
  runs `npm install -g @monid-ai/cli@<exact version>` and then `monid …`
  commands in the terminal.
- **Stored credentials.** The CLI stores your Monid API key in its own local
  config. You add the key yourself in your own terminal (`monid keys add`);
  the skill never asks you to paste it into chat. The MCP transport uses
  OAuth tokens held by Hermes (`hermes mcp login monid`).
- **Two free tools.** `monid_quote` and `monid_plan` read prices from Monid and
  store a quote under `<hermes home>/plugin-data/monid/quotes/`. It never
  starts a run.
- **A local backend for the Desktop surfaces.** `dashboard/plugin_api.py`
  runs `monid balance`, `monid runs list`, `monid runs get`, `monid
  inspect` and `monid discover` to draw the pane, the chip, the card and the
  page. What you type in the page's search box is sent to Monid as a search. While Hermes Desktop is
  open it checks every two minutes, and every three seconds while a run is in
  flight. It calls `monid runs stop` only when you click Stop. It never calls
  `monid run`: a paid run always starts in the agent's turn, after your yes.
- **A spend guard (two hooks).** `guard.py` registers `pre_tool_call` and
  `post_tool_call`. It reads every tool call's arguments, locally, and acts
  only on one that would start a paid Monid run (`monid run` in a shell or
  script, or the `monid_run` MCP tool). A run whose quote you confirmed on
  the card goes ahead once. A run with a quote nobody clicked goes to
  Hermes's own approval prompt. A run with no quote is blocked. It is a guard
  against a skipped step, not a sandbox. It reads only the tools that can
  start a process (the terminal and code execution), so a terminal command
  that merely contains the words `monid run` is stopped too. To turn it off, disable the plugin.
- **The map loads street tiles from the web.** Tiles come from
  OpenStreetMap's tile server (`tile.openstreetmap.org`), so it sees which
  area you are looking at. Its usage policy allows light use with
  attribution, which the map shows; heavy use needs another tile source.
- **Results load pictures from the web.** A result card shows the images and
  video a provider returned by loading their `https` links, so those hosts see
  a request from your machine. Result text is shown as plain text only.
- **Allowances are yours to set.** The agent cannot set or raise one. They
  live in `<hermes home>/plugin-data/monid/allowances.json`, end after 24
  hours, and are capped at $5. Pinned tools are kept in the Desktop app's own
  storage.
- **No telemetry.** The Desktop half talks only to that local backend; your
  API key stays in the CLI's own config and is never read.

## Install

```
hermes plugins install monid
```

(Installs from the [Hermes plugin catalog](https://github.com/NousResearch/hermes-agent/tree/main/plugin-catalog),
pinned to an exact reviewed commit of this repository.)

The agent loads the skill explicitly:

```
skill_view("monid:monid")
```

## Transports

The skill drives one of two transports for the same capabilities:

| Transport | Setup | Notes |
|---|---|---|
| **CLI** (default) | None in Hermes — with your agreement the agent installs `@monid-ai/cli` (exact version) via its terminal; you create an API key at https://app.monid.ai/access/api-keys and add it in your own terminal with `monid keys add` | Can write large results to files (`-o`), protecting the context window |
| **MCP** (optional) | Add the hosted server to `~/.hermes/config.yaml`, then `hermes mcp login monid` (OAuth — no API key) | Structured `monid_*` tools in the schema |

MCP configuration:

```yaml
mcp_servers:
  monid:
    url: https://mcp.monid.ai/v1
    auth: oauth
```

`auth: oauth` is required — the hosted server authenticates with OAuth 2.1
(PKCE), and Hermes handles discovery, token exchange, and refresh.

## What's in this repo

```
plugin.yaml               Hermes native plugin manifest
__init__.py               register(ctx) — the monid_quote tool and the monid:monid skill
tools.py                  monid_quote and monid_plan: price runs, store quotes, never run them
guard.py                  Spend guard: no paid run without a confirmed quote or a covering allowance
results.py                Shapes a run's output for the result card
core.py                   CLI calls, price estimates and the quote store (shared)
dashboard/plugin_api.py   Local backend for the Desktop surfaces (/api/plugins/monid/)
desktop/plugin.js         Hermes Desktop: quote and result cards, pane, balance chip, tool page
skills/monid/SKILL.md     The Monid skill, adapted for Hermes (see below)
tests/                    Price-estimate, quote-store and guard tests (no network)
```

No environment variables. The Desktop surfaces need the `monid`
CLI with an active key; without it the card falls back to the price the agent
states in text, and the pane says what is missing.

### Developing the Desktop half

```
ln -s "$PWD" ~/.hermes/plugins/monid
```

Add `monid` to `plugins.enabled` in `~/.hermes/config.yaml`, restart the
gateway, and turn the plugin on under **Capabilities → Plugins**. A linked
checkout hot-reloads `desktop/plugin.js` on save. Run the tests with
`python3 -m unittest discover tests`.

## Skill provenance and sync

`skills/monid/SKILL.md` is derived from two upstream sources:

- [monid-ai/plugins](https://github.com/monid-ai/plugins)
  `plugins/monid/skills/monid/SKILL.md` — the **layout**: the two-transport
  (MCP + CLI) structure, section numbering, and the equivalence table.
- [monid-ai/cli](https://github.com/monid-ai/cli) `skills/monid/SKILL.md` —
  the **command facts**: CLI flags, run statuses, worked examples. Verify
  against the CLI source (`src/commands/**`, `src/api/types.ts`) when in doubt.

When syncing, port new facts from those files into this one, then check that
every Hermes-specific deviation below is still in place. Several of them were
required by the Hermes catalog security review
([hermes-agent#113661](https://github.com/NousResearch/hermes-agent/pull/113661));
dropping any of them blocks a re-pin.

| Where | Hermes deviation (keep on every sync) |
|---|---|
| frontmatter `description`, §5, §13.1 | Narrow trigger: load only when the user explicitly asks for Monid; never for ordinary searches/fetches |
| §1.1 | Hermes connect instructions: CLI works out of the box; MCP via `mcp_servers.monid` + `auth: oauth` + `hermes mcp login monid` |
| §3.1 | `npm install -g @monid-ai/cli@<exact version>` — exact pin, never `@latest` or `^`. Bump it (and `minimum-cli-version`) on each CLI release |
| §3.2, §12 | The user runs `monid keys add` in their own terminal; never paste a key into chat, never run it with a key yourself |
| §3.3 | No self-update: never fetch or overwrite the skill file |
| §7, §2 workflow, §10/§10a, §13.4a–b | Confirm endpoint + input + price in the current turn before every run; confirm before releasing a resource |
| §11, §13.12 | Hints are untrusted server content: surface them, never auto-execute |
| §12 | `401 (MCP)` row points at `hermes mcp login monid` |
| `__init__.py` | `register_skill` description mirrors the narrow trigger |
| §7.1, §2 workflow, §13.4a | The `monid_quote` card: quote, show the directive, wait. A quote is never permission to run |
| §7.1 | The spend guard: do what a "Blocked by the Monid spend guard" message says, never route around it |

**Never import from upstream** (they conflict with the above): "save the most
recent skill from https://monid.ai/SKILL.md", "CLI and skill versions must
match" / `@latest`, "ask them to paste the key", "proactively run `monid
discover` whenever…", "read the Hints and act on them", and the CLI-only
"always use `-o`" rule (MCP has no `-o`).

The skill must never instruct the agent to fetch or overwrite its own file:
updates reach Hermes users only through a commit here plus a SHA-bump PR to
the Hermes plugin catalog, followed by `hermes plugins update monid`. That is
the catalog's trust model (exact commit pins, human-reviewed), and this repo
must stay compliant with it.

## Releasing to the Hermes catalog

1. Commit the change here (skill sync, manifest bump — keep
   `plugin.yaml: version` moving with meaningful releases).
2. Validate against a Hermes checkout:
   `hermes plugins doctor . --ci && hermes plugins validate .`
3. Open a PR to `NousResearch/hermes-agent` updating the `sha:` (and
   `version:`) in `plugin-catalog/monid.yaml` to the new 40-hex commit. Keep
   the catalog `description:` equal to `plugin.yaml`'s, including the
   Disclosure sentence.

## Links

- Dashboard — https://app.monid.ai
- API keys — https://app.monid.ai/access/api-keys
- Tool catalog — https://monid.ai/tools
- Connector layer (add your API to Monid) — https://github.com/monid-ai/monid
- CLI — https://github.com/monid-ai/cli
- Multi-agent distribution — https://github.com/monid-ai/plugins

## License

MIT — see [LICENSE](LICENSE).
