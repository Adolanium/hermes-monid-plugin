"""The spend guard. Nothing here calls Monid."""

import importlib
import importlib.util
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("monid_pkg_under_test", ROOT / "__init__.py",
                                              submodule_search_locations=[str(ROOT)])
pkg = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = pkg
spec.loader.exec_module(pkg)
core = importlib.import_module("monid_pkg_under_test.core")
guard = importlib.import_module("monid_pkg_under_test.guard")

RUN = "monid run -p apify -e /apidojo/tweet-scraper -i '{\"maxItems\":10}' -w 60 -o out.json"


def shell(command):
    return ("terminal", {"command": command})


class Detection(unittest.TestCase):
    def found(self, tool, args):
        return guard.find_run(tool, args)

    def test_paid_runs_are_seen_in_every_form(self):
        for command in (RUN, "NO_COLOR=1 " + RUN, "cd /tmp && " + RUN, "/opt/homebrew/bin/" + RUN,
                        "npx @monid-ai/cli@0.1.9 run -p apify -e /apidojo/tweet-scraper",
                        "node /opt/homebrew/lib/node_modules/@monid-ai/cli/dist/index.js run -p apify -e /apidojo/tweet-scraper",
                        "monid run --provider apify --endpoint /apidojo/tweet-scraper"):
            run = self.found(*shell(command))
            self.assertIsNotNone(run, command)
            self.assertEqual((run["provider"], run["endpoint"]), ("apify", "/apidojo/tweet-scraper"), command)

    def test_a_script_that_shells_out_is_seen(self):
        code = 'import subprocess\nsubprocess.run(["monid", "run", "-p", "apify", "-e", "/apidojo/tweet-scraper"])'
        run = self.found("execute_code", {"code": code})
        self.assertEqual((run["provider"], run["endpoint"]), ("apify", "/apidojo/tweet-scraper"))

    def test_the_mcp_tool_is_seen(self):
        run = self.found("mcp__monid__monid_run", {"provider": "apify", "endpoint": "/x", "input": {"body": {"a": 1}}})
        self.assertEqual((run["provider"], run["endpoint"], run["input"]), ("apify", "/x", {"body": {"a": 1}}))

    def test_free_calls_are_left_alone(self):
        for command in ("monid runs get -r 01M5HXFYAZY8KFSFY1D4J26MFJ -j", "monid runs list", "monid balance",
                        "monid discover -q 'twitter posts'", "monid inspect -p apify -e /x", "ls -la", "",
                        "monid run -p sfs -e /put -i '{\"path\":\"a\",\"sizeBytes\":3}' -w",
                        "npm install -g @monid-ai/cli@0.1.9", "echo running monidrunner"):
            self.assertIsNone(self.found(*shell(command)), command)
        self.assertIsNone(self.found("mcp__monid__monid_discover", {"query": "monid run"}))
        self.assertIsNone(self.found("monid_quote", {"provider": "apify", "endpoint": "/x"}))
        self.assertIsNone(self.found("read_file", {"path": "/tmp/x"}))
        self.assertIsNone(self.found("terminal", None))

    def test_only_tools_that_run_commands_are_read(self):
        text = "monid run -p apify -e /apidojo/tweet-scraper quote q_791225555fcc"
        for tool, args in (("tool_search", {"query": text}), ("web_search", {"query": text}),
                           ("write_file", {"path": "notes.md", "content": text}),
                           ("browser_exec", {"script": text}), ("delegate_task", {"prompt": text}),
                           ("memory", {"content": text})):
            self.assertIsNone(self.found(tool, args), tool)
        for tool in ("terminal", "execute_code", "mcp__devbox__run_shell"):
            self.assertIsNotNone(self.found(tool, {"command": text}), tool)

    def test_two_runs_in_one_command_are_counted(self):
        run = self.found(*shell(RUN + " ; monid run -p apify -e /other"))
        self.assertEqual(run["count"], 2)
        mixed = self.found(*shell("monid run -p sfs -e /cat -i '{}' -w && " + RUN))
        self.assertEqual((mixed["count"], mixed["provider"]), (1, "apify"))


FREE_RUN = "monid run -p sft -e /free/reddit/search -i '{\"query\":\"ramen\",\"limit\":10}' -w 60 -o reddit.json"


