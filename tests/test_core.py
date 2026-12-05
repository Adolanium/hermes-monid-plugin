"""Price estimates and the quote store. Nothing here calls Monid."""

import importlib.util
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("monid_core_under_test", ROOT / "core.py")
core = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = core
spec.loader.exec_module(core)


def usd(value):
    return {"value": value, "currency": "USD"}


PER_CALL = {"type": "PER_CALL", "amount": usd(0.00015)}
PER_RESULT = {"type": "PER_RESULT", "amount": usd(0.003), "notes": ["The limit controls what is charged."]}
MATRIX = {
    "type": "PER_UNIT_MATRIX",
    "amount": usd(0.09),
    "selectors": [{"label": "Model", "key": "ai_model", "in": "body"}],
    "variants": [
        {"when": {"ai_model": "small"}, "price": {"type": "PER_CALL", "amount": usd(0.09)}},
        {"when": {"ai_model": "large"}, "price": {"type": "PER_CALL", "amount": usd(0.27)}},
    ],
}
TIERED = {
    "type": "TIERED",
    "amount": usd(0.001),
    "default": {"type": "PER_CALL", "amount": usd(0.001)},
    "tiers": [{"label": "Crawled page", "price": {"type": "PER_CALL", "amount": usd(0.001)}}],
}


