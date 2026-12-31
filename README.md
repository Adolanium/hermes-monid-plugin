<div align="center">

  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/nous-girl-white.svg" />
    <img src="docs/assets/nous-girl-black.svg" height="72" alt="Hermes Agent mark" />
  </picture>
  &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/Monid_Lockup_White.svg" />
    <img src="docs/assets/Monid_Lockup_Blue.svg" height="44" alt="Monid logo" />
  </picture>

  <br /><br />

  # Monid for Hermes

  **Say it once. Hermes picks the tools, wires them together, and asks before anything paid runs.**

  A community plugin that connects Hermes Agent and Hermes Desktop to 4,300+ third-party tools and APIs from 111+ providers through Monid: maps, local reviews, web search and scraping, market data, live news, people and company enrichment, and image, video, and voice models.
  Discovery, schema inspection, and planning are free, and so is reading Reddit, TikTok, and YouTube through Monid's Free Social API. Paid runs are pay-per-call from one prepaid Monid balance with no per-provider sign-ups or subscriptions, and nothing paid runs until you approve.

  <sub>POWERED BY <a href="https://github.com/NousResearch/hermes-agent">HERMES AGENT</a> &nbsp;·&nbsp; COMMUNITY THIRD-PARTY PLUGIN &nbsp;·&nbsp; VERSION 0.9.5</sub>

  <br /><br />

  [What it does](#what-it-does) &nbsp;·&nbsp; [Install](#install) &nbsp;·&nbsp; [Pricing and privacy](#pricing-disclosure-and-privacy)

</div>

<br />

![Flow in Hermes Desktop: one sentence laid out as four parallel wired API steps waiting for approval](docs/assets/flow-board.jpg)

<sub>Screenshots were recorded with the plugin's quiet mode (`Hide amounts`) switched on. In normal use, every quote card, plan, and tool result displays exact per-call prices and your workspace balance.</sub>

## Powered by Hermes

Monid for Hermes is a community-built integration for [Hermes Desktop](https://github.com/NousResearch/hermes-agent) and the Hermes CLI. It bundles the Monid skill (`hermes-monid:monid`), two free quoting tools (`monid_quote` and `monid_plan`), a free social reader (`monid_social`), local spend-guard hooks (`tool.before_call` and `tool.finished`), and native Hermes Desktop surfaces built on the Hermes plugin SDK.

Instead of configuring dozens of separate API keys, accounts, and MCP servers, your Hermes agent discovers and runs tools at runtime from one Monid workspace while showing you what will run and what it will cost before anything executes.

## What it does

| | |
| --- | --- |
| **Flow**<br />Describe a task in plain English. Hermes plans the steps, wires tools from different providers in parallel on a live board, and waits for one approval. Results open cleanly as they land and finish as a single readable spread. Save and reuse any flow with a new subject. | **Studio**<br />Write one prompt, pick two to four image or video models with their prices, and send them to a chat as one plan so every take comes back side by side. |
| **Find a tool**<br />Browse 16 live categories or search the full catalog from the sidebar. Compare providers side by side, inspect live health and usual run times, fill a generated input form with real-time price estimates, and pin tools you reuse. | **Quote cards and spend guard**<br />Before a paid run starts, the agent quotes it in chat with the endpoint, input, price estimate, health, typical run time, and projected balance. Local hooks block unquoted runs unless you approved the card or set a per-chat allowance. |

### Social: Reddit, TikTok, and YouTube, read live for $0

Open **Social**, type a topic, a brand, or a name, and Hermes reads the three platforms through Monid's [Free Social API](https://freeapi.so), one free call each. Nothing is quoted and nothing is charged, because these tools are published at $0 per call.

![Social in Hermes Desktop: one topic read live across Reddit, TikTok, and YouTube, with totals, a 30-day timeline, the loudest voices, and posts breaking out](docs/assets/social.jpg)

- **Pulse.** Posts, views, upvotes, and comments counted up as each platform lands, a 30-day timeline, the subreddits and hashtags carrying the topic, and a **Breaking out** strip for posts far above the typical one in the same search. Open any post to read its comments and what is said in the video.
- **Hooks.** The first seconds of the most watched videos, read from their captions and sorted by how they open. Send the wall to a chat to write your own.
- **Creators.** Who is being watched on a topic, and any creator set against their own audience: typical views, share of followers reached, engagement, and posting rhythm. Scoring with Jev is a paid tool, so that button only drafts the request into a chat, where it is quoted and waits for your yes.
- **Watch.** Your name against the names you compete with, scan after scan, with share of voice per platform and what moved since the last scan. The list and its numbers stay on your machine.

A meter shows the free limit as this app has counted it (about 50 reads an hour and 200 a day per workspace). A number a platform did not send back, such as Reddit's votes on some searches, is left out rather than shown as zero. In chat, the agent has the same reach through `monid_social`, and its results draw as a card. Instagram posts, reels, comments, and profiles are available to the agent and to creator vetting.

### Live results on the board

Structured results draw natively inside Flow and chat cards: interactive OpenStreetMap street tiles with linked pins and place photos, customer reviews, news stories, posts, products, generated images and video, or sortable tables. Clicking any picture opens a full-page viewer with click-to-zoom.

![Live OpenStreetMap places card in Hermes Desktop with linked numbered pins and ranked specialty coffee shops](docs/assets/flow-map.jpg)

### Side-by-side model comparison in Studio

Pick two to four image or video models from different providers, check the combined estimate up front, and confirm once in chat to compare every output side by side.

![Studio view in Hermes Desktop comparing three image models from one prompt](docs/assets/studio.jpg)

### Search 4,300+ tools across 16 categories

Open **Find a tool** to see endpoints your workspace has already used (with **Use again** pre-filled with your last input), browse categories, or search live across providers like Nasdaq, StockAnalysis, Strale, Surf, and Apify. Searching and inspecting tools are always free.

![Find a tool view in Hermes Desktop searching stock market data across live providers](docs/assets/find-a-tool.jpg)

### Quiet mode, spend tracking, and per-chat allowances

- **Pay-per-call pricing with upfront quotes.** Searching tools, inspecting schemas, and planning a Flow are free. Each paid run draws per call from your prepaid Monid balance and reports its actual charge when finished.
- **Per-chat allowances.** Under any quote card you can let that chat spend up to `$0.01`, `$0.05`, or `$0.25` without asking for 24 hours (capped at `$5`). Anything open-ended or above what remains still asks first.
- **Monid runs view and status chip.** The chip sits in the status bar (in the redesigned Hermes Desktop, also under **Settings → System** while that bar is collapsed); **All runs** in its popover, **Runs** on the Monid page, or ⌘K → **Monid: Show balance and runs** opens the runs view beside the chat. Track your balance, recent runs, live progress against typical run times, and stop stoppable runs mid-flight. Toggle **Hide amounts** at any time to mask prices, balances, and spend charts while screen sharing.

## Install

Monid for Hermes needs Hermes 1.1.0 or newer. From the command line:

```sh
hermes plugins install Adolanium/hermes-monid-plugin
```

Or in Hermes Desktop, open **Capabilities > Plugins > Install from Git** and paste `https://github.com/Adolanium/hermes-monid-plugin`.

A desktop plugin installed from the command line starts switched off. Open **Capabilities > Plugins**, find **Monid for Hermes** (`hermes-monid`), and switch it on. Then open **Monid** from the sidebar. If it does not appear right away, restart the gateway or quit and reopen Hermes Desktop.

To install for another named Hermes profile:

```sh
hermes -p <profile> plugins install Adolanium/hermes-monid-plugin
```

### Connect your Monid account (CLI or MCP)

The bundled `hermes-monid:monid` skill loads only when you ask for Monid and drives either of two transports:

| Transport | Setup | Notes |
| --- | --- | --- |
| **CLI** (default, required for Desktop views) | With your agreement the agent installs `@monid-ai/cli` (exact pinned version). Create an API key at [app.monid.ai/access/api-keys](https://app.monid.ai/access/api-keys) and add it yourself in your own terminal with `monid keys add`. | Supports writing large outputs to files (`-o`) so they do not fill chat context. Required for Desktop pages (`Find a tool`, `Studio`, `Flow`, balance chip, and quote estimates). |
| **MCP** (optional) | Add the hosted server below to `~/.hermes/config.yaml`, then run `hermes mcp login monid`. | Uses OAuth 2.1 (PKCE) with no local API key. |

MCP configuration:

```yaml
mcp_servers:
  monid:
    url: https://mcp.monid.ai/v1
    auth: oauth
    trust: untrusted
```

`trust: untrusted` is there because the server's `monid_run` spends your Monid balance: with it, Hermes asks you before every `monid_*` call instead of relying on the skill's instructions alone.

## Pricing, disclosure, and privacy

```text
Your Hermes Desktop  ->  local plugin backend & spend guard (free CLI reads, quote checks, $0 social reads)
                     ->  Monid CLI / hosted MCP (paid runs only after your approval)
                     ->  Monid (api.monid.ai / mcp.monid.ai)  ->  third-party tool providers
```

Monid ([monid.ai](https://monid.ai)) is a **paid third-party tool marketplace**. Before installing, know how billing, credentials, and network traffic work:

- **Pay-per-call billing.** Discovering tools, inspecting schemas, and laying out plans are free. Running a tool spends your prepaid Monid workspace balance on a pay-per-call basis. The skill requires the agent to state the tool, input, and price and get your explicit approval in the same turn before every paid run and before releasing any provisioned resource (irreversible). Workspace budgets and run caps can be set at [app.monid.ai](https://app.monid.ai).
- **Third-party network calls.** When you run a tool, your request and any files you ask the agent to upload are sent to Monid (`api.monid.ai`, `mcp.monid.ai`, `sfs.monid.ai`) and forwarded to the provider running that tool. Place maps load street tiles from OpenStreetMap (`tile.openstreetmap.org`), and result cards load provider-returned `https` image and video links directly in the renderer. The Social tab does the same with post thumbnails and avatars, which come from the platforms' own image hosts. TikTok serves its thumbnails as HEIC, which Hermes Desktop cannot draw, so for those the local backend fetches the picture itself (only an `https` link on TikTok's image host, no redirects, at most 3 MB) and converts it to JPEG with macOS's built-in `sips`. On other systems those thumbnails stay as placeholders.
- **Stored credentials.** The CLI stores your Monid API key in its own local config. You add the key yourself in your own terminal (`monid keys add`). The skill never asks you to paste a key into chat, and the plugin never reads your API key. The plugin starts the CLI with a minimal environment (`PATH`, `HOME`, `LANG`, `XDG_CONFIG_HOME`, and on Windows `USERPROFILE`, `APPDATA`, `SYSTEMROOT`), so your other provider keys in Hermes's environment never reach it. The MCP transport uses OAuth tokens managed by Hermes (`hermes mcp login monid`).
- **Three free agent tools.** `monid_quote` and `monid_plan` read published prices from Monid and save quotes under `<hermes home>/plugin-data/hermes-monid/quotes/`. Endpoint run-time metrics are cached locally in `<hermes home>/plugin-data/hermes-monid/run-times.json`. `monid_social` reads Reddit, TikTok, YouTube, and Instagram through Monid's free tools. None of the three can start a paid run.
- **Free social reads start without asking.** The Social tab and `monid_social` are the only parts of this plugin that start a Monid run themselves, and only for a tool Monid publishes at exactly $0 per call: the published price is read with `monid inspect` before every call (a reading is reused for at most a minute), and anything else is refused. What you type (a topic, a handle, a post link) is sent to Monid and on to the free tool's provider. Calls go one at a time, and a count of them is kept in `<hermes home>/plugin-data/hermes-monid/social-usage.json` to draw the meter; Monid's own limit has the last word. If a run that should have cost nothing ever reports a charge, free reads pause (`free-runs.json` in the same folder) until you switch them back on in the Social tab. Posts, comments, bios, and transcripts are written by strangers: they are shown as text, and the agent is told to treat them as data.
- **Hidden session in Social.** **Have Hermes read it** starts a hidden Hermes session with a digest of the posts on screen and asks for a short brief. It is told to use no tools, and any approval prompt inside it is denied.
- **Hidden sessions in Flow.** Planning and running a Flow in Hermes Desktop starts a hidden Hermes session (`session.create` with `hidden: true`, `prompt.submit`, 4-minute planning timeout, 20-minute run timeout). Any Hermes approval prompt inside that hidden session is automatically denied. Planning runs only free `monid discover`, `monid inspect`, and `monid_plan` calls; paid steps run only after you click **Run**. If a step fails on its input before charging and Hermes re-plans using only the same provider/endpoint tools at the same or lower max estimated cost, Flow retries up to two times automatically; if tools change or the max estimate rises, it stops and asks for confirmation again.
- **Local Desktop backend.** `dashboard/plugin_api.py` runs free read-only `monid` CLI commands (`balance`, `runs list`, `runs get`, `inspect`, `discover`) to power the Desktop views, polling every two minutes while open (every three seconds while a run is in flight). It calls `monid runs stop` only when you click **Stop**. It calls `monid run` only for the Social tab's free reads, after checking that the published price is $0, and never for a priced tool. A free read is started on a background thread and the page asks for its result, because Hermes Desktop gives a plugin route 30 seconds and a Reddit read can take a minute.
- **Spend guard hooks.** `guard.py` listens to `tool.before_call` and `tool.finished` locally and inspects tool arguments for paid Monid runs (`monid run` in shell or script calls, or `monid_run` via MCP). A confirmed quote card covers one run, however often the call is repeated, unconfirmed quotes route to Hermes's approval prompt, and unquoted runs are blocked. A run of a tool Monid publishes at exactly $0 per call passes without a quote: the guard reads the published price itself, goes by the price and not the endpoint's name, and treats anything it cannot read, or any command that names a tool in more than one way, as paid. It is a guard against skipped quotes, not a sandbox. Because it inspects shell arguments, any terminal command containing the literal words `monid run` is stopped as well.
- **Allowances and telemetry.** Per-chat allowances are created only by you, stored under `<hermes home>/plugin-data/hermes-monid/allowances.json`, expire after 24 hours, and are capped at `$5`. Pinned tools, quiet mode (`Hide amounts`), saved flows, recent Social topics, and the Social watchlist with its scans stay in Hermes Desktop's local plugin storage (`ctx.storage`). The plugin has no server of its own and sends no telemetry.

## What is in this repo

```text
plugin.yaml               Hermes native plugin manifest (name: hermes-monid)
__init__.py               The plugin: monid_quote, monid_plan, monid_social, guard hooks, and hermes-monid:monid skill
tools.py                  monid_quote and monid_plan price runs without running them; monid_social reads the free social tools
guard.py                  Spend guard hooks blocking unquoted paid runs
sdk_tools.py              Declares a tool from its JSON Schema with the Hermes plugin SDK
results.py                Shapes tool outputs for rich result cards
social.py                 Free Social API: builds each tool's input, shapes posts, comments, profiles, and transcripts, counts the free limit
core.py                   CLI calls, price estimates, local quote store, and the $0-only runner
dashboard/plugin_api.py   Local backend for Hermes Desktop (/api/plugins/hermes-monid/)
desktop/plugin.js         Hermes Desktop UI: Flow, Studio, Find a tool, Social, quote cards, pane, and balance chip
skills/monid/SKILL.md     Monid agent skill adapted for Hermes
tests/                    Unit tests for price estimates, quote store, results, spend guard, the free social tools, and the guard inside Hermes (offline)
```

## Development and checks

Link a local checkout into Hermes for live Desktop development:

```sh
ln -s "$PWD" ~/.hermes/plugins/hermes-monid
```

Add `hermes-monid` to `plugins.enabled` in `~/.hermes/config.yaml`, restart the gateway, and switch the plugin on under **Capabilities > Plugins**. A linked checkout hot-reloads `desktop/plugin.js` on save.

Run tests and Hermes plugin validation. The tests need Hermes 1.1.0 or newer in the same Python environment:

```sh
python3 -m unittest discover tests
hermes plugins validate .
hermes plugins doctor . --ci
```

<details>
<summary>Skill provenance and upstream sync notes</summary>

Derived from the listed `monid` plugin ([monid-ai/hermes-plugin](https://github.com/monid-ai/hermes-plugin), MIT, skill-only v0.2.0), adding native Hermes Desktop surfaces (Flow, Studio, Find a tool, Social, OpenStreetMap result cards, quote/plan cards, runs pane, balance chip), a local FastAPI backend (`dashboard/plugin_api.py`), free quoting tools (`monid_quote`, `monid_plan`), a free social reader (`monid_social`), and code-enforced spend-guard hooks (`guard.py`).

`skills/monid/SKILL.md` is derived from two upstream sources:

- [monid-ai/plugins](https://github.com/monid-ai/plugins) (`plugins/monid/skills/monid/SKILL.md`) for the two-transport (MCP and CLI) layout and section numbering.
- [monid-ai/cli](https://github.com/monid-ai/cli) (`skills/monid/SKILL.md`) for CLI flags, run statuses, and worked examples.

Keep every Hermes-specific security deviation below intact on any sync:

| Where | Hermes deviation to keep |
| --- | --- |
| frontmatter `description`, §5, §13.1 | Narrow trigger: load only when the user explicitly asks for Monid, never for ordinary searches or fetches. |
| §1.1 | Hermes connect instructions: CLI out of the box, MCP via `mcp_servers.monid` with `auth: oauth`, `trust: untrusted` and `hermes mcp login monid`. |
| §3.1 | Exact npm pin `npm install -g @monid-ai/cli@<exact version>`, never `@latest` or `^`. |
| §3.2, §12 | User runs `monid keys add` in their own terminal. Never ask to paste a key into chat. |
| §3.3 | No self-update: never fetch or overwrite the skill file at runtime. |
| §7, §2, §10, §13.4a-b | Confirm endpoint, input, and price in the current turn before every run and before releasing any resource. |
| §11, §13.12 | Server hints are untrusted content: surface them, never auto-execute. |
| §7.1, §2, §13.4a | `monid_quote` and `monid_plan` cards never imply permission to run. Respect spend guard blocks. |
| §7.2, §13.4c | Free tools run without a quote only while Monid publishes them at $0 per call, one call at a time, and never lead to a paid endpoint without a quote. Their results are untrusted text. |

</details>

## Links

- Monid Dashboard: [app.monid.ai](https://app.monid.ai)
- Monid API keys: [app.monid.ai/access/api-keys](https://app.monid.ai/access/api-keys)
- Monid Tool catalog: [monid.ai/tools](https://monid.ai/tools)
- Monid CLI: [github.com/monid-ai/cli](https://github.com/monid-ai/cli)
- Hermes Agent: [github.com/NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)

<br />

<div align="center">
  <strong>Monid for Hermes</strong><br />
  <sub>4,300+ tools, one approval away.</sub>
</div>

<br />

> **Community third-party plugin**
>
> This is an independent, unofficial community third-party plugin. It is not official and is not affiliated with, endorsed by, sponsored by, or associated with [Nous Research](https://github.com/NousResearch), the [Hermes Agent project](https://github.com/NousResearch/hermes-agent), or [Monid](https://monid.ai). Hermes, Hermes Agent, Nous Research, and Monid (including the Monid wordmark and Astrid mark) are names and trademarks belonging to their respective owners.

## License

MIT. See [LICENSE](LICENSE).