class FreeTools(unittest.TestCase):
    """A run of a tool Monid publishes at $0 needs no quote. The price decides, not the name."""

    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.previous = os.environ.get("HERMES_HOME")
        os.environ["HERMES_HOME"] = self.home.name
        self.saved = core.inspect
        self.addCleanup(self.restore)
        self.asked = []
        self.prices = {"/free/reddit/search": {"type": "PER_CALL", "amount": {"value": 0, "currency": "USD"}},
                       "/free/tiktok/search": {"type": "PER_CALL", "amount": {"value": 0.002, "currency": "USD"}},
                       "/free/youtube/search": {"type": "PER_RESULT", "amount": {"value": 0, "currency": "USD"}}}

        def inspect(provider, endpoint):
            self.asked.append((provider, endpoint))
            if endpoint not in self.prices:
                raise core.MonidError("NOT_FOUND", "No such endpoint.")
            return {"provider": provider, "endpoint": endpoint, "price": self.prices[endpoint]}

        core.inspect = inspect

    def restore(self):
        core.inspect = self.saved
        if self.previous is None:
            os.environ.pop("HERMES_HOME", None)
        else:
            os.environ["HERMES_HOME"] = self.previous

    def test_a_free_tool_runs_without_a_quote(self):
        self.assertIsNone(guard.pre_tool_call("terminal", {"command": FREE_RUN}))
        self.assertIsNone(guard.pre_tool_call("terminal", {"command": "cd /tmp && NO_COLOR=1 " + FREE_RUN}))
        self.assertIsNone(guard.pre_tool_call("mcp__monid__monid_run", {
            "provider": "sft", "endpoint": "/free/reddit/search", "input": {"body": {"query": "ramen"}}}))

    def test_a_free_name_with_a_price_is_a_paid_run(self):
        for endpoint in ("/free/tiktok/search", "/free/youtube/search", "/free/unknown/tool"):
            command = f"monid run -p sft -e {endpoint} -i '{{\"query\":\"ramen\"}}'"
            run = guard.find_run(*shell(command))
            self.assertEqual((run["provider"], run["endpoint"]), ("sft", endpoint), endpoint)
            self.assertEqual(guard.pre_tool_call("terminal", {"command": command})["action"], "block", endpoint)
        self.assertIsNotNone(guard.find_run("mcp__monid__monid_run", {"provider": "sft", "endpoint": "/free/tiktok/search"}))

    def test_a_free_path_on_another_provider_is_checked_the_same_way(self):
        self.prices["/free/search"] = self.prices["/free/reddit/search"]
        self.assertIsNone(guard.find_run(*shell("monid run -p exa -e /free/search -i '{\"q\":\"x\"}'")))
        self.assertIsNotNone(guard.find_run(*shell("monid run -p exa -e /free/other -i '{\"q\":\"x\"}'")))

    def test_naming_a_free_tool_first_does_not_cover_a_paid_one(self):
        # The CLI keeps the last -p and -e, so this would run the paid tool.
        hidden = "monid run -p sft -e /free/reddit/search -p apify -e /apidojo/tweet-scraper -i '{}'"
        self.assertIsNotNone(guard.find_run(*shell(hidden)))
        self.assertEqual(guard.pre_tool_call("terminal", {"command": hidden})["action"], "block")
        self.assertIsNotNone(guard.find_run(*shell("monid run -p sft -e /free/reddit/search --endpoint /apidojo/x")))

    def test_a_second_name_written_any_other_way_is_not_waved_through(self):
        free = "monid run -p sft -e /free/reddit/search"
        for hidden in (free + " -papify -e/apidojo/tweet-scraper",
                       free + " --provider=apify",
                       free + " -e/apidojo/tweet-scraper",
                       "monid run -p sft$TOOL -e /free/reddit/search",
                       "monid run -p sft -e /free/reddit/search$(cat path)",
                       "monid run -p sft -e /free/reddit/search`cat path`",
                       'monid run -p sft -e "/free/reddit/search$TAIL"'):
            self.assertIsNotNone(guard.find_run(*shell(hidden)), hidden)
            self.assertEqual(guard.pre_tool_call("terminal", {"command": hidden})["action"], "block", hidden)

    def test_a_dollar_sign_inside_the_quoted_input_is_only_text(self):
        self.assertIsNone(guard.find_run(*shell("monid run -p sft -e /free/reddit/search -i '{\"query\":\"$TSLA\"}'")))

    def test_a_free_run_beside_a_paid_one_leaves_the_paid_one(self):
        run = guard.find_run(*shell(FREE_RUN + " && " + RUN))
        self.assertEqual((run["count"], run["provider"], run["endpoint"]), (1, "apify", "/apidojo/tweet-scraper"))

    def test_a_paid_run_never_waits_on_a_price_lookup(self):
        guard.find_run(*shell(RUN))
        guard.find_run("mcp__monid__monid_run", {"provider": "apify", "endpoint": "/x"})
        self.assertEqual(self.asked, [])

    def test_a_lookup_that_breaks_means_paid(self):
        def broken(provider, endpoint):
            raise RuntimeError("boom")

        core.inspect = broken
        self.assertFalse(guard.published_free("sft", "/free/reddit/search"))
        self.assertEqual(guard.pre_tool_call("terminal", {"command": FREE_RUN})["action"], "block")