class Estimates(unittest.TestCase):
    def test_per_call_is_exact(self):
        est = core.estimate(PER_CALL, {})
        self.assertEqual((est["min"], est["max"], est["exact"]), (0.00015, 0.00015, True))

    def test_per_result_uses_the_limit_in_the_input(self):
        est = core.estimate(PER_RESULT, {"body": {"query": "pizza", "max_results": 5}})
        self.assertEqual((est["min"], est["exact"], est["units"]), (0.0, False, 5))
        self.assertAlmostEqual(est["max"], 0.015)

    def test_per_result_multiplies_by_the_number_of_queries(self):
        est = core.estimate(PER_RESULT, {"body": {"searchTerms": ["a", "b", "c"], "maxItems": 10}})
        self.assertEqual(est["units"], 30)

    def test_stated_max_results_wins_over_the_guess(self):
        est = core.estimate(PER_RESULT, {"body": {"maxItems": 10}}, max_results=40)
        self.assertEqual(est["units"], 40)

    def test_per_result_with_no_limit_has_no_number(self):
        est = core.estimate(PER_RESULT, {"body": {"query": "pizza"}})
        self.assertIsNone(est["max"])
        self.assertIsNone(est["min"])

    def test_matrix_picks_the_variant_the_input_selects(self):
        est = core.estimate(MATRIX, {"body": {"ai_model": "large"}})
        self.assertEqual((est["max"], est["exact"]), (0.27, True))
        self.assertIn("Model: large", est["basis"])

    def test_matrix_without_a_selection_is_a_range(self):
        est = core.estimate(MATRIX, {"body": {"prompt": "x"}})
        self.assertEqual((est["min"], est["max"], est["exact"]), (0.09, 0.27, False))

    def test_matrix_uses_the_default_variant_when_the_field_is_not_set(self):
        matrix = dict(MATRIX, variants=MATRIX["variants"] + [
            {"when": {"ai_model": False}, "price": {"type": "PER_CALL", "amount": usd(0.09)}}])
        est = core.estimate(matrix, {"body": {"prompt": "x"}})
        self.assertEqual((est["min"], est["max"], est["exact"]), (0.09, 0.09, True))
        self.assertIn("Model: default", est["basis"])
        self.assertEqual(core.estimate(matrix, {"body": {"ai_model": "large"}})["max"], 0.27)

    def test_per_result_adds_the_flat_fee(self):
        price = {"type": "PER_RESULT", "amount": usd(0.00384), "flatFee": usd(0.00006)}
        est = core.estimate(price, {"body": {"limit": 10}})
        self.assertAlmostEqual(est["min"], 0.00006)
        self.assertAlmostEqual(est["max"], 0.00006 + 0.0384)
        self.assertIn("plus $0.00006 per call", est["basis"])

    def test_per_second_video_is_priced_from_its_duration(self):
        matrix = {"type": "PER_UNIT_MATRIX", "amount": usd(0.1),
                  "selectors": [{"label": "Resolution", "key": "resolution", "in": "body"}],
                  "variants": [{"when": {"resolution": "720p"}, "price": {"type": "PER_UNIT", "amount": usd(0.1), "per": 1, "unit": "second"}}]}
        est = core.estimate(matrix, {"body": {"resolution": "720p", "duration": 5}})
        self.assertEqual((est["min"], est["max"]), (0.5, 0.5))
        self.assertIsNone(core.estimate(matrix, {"body": {"resolution": "720p"}})["max"])

    def test_token_priced_tools_have_no_number(self):
        price = {"type": "TIERED", "amount": usd(0.03),
                 "default": {"type": "PER_UNIT", "amount": usd(0.03), "per": 1000, "unit": "token"},
                 "tiers": [{"label": "Input tokens", "selector": {"key": "usage.input", "in": "output"},
                            "price": {"type": "PER_UNIT", "amount": usd(0.005), "per": 1000, "unit": "token"}}]}
        est = core.estimate(price, {"body": {"prompt": "x"}})
        self.assertEqual((est["min"], est["max"], est["exact"]), (None, None, False))
        self.assertIn("per 1,000 tokens", est["basis"])

    def test_a_tier_chosen_by_the_input_is_the_price(self):
        price = {"type": "TIERED", "amount": usd(0), "tiers": [
            {"label": "small", "when": {"model": "small"}, "price": {"type": "PER_CALL", "amount": usd(0.05)}},
            {"label": "large", "when": {"model": "large"}, "price": {"type": "PER_CALL", "amount": usd(0.15)}}]}
        est = core.estimate(price, {"body": {"model": "large"}})
        self.assertEqual((est["min"], est["max"]), (0.15, 0.15))

    def test_tiered_has_a_floor_and_no_ceiling(self):
        est = core.estimate(TIERED, {})
        self.assertEqual((est["min"], est["max"], est["exact"]), (0.001, None, False))
        self.assertIn("crawled page", est["basis"].lower())

    def test_unknown_price_type_is_never_called_exact(self):
        est = core.estimate({"type": "SOMETHING_NEW", "amount": usd(0.5)}, {})
        self.assertEqual((est["min"], est["max"], est["exact"]), (0.5, None, False))
        self.assertFalse(core.estimate(None, {})["exact"])

    def test_booleans_are_not_limits(self):
        self.assertIsNone(core.infer_units({"body": {"limit": True}}))


class Validation(unittest.TestCase):
    def test_rejects_arguments_that_could_be_read_as_flags(self):
        for provider, endpoint in (("-rf", "/x"), ("apify", "x"), ("apify", "/a b"), ("", "/x"), ("a/b", "/x")):
            with self.assertRaises(core.MonidError):
                core.inspect(provider, endpoint)
        for run_id in ("", "-r", "a b", "../x"):
            with self.assertRaises(core.MonidError):
                core.run_detail(run_id)
        with self.assertRaises(core.MonidError):
            core.load_quote("../../etc/passwd")

    def test_clean_input_keeps_only_the_three_parts(self):
        cleaned = core.clean_input({"body": {"a": 1}, "queryParams": {}, "headers": {"x": 1}, "pathParams": "no"})
        self.assertEqual(cleaned, {"body": {"a": 1}})


class Quotes(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.previous = os.environ.get("HERMES_HOME")
        os.environ["HERMES_HOME"] = self.home.name
        self.addCleanup(self.restore)
        self.runs = []
        self.saved = (core.inspect, core.balance, core.runs)
        core.inspect = lambda provider, endpoint: {
            "provider": provider, "providerName": "Apify", "endpoint": endpoint, "description": "Scrape",
            "price": PER_RESULT, "metrics": {"status": "healthy", "runTimeMs": {"p50": 4000, "p95": 9000}}}
        core.balance = lambda max_age=4: {"balance": usd(0.99)}
        core.runs = lambda limit=20, max_age=2: list(self.runs)

    def restore(self):
        core.inspect, core.balance, core.runs = self.saved
        if self.previous is None:
            os.environ.pop("HERMES_HOME", None)
        else:
            os.environ["HERMES_HOME"] = self.previous

    def run_at(self, run_id, offset, endpoint="/maps", status="RUNNING"):
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() + offset)) + ".000Z"
        return {"runId": run_id, "provider": "apify", "endpoint": endpoint, "status": status, "createdAt": stamp}

    def test_quote_is_stored_with_its_estimate(self):
        quote = core.create_quote("apify", "/maps", {"body": {"max_results": 5}, "junk": 1})
        self.assertRegex(quote["id"], r"^q_[a-f0-9]{12}$")
        self.assertEqual(quote["input"], {"body": {"max_results": 5}})
        self.assertAlmostEqual(quote["estimate"]["max"], 0.015)
        view = core.quote_view(quote["id"])
        self.assertEqual((view["state"], view["expired"], view["run"], view["balance"]), ("open", False, None, 0.99))

    def test_an_open_quote_is_never_matched_to_a_run(self):
        quote = core.create_quote("apify", "/maps", {})
        self.runs = [self.run_at("01RUNAAAAAAA", 1)]
        self.assertIsNone(core.quote_view(quote["id"])["run"])

    def test_confirmed_quote_follows_the_run_that_came_after_it(self):
        quote = core.create_quote("apify", "/maps", {})
        core.set_quote_state(quote["id"], "confirmed")
        self.runs = [self.run_at("01RUNBEFORE1", -600), self.run_at("01RUNOTHER11", 2, endpoint="/other"),
                     self.run_at("01RUNAFTER11", 3)]
        self.assertEqual(core.quote_view(quote["id"])["run"]["runId"], "01RUNAFTER11")
        self.assertEqual(core.load_quote(quote["id"])["runId"], "01RUNAFTER11")
        self.assertEqual(core.metrics_by_run()["01RUNAFTER11"]["status"], "healthy")

    def test_two_quotes_for_the_same_endpoint_do_not_share_a_run(self):
        first = core.create_quote("apify", "/maps", {})
        second = core.create_quote("apify", "/maps", {})
        core.set_quote_state(first["id"], "confirmed")
        core.set_quote_state(second["id"], "confirmed")
        self.runs = [self.run_at("01RUNFIRST11", 2)]
        self.assertEqual(core.quote_view(first["id"])["run"]["runId"], "01RUNFIRST11")
        self.assertIsNone(core.quote_view(second["id"])["run"])

    def test_a_decision_is_final(self):
        quote = core.create_quote("apify", "/maps", {})
        core.set_quote_state(quote["id"], "dismissed")
        self.assertEqual(core.set_quote_state(quote["id"], "confirmed")["state"], "dismissed")
        with self.assertRaises(core.MonidError):
            core.set_quote_state(quote["id"], "running")

    def test_old_quotes_expire(self):
        quote = core.create_quote("apify", "/maps", {})
        stored = core.load_quote(quote["id"])
        stored["createdAt"] = time.time() - core.QUOTE_TTL_SECONDS - 60
        core._write(core._quote_file(quote["id"]), stored)
        self.assertTrue(core.quote_view(quote["id"])["expired"])

    def test_recent_tools_groups_runs_by_endpoint_newest_first(self):
        def run(run_id, endpoint, cost, offset):
            item = self.run_at(run_id, offset, endpoint=endpoint, status="COMPLETED")
            return dict(item, providerName="Apify", cost={"value": cost, "currency": "USD"})

        self.runs = [run("01RUNNEWEST1", "/maps", 0.002, -10), run("01RUNOTHER11", "/posts", 0.01, -20),
                     run("01RUNOLDER11", "/maps", 0.003, -30)]
        tools = core.recent_tools()
        self.assertEqual([t["endpoint"] for t in tools], ["/maps", "/posts"])
        self.assertEqual((tools[0]["runs"], tools[0]["lastRunId"], tools[0]["lastCost"]), (2, "01RUNNEWEST1", 0.002))
        self.assertAlmostEqual(tools[0]["spent"], 0.005)

    def test_run_times_are_remembered_when_an_answer_has_none(self):
        with_times = {"provider": "apify", "endpoint": "/maps",
                      "metrics": {"status": "stable", "runTimeMs": {"p50": 4000, "p95": 9000}}}
        core.remember_times([dict(with_times)])
        bare = [{"provider": "apify", "endpoint": "/maps", "metrics": {"status": "healthy"}},
                {"provider": "apify", "endpoint": "/never-seen", "metrics": {"status": "stable"}},
                {"provider": "apify", "endpoint": "/maps"}]
        core.remember_times(bare)
        self.assertEqual(bare[0]["metrics"], {"status": "healthy", "runTimeMs": {"p50": 4000, "p95": 9000}})
        self.assertNotIn("runTimeMs", bare[1]["metrics"])
        self.assertEqual(bare[2]["metrics"]["runTimeMs"]["p50"], 4000)
        newer = dict(with_times, metrics={"status": "stable", "runTimeMs": {"p50": 5000, "p95": 9500}})
        core.remember_times([newer])
        again = [{"provider": "apify", "endpoint": "/maps", "metrics": {}}]
        core.remember_times(again)
        self.assertEqual(again[0]["metrics"]["runTimeMs"]["p50"], 5000)

    def test_missing_quote(self):
        self.assertIsNone(core.quote_view("q_000000000000"))