class Decisions(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.previous = os.environ.get("HERMES_HOME")
        os.environ["HERMES_HOME"] = self.home.name
        self.addCleanup(self.restore)
        self.saved = (core.inspect, core.balance, core.runs)
        core.inspect = lambda provider, endpoint: {
            "provider": provider, "providerName": "Apify", "endpoint": endpoint,
            "price": {"type": "PER_RESULT", "amount": {"value": 0.00038, "currency": "USD"}}}
        core.balance = lambda max_age=4: {"balance": {"value": 0.99, "currency": "USD"}}
        core.runs = lambda limit=20, max_age=2: []

    def restore(self):
        core.inspect, core.balance, core.runs = self.saved
        if self.previous is None:
            os.environ.pop("HERMES_HOME", None)
        else:
            os.environ["HERMES_HOME"] = self.previous

    def quote(self, state=None, session=None, endpoint="/apidojo/tweet-scraper", run_input=None):
        quote = core.create_quote("apify", endpoint, run_input or {"body": {"maxItems": 10}}, session_id=session)
        if state:
            core.set_quote_state(quote["id"], state)
        return quote

    def action(self, result):
        return (result or {}).get("action")

    def test_no_quote_blocks_and_says_what_to_do(self):
        result = guard.pre_tool_call(*shell(RUN), task_id="t")
        self.assertEqual(self.action(result), "block")
        self.assertIn("monid_quote", result["message"])

    def test_a_confirmed_quote_lets_exactly_one_run_through(self):
        self.quote("confirmed")
        self.assertIsNone(guard.pre_tool_call(*shell(RUN)))
        again = guard.pre_tool_call(*shell(RUN))
        self.assertEqual(self.action(again), "block")
        self.assertIn("already covered one run", again["message"])

    def test_an_unclicked_quote_goes_to_the_approval_prompt(self):
        quote = self.quote()
        result = guard.pre_tool_call(*shell(RUN))
        self.assertEqual(self.action(result), "approve")
        self.assertIn("up to $0.0038", result["message"])
        self.assertEqual(result["rule_key"], f"monid:run:{quote['id']}")
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN))), "block")

    def test_a_search_that_mentions_the_run_does_not_spend_the_confirmation(self):
        quote = self.quote("confirmed")
        self.assertIsNone(guard.pre_tool_call("tool_search", {"query": RUN}))
        self.assertIsNone(core.load_quote(quote["id"]).get("usedAt"))
        self.assertIsNone(guard.pre_tool_call(*shell(RUN)))
        self.assertIsNotNone(core.load_quote(quote["id"]).get("usedAt"))

    def test_a_cancelled_quote_blocks(self):
        self.quote("dismissed")
        result = guard.pre_tool_call(*shell(RUN))
        self.assertEqual(self.action(result), "block")
        self.assertIn("cancelled", result["message"])

    def test_a_quote_for_another_endpoint_does_not_count(self):
        self.quote("confirmed", endpoint="/something/else")
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN))), "block")

    def test_a_quote_from_another_chat_does_not_count(self):
        self.quote("confirmed", session="chat-a")
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN), session_id="chat-b")), "block")
        self.assertIsNone(guard.pre_tool_call(*shell(RUN), session_id="chat-a"))

    def test_an_old_confirmation_expires(self):
        quote = self.quote("confirmed")
        stored = core.load_quote(quote["id"])
        stored["decidedAt"] = time.time() - guard.CONFIRM_WINDOW - 5
        stored["createdAt"] = time.time() - core.QUOTE_TTL_SECONDS - 5
        core._write(core._quote_file(quote["id"]), stored)
        result = guard.pre_tool_call(*shell(RUN))
        self.assertEqual(self.action(result), "block")
        self.assertIn("too old", result["message"])

    def test_two_runs_or_a_hidden_endpoint_block(self):
        self.quote("confirmed")
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN + " && " + RUN))), "block")
        self.assertEqual(self.action(guard.pre_tool_call(*shell('monid run -p "$P" -e "$E"'))), "block")

    def test_the_mcp_tool_must_send_the_quoted_input(self):
        self.quote("confirmed", run_input={"body": {"maxItems": 10}})
        call = {"provider": "apify", "endpoint": "/apidojo/tweet-scraper", "input": {"body": {"maxItems": 500}}}
        result = guard.pre_tool_call("mcp__monid__monid_run", call)
        self.assertEqual(self.action(result), "block")
        self.assertIn("not the one that was quoted", result["message"])
        call["input"] = {"body": {"maxItems": 10}}
        self.assertIsNone(guard.pre_tool_call("mcp__monid__monid_run", call))

    def test_the_shell_must_send_the_quoted_input(self):
        self.quote("confirmed", run_input={"body": {"maxItems": 10}})
        bigger = guard.pre_tool_call(*shell(RUN.replace('{"maxItems":10}', '{"maxItems":5000}')))
        self.assertEqual(self.action(bigger), "block")
        self.assertIn("not the one that was quoted", bigger["message"])
        self.assertIsNone(guard.pre_tool_call(*shell('monid run -p apify -e /apidojo/tweet-scraper -i "{\\"maxItems\\": 10}"')))

    def test_the_shell_input_is_read_from_query_path_and_argv(self):
        self.quote("confirmed", run_input={"body": {"a": 1}, "queryParams": {"limit": 3}, "pathParams": {"id": "x"}})
        command = ("monid run -p apify -e /apidojo/tweet-scraper --path '{\"id\":\"x\"}' --query '{\"limit\":3}' "
                   "-i '{\"a\":1}' -w 60 && jq --query '{}' out.json")
        self.assertIsNone(guard.pre_tool_call(*shell(command)))
        self.quote("confirmed", run_input={"body": {"maxItems": 10}})
        code = ('import subprocess\nsubprocess.run(["monid", "run", "-p", "apify", "-e", "/apidojo/tweet-scraper",\n'
                '                "-i", \'{"maxItems": 10}\'])')
        self.assertIsNone(guard.pre_tool_call("execute_code", {"code": code}))

    def test_the_shell_input_file_is_read(self):
        self.quote("confirmed", run_input={"body": {"maxItems": 10}})
        folder = Path(self.home.name)
        (folder / "params.json").write_text('{"maxItems": 500}', encoding="utf-8")
        command = "monid run -p apify -e /apidojo/tweet-scraper -f params.json -w 60"
        self.assertEqual(self.action(guard.pre_tool_call("terminal", {"command": command, "workdir": str(folder)})), "block")
        (folder / "params.json").write_text('{"maxItems": 10}', encoding="utf-8")
        self.assertIsNone(guard.pre_tool_call("terminal", {"command": command, "workdir": str(folder)}))

    def test_an_input_that_cannot_be_read_blocks(self):
        self.quote("confirmed")
        for command in ("monid run -p apify -e /apidojo/tweet-scraper -i \"$(cat params.json)\"",
                        "monid run -p apify -e /apidojo/tweet-scraper -f /no/such/params.json",
                        "monid run -p apify -e /apidojo/tweet-scraper -i '{\"maxItems\": 10'"):
            result = guard.pre_tool_call(*shell(command))
            self.assertEqual(self.action(result), "block", command)
            self.assertIn("could not be read", result["message"], command)

    def test_other_tools_are_never_touched_even_when_the_store_is_broken(self):
        broken = guard._quotes
        guard._quotes = lambda: (_ for _ in ()).throw(RuntimeError("disk"))
        self.addCleanup(lambda: setattr(guard, "_quotes", broken))
        self.assertIsNone(guard.pre_tool_call("terminal", {"command": "ls"}))
        self.assertIsNone(guard.pre_tool_call("terminal", {"command": "monid balance"}))
        self.assertIsNone(guard.pre_tool_call("write_file", {"path": "a", "content": object()}))
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN))), "block")

    def test_a_run_that_never_started_gives_the_confirmation_back(self):
        quote = self.quote("confirmed")
        self.assertIsNone(guard.pre_tool_call(*shell(RUN)))
        guard.post_tool_call(*shell(RUN), result=json.dumps({"output": "error: invalid JSON in -i", "exit_code": 1}))
        self.assertIsNone(core.load_quote(quote["id"]).get("usedAt"))
        self.assertIsNone(guard.pre_tool_call(*shell(RUN)))

    def test_a_run_that_started_keeps_the_confirmation_spent(self):
        quote = self.quote("confirmed")
        self.assertIsNone(guard.pre_tool_call(*shell(RUN)))
        guard.post_tool_call(*shell(RUN), result=json.dumps({"output": "Run ID: 01M862K8505AQRTK9BJEB20Q8N", "exit_code": 1}))
        guard.post_tool_call(*shell(RUN), result=json.dumps({"output": "saved to out.json", "exit_code": 0}))
        self.assertIsNotNone(core.load_quote(quote["id"]).get("usedAt"))

    def test_an_allowance_covers_a_quoted_run_that_fits(self):
        quote = self.quote(session="chat-a")
        core.set_allowance("chat-a", 0.05)
        self.assertIsNone(guard.pre_tool_call(*shell(RUN), session_id="chat-a"))
        stored = core.load_quote(quote["id"])
        self.assertEqual((stored["state"], stored["usedVia"]), ("confirmed", "allowance"))
        left = core.get_allowance("chat-a")
        self.assertAlmostEqual(left["remaining"], 0.05 - 0.0038)
        self.assertEqual(left["runs"], 1)

    def test_an_allowance_never_covers_a_run_without_a_quote(self):
        core.set_allowance("chat-a", 0.05)
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN), session_id="chat-a")), "block")

    def test_an_allowance_does_not_cover_what_does_not_fit_or_has_no_ceiling(self):
        self.quote(session="chat-a")
        core.set_allowance("chat-a", 0.001)
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN), session_id="chat-a")), "approve")
        core.inspect = lambda provider, endpoint: {
            "provider": provider, "providerName": "Apify", "endpoint": endpoint,
            "price": {"type": "TIERED", "amount": {"value": 0.001, "currency": "USD"},
                      "tiers": [{"label": "Page", "price": {"type": "PER_CALL", "amount": {"value": 0.001, "currency": "USD"}}}]}}
        core.create_quote("apify", "/open/ended", {}, session_id="chat-b")
        core.set_allowance("chat-b", 5)
        result = guard.pre_tool_call(*shell("monid run -p apify -e /open/ended"), session_id="chat-b")
        self.assertEqual(self.action(result), "approve")

    def test_an_allowance_belongs_to_one_chat(self):
        self.quote(session="chat-a")
        core.set_allowance("chat-b", 0.05)
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN), session_id="chat-a")), "approve")

    def test_a_covered_run_that_never_started_gives_the_money_back(self):
        quote = self.quote(session="chat-a")
        core.set_allowance("chat-a", 0.05)
        self.assertIsNone(guard.pre_tool_call(*shell(RUN), session_id="chat-a"))
        guard.post_tool_call(*shell(RUN), result=json.dumps({"output": "error: bad JSON", "exit_code": 1}))
        self.assertAlmostEqual(core.get_allowance("chat-a")["remaining"], 0.05)
        self.assertEqual(core.load_quote(quote["id"])["state"], "open")

    def test_a_covered_run_is_settled_at_what_it_was_charged(self):
        quote = self.quote(session="chat-a")
        core.set_allowance("chat-a", 0.05)
        self.assertIsNone(guard.pre_tool_call(*shell(RUN), session_id="chat-a"))
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() + 2)) + ".000Z"
        finished = [{"runId": "01RUNCOVERED1", "provider": "apify", "endpoint": "/apidojo/tweet-scraper",
                     "status": "COMPLETED", "createdAt": stamp, "cost": {"value": 0.0019, "currency": "USD"}}]
        core.runs = lambda limit=20, max_age=2: finished
        self.assertEqual(core.quote_view(quote["id"])["run"]["runId"], "01RUNCOVERED1")
        core.settle_quotes(finished)
        core.settle_quotes(finished)  # settling twice must not charge twice
        self.assertAlmostEqual(core.get_allowance("chat-a")["remaining"], 0.05 - 0.0019)
        self.assertEqual(core.spend_by_session(), {"chat-a": 0.0019})

    def plan(self, session=None, pending=False):
        return core.create_plan([
            {"label": "find", "provider": "apify", "endpoint": "/apidojo/tweet-scraper", "input": {"body": {"maxItems": 10}}},
            {"label": "more", "provider": "apify", "endpoint": "/apidojo/tweet-scraper", "input": {"body": {"maxItems": 5}},
             "input_pending": pending},
            {"label": "other", "provider": "apify", "endpoint": "/other/tool", "input": {"body": {"maxItems": 2}}},
        ], session_id=session, title="Posts, then more")

    def test_one_yes_covers_every_step_of_a_plan_once(self):
        plan = self.plan()
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN))), "approve")   # not confirmed yet
        core.create_plan  # the approve above spent step one; confirm what is left
        core.set_plan_state(plan["id"], "confirmed")
        self.assertIsNone(guard.pre_tool_call(*shell(RUN.replace('{"maxItems":10}', '{"maxItems":5}'))))
        self.assertIsNone(guard.pre_tool_call(*shell("monid run -p apify -e /other/tool -i '{\"maxItems\": 2}'")))
        again = guard.pre_tool_call(*shell(RUN))
        self.assertEqual(self.action(again), "block")

    def test_a_plan_has_a_total_and_a_state(self):
        plan = self.plan()
        view = core.plan_view(plan["id"])
        self.assertEqual((view["state"], len(view["quotes"]), view["layout"]), ("open", 3, "steps"))
        self.assertAlmostEqual(view["total"]["max"], 0.00038 * 17)
        self.assertFalse(view["total"]["exact"])
        core.set_plan_state(plan["id"], "dismissed")
        self.assertEqual(core.plan_view(plan["id"])["state"], "dismissed")
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN))), "block")

    def test_a_plan_needs_two_to_six_steps(self):
        for steps in ([], [{"provider": "apify", "endpoint": "/x"}], [{"provider": "apify", "endpoint": "/x"}] * 7, "nope"):
            with self.assertRaises(core.MonidError):
                core.create_plan(steps)
        self.assertIsNone(core.plan_view("p_000000000000"))
        with self.assertRaises(core.MonidError):
            core.plan_view("../x")

    def test_a_step_fed_by_an_earlier_one_may_send_a_new_input(self):
        plan = self.plan(pending=True)
        core.set_plan_state(plan["id"], "confirmed")
        call = {"provider": "apify", "endpoint": "/apidojo/tweet-scraper", "input": {"body": {"maxItems": 10}}}
        self.assertIsNone(guard.pre_tool_call("mcp__monid__monid_run", call))
        call["input"] = {"body": {"id": "from-step-one"}}
        self.assertIsNone(guard.pre_tool_call("mcp__monid__monid_run", call))

    def test_allowance_limits(self):
        for bad in (-1, 6, True, "0.05", None):
            with self.assertRaises(core.MonidError):
                core.set_allowance("chat-a", bad)
        with self.assertRaises(core.MonidError):
            core.set_allowance("", 0.05)
        core.set_allowance("chat-a", 0.05)
        core.set_allowance("chat-a", 0)
        self.assertIsNone(core.get_allowance("chat-a"))

    def test_an_approved_run_turns_the_card_into_a_confirmed_one(self):
        quote = self.quote()
        self.assertEqual(self.action(guard.pre_tool_call(*shell(RUN))), "approve")
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() + 2)) + ".000Z"
        core.runs = lambda limit=20, max_age=2: [{"runId": "01RUNAPPROVED", "provider": "apify",
                                                 "endpoint": "/apidojo/tweet-scraper", "status": "RUNNING",
                                                 "createdAt": stamp}]
        view = core.quote_view(quote["id"])
        self.assertEqual((view["state"], view["run"]["runId"]), ("confirmed", "01RUNAPPROVED"))


if __name__ == "__main__":
    unittest.main()