class Environment(unittest.TestCase):
    def test_the_cli_gets_only_what_it_needs(self):
        saved = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(saved)))
        os.environ.update({"OPENROUTER_API_KEY": "sk-secret", "ANTHROPIC_API_KEY": "sk-secret",
                           "HOME": "/home/me", "LANG": "en_US.UTF-8", "XDG_CONFIG_HOME": "/home/me/.cfg"})
        env = core._cli_env()
        self.assertNotIn("OPENROUTER_API_KEY", env)
        self.assertNotIn("ANTHROPIC_API_KEY", env)
        self.assertEqual((env["HOME"], env["LANG"], env["XDG_CONFIG_HOME"], env["NO_COLOR"]),
                         ("/home/me", "en_US.UTF-8", "/home/me/.cfg", "1"))
        self.assertIn("PATH", env)
        self.assertLessEqual(set(env), {"PATH", "HOME", "LANG", "XDG_CONFIG_HOME", "NO_COLOR",
                                        "USERPROFILE", "APPDATA", "SYSTEMROOT"})

    def test_the_home_is_asked_for_on_every_call(self):
        first, second = tempfile.TemporaryDirectory(), tempfile.TemporaryDirectory()
        self.addCleanup(first.cleanup)
        self.addCleanup(second.cleanup)
        current = {"home": first.name}
        fake = type(sys)("hermes_constants")
        fake.get_hermes_home = lambda: Path(current["home"])
        previous = sys.modules.get("hermes_constants")
        sys.modules["hermes_constants"] = fake
        self.addCleanup(lambda: sys.modules.pop("hermes_constants", None) if previous is None
                        else sys.modules.__setitem__("hermes_constants", previous))
        self.assertTrue(str(core._home()).startswith(first.name))
        current["home"] = second.name
        self.assertTrue(str(core._home()).startswith(second.name))
        self.assertEqual(core._allowance_file().parent, Path(second.name) / "plugin-data" / "hermes-monid")

if __name__ == "__main__":
    unittest.main()
